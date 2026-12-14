/**
 * Pin analysis: which sectors serve a dropped pin, and how well.
 *
 * Every sector within range gets a fast flat-Earth link budget. The best
 * sites per carrier are short-listed, one terrain profile is fetched per
 * short-listed site (shared by all of its sectors), and each sector is then
 * evaluated with terrain diffraction, Fresnel clearance and the antenna
 * pattern. Co-channel sectors found along the way supply the interference
 * for SINR, so speeds reflect the actual neighbour layout.
 *
 * Only public mobile cells take part. Fixed wireless and private network cells
 * (`service: 'fwa'`) cannot serve a phone, so they are never a candidate, and
 * a site made up of nothing else is not counted as a site in range.
 */
import type { BandMhz, CarrierId, RadioTech, SiteRecord } from '../types/tower';
import { expandCarriersWithMocn, getCarrier, isFwaCell, isMocnServed, siteHasMobile, sortCarriers } from '../data/carriers';
import { angleDiffDeg, haversineKm, initialBearingDeg } from './antenna';
import { type EngineDeps, engineNow, throwIfCancelled } from './engine';
import {
  type CarrierPinSummary,
  type CellRfParams,
  DEFAULT_RX_HEIGHT_M,
  type Environment,
  type LogicalCarrier,
  type PinAnalysisResult,
  SIR_CEILING_DB,
  type SectorSignalEstimate,
  applyInterference,
  buildLogicalCarriers,
  cellRfParams,
  computeFresnelAndDiffraction,
  estimateSectorSignal,
  inferEnvironment,
  quickRsrpDbm,
} from './propagation';
import type { ElevationProfile } from './terrain';

export interface PinAnalysisRequest {
  lat: number;
  lng: number;
  /**
   * Sites to consider, normally `loadSitesNear(lat, lng, 35)`. May be omitted
   * when the engine was given a site loader (the worker loads shards itself,
   * which avoids copying thousands of records across the thread boundary).
   */
  sites?: SiteRecord[] | null;
  /** Subscriber carriers to analyse (null / empty = every carrier present). */
  carriers?: readonly CarrierId[] | null;
  /** Let Bell and Telus subscribers use each other's sites. Default true. */
  includeMocn?: boolean;
  /** Number of top sectors to return (default 8). */
  maxResults?: number;
  bandFilter?: readonly BandMhz[] | null;
  techFilter?: readonly RadioTech[] | null;
  /** Search radius (default 35 km). */
  radiusKm?: number;
  /** Sites that receive a full terrain analysis (default 18). */
  maxCandidateSites?: number;
  rxHeightM?: number;
  /** Clutter environment; inferred from site density around the pin when omitted. */
  environment?: Environment;
}

export interface PinEngineDeps extends EngineDeps {
  /** Loads sites near a point when the request carries none. */
  loadSitesNear?: (lat: number, lng: number, radiusKm: number) => Promise<SiteRecord[]>;
}

interface SiteEntry {
  site: SiteRecord;
  distanceKm: number;
  bearingDeg: number;
  carriers: LogicalCarrier[] | null;
}

interface Sector {
  entry: SiteEntry;
  carrier: LogicalCarrier;
  params: CellRfParams;
  /** Passes the band and technology filters (carrier eligibility is applied earlier). */
  selected: boolean;
  quickDbm: number;
  freqLow: number;
  freqHigh: number;
  estimate: SectorSignalEstimate | null;
}

/** Per-carrier guarantee in the short-list, so a strong carrier cannot crowd out the others. */
const SITES_PER_CARRIER = 4;
/** Sectors weaker than this on the fast budget are not worth a terrain evaluation. */
const EVALUATE_FLOOR_DBM = -145;
/** Sectors weaker than this do not contribute meaningful interference. */
const INTERFERER_FLOOR_DBM = -130;
/** Sites closer together than this are the same structure filed twice. */
const SAME_STRUCTURE_KM = 0.15;
const MAX_AGGREGATED_CARRIERS = 4;

function terrainZoomFor(maxDistanceKm: number): number {
  if (maxDistanceKm <= 6) return 13;
  if (maxDistanceKm <= 14) return 12;
  if (maxDistanceKm <= 30) return 11;
  return 10;
}

function overlapMhz(aLow: number, aHigh: number, bLow: number, bHigh: number): number {
  return Math.min(aHigh, bHigh) - Math.max(aLow, bLow);
}

function sameRadio(a: Sector, b: Sector): boolean {
  if (a.entry !== b.entry) {
    const apart = haversineKm(a.entry.site.lat, a.entry.site.lng, b.entry.site.lat, b.entry.site.lng);
    if (apart > SAME_STRUCTURE_KM) return false;
  }
  if (a.params.omni || b.params.omni) return a.params.omni && b.params.omni;
  return Math.abs(angleDiffDeg(a.params.azimuthDeg, b.params.azimuthDeg)) <= 10;
}

function byQuality(a: SectorSignalEstimate, b: SectorSignalEstimate): number {
  return b.qualityScore - a.qualityScore || b.rsrpDbm - a.rsrpDbm || a.distanceKm - b.distanceKm;
}

/**
 * Analyse reception at a point.
 *
 * Returns the best serving sectors overall and the best sector for each
 * subscriber carrier. Rejects with `RfCancelledError` when cancelled.
 */
export async function analyzePinLocation(request: PinAnalysisRequest, deps: PinEngineDeps): Promise<PinAnalysisResult> {
  const { lat, lng } = request;
  const radiusKm = Math.min(80, Math.max(1, request.radiusKm ?? 35));
  const rxHeightM = request.rxHeightM ?? DEFAULT_RX_HEIGHT_M;
  const includeMocn = request.includeMocn ?? true;
  const maxResults = Math.max(1, Math.round(request.maxResults ?? 8));
  const maxCandidates = Math.max(1, Math.round(request.maxCandidateSites ?? 18));
  const started = engineNow(deps);
  let waitedMs = 0;

  // --- Sites -----------------------------------------------------------------
  throwIfCancelled(deps);
  let sites = request.sites ?? null;
  if (!sites) {
    if (!deps.loadSitesNear) throw new Error('analyzePinLocation needs `sites` or a site loader');
    const loadStart = engineNow(deps);
    // In a city the nearest sites decide the answer; only widen the search when few are close.
    const nearRadius = Math.min(radiusKm, 12);
    sites = await deps.loadSitesNear(lat, lng, nearRadius);
    if (sites.length < 12 && nearRadius < radiusKm) sites = await deps.loadSitesNear(lat, lng, radiusKm);
    waitedMs += engineNow(deps) - loadStart;
    throwIfCancelled(deps);
  }

  const entries: SiteEntry[] = [];
  for (const site of sites) {
    if (!siteHasMobile(site)) continue;
    const distanceKm = haversineKm(site.lat, site.lng, lat, lng);
    if (distanceKm > radiusKm) continue;
    entries.push({
      site,
      distanceKm,
      bearingDeg: distanceKm > 0 ? initialBearingDeg(site.lat, site.lng, lat, lng) : 0,
      carriers: null,
    });
  }
  const environment =
    request.environment ?? inferEnvironment(null, entries.filter((e) => e.distanceKm <= 3).length);

  const eligible = request.carriers?.length ? new Set(expandCarriersWithMocn(request.carriers, includeMocn)) : null;
  const bandFilter = request.bandFilter?.length ? new Set(request.bandFilter) : null;
  const techFilter = request.techFilter?.length ? new Set(request.techFilter) : null;

  // --- Fast link budget for every sector -------------------------------------
  const sectors: Sector[] = [];
  for (const entry of entries) {
    entry.carriers = buildLogicalCarriers(entry.site.cells);
    for (const carrier of entry.carriers) {
      const cell = carrier.cell;
      if (isFwaCell(cell)) continue;
      if (eligible && !eligible.has(cell.carrier)) continue;
      const params = cellRfParams(cell, entry.site);
      sectors.push({
        entry,
        carrier,
        params,
        selected: (!bandFilter || bandFilter.has(cell.bandMhz)) && (!techFilter || techFilter.has(cell.tech)),
        quickDbm: quickRsrpDbm(params, entry.distanceKm, entry.bearingDeg, environment, rxHeightM),
        freqLow: params.freqMhz - cell.bwMhz / 2,
        freqHigh: params.freqMhz + cell.bwMhz / 2,
        estimate: null,
      });
    }
  }

  // --- Short-list sites ------------------------------------------------------
  const siteBest = new Map<SiteEntry, number>();
  const siteBestByCarrier = new Map<CarrierId, Map<SiteEntry, number>>();
  for (const s of sectors) {
    if (!s.selected) continue;
    if (s.quickDbm > (siteBest.get(s.entry) ?? Number.NEGATIVE_INFINITY)) siteBest.set(s.entry, s.quickDbm);
    const licensee = s.carrier.cell.carrier;
    let perCarrier = siteBestByCarrier.get(licensee);
    if (!perCarrier) {
      perCarrier = new Map();
      siteBestByCarrier.set(licensee, perCarrier);
    }
    if (s.quickDbm > (perCarrier.get(s.entry) ?? Number.NEGATIVE_INFINITY)) perCarrier.set(s.entry, s.quickDbm);
  }
  const ranked = (m: Map<SiteEntry, number>): SiteEntry[] =>
    [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].distanceKm - b[0].distanceKm).map(([e]) => e);

  const candidates = new Set<SiteEntry>();
  const perCarrierRanked = sortCarriers(siteBestByCarrier.keys()).map((c) => ranked(siteBestByCarrier.get(c)!));
  for (let round = 0; round < SITES_PER_CARRIER && candidates.size < maxCandidates; round++) {
    for (const list of perCarrierRanked) {
      if (candidates.size >= maxCandidates) break;
      if (list[round]) candidates.add(list[round]);
    }
  }
  for (const entry of ranked(siteBest)) {
    if (candidates.size >= maxCandidates) break;
    candidates.add(entry);
  }

  // --- Terrain profiles: one per short-listed site ---------------------------
  const candidateList = [...candidates];
  const maxDistanceKm = candidateList.reduce((m, e) => Math.max(m, e.distanceKm), 0);
  const zoom = terrainZoomFor(maxDistanceKm);
  const profiles = new Map<SiteEntry, ElevationProfile | null>();
  const fetchStart = engineNow(deps);
  await Promise.all(
    candidateList.map(async (entry) => {
      const samples = Math.min(160, Math.max(24, Math.ceil(entry.distanceKm / 0.04) + 1));
      try {
        profiles.set(
          entry,
          await deps.terrain.sampleElevationProfile(entry.site.lat, entry.site.lng, lat, lng, samples, zoom),
        );
      } catch {
        profiles.set(entry, null);
      }
    }),
  );
  const terrainFetchMs = engineNow(deps) - fetchStart;
  waitedMs += terrainFetchMs;
  throwIfCancelled(deps);

  // --- Full evaluation -------------------------------------------------------
  const evaluated: Sector[] = [];
  for (const s of sectors) {
    if (!s.selected || !candidates.has(s.entry) || s.quickDbm < EVALUATE_FLOOR_DBM) continue;
    s.estimate = estimateSectorSignal(s.entry.site, s.carrier.cell, lat, lng, profiles.get(s.entry) ?? null, {
      rxHeightM,
      environment,
      cellIndex: s.carrier.cellIndex,
      memberCellIndexes: s.carrier.memberIndexes,
      params: s.params,
      sirCeilingDb: 30,
    });
    evaluated.push(s);
  }
  if (deps.yieldToEventLoop) await deps.yieldToEventLoop();
  throwIfCancelled(deps);

  // --- Co-channel interference ----------------------------------------------
  const interferers = sectors.filter((s) => (s.estimate ? s.estimate.rsrpDbm : s.quickDbm) > INTERFERER_FLOOR_DBM);
  const sirCeiling = Math.min(30, SIR_CEILING_DB[environment] + 6);
  for (const s of evaluated) {
    const est = s.estimate!;
    const width = s.freqHigh - s.freqLow;
    let sum = 0;
    for (const x of interferers) {
      if (x === s) continue;
      const shared = overlapMhz(s.freqLow, s.freqHigh, x.freqLow, x.freqHigh);
      if (shared <= 0.05) continue;
      // The same channel from the same antenna is one radio filed twice (LTE + DSS, or MOCN partners).
      if (sameRadio(s, x)) continue;
      const level = x.estimate ? x.estimate.rsrpDbm : x.quickDbm;
      const perRe = level + 10 * Math.log10(s.params.scsKhz / x.params.scsKhz);
      sum += 10 ** (perRe / 10) * Math.min(1, shared / width);
    }
    applyInterference(est, s.params, sum > 0 ? 10 * Math.log10(sum) : null, sirCeiling);
  }

  // --- Rank and summarise ----------------------------------------------------
  const sectorOf = new Map<SectorSignalEstimate, Sector>();
  for (const s of evaluated) sectorOf.set(s.estimate!, s);
  const estimates = evaluated.map((s) => s.estimate!).sort(byQuality);

  const attachProfile = (est: SectorSignalEstimate): void => {
    if (est.profile) return;
    const s = sectorOf.get(est);
    const profile = s ? profiles.get(s.entry) : null;
    if (!s || !profile || !profile.terrainAvailable) return;
    est.profile = computeFresnelAndDiffraction(
      profile.distancesKm,
      profile.elevationsM,
      s.params.antHeightM,
      rxHeightM,
      s.params.freqMhz,
    ).points;
  };

  const top = estimates.slice(0, maxResults);
  top.forEach(attachProfile);

  const licensees = new Set<CarrierId>(estimates.map((e) => e.carrier));
  let subscribers: CarrierId[];
  if (request.carriers?.length) {
    subscribers = sortCarriers(request.carriers);
  } else {
    const all = new Set<CarrierId>(licensees);
    if (includeMocn) {
      for (const l of licensees) for (const partner of getCarrier(l).mocnPartners) all.add(partner);
    }
    subscribers = sortCarriers(all);
  }

  const bestByCarrier: Partial<Record<CarrierId, CarrierPinSummary>> = {};
  for (const subscriber of subscribers) {
    const reach = new Set(expandCarriersWithMocn([subscriber], includeMocn));
    const available = estimates.filter((e) => reach.has(e.carrier));
    if (!available.length) continue;
    const best = available[0];
    attachProfile(best);
    const usable = available.filter((e) => e.qualityTier !== 'No Signal');

    // Carrier aggregation: other usable carriers on the serving sector, no spectrum counted twice.
    const components: SectorSignalEstimate[] = [];
    const pool = usable
      .filter(
        (e) =>
          e.siteId === best.siteId &&
          (e.azimuthDeg === null ||
            best.azimuthDeg === null ||
            Math.abs(angleDiffDeg(e.azimuthDeg, best.azimuthDeg)) <= 30),
      )
      .sort((a, b) => b.estDownlinkMbps.typical - a.estDownlinkMbps.typical);
    for (const e of pool) {
      if (components.length >= MAX_AGGREGATED_CARRIERS) break;
      const clash = components.some(
        (c) => overlapMhz(e.freqMhz - e.bwMhz / 2, e.freqMhz + e.bwMhz / 2, c.freqMhz - c.bwMhz / 2, c.freqMhz + c.bwMhz / 2) > 0.05,
      );
      if (!clash) components.push(e);
    }
    const total = (pick: (e: SectorSignalEstimate) => number): number =>
      Math.round(components.reduce((sum, e) => sum + pick(e), 0) * 10) / 10;

    bestByCarrier[subscriber] = {
      carrier: subscriber,
      best,
      servingCarrier: best.carrier,
      viaMocn: isMocnServed(subscriber, best.carrier),
      usableSectors: usable.length,
      aggregate: {
        carriers: components.length,
        typicalMbps: total((e) => e.estDownlinkMbps.typical),
        highMbps: total((e) => e.estDownlinkMbps.high),
        peakMbps: total((e) => e.estDownlinkMbps.peak),
      },
    };
  }

  let groundElevationM: number | null = null;
  let terrainAvailable = false;
  for (const profile of profiles.values()) {
    if (profile?.terrainAvailable) {
      terrainAvailable = true;
      groundElevationM = Math.round(profile.elevationsM[profile.elevationsM.length - 1] * 10) / 10;
      break;
    }
  }

  return {
    lat,
    lng,
    groundElevationM,
    environment,
    terrainAvailable,
    terrainZoom: terrainAvailable ? zoom : null,
    sitesInRange: entries.length,
    candidateSites: candidateList.length,
    sectorsEvaluated: evaluated.length,
    sectors: top,
    bestByCarrier,
    best: estimates[0] ?? null,
    computeMs: Math.round((engineNow(deps) - started - waitedMs) * 10) / 10,
    terrainFetchMs: Math.round(terrainFetchMs * 10) / 10,
  };
}
