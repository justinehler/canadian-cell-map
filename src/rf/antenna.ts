/**
 * Antenna geometry: geodesic helpers, the 3GPP TR 38.901 parabolic radiation
 * pattern, sector lobe polygons shaped by that pattern, and the geometric
 * downtilt footprint (where the vertical main beam meets flat ground).
 *
 * Sign conventions used throughout the RF engine:
 *  - Bearings and azimuths are degrees clockwise from true north.
 *  - Elevation angles are degrees above the horizon; a target below the
 *    antenna has a negative elevation angle.
 *  - Tilt is the elevation of the main lobe, so downtilt is negative.
 *  - Attenuation functions return a value <= 0 dB relative to boresight gain.
 */
import type {
  AntennaTypeCode,
  BandGroup,
  BandMhz,
  CarrierId,
  CellRecord,
  RadioTech,
  SiteRecord,
} from '../types/tower';
import {
  bandColor,
  bandGroupOf,
  bestTech,
  FWA_COLOR,
  carrierColor,
  carrierName,
  cellColor,
  getBand,
  isFwaCell,
  isSummaryCell,
  sortCarriers,
} from '../data/carriers';

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

export const EARTH_RADIUS_KM = 6371.0088;
/** Effective Earth radius factor for standard atmospheric refraction. */
export const EARTH_K_FACTOR = 4 / 3;
/** Effective Earth radius in metres (k = 4/3). */
export const EFFECTIVE_EARTH_RADIUS_M = EARTH_RADIUS_KM * 1000 * EARTH_K_FACTOR;

const DEG = Math.PI / 180;

/** Front-to-back limit of a passive macro panel (TR 38.901 Table 7.3-1, A_max). */
export const SLA_H_PASSIVE_DB = 30;
/**
 * Horizontal floor for an active antenna system. An AAS steers its traffic
 * beams across the sector, so the envelope a user experiences is wider and
 * shallower than one fixed beam.
 */
export const SLA_H_AAS_DB = 25;
/** Narrowest steering envelope assumed for an AAS when the filing lists a single traffic beam. */
export const AAS_MIN_ENVELOPE_BW_DEG = 90;
/**
 * Vertical side-lobe limit. TR 38.901 uses 30 dB for a single element;
 * commercial panels publish 16–20 dB of upper side-lobe suppression and
 * ground scatter fills the nulls, so the envelope is capped at 20 dB.
 */
export const SLA_V_DB = 20;
/** Cap on the combined horizontal + vertical attenuation (TR 38.901 A_max). */
export const A_MAX_DB = 30;

const DEFAULT_HORIZ_BW_DEG = 65;
const DEFAULT_VERT_BW_DEG = 10;
/** Beamwidths at or above this are treated as omnidirectional. */
const OMNI_BW_THRESHOLD_DEG = 300;
/** Passive beamwidths below this are filing errors (e.g. "1"), not real panels. */
const MIN_PLAUSIBLE_PASSIVE_BW_DEG = 20;

/** Path-loss slope (dB/decade) used to turn pattern attenuation into a lobe radius. */
export const LOBE_PATH_LOSS_SLOPE_DB = 35;

/* -------------------------------------------------------------------------- */
/* Geodesy                                                                    */
/* -------------------------------------------------------------------------- */

export interface LatLng {
  lat: number;
  lng: number;
}

/** Wrap any angle into [0, 360). */
export function normalizeBearingDeg(deg: number): number {
  const wrapped = deg % 360;
  return wrapped < 0 ? wrapped + 360 : wrapped;
}

/** Signed smallest difference `a - b`, in (-180, 180]. */
export function angleDiffDeg(a: number, b: number): number {
  let diff = (a - b) % 360;
  if (diff > 180) diff -= 360;
  else if (diff <= -180) diff += 360;
  return diff;
}

/** Great-circle distance in km. */
export function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = (lat2 - lat1) * DEG;
  const dLng = (lng2 - lng1) * DEG;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Initial great-circle bearing from point 1 to point 2, degrees clockwise from north in [0, 360). */
export function initialBearingDeg(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const phi1 = lat1 * DEG;
  const phi2 = lat2 * DEG;
  const dLng = (lng2 - lng1) * DEG;
  const y = Math.sin(dLng) * Math.cos(phi2);
  const x = Math.cos(phi1) * Math.sin(phi2) - Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLng);
  return normalizeBearingDeg(Math.atan2(y, x) / DEG);
}

/** Point reached by travelling `distanceKm` along a great circle on `bearingDeg`. */
export function destinationPoint(lat: number, lng: number, bearingDeg: number, distanceKm: number): LatLng {
  const delta = distanceKm / EARTH_RADIUS_KM;
  const theta = bearingDeg * DEG;
  const phi1 = lat * DEG;
  const lambda1 = lng * DEG;
  const sinPhi2 = Math.sin(phi1) * Math.cos(delta) + Math.cos(phi1) * Math.sin(delta) * Math.cos(theta);
  const phi2 = Math.asin(Math.max(-1, Math.min(1, sinPhi2)));
  const lambda2 =
    lambda1 +
    Math.atan2(Math.sin(theta) * Math.sin(delta) * Math.cos(phi1), Math.cos(delta) - Math.sin(phi1) * sinPhi2);
  let outLng = lambda2 / DEG;
  if (outLng > 180) outLng -= 360;
  else if (outLng < -180) outLng += 360;
  return { lat: phi2 / DEG, lng: outLng };
}

/** Distance to the radio horizon (km) for an antenna `heightM` above smooth ground, k = 4/3. */
export function radioHorizonKm(heightM: number): number {
  return Math.sqrt(2 * EFFECTIVE_EARTH_RADIUS_M * Math.max(0, heightM)) / 1000;
}

/* -------------------------------------------------------------------------- */
/* Record normalisation                                                       */
/* -------------------------------------------------------------------------- */

/** A cell radiates in all directions: flagged omni, no azimuth, or a ~360° beamwidth. */
export function isOmniCell(cell: Pick<CellRecord, 'omni' | 'azimuthDeg' | 'horizBwDeg'>): boolean {
  return (
    cell.omni === true ||
    cell.azimuthDeg === null ||
    cell.azimuthDeg === undefined ||
    !Number.isFinite(cell.azimuthDeg) ||
    cell.horizBwDeg >= OMNI_BW_THRESHOLD_DEG
  );
}

/**
 * Horizontal beamwidth the pattern is evaluated with.
 *
 * Filings contain placeholders (0, 1) and, for AAS, sometimes the width of
 * one traffic beam (~12°) rather than the sector envelope. Passive panels
 * fall back to 65°; AAS envelopes are at least {@link AAS_MIN_ENVELOPE_BW_DEG}.
 */
export function resolveHorizBwDeg(horizBwDeg: number, antType?: AntennaTypeCode | null): number {
  const bw = Number.isFinite(horizBwDeg) ? horizBwDeg : 0;
  if (antType === 'AAS') return Math.min(Math.max(bw, AAS_MIN_ENVELOPE_BW_DEG), 180);
  if (bw < MIN_PLAUSIBLE_PASSIVE_BW_DEG) return DEFAULT_HORIZ_BW_DEG;
  return Math.min(bw, 180);
}

/** Vertical beamwidth with placeholders replaced by the band's typical value. */
export function resolveVertBwDeg(vertBwDeg: number, bandMhz?: BandMhz): number {
  if (Number.isFinite(vertBwDeg) && vertBwDeg >= 2 && vertBwDeg <= 120) return vertBwDeg;
  return bandMhz !== undefined ? getBand(bandMhz).defaultVertBwDeg : DEFAULT_VERT_BW_DEG;
}

/**
 * Main-lobe tilt as a downtilt-negative angle, bounded to a physically
 * sensible range. The ETL already normalises each licensee's sign
 * convention, so the sign is taken as given; missing values become 0.
 */
export function resolveTiltDeg(tiltDeg: number): number {
  if (!Number.isFinite(tiltDeg)) return 0;
  return Math.max(-45, Math.min(45, tiltDeg));
}

/** Antenna height above ground with missing values replaced by the structure height, then 25 m. */
export function resolveAntennaHeightM(
  cell: Pick<CellRecord, 'antHeightM'>,
  site?: Pick<SiteRecord, 'structHeightM'> | null,
): number {
  if (Number.isFinite(cell.antHeightM) && cell.antHeightM > 0) return cell.antHeightM;
  if (site && Number.isFinite(site.structHeightM) && site.structHeightM > 0) return site.structHeightM;
  return 25;
}

/* -------------------------------------------------------------------------- */
/* 3GPP TR 38.901 radiation pattern                                           */
/* -------------------------------------------------------------------------- */

/**
 * Horizontal pattern, TR 38.901 Table 7.3-1:
 *   A_H(phi) = -min(12 (phi / phi_3dB)^2, SLA_H)
 *
 * @param offAxisDeg  angle between the antenna azimuth and the target bearing
 * @param horizBwDeg  3 dB beamwidth from the filing
 * @param isOmni      omnidirectional antennas have no horizontal attenuation
 * @param antType     `AAS` uses the wider, shallower steering envelope
 * @returns attenuation relative to boresight, in dB (<= 0)
 */
export function horizontalAttenuationDb(
  offAxisDeg: number,
  horizBwDeg: number,
  isOmni: boolean,
  antType?: AntennaTypeCode | null,
): number {
  if (isOmni) return 0;
  const phi = Math.abs(angleDiffDeg(offAxisDeg, 0));
  const bw = resolveHorizBwDeg(horizBwDeg, antType);
  const floor = antType === 'AAS' ? SLA_H_AAS_DB : SLA_H_PASSIVE_DB;
  const ratio = phi / bw;
  return -Math.min(12 * ratio * ratio, floor);
}

/**
 * Vertical pattern, TR 38.901 Table 7.3-1 expressed with elevation angles:
 *   A_V(el) = -min(12 ((el - tilt) / theta_3dB)^2, SLA_V)
 *
 * @param elevationAngleToTargetDeg  elevation of the target seen from the antenna (negative = below)
 * @param tiltDeg                    main-lobe elevation (negative = downtilt)
 * @param vertBwDeg                  vertical 3 dB beamwidth
 * @returns attenuation relative to boresight, in dB (<= 0)
 */
export function verticalAttenuationDb(
  elevationAngleToTargetDeg: number,
  tiltDeg: number,
  vertBwDeg: number,
): number {
  const bw = resolveVertBwDeg(vertBwDeg);
  const ratio = (elevationAngleToTargetDeg - tiltDeg) / bw;
  return -Math.min(12 * ratio * ratio, SLA_V_DB);
}

/** Combine the two cuts: A = -min(-(A_H + A_V), A_max). */
export function combinedAttenuationDb(horizontalDb: number, verticalDb: number): number {
  return -Math.min(-(horizontalDb + verticalDb), A_MAX_DB);
}

/**
 * Fraction of the boresight range reached at a given pattern attenuation,
 * assuming received power falls as distance^(slope/10). This makes a lobe
 * polygon an iso-signal contour instead of a pie slice.
 */
export function lobeRadiusFraction(attenuationDb: number): number {
  return 10 ** (Math.min(0, attenuationDb) / LOBE_PATH_LOSS_SLOPE_DB);
}

/* -------------------------------------------------------------------------- */
/* GeoJSON (structural subset, compatible with the `geojson` types)           */
/* -------------------------------------------------------------------------- */

export interface PolygonGeometry {
  type: 'Polygon';
  coordinates: number[][][];
}

export interface LineStringGeometry {
  type: 'LineString';
  coordinates: number[][];
}

export interface GeoFeature<G, P> {
  type: 'Feature';
  id?: string | number;
  geometry: G;
  properties: P;
}

export interface GeoFeatureCollection<G, P> {
  type: 'FeatureCollection';
  features: Array<GeoFeature<G, P>>;
}

function round6(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

function position(lat: number, lng: number, bearingDeg: number, distanceKm: number): number[] {
  const p = destinationPoint(lat, lng, bearingDeg, distanceKm);
  return [round6(p.lng), round6(p.lat)];
}

/** Points along a circular arc, sweeping from `startBearingDeg` by `sweepDeg` (signed). */
function arcPositions(
  lat: number,
  lng: number,
  radiusKm: number,
  startBearingDeg: number,
  sweepDeg: number,
  steps: number,
): number[][] {
  const n = Math.max(2, Math.ceil(steps));
  const out: number[][] = [];
  for (let i = 0; i <= n; i++) {
    out.push(position(lat, lng, startBearingDeg + (sweepDeg * i) / n, radiusKm));
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Sector lobes                                                               */
/* -------------------------------------------------------------------------- */

export type SectorGroupBy = 'carrier' | 'band' | 'cell';

export interface SectorLobeProperties {
  /** Stable key, unique within a site's feature collection. */
  key: string;
  siteId: string;
  groupBy: SectorGroupBy;
  /** Primary carrier (the only one when grouping by carrier). */
  carrier: CarrierId;
  carrierName: string;
  /** Comma-separated carrier ids covered by this lobe. */
  carriers: string;
  /** Primary band: the group band, or the lowest band when grouping by carrier. */
  bandMhz: BandMhz;
  bandGroup: BandGroup;
  /** Comma-separated band buckets, ascending. */
  bands: string;
  /** "700 · 2100 · 3500 MHz" */
  bandsLabel: string;
  /** Most capable technology in the lobe. */
  tech: RadioTech;
  /** Comma-separated technologies. */
  techs: string;
  /** Azimuth in degrees clockwise from north (0 for omni). */
  azimuthDeg: number;
  /** Beamwidth the lobe was drawn with (360 for omni). */
  horizBwDeg: number;
  omni: boolean;
  antType: AntennaTypeCode;
  antHeightM: number;
  /** Downtilt-negative tilt of the strongest cell. */
  tiltDeg: number;
  maxEirpDbm: number;
  maxBwMhz: number;
  cellCount: number;
  /** Indexes into `site.cells` of the cells drawn by this lobe. */
  cellIndexes: number[];
  /** Boresight radius of the polygon. */
  radiusKm: number;
  /** Colour for the active grouping. */
  color: string;
  carrierColor: string;
  bandColor: string;
  /** Draw order: lower values are drawn first (underneath). */
  sortKey: number;
}

export type SectorLobeFeature = GeoFeature<PolygonGeometry, SectorLobeProperties>;
export type SectorLobeCollection = GeoFeatureCollection<PolygonGeometry, SectorLobeProperties>;

function lobeRing(
  lat: number,
  lng: number,
  azimuthDeg: number,
  horizBwDeg: number,
  omni: boolean,
  antType: AntennaTypeCode | null | undefined,
  radiusKm: number,
  steps: number,
): number[][] {
  const n = Math.max(12, Math.round(steps / 2) * 2);
  const ring: number[][] = [];
  // Decreasing bearing = counter-clockwise exterior ring (RFC 7946).
  for (let i = 0; i < n; i++) {
    const offAxis = 180 - (360 * i) / n;
    const att = horizontalAttenuationDb(offAxis, horizBwDeg, omni, antType);
    ring.push(position(lat, lng, azimuthDeg + offAxis, radiusKm * lobeRadiusFraction(att)));
  }
  ring.push(ring[0].slice());
  return ring;
}

function bandsLabel(bands: readonly BandMhz[]): string {
  return bands.length ? `${bands.join(' · ')} MHz` : '';
}

/**
 * Radiation-lobe polygon for one cell: the boresight reaches `radiusKm` and
 * every other direction is pulled in by the 3GPP horizontal pattern, giving
 * the familiar teardrop with a small back lobe. Omni cells become circles.
 */
export function buildSectorLobeFeature(
  site: SiteRecord,
  cell: CellRecord,
  radiusKm: number,
  steps = 72,
): SectorLobeFeature {
  const omni = isOmniCell(cell);
  const azimuthDeg = omni ? 0 : normalizeBearingDeg(cell.azimuthDeg ?? 0);
  const horizBwDeg = omni ? 360 : resolveHorizBwDeg(cell.horizBwDeg, cell.antType);
  const cellIndex = site.cells.indexOf(cell);
  const key = `${site.id}:cell:${cellIndex >= 0 ? cellIndex : `${cell.carrier}-${cell.bandMhz}-${Math.round(azimuthDeg)}`}`;
  return {
    type: 'Feature',
    id: key,
    geometry: {
      type: 'Polygon',
      coordinates: [lobeRing(site.lat, site.lng, azimuthDeg, cell.horizBwDeg, omni, cell.antType, radiusKm, steps)],
    },
    properties: {
      key,
      siteId: site.id,
      groupBy: 'cell',
      carrier: cell.carrier,
      carrierName: carrierName(cell.carrier),
      carriers: cell.carrier,
      bandMhz: cell.bandMhz,
      bandGroup: bandGroupOf(cell.bandMhz),
      bands: String(cell.bandMhz),
      bandsLabel: bandsLabel([cell.bandMhz]),
      tech: cell.tech,
      techs: cell.tech,
      azimuthDeg,
      horizBwDeg,
      omni,
      antType: cell.antType,
      antHeightM: resolveAntennaHeightM(cell, site),
      tiltDeg: resolveTiltDeg(cell.tiltDeg),
      maxEirpDbm: cell.eirpDbm,
      maxBwMhz: cell.bwMhz,
      cellCount: 1,
      cellIndexes: cellIndex >= 0 ? [cellIndex] : [],
      radiusKm,
      color: cellColor(cell),
      carrierColor: cellColor(cell),
      bandColor: bandColor(cell.bandMhz),
      sortKey: 0,
    },
  };
}

export interface SiteSectorOptions {
  /** `carrier` (default): one lobe per carrier and azimuth. `band`: one lobe per band and azimuth. */
  groupBy?: 'carrier' | 'band';
  /** Only draw cells licensed to these carriers. */
  carriers?: readonly CarrierId[] | null;
  /** Only draw cells in these band buckets. */
  bands?: readonly BandMhz[] | null;
  /** Only draw cells using these technologies. */
  techs?: readonly RadioTech[] | null;
  /** Boresight radius of the outermost lobe. Defaults to {@link suggestLobeRadiusKm}. */
  radiusKm?: number;
  /** Vertices per lobe (default 72). */
  steps?: number;
  /** Azimuths within this many degrees are drawn as one sector (default 6). */
  azimuthToleranceDeg?: number;
}

/** A sensible map radius for a site's lobes: a fraction of its longest-reaching band's range. */
export function suggestLobeRadiusKm(site: SiteRecord): number {
  if (site.siteType !== 'O') return 0.12;
  const lowest = site.bands.length ? Math.min(...site.bands) : 2100;
  const range = getBand(lowest as BandMhz).typicalRangeKm.suburban;
  const heightFactor = Math.min(1.6, Math.max(0.5, Math.sqrt(Math.max(site.maxHeightM, 5) / 30)));
  return Math.min(6, Math.max(0.25, range * 0.3 * heightFactor));
}

interface SectorMember {
  cell: CellRecord;
  index: number;
  omni: boolean;
  azimuthDeg: number;
}

function clusterByAzimuth(members: SectorMember[], toleranceDeg: number): SectorMember[][] {
  const omni = members.filter((m) => m.omni);
  const directional = members.filter((m) => !m.omni).sort((a, b) => a.azimuthDeg - b.azimuthDeg);
  const clusters: SectorMember[][] = [];
  for (const member of directional) {
    const current = clusters[clusters.length - 1];
    if (current && member.azimuthDeg - current[current.length - 1].azimuthDeg <= toleranceDeg) current.push(member);
    else clusters.push([member]);
  }
  // Join the wrap-around: 358° and 2° are the same sector.
  if (clusters.length > 1) {
    const first = clusters[0];
    const last = clusters[clusters.length - 1];
    if (first[0].azimuthDeg + 360 - last[last.length - 1].azimuthDeg <= toleranceDeg) {
      clusters[0] = [...last, ...first];
      clusters.pop();
    }
  }
  if (omni.length) clusters.push(omni);
  return clusters;
}

function circularMeanDeg(values: number[]): number {
  let s = 0;
  let c = 0;
  for (const v of values) {
    s += Math.sin(v * DEG);
    c += Math.cos(v * DEG);
  }
  return normalizeBearingDeg(Math.atan2(s, c) / DEG);
}

/**
 * All of a site's sectors as lobe polygons, grouped so co-located cells do
 * not stack dozens of identical shapes.
 *
 * Grouped by carrier, each carrier's lobes nest at a slightly different
 * radius so sectors that share an azimuth stay visible. Grouped by band,
 * radius follows the band's reach: low bands draw the largest lobes.
 * Features are ordered largest first so smaller lobes render on top.
 *
 * Only the site's mobile cells are drawn; fixed wireless cells on a mobile
 * tower get no lobe. A fixed-wireless-only site draws its fixed wireless
 * cells, in the fixed wireless colour when grouped by carrier.
 */
export function buildSiteSectorGeoJSON(site: SiteRecord, options: SiteSectorOptions = {}): SectorLobeCollection {
  const groupBy = options.groupBy ?? 'carrier';
  const steps = options.steps ?? 72;
  const tolerance = options.azimuthToleranceDeg ?? 6;
  const baseRadiusKm = options.radiusKm ?? suggestLobeRadiusKm(site);
  const carrierFilter = options.carriers?.length ? new Set(options.carriers) : null;
  const bandFilter = options.bands?.length ? new Set(options.bands) : null;
  const techFilter = options.techs?.length ? new Set(options.techs) : null;

  const inService = isSummaryCell(site);
  const groups = new Map<string, SectorMember[]>();
  site.cells.forEach((cell, index) => {
    if (!inService(cell)) return;
    if (carrierFilter && !carrierFilter.has(cell.carrier)) return;
    if (bandFilter && !bandFilter.has(cell.bandMhz)) return;
    if (techFilter && !techFilter.has(cell.tech)) return;
    const omni = isOmniCell(cell);
    const groupKey = groupBy === 'carrier' ? cell.carrier : String(cell.bandMhz);
    const member: SectorMember = { cell, index, omni, azimuthDeg: omni ? 0 : normalizeBearingDeg(cell.azimuthDeg ?? 0) };
    const list = groups.get(groupKey);
    if (list) list.push(member);
    else groups.set(groupKey, [member]);
  });

  // Radius of each group's layer.
  const radiusByGroup = new Map<string, number>();
  if (groupBy === 'carrier') {
    const ordered = sortCarriers([...groups.keys()] as CarrierId[]);
    ordered.forEach((id, i) => radiusByGroup.set(id, baseRadiusKm * Math.max(0.5, 1 - 0.13 * i)));
  } else {
    const bands = [...groups.keys()].map(Number).sort((a, b) => a - b) as BandMhz[];
    const longest = bands.length ? getBand(bands[0]).typicalRangeKm.suburban : 1;
    for (const b of bands) {
      const factor = Math.max(0.35, (getBand(b).typicalRangeKm.suburban / longest) ** 0.45);
      radiusByGroup.set(String(b), baseRadiusKm * factor);
    }
  }

  const features: SectorLobeFeature[] = [];
  for (const [groupKey, members] of groups) {
    const radiusKm = radiusByGroup.get(groupKey) ?? baseRadiusKm;
    for (const cluster of clusterByAzimuth(members, tolerance)) {
      const omni = cluster[0].omni;
      const azimuthDeg = omni ? 0 : circularMeanDeg(cluster.map((m) => m.azimuthDeg));
      const strongest = cluster.reduce((a, b) => (b.cell.eirpDbm > a.cell.eirpDbm ? b : a)).cell;
      // Draw with the widest envelope in the cluster so no member is under-represented.
      const widest = cluster.reduce((a, b) =>
        resolveHorizBwDeg(b.cell.horizBwDeg, b.cell.antType) > resolveHorizBwDeg(a.cell.horizBwDeg, a.cell.antType) ? b : a,
      ).cell;
      const horizBwDeg = omni ? 360 : resolveHorizBwDeg(widest.horizBwDeg, widest.antType);
      const carriers = sortCarriers(cluster.map((m) => m.cell.carrier));
      const bands = [...new Set(cluster.map((m) => m.cell.bandMhz))].sort((a, b) => a - b);
      const techs = [...new Set(cluster.map((m) => m.cell.tech))];
      const primaryBand = groupBy === 'band' ? (Number(groupKey) as BandMhz) : bands[0];
      const primaryCarrier = groupBy === 'carrier' ? (groupKey as CarrierId) : carriers[0];
      // Every cell drawn for a site shares one service, so the first one decides.
      const ownerColor = isFwaCell(cluster[0].cell) ? FWA_COLOR : carrierColor(primaryCarrier);
      const key = `${site.id}:${groupBy}:${groupKey}:${omni ? 'omni' : Math.round(azimuthDeg)}`;
      features.push({
        type: 'Feature',
        id: key,
        geometry: {
          type: 'Polygon',
          coordinates: [lobeRing(site.lat, site.lng, azimuthDeg, widest.horizBwDeg, omni, widest.antType, radiusKm, steps)],
        },
        properties: {
          key,
          siteId: site.id,
          groupBy,
          carrier: primaryCarrier,
          carrierName: carrierName(primaryCarrier),
          carriers: carriers.join(','),
          bandMhz: primaryBand,
          bandGroup: bandGroupOf(primaryBand),
          bands: bands.join(','),
          bandsLabel: bandsLabel(bands),
          tech: bestTech(techs),
          techs: techs.join(','),
          azimuthDeg: Math.round(azimuthDeg * 10) / 10,
          horizBwDeg,
          omni,
          antType: widest.antType,
          antHeightM: Math.max(...cluster.map((m) => resolveAntennaHeightM(m.cell, site))),
          tiltDeg: resolveTiltDeg(strongest.tiltDeg),
          maxEirpDbm: strongest.eirpDbm,
          maxBwMhz: Math.max(...cluster.map((m) => m.cell.bwMhz)),
          cellCount: cluster.length,
          cellIndexes: cluster.map((m) => m.index),
          radiusKm,
          color: groupBy === 'carrier' ? ownerColor : bandColor(primaryBand),
          carrierColor: ownerColor,
          bandColor: bandColor(primaryBand),
          sortKey: 0,
        },
      });
    }
  }

  // Largest lobes first so smaller ones stay visible on top; omni rings go underneath.
  features.sort(
    (a, b) =>
      Number(b.properties.omni) - Number(a.properties.omni) ||
      b.properties.radiusKm - a.properties.radiusKm ||
      a.properties.azimuthDeg - b.properties.azimuthDeg,
  );
  features.forEach((f, i) => {
    f.properties.sortKey = i;
  });
  return { type: 'FeatureCollection', features };
}

/* -------------------------------------------------------------------------- */
/* Downtilt footprint                                                         */
/* -------------------------------------------------------------------------- */

/** Furthest distance a ground-strike figure is reported at, regardless of antenna height. */
export const MAX_FOOTPRINT_KM = 120;
const MIN_DEPRESSION_DEG = 0.05;

export interface DowntiltFootprint {
  /** Where the centre of the main beam meets flat ground. */
  mainStrikeKm: number;
  /** Where the lower -3 dB edge of the beam meets the ground (nearest to the tower). */
  innerEdgeKm: number;
  /** Where the upper -3 dB edge meets the ground, or the radio horizon if it never does. */
  outerEdgeKm: number;
  /** True when the main lobe points below the horizon. */
  isDowntilted: boolean;
  /** Depression of the main lobe below the horizon, in degrees (negative for uptilt). */
  depressionDeg: number;
  /** Radio horizon for this antenna height (k = 4/3), the cap on every distance. */
  horizonKm: number;
  /** The beam centre is at or above the horizon and never reaches flat ground. */
  mainReachesHorizon: boolean;
  /** The upper beam edge is at or above the horizon. */
  outerReachesHorizon: boolean;
}

/**
 * Geometric ground strike of the vertical main lobe over flat terrain:
 * d = h / tan(depression), evaluated for the beam centre and its two -3 dB
 * edges. Angles at or above the horizon are clamped to the radio horizon.
 *
 * @param antHeightM  antenna height above ground
 * @param tiltDeg     main-lobe elevation (negative = downtilt)
 * @param vertBwDeg   vertical 3 dB beamwidth
 */
export function computeDowntiltFootprint(antHeightM: number, tiltDeg: number, vertBwDeg: number): DowntiltFootprint {
  const h = Math.max(Number.isFinite(antHeightM) ? antHeightM : 0, 0.5);
  const depressionDeg = Number.isFinite(tiltDeg) ? -tiltDeg : 0;
  const half = resolveVertBwDeg(vertBwDeg) / 2;
  const horizonKm = Math.min(radioHorizonKm(h), MAX_FOOTPRINT_KM);

  const strikeKm = (angleDeg: number): number => {
    if (angleDeg <= MIN_DEPRESSION_DEG) return horizonKm;
    if (angleDeg >= 89.9) return 0;
    return Math.min(h / Math.tan(angleDeg * DEG) / 1000, horizonKm);
  };

  return {
    mainStrikeKm: strikeKm(depressionDeg),
    innerEdgeKm: strikeKm(depressionDeg + half),
    outerEdgeKm: strikeKm(depressionDeg - half),
    isDowntilted: depressionDeg > MIN_DEPRESSION_DEG,
    depressionDeg,
    horizonKm,
    mainReachesHorizon: depressionDeg <= MIN_DEPRESSION_DEG,
    outerReachesHorizon: depressionDeg - half <= MIN_DEPRESSION_DEG,
  };
}

export type DowntiltFeatureKind = 'strike-band' | 'main-strike' | 'inner-edge' | 'outer-edge';

export interface DowntiltFeatureProperties {
  kind: DowntiltFeatureKind;
  siteId: string;
  carrier: CarrierId;
  bandMhz: BandMhz;
  color: string;
  /** Distance of this line from the tower; for the band, the main-strike distance. */
  distanceKm: number;
  innerEdgeKm: number;
  mainStrikeKm: number;
  outerEdgeKm: number;
  /** Downtilt-negative tilt used for the geometry. */
  tiltDeg: number;
  antHeightM: number;
  isDowntilted: boolean;
  /** The drawn outer edge was clipped (beam edge at the horizon or beyond `maxRadiusKm`). */
  clipped: boolean;
}

export type DowntiltFeature = GeoFeature<PolygonGeometry | LineStringGeometry, DowntiltFeatureProperties>;
export type DowntiltFeatureCollection = GeoFeatureCollection<
  PolygonGeometry | LineStringGeometry,
  DowntiltFeatureProperties
>;

export interface DowntiltFeatureOptions {
  /** Clip everything to this radius (default 30 km or the radio horizon, whichever is smaller). */
  maxRadiusKm?: number;
  /** Vertices per full circle (default 96). */
  steps?: number;
  /** Override the feature colour (defaults to the carrier colour). */
  color?: string;
}

/**
 * Map features for a cell's ground-strike band: a filled band between the
 * two -3 dB beam edges across the sector's horizontal beamwidth, plus arcs
 * at the inner edge, the main-beam strike and the outer edge. Assumes flat
 * ground; real terrain moves the strike nearer on rising ground and further
 * on falling ground.
 */
export function buildDowntiltFootprintFeatures(
  site: SiteRecord,
  cell: CellRecord,
  options: DowntiltFeatureOptions = {},
): DowntiltFeatureCollection {
  const antHeightM = resolveAntennaHeightM(cell, site);
  const tiltDeg = resolveTiltDeg(cell.tiltDeg);
  const footprint = computeDowntiltFootprint(antHeightM, tiltDeg, resolveVertBwDeg(cell.vertBwDeg, cell.bandMhz));
  const maxRadiusKm = Math.max(0.01, Math.min(options.maxRadiusKm ?? 30, footprint.horizonKm));
  const stepsPerCircle = Math.max(24, options.steps ?? 96);
  const omni = isOmniCell(cell);
  const azimuthDeg = omni ? 0 : normalizeBearingDeg(cell.azimuthDeg ?? 0);
  const halfSpan = omni ? 180 : Math.min(resolveHorizBwDeg(cell.horizBwDeg, cell.antType) / 2, 90);
  const start = azimuthDeg - halfSpan;
  const sweep = halfSpan * 2;
  const arcSteps = Math.max(4, Math.round((stepsPerCircle * sweep) / 360));

  const outerDrawnKm = Math.min(footprint.outerEdgeKm, maxRadiusKm);
  const clipped = footprint.outerReachesHorizon || footprint.outerEdgeKm > maxRadiusKm;
  const base = {
    siteId: site.id,
    carrier: cell.carrier,
    bandMhz: cell.bandMhz,
    color: options.color ?? cellColor(cell),
    innerEdgeKm: footprint.innerEdgeKm,
    mainStrikeKm: footprint.mainStrikeKm,
    outerEdgeKm: footprint.outerEdgeKm,
    tiltDeg,
    antHeightM,
    isDowntilted: footprint.isDowntilted,
    clipped,
  };
  const features: DowntiltFeature[] = [];

  const arc = (radiusKm: number): number[][] => arcPositions(site.lat, site.lng, radiusKm, start, sweep, arcSteps);
  const line = (kind: DowntiltFeatureKind, radiusKm: number): void => {
    features.push({
      type: 'Feature',
      id: `${site.id}:downtilt:${kind}`,
      geometry: { type: 'LineString', coordinates: arc(radiusKm) },
      properties: { ...base, kind, distanceKm: radiusKm },
    });
  };

  if (footprint.innerEdgeKm < outerDrawnKm) {
    const outer = arc(outerDrawnKm);
    const inner = arc(Math.max(footprint.innerEdgeKm, 0.001));
    let coordinates: number[][][];
    if (omni) {
      // Annulus: counter-clockwise exterior, clockwise hole.
      coordinates = [outer.slice().reverse(), inner];
    } else {
      // Annular sector: out along the outer arc (reversed for a CCW ring), back along the inner arc.
      const ring = [...outer.slice().reverse(), ...inner];
      ring.push(ring[0].slice());
      coordinates = [ring];
    }
    features.push({
      type: 'Feature',
      id: `${site.id}:downtilt:strike-band`,
      geometry: { type: 'Polygon', coordinates },
      properties: { ...base, kind: 'strike-band', distanceKm: footprint.mainStrikeKm },
    });
    line('inner-edge', footprint.innerEdgeKm);
    line('outer-edge', outerDrawnKm);
  }
  if (!footprint.mainReachesHorizon && footprint.mainStrikeKm <= maxRadiusKm) {
    line('main-strike', footprint.mainStrikeKm);
  }
  return { type: 'FeatureCollection', features };
}
