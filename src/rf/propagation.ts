/**
 * RF propagation engine.
 *
 * Link budget for one sector at one receiver location:
 *
 *   RSRP = EIRP_per_RE + G_pattern - (L_empirical + L_terrain_excess) - losses
 *
 *  - EIRP per resource element: the channel EIRP spread over 12 * N_RB
 *    subcarriers, so results land in the −65 … −130 dBm range a phone reports.
 *  - G_pattern: 3GPP TR 38.901 horizontal and vertical attenuation.
 *  - L_empirical: Okumura–Hata / COST-231 Hata below 2.1 GHz, blending into
 *    the 3GPP TR 38.901 / TR 36.873 macro models for 2.3–3.8 GHz.
 *  - L_terrain_excess: multiple knife-edge diffraction (Epstein–Peterson,
 *    ITU-R P.526 J(v)) over the DEM profile with 4/3-Earth curvature, minus
 *    the grazing loss a smooth path already has — the empirical models were
 *    fitted over quasi-smooth terrain, so only the terrain-specific excess is
 *    added and ordinary diffraction is not counted twice.
 *
 * These are planning-grade estimates. Buildings, foliage and indoor
 * penetration are represented only by the environment category.
 */
import type { AntennaTypeCode, BandMhz, CarrierId, CellRecord, RadioTech, SiteRecord } from '../types/tower';
import { bandForFrequency, getBand, numerologyFor } from '../data/carriers';
import {
  EFFECTIVE_EARTH_RADIUS_M,
  angleDiffDeg,
  combinedAttenuationDb,
  haversineKm,
  horizontalAttenuationDb,
  initialBearingDeg,
  isOmniCell,
  normalizeBearingDeg,
  radioHorizonKm,
  resolveAntennaHeightM,
  resolveHorizBwDeg,
  resolveTiltDeg,
  resolveVertBwDeg,
  verticalAttenuationDb,
} from './antenna';

/* -------------------------------------------------------------------------- */
/* Types                                                                      */
/* -------------------------------------------------------------------------- */

export type Environment = 'urban' | 'suburban' | 'rural';
export type QualityTier = 'Excellent' | 'Good' | 'Fair' | 'Weak' | 'No Signal';
export type BeamAlignment = 'Main Beam' | 'Beam Edge' | 'Side/Back Lobe' | 'Omni';
export type VerticalAlignment = 'In Beam' | 'Below Beam' | 'Above Beam';
export type SpeedTier = 'Ultra-fast' | 'Very fast' | 'Fast' | 'Moderate' | 'Basic' | 'Minimal' | 'None';

/** One sample of a terrain profile with the line of sight and first Fresnel zone, all in metres ASL. */
export interface TerrainProfilePoint {
  /** Distance from the transmitter, km. */
  distKm: number;
  /** Ground elevation, metres above sea level. */
  terrainM: number;
  /** Height of the direct ray, including the 4/3-Earth curvature sag. */
  losM: number;
  /** Lower boundary of the first Fresnel zone. */
  fresnelLowerM: number;
  /** Upper boundary of the first Fresnel zone. */
  fresnelUpperM: number;
}

export interface DiffractionEdge {
  distKm: number;
  elevationM: number;
  /** Fresnel–Kirchhoff parameter of the edge against its neighbouring path points. */
  nu: number;
  lossDb: number;
}

export interface FresnelDiffractionResult {
  /** Total knife-edge diffraction loss, dB (0 when the first Fresnel zone is comfortably clear). */
  diffractionLossDb: number;
  /** Smallest clearance of the direct ray as a percentage of the first Fresnel radius; negative when blocked. */
  minFresnelClearancePct: number;
  /** True when no terrain rises above the direct ray. */
  lineOfSightClear: boolean;
  /** Height of the worst terrain point above the direct ray, m (0 when clear). */
  maxObstructionM: number;
  /** Where the clearance is smallest, km from the transmitter. */
  worstPointDistKm: number;
  /** Knife edges used for the loss, in path order. */
  edges: DiffractionEdge[];
  points: TerrainProfilePoint[];
}

/** Minimal shape of a terrain profile; matches `ElevationProfile` from the terrain module. */
export interface TerrainProfileInput {
  distancesKm: ArrayLike<number>;
  elevationsM: ArrayLike<number>;
  terrainAvailable: boolean;
}

export interface DownlinkSpeedEstimate {
  /** Busy-hour share of the cell. */
  low: number;
  /** Typical loaded share of the cell. */
  typical: number;
  /** Lightly loaded cell. */
  high: number;
  /** Whole carrier to a single user. */
  peak: number;
}

export interface SectorSignalEstimate {
  siteId: string;
  /** Index into `site.cells` of the representative record, or -1. */
  cellIndex: number;
  /** Indexes of every record merged into this carrier. */
  memberCellIndexes: number[];
  carrier: CarrierId;
  tech: RadioTech;
  bandMhz: BandMhz;
  freqMhz: number;
  bwMhz: number;
  cellId: string;
  pci: number | null;
  antType: AntennaTypeCode;
  txAntCount: number;
  dlAllocPct: number;

  distanceKm: number;
  /** Bearing from the site to the receiver, degrees clockwise from north. */
  bearingDeg: number;
  azimuthDeg: number | null;
  /** Signed angle from the antenna azimuth to the receiver (0 for omni). */
  offAxisDeg: number;
  /** Elevation of the receiver seen from the antenna (negative = below). */
  elevationAngleDeg: number;
  /** Downtilt-negative main-lobe tilt used. */
  tiltDeg: number;
  beamAlignment: BeamAlignment;
  verticalAlignment: VerticalAlignment;
  horizontalAttenuationDb: number;
  verticalAttenuationDb: number;
  /** Combined pattern attenuation relative to boresight (<= 0). */
  antennaGainOffsetDb: number;

  antHeightM: number;
  /** Antenna height above the average terrain toward the receiver (ITU-R P.1546 style). */
  effectiveTxHeightM: number;
  /** Channel EIRP at boresight. */
  eirpDbm: number;
  /** Reference-signal EIRP per resource element. */
  eirpPerReDbm: number;

  freeSpaceLossDb: number;
  empiricalLossDb: number;
  /** Raw knife-edge diffraction over the terrain profile. */
  diffractionLossDb: number;
  /** Diffraction actually added on top of the empirical model. */
  terrainExcessLossDb: number;
  /** Building penetration for indoor / underground sites. */
  penetrationLossDb: number;
  totalPathLossDb: number;

  /** Estimated reference signal received power, dBm. */
  rsrpDbm: number;
  sinrDb: number;
  /** Summed co-channel interference per resource element, when it was computed. */
  interferenceDbm: number | null;
  /** 0–100 blend of signal strength, signal quality and capacity. */
  qualityScore: number;
  qualityTier: QualityTier;
  speedTier: SpeedTier;
  estDownlinkMbps: DownlinkSpeedEstimate;
  mimoLayers: number;

  lineOfSightClear: boolean;
  minFresnelClearancePct: number;
  maxObstructionM: number;
  terrainAvailable: boolean;
  environment: Environment;
  /** Terrain profile with line of sight and Fresnel zone, when requested. */
  profile?: TerrainProfilePoint[];
}

export type HeatmapMode = 'rsrp' | 'quality';

/** A tower coverage raster, ready to drape over the map as an image. */
export interface HeatmapResult {
  width: number;
  height: number;
  /**
   * RGBA pixels, row 0 at the north edge. Rows are evenly spaced in Web
   * Mercator, so the image maps exactly onto a map image source placed at
   * the four corners of `bounds`.
   */
  rgba: Uint8ClampedArray<ArrayBuffer>;
  /** [west, south, east, north] in degrees. */
  bounds: [number, number, number, number];
  maxRadiusKm: number;
  /** False when elevation tiles could not be loaded and smooth ground was assumed. */
  terrainAvailable: boolean;
  /** Time spent computing, excluding the terrain download. */
  computeMs: number;
  /** Time spent fetching and decoding elevation tiles. */
  terrainFetchMs: number;
  mode: HeatmapMode;
  /** Zoom level of the elevation tiles used, or null without terrain. */
  terrainZoom: number | null;
  /** Radio carriers that passed the filters and were evaluated. */
  carrierCount: number;
  environment: Environment;
  /** True when no cell passed the filters; the image is fully transparent. */
  empty: boolean;
}

/** What one subscriber carrier can expect at a pin. */
export interface CarrierPinSummary {
  /** The subscriber's carrier. */
  carrier: CarrierId;
  /** Best sector available to that subscriber. */
  best: SectorSignalEstimate;
  /** Licensee of the serving cell (differs from `carrier` under MOCN sharing). */
  servingCarrier: CarrierId;
  /** True when service comes from the MOCN partner's network. */
  viaMocn: boolean;
  /** Sectors with a usable signal for this subscriber. */
  usableSectors: number;
  /** Carrier aggregation across the serving site's usable carriers (up to four). */
  aggregate: { carriers: number; typicalMbps: number; highMbps: number; peakMbps: number };
}

export interface PinAnalysisResult {
  lat: number;
  lng: number;
  /** Ground elevation at the pin in metres, or null without terrain. */
  groundElevationM: number | null;
  environment: Environment;
  /** True when at least one candidate path used real terrain. */
  terrainAvailable: boolean;
  terrainZoom: number | null;
  /** Sites inside the search radius. */
  sitesInRange: number;
  /** Sites that received a full terrain analysis. */
  candidateSites: number;
  /** Sectors evaluated with terrain. */
  sectorsEvaluated: number;
  /** Best serving sectors overall, strongest first. Each carries its terrain profile. */
  sectors: SectorSignalEstimate[];
  /** Best sector for each subscriber carrier. */
  bestByCarrier: Partial<Record<CarrierId, CarrierPinSummary>>;
  best: SectorSignalEstimate | null;
  computeMs: number;
  terrainFetchMs: number;
}

/* -------------------------------------------------------------------------- */
/* Constants                                                                  */
/* -------------------------------------------------------------------------- */

const SPEED_OF_LIGHT_M_MHZ = 299.792458;
const LOG10 = Math.log10;

/** Receiver (handset) height above ground. */
export const DEFAULT_RX_HEIGHT_M = 1.5;
/** Hand / body loss and handset antenna inefficiency. */
export const UE_BODY_LOSS_DB = 3;
/** Receiver noise figure. */
export const UE_NOISE_FIGURE_DB = 7;
/**
 * An AAS files the EIRP of its narrow traffic beams. RSRP is measured on the
 * wider broadcast (SSB) beams, which have several dB less gain.
 */
export const AAS_BROADCAST_BEAM_BACKOFF_DB = 6;
/** Extra loss for a receiver outside the building an indoor system serves. */
export const SITE_PENETRATION_LOSS_DB = { O: 0, I: 18, U: 30 } as const;
/** Average fraction of resource elements a neighbouring cell transmits on. */
export const NEIGHBOR_LOAD_FACTOR = 0.5;
/** Grazing loss already embedded in the empirical models; only diffraction beyond it is added. */
export const EMBEDDED_GRAZING_LOSS_DB = 6;
/** Vertical uncertainty allowance for the DEM; terrain must exceed the ray by this much to count. */
export const DEM_TOLERANCE_M = 2;
export const MAX_DIFFRACTION_EDGES = 5;
export const MAX_DIFFRACTION_LOSS_DB = 60;
const MAX_EFFECTIVE_TX_HEIGHT_M = 400;

/** Below these levels a phone cannot hold service. */
const NO_SERVICE_DBM: Readonly<Record<RadioTech, number>> = {
  '5GNR': -128,
  '5GDSS': -128,
  LTE: -128,
  HSPA: -118,
  GSM: -108,
  OTHER: -125,
};

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

/* -------------------------------------------------------------------------- */
/* Path loss models                                                           */
/* -------------------------------------------------------------------------- */

/** Free-space path loss, dB. */
export function freeSpacePathLossDb(distKm: number, freqMhz: number): number {
  const d = Math.max(distKm, 0.001);
  return 32.44778 + 20 * LOG10(d) + 20 * LOG10(freqMhz);
}

/** Okumura–Hata (<= 1.5 GHz) blending into COST-231 Hata (1.5–2 GHz), urban, medium city. */
function hataUrbanDb(freqMhz: number, hb: number, hm: number, distKm: number): number {
  const lf = LOG10(freqMhz);
  const lhb = LOG10(hb);
  const mobile = (1.1 * lf - 0.7) * hm - (1.56 * lf - 0.8);
  const common = -13.82 * lhb - mobile + (44.9 - 6.55 * lhb) * LOG10(distKm);
  const okumura = 69.55 + 26.16 * lf + common;
  const cost231 = 46.3 + 33.9 * lf + common;
  const w = clamp((freqMhz - 1300) / 400, 0, 1);
  return okumura + (cost231 - okumura) * w;
}

function hataDb(freqMhz: number, hb: number, hm: number, distKm: number, env: Environment): number {
  const urban = hataUrbanDb(freqMhz, hb, hm, distKm);
  const lf = LOG10(freqMhz);
  if (env === 'suburban') return urban - 2 * LOG10(freqMhz / 28) ** 2 - 5.4;
  if (env === 'rural') return urban - 4.78 * lf * lf + 18.33 * lf - 40.94;
  return urban;
}

/**
 * 3GPP macro model. One formula family covers all three environments:
 * TR 38.901 RMa (average building height 5 m), ITU-R M.2135 SMa (10 m) and
 * TR 36.873 3D-UMa (20 m), each with a 20 m street width.
 *
 * Without clutter data the receiver is neither known-LOS nor known-NLOS, so
 * the result sits between the two: fully NLOS in urban areas, mostly NLOS in
 * suburbs and mostly LOS in open country. Those weights play the role of
 * Hata's suburban and open-area corrections and keep the two model families
 * within a few dB of each other where they hand over.
 */
function threeGppMacroDb(freqMhz: number, hBs: number, hUt: number, distKm: number, env: Environment): number {
  const h = env === 'urban' ? 20 : env === 'suburban' ? 10 : 5;
  const nlosWeight = env === 'urban' ? 1 : env === 'suburban' ? 0.8 : 0.25;
  const streetWidth = 20;
  const fGhz = freqMhz / 1000;
  const d2d = Math.max(distKm * 1000, 10);
  const d3d = Math.sqrt(d2d * d2d + (hBs - hUt) * (hBs - hUt));
  const ld = LOG10(d3d);

  const h172 = h ** 1.72;
  const los1 = (d: number): number =>
    20 * LOG10((40 * Math.PI * d * fGhz) / 3) +
    Math.min(0.03 * h172, 10) * LOG10(d) -
    Math.min(0.044 * h172, 14.77) +
    0.002 * LOG10(h) * d;
  const breakpoint = Math.max((2 * Math.PI * hBs * hUt * freqMhz) / SPEED_OF_LIGHT_M_MHZ, 10);
  const los = d3d <= breakpoint ? los1(d3d) : los1(breakpoint) + 40 * LOG10(d3d / breakpoint);

  const lhb = LOG10(hBs);
  const nlos =
    161.04 -
    7.1 * LOG10(streetWidth) +
    7.5 * LOG10(h) -
    (24.37 - 3.7 * (h / hBs) ** 2) * lhb +
    (43.42 - 3.1 * lhb) * (ld - 3) +
    20 * LOG10(fGhz) -
    (3.2 * LOG10(11.75 * hUt) ** 2 - 4.97);

  return los + nlosWeight * (Math.max(nlos, los) - los);
}

/**
 * Median path loss from an empirical macro-cell model, dB.
 *
 * Up to 2.1 GHz this is Okumura–Hata / COST-231 Hata with its urban,
 * suburban and open-area forms. From 2.3 GHz it is the 3GPP TR 38.901
 * family (UMa / RMa). Between the two the models are blended on log
 * frequency so there is no step at the hand-over. The result is never below
 * free-space loss.
 *
 * @param distKm     ground distance
 * @param freqMhz    carrier frequency
 * @param txHeightM  base-station antenna height (effective height above terrain)
 * @param rxHeightM  receiver height
 * @param env        clutter environment
 */
export function empiricalPathLossDb(
  distKm: number,
  freqMhz: number,
  txHeightM: number,
  rxHeightM: number,
  env: Environment,
): number {
  const d = Math.max(distKm, 0.02);
  const f = clamp(freqMhz, 150, 6000);
  const hm = clamp(rxHeightM, 1, 10);
  const hb = clamp(txHeightM, 5, MAX_EFFECTIVE_TX_HEIGHT_M);

  let loss: number;
  if (f <= 2100) {
    loss = hataDb(f, hb, hm, d, env);
  } else if (f >= 2300) {
    loss = threeGppMacroDb(f, Math.max(hb, 10), hm, d, env);
  } else {
    const w = (LOG10(f) - LOG10(2100)) / (LOG10(2300) - LOG10(2100));
    loss = hataDb(f, hb, hm, d, env) * (1 - w) + threeGppMacroDb(f, Math.max(hb, 10), hm, d, env) * w;
  }
  const slantKm = Math.sqrt(d * d + ((hb - hm) / 1000) ** 2);
  return Math.max(loss, freeSpacePathLossDb(slantKm, f));
}

/* -------------------------------------------------------------------------- */
/* Fresnel zone and knife-edge diffraction                                    */
/* -------------------------------------------------------------------------- */

/** ITU-R P.526 single knife-edge loss J(v), dB. Zero for v <= -0.78. */
export function knifeEdgeLossDb(nu: number): number {
  if (!(nu > -0.78)) return 0;
  const t = nu - 0.1;
  return 6.9 + 20 * LOG10(Math.sqrt(t * t + 1) + t);
}

/** Earth-curvature bulge under a path, metres: d1 * d2 / (2 k Re), distances in km. */
export function earthBulgeM(d1Km: number, d2Km: number): number {
  return (d1Km * d2Km * 1e6) / (2 * EFFECTIVE_EARTH_RADIUS_M);
}

/** First Fresnel zone radius, metres: 17.32 * sqrt(d1 d2 / (f_GHz D)), distances in km. */
export function fresnelRadiusM(d1Km: number, d2Km: number, freqMhz: number): number {
  const total = d1Km + d2Km;
  if (!(total > 0) || d1Km <= 0 || d2Km <= 0) return 0;
  return 17.32 * Math.sqrt((d1Km * d2Km) / ((freqMhz / 1000) * total));
}

/**
 * Frequency-independent description of a terrain path. The Fresnel
 * parameter of any edge is `g / sqrt(wavelength)`, so one geometry pass
 * serves every band on a site.
 */
export interface PathGeometry {
  /** Knife edges on the stretched-string path; 0 means geometric line of sight. */
  edgeCount: number;
  /** Geometric Fresnel factor of each edge against its neighbouring path points. */
  edgeG: Float64Array;
  /** Profile index of each edge. */
  edgeIndex: Int32Array;
  /** Largest geometric Fresnel factor of any terrain point against the direct ray. */
  directG: number;
  /** Profile index of that point, or -1. */
  directIndex: number;
  /** Greatest height of terrain above the direct ray, m (negative when clear, -Infinity when unsampled). */
  maxObstructionM: number;
}

export function createPathGeometry(): PathGeometry {
  return {
    edgeCount: 0,
    edgeG: new Float64Array(MAX_DIFFRACTION_EDGES),
    edgeIndex: new Int32Array(MAX_DIFFRACTION_EDGES),
    directG: Number.NEGATIVE_INFINITY,
    directIndex: -1,
    maxObstructionM: Number.NEGATIVE_INFINITY,
  };
}

// Scratch buffers, grown on demand. The engine is single-threaded per worker.
let scratchSize = 0;
let sx = new Float64Array(0);
let sy = new Float64Array(0);
let si = new Int32Array(0);
let hull = new Int32Array(0);
let repX = new Float64Array(0);
let repY = new Float64Array(0);
let repH = new Float64Array(0);
let repI = new Int32Array(0);

function ensureScratch(n: number): void {
  if (n <= scratchSize) return;
  scratchSize = Math.max(n, scratchSize * 2, 256);
  sx = new Float64Array(scratchSize);
  sy = new Float64Array(scratchSize);
  si = new Int32Array(scratchSize);
  hull = new Int32Array(scratchSize + 2);
  repX = new Float64Array(scratchSize);
  repY = new Float64Array(scratchSize);
  repH = new Float64Array(scratchSize);
  repI = new Int32Array(scratchSize);
}

/**
 * Analyse the first `count` samples of a terrain profile for a transmitter
 * at the first sample and a receiver at the last.
 *
 * Heights are moved into a flat-Earth frame by subtracting d²/(2 k Re), so a
 * straight line there is a ray over the 4/3 Earth. The knife edges are the
 * interior vertices of the upper convex hull between the two antennas (the
 * stretched string). Hull vertices closer together than a few percent of the
 * path are one rounded obstacle and collapse to its highest point; at most
 * {@link MAX_DIFFRACTION_EDGES} edges are kept. Each edge's Fresnel factor
 * is then taken against its neighbours — the Epstein–Peterson construction.
 */
export function analyzePathGeometry(
  distancesKm: ArrayLike<number>,
  elevationsM: ArrayLike<number>,
  count: number,
  txHeightM: number,
  rxHeightM: number,
  out: PathGeometry = createPathGeometry(),
): PathGeometry {
  out.edgeCount = 0;
  out.directG = Number.NEGATIVE_INFINITY;
  out.directIndex = -1;
  out.maxObstructionM = Number.NEGATIVE_INFINITY;
  const n = Math.min(count, distancesKm.length, elevationsM.length);
  if (n < 3) return out;
  const d0 = distancesKm[0];
  const totalM = (distancesKm[n - 1] - d0) * 1000;
  if (!(totalM > 1)) return out;

  ensureScratch(n);
  const curve = 1 / (2 * EFFECTIVE_EARTH_RADIUS_M);
  const yTx = elevationsM[0] + txHeightM;
  const yRx = elevationsM[n - 1] + rxHeightM - totalM * totalM * curve;
  const slope = (yRx - yTx) / totalM;
  // Ground right beside either antenna is local clutter, which the empirical model already covers.
  const guard = Math.max(30, 0.01 * totalM);

  let m = 0;
  let directG = Number.NEGATIVE_INFINITY;
  let directIndex = -1;
  let maxObstruction = Number.NEGATIVE_INFINITY;
  for (let i = 1; i < n - 1; i++) {
    const x = (distancesKm[i] - d0) * 1000;
    if (x < guard || x > totalM - guard) continue;
    const y = elevationsM[i] - x * x * curve - DEM_TOLERANCE_M;
    sx[m] = x;
    sy[m] = y;
    si[m] = i;
    m++;
    const h = y - (yTx + slope * x);
    const g = h * Math.sqrt((2 * totalM) / (x * (totalM - x)));
    if (g > directG) {
      directG = g;
      directIndex = i;
    }
    if (h > maxObstruction) maxObstruction = h;
  }
  out.directG = directG;
  out.directIndex = directIndex;
  out.maxObstructionM = maxObstruction;
  if (!(maxObstruction > 0)) return out;

  // Upper convex hull (monotone chain). Virtual point -1 is the transmitter, m is the receiver.
  const px = (k: number): number => (k < 0 ? 0 : k >= m ? totalM : sx[k]);
  const py = (k: number): number => (k < 0 ? yTx : k >= m ? yRx : sy[k]);
  let size = 0;
  hull[size++] = -1;
  for (let k = 0; k <= m; k++) {
    const bx = px(k);
    const by = py(k);
    while (size >= 2) {
      const o = hull[size - 2];
      const a = hull[size - 1];
      const ox = px(o);
      const oy = py(o);
      const cross = (px(a) - ox) * (by - oy) - (py(a) - oy) * (bx - ox);
      if (cross >= 0) size--;
      else break;
    }
    hull[size++] = k;
  }

  // Collapse runs of nearby hull vertices into one edge at the highest point above the direct ray.
  const mergeM = Math.max(0.05 * totalM, (2.5 * totalM) / (n - 1), 150);
  let reps = 0;
  let prevX = Number.NEGATIVE_INFINITY;
  for (let s = 1; s < size - 1; s++) {
    const k = hull[s];
    const x = sx[k];
    const y = sy[k];
    const h = y - (yTx + slope * x);
    if (reps > 0 && x - prevX <= mergeM) {
      if (h > repH[reps - 1]) {
        repX[reps - 1] = x;
        repY[reps - 1] = y;
        repH[reps - 1] = h;
        repI[reps - 1] = si[k];
      }
    } else {
      repX[reps] = x;
      repY[reps] = y;
      repH[reps] = h;
      repI[reps] = si[k];
      reps++;
    }
    prevX = x;
  }

  // Keep the most significant edges.
  while (reps > MAX_DIFFRACTION_EDGES) {
    let weakest = 0;
    for (let j = 1; j < reps; j++) if (repH[j] < repH[weakest]) weakest = j;
    for (let j = weakest; j < reps - 1; j++) {
      repX[j] = repX[j + 1];
      repY[j] = repY[j + 1];
      repH[j] = repH[j + 1];
      repI[j] = repI[j + 1];
    }
    reps--;
  }

  // Epstein–Peterson: each edge against the path points on either side of it.
  for (let j = 0; j < reps; j++) {
    const ax = j === 0 ? 0 : repX[j - 1];
    const ay = j === 0 ? yTx : repY[j - 1];
    const bx = j === reps - 1 ? totalM : repX[j + 1];
    const by = j === reps - 1 ? yRx : repY[j + 1];
    const d1 = repX[j] - ax;
    const d2 = bx - repX[j];
    const h = repY[j] - (ay + ((by - ay) * d1) / (d1 + d2));
    out.edgeG[j] = d1 > 0 && d2 > 0 ? h * Math.sqrt((2 * (d1 + d2)) / (d1 * d2)) : 0;
    out.edgeIndex[j] = repI[j];
  }
  out.edgeCount = reps;
  return out;
}

/** Diffraction loss in dB for a path geometry at one frequency. */
export function diffractionLossFromGeometry(geometry: PathGeometry, freqMhz: number): number {
  const invSqrtLambda = Math.sqrt(freqMhz / SPEED_OF_LIGHT_M_MHZ);
  if (geometry.edgeCount === 0) {
    return geometry.directG > Number.NEGATIVE_INFINITY ? knifeEdgeLossDb(geometry.directG * invSqrtLambda) : 0;
  }
  let loss = 0;
  for (let j = 0; j < geometry.edgeCount; j++) loss += knifeEdgeLossDb(geometry.edgeG[j] * invSqrtLambda);
  return Math.min(loss, MAX_DIFFRACTION_LOSS_DB);
}

const sharedGeometry = createPathGeometry();
const FLAT_SAMPLES = 65;
const flatDistances = new Float64Array(FLAT_SAMPLES);
const flatElevations = new Float64Array(FLAT_SAMPLES);

/**
 * Diffraction loss a perfectly smooth path of this length would have, capped
 * at {@link EMBEDDED_GRAZING_LOSS_DB}. This is the part of the knife-edge
 * result the empirical models already include.
 */
export function embeddedGrazingLossDb(distKm: number, txHeightM: number, rxHeightM: number, freqMhz: number): number {
  for (let i = 0; i < FLAT_SAMPLES; i++) flatDistances[i] = (distKm * i) / (FLAT_SAMPLES - 1);
  analyzePathGeometry(flatDistances, flatElevations, FLAT_SAMPLES, txHeightM, rxHeightM, sharedGeometry);
  return Math.min(EMBEDDED_GRAZING_LOSS_DB, diffractionLossFromGeometry(sharedGeometry, freqMhz));
}

/**
 * Terrain diffraction to add on top of an empirical model: the knife-edge
 * loss over real terrain minus the grazing loss a smooth path already has.
 * Slightly negative over a valley, where the path is clearer than average.
 */
export function terrainExcessLossDb(
  diffractionLossDb: number,
  distKm: number,
  txHeightM: number,
  rxHeightM: number,
  freqMhz: number,
): number {
  return diffractionLossDb - embeddedGrazingLossDb(distKm, txHeightM, rxHeightM, freqMhz);
}

/**
 * Line of sight, first Fresnel zone clearance and multiple knife-edge
 * diffraction over a terrain profile.
 *
 * The transmitter stands on the first sample and the receiver on the last.
 * Earth curvature uses the 4/3 effective radius: the bulge under the ray at
 * a point d1 from one end and d2 from the other is d1·d2 / (2 k Re). The
 * first Fresnel radius is r1 = 17.32·sqrt(d1·d2 / (f_GHz·D)). Diffraction is
 * Epstein–Peterson over the stretched-string knife edges with the ITU-R
 * P.526 approximation of J(v).
 *
 * @param profileDistancesKm   distance of each sample from the transmitter
 * @param profileElevationsM   ground elevation at each sample (m ASL)
 * @param txHeightM            transmit antenna height above ground
 * @param rxHeightM            receive antenna height above ground
 * @param freqMhz              carrier frequency
 */
export function computeFresnelAndDiffraction(
  profileDistancesKm: ArrayLike<number>,
  profileElevationsM: ArrayLike<number>,
  txHeightM: number,
  rxHeightM: number,
  freqMhz: number,
): FresnelDiffractionResult {
  const n = Math.min(profileDistancesKm.length, profileElevationsM.length);
  const points: TerrainProfilePoint[] = [];
  if (n < 2) {
    return {
      diffractionLossDb: 0,
      minFresnelClearancePct: 100,
      lineOfSightClear: true,
      maxObstructionM: 0,
      worstPointDistKm: 0,
      edges: [],
      points,
    };
  }

  const geometry = analyzePathGeometry(profileDistancesKm, profileElevationsM, n, txHeightM, rxHeightM, sharedGeometry);
  const lambda = SPEED_OF_LIGHT_M_MHZ / freqMhz;
  const invSqrtLambda = 1 / Math.sqrt(lambda);
  const d0 = profileDistancesKm[0];
  const totalKm = profileDistancesKm[n - 1] - d0;
  const txTop = profileElevationsM[0] + txHeightM;
  const rxTop = profileElevationsM[n - 1] + rxHeightM;

  for (let i = 0; i < n; i++) {
    const d1 = profileDistancesKm[i] - d0;
    const d2 = totalKm - d1;
    const chord = totalKm > 0 ? txTop + ((rxTop - txTop) * d1) / totalKm : txTop;
    const losM = chord - (d1 > 0 && d2 > 0 ? earthBulgeM(d1, d2) : 0);
    const r1 = fresnelRadiusM(d1, d2, freqMhz);
    points.push({
      distKm: d1,
      terrainM: profileElevationsM[i],
      losM,
      fresnelLowerM: losM - r1,
      fresnelUpperM: losM + r1,
    });
  }

  const edges: DiffractionEdge[] = [];
  for (let j = 0; j < geometry.edgeCount; j++) {
    const idx = geometry.edgeIndex[j];
    const nu = geometry.edgeG[j] * invSqrtLambda;
    edges.push({
      distKm: profileDistancesKm[idx] - d0,
      elevationM: profileElevationsM[idx],
      nu,
      lossDb: knifeEdgeLossDb(nu),
    });
  }

  // clearance / r1 = -v / sqrt(2), so the worst clearance is at the largest v.
  const hasSamples = geometry.directG > Number.NEGATIVE_INFINITY;
  const worstNu = hasSamples ? geometry.directG * invSqrtLambda : Number.NEGATIVE_INFINITY;
  const clearancePct = hasSamples ? clamp((-worstNu / Math.SQRT2) * 100, -999, 999) : 100;
  const obstruction = hasSamples ? Math.max(0, geometry.maxObstructionM) : 0;

  return {
    diffractionLossDb: diffractionLossFromGeometry(geometry, freqMhz),
    minFresnelClearancePct: Math.round(clearancePct * 10) / 10,
    lineOfSightClear: !(obstruction > 0),
    maxObstructionM: obstruction,
    worstPointDistKm: geometry.directIndex >= 0 ? profileDistancesKm[geometry.directIndex] - d0 : 0,
    edges,
    points,
  };
}

/**
 * Effective transmit height for the empirical model, after ITU-R P.1546:
 * the antenna's height above the average terrain toward the receiver
 * (0.2 d … d, or 3–15 km on long paths), phased in between 3 and 15 km.
 * Only a height advantage is applied — a site that looks up at rising
 * ground is handled by diffraction, not by shortening the antenna.
 */
export function effectiveTxHeightM(
  distancesKm: ArrayLike<number>,
  elevationsM: ArrayLike<number>,
  antHeightM: number,
  count = Math.min(distancesKm.length, elevationsM.length),
): number {
  const n = Math.min(count, distancesKm.length, elevationsM.length);
  if (n < 3) return antHeightM;
  const d0 = distancesKm[0];
  const totalKm = distancesKm[n - 1] - d0;
  if (!(totalKm > 3)) return antHeightM;
  const from = totalKm >= 15 ? 3 : 0.2 * totalKm;
  const to = totalKm >= 15 ? 15 : totalKm;
  let sum = 0;
  let samples = 0;
  for (let i = 0; i < n; i++) {
    const d = distancesKm[i] - d0;
    if (d >= from && d <= to) {
      sum += elevationsM[i];
      samples++;
    }
  }
  if (samples === 0) return antHeightM;
  const aboveAverage = elevationsM[0] + antHeightM - sum / samples;
  const blended = totalKm >= 15 ? aboveAverage : antHeightM + ((aboveAverage - antHeightM) * (totalKm - 3)) / 12;
  return clamp(blended, antHeightM, Math.max(antHeightM, MAX_EFFECTIVE_TX_HEIGHT_M));
}

/* -------------------------------------------------------------------------- */
/* Per-cell radio parameters                                                  */
/* -------------------------------------------------------------------------- */

/**
 * Boresight channel EIRP used for the link budget.
 *
 * Some AAS filings list the gain of one array element (about 7 dBi) with a
 * 32- or 64-element panel; the array gain 10·log10(N) is restored so those
 * cells are comparable with filings that list the full beam gain.
 */
export function effectiveEirpDbm(cell: CellRecord): number {
  let eirp = Number.isFinite(cell.eirpDbm) ? cell.eirpDbm : cell.txPowerDbm + cell.antGainDbi - cell.lineLossDb;
  if (!Number.isFinite(eirp)) eirp = 58;
  if (cell.antType === 'AAS' && cell.antGainDbi < 12 && cell.txAntCount >= 8) {
    eirp += 10 * LOG10(cell.txAntCount);
  }
  return clamp(eirp, 0, 85);
}

/** Everything about a cell the link budget needs, resolved once. */
export interface CellRfParams {
  tech: RadioTech;
  bandMhz: BandMhz;
  freqMhz: number;
  bwMhz: number;
  antType: AntennaTypeCode;
  omni: boolean;
  azimuthDeg: number;
  /** Beamwidth as filed; the pattern functions resolve placeholders. */
  horizBwDeg: number;
  vertBwDeg: number;
  /** Downtilt-negative. */
  tiltDeg: number;
  antHeightM: number;
  eirpDbm: number;
  /** 10·log10(12·N_RB) for OFDM; pilot fraction for HSPA; 0 for GSM. */
  referenceOffsetDb: number;
  /** Reference-signal EIRP per resource element, before the AAS broadcast back-off. */
  eirpPerReDbm: number;
  /** Gain difference between traffic and broadcast beams (AAS only). */
  broadcastBackoffDb: number;
  scsKhz: number;
  resourceBlocks: number;
  occupiedBwMhz: number;
  ofdm: boolean;
  /** Downlink share of airtime, 0–1. */
  dlFraction: number;
  /** Spatial layers a handset can receive from this cell. */
  maxLayers: number;
  /** Thermal noise plus receiver noise figure in the reference-signal bandwidth. */
  noiseDbm: number;
  /** Signal level below which there is no service. */
  noServiceDbm: number;
  penetrationLossDb: number;
}

function noiseFloorDbm(tech: RadioTech, scsKhz: number): number {
  // Referenced to the quantity reported as signal level: RSRP, RSCP or RxLev.
  if (tech === 'HSPA') return -174 + 10 * LOG10(3.84e6) + UE_NOISE_FIGURE_DB - 10;
  if (tech === 'GSM') return -174 + 10 * LOG10(200e3) + UE_NOISE_FIGURE_DB;
  return -174 + 10 * LOG10(scsKhz * 1000) + UE_NOISE_FIGURE_DB;
}

export function cellRfParams(cell: CellRecord, site?: Pick<SiteRecord, 'structHeightM' | 'siteType'> | null): CellRfParams {
  const bandMhz = cell.bandMhz ?? bandForFrequency(cell.txFreqMhz);
  const freqMhz = Number.isFinite(cell.txFreqMhz) && cell.txFreqMhz > 100 ? cell.txFreqMhz : getBand(bandMhz).nominalFreqMhz;
  const dlAlloc = Number.isFinite(cell.dlAllocPct) && cell.dlAllocPct > 0 ? Math.min(cell.dlAllocPct, 100) : 100;
  const num = numerologyFor(cell.tech, bandMhz, cell.bwMhz, dlAlloc);
  const eirpDbm = effectiveEirpDbm(cell);
  const referenceOffsetDb = num.ofdm ? 10 * LOG10(12 * num.resourceBlocks) : cell.tech === 'HSPA' ? 10 : 0;
  const omni = isOmniCell(cell);
  const handsetRx = freqMhz < 1000 ? 2 : 4;
  const techLayers = cell.tech === 'HSPA' || cell.tech === 'GSM' ? 1 : 4;
  const siteType = site?.siteType ?? 'O';
  return {
    tech: cell.tech,
    bandMhz,
    freqMhz,
    bwMhz: cell.bwMhz,
    antType: cell.antType,
    omni,
    azimuthDeg: omni ? 0 : normalizeBearingDeg(cell.azimuthDeg ?? 0),
    horizBwDeg: cell.horizBwDeg,
    vertBwDeg: resolveVertBwDeg(cell.vertBwDeg, bandMhz),
    tiltDeg: resolveTiltDeg(cell.tiltDeg),
    antHeightM: resolveAntennaHeightM(cell, site),
    eirpDbm,
    referenceOffsetDb,
    eirpPerReDbm: eirpDbm - referenceOffsetDb,
    broadcastBackoffDb: cell.antType === 'AAS' ? AAS_BROADCAST_BEAM_BACKOFF_DB : 0,
    scsKhz: num.scsKhz,
    resourceBlocks: num.resourceBlocks,
    occupiedBwMhz: num.occupiedBwMhz,
    ofdm: num.ofdm,
    dlFraction: dlAlloc / 100,
    maxLayers: Math.max(1, Math.min(Math.max(1, cell.txAntCount || 1), handsetRx, techLayers)),
    noiseDbm: noiseFloorDbm(cell.tech, num.scsKhz),
    noServiceDbm: NO_SERVICE_DBM[cell.tech] ?? -125,
    penetrationLossDb: SITE_PENETRATION_LOSS_DB[siteType] ?? 0,
  };
}

/* -------------------------------------------------------------------------- */
/* Logical carriers                                                           */
/* -------------------------------------------------------------------------- */

export interface LogicalCarrier {
  /** The carrier as one record: summed bandwidth, centre frequency and EIRP. */
  cell: CellRecord;
  /** Indexes into the source array of every record merged into it. */
  memberIndexes: number[];
  /** Index of the representative (strongest) record. */
  cellIndex: number;
}

function dbSum(valuesDbm: number[]): number {
  let linear = 0;
  for (const v of valuesDbm) linear += 10 ** (v / 10);
  return 10 * LOG10(linear);
}

/**
 * Merge licence-block records into the radio carriers they describe.
 *
 * ISED lists one record per licensed spectrum block, so a 60 MHz n78 carrier
 * appears as six adjacent 10 MHz records sharing a cell ID, each carrying
 * the power in its own block. Treating those as six narrow cells understates
 * throughput sixfold. Records of the same carrier, technology, cell ID,
 * azimuth and antenna height whose channels touch or overlap are merged:
 * bandwidths and powers add, so power spectral density is unchanged. Where
 * the records overlap heavily (each already states the full carrier width)
 * the carrier takes the declared width and the single stated power instead.
 */
export function buildLogicalCarriers(cells: readonly CellRecord[]): LogicalCarrier[] {
  const groups = new Map<string, number[]>();
  const out: LogicalCarrier[] = [];
  cells.forEach((cell, index) => {
    const mergeable =
      !!cell.cellId && Number.isFinite(cell.txFreqMhz) && cell.txFreqMhz > 0 && Number.isFinite(cell.bwMhz) && cell.bwMhz > 0;
    if (!mergeable) {
      out.push({ cell, memberIndexes: [index], cellIndex: index });
      return;
    }
    const az = isOmniCell(cell) ? 'omni' : String(Math.round(cell.azimuthDeg ?? 0));
    const key = `${cell.carrier}|${cell.tech}|${cell.cellId}|${az}|${Math.round(cell.antHeightM)}|${cell.antType}`;
    const list = groups.get(key);
    if (list) list.push(index);
    else groups.set(key, [index]);
  });

  for (const indexes of groups.values()) {
    if (indexes.length === 1) {
      out.push({ cell: cells[indexes[0]], memberIndexes: indexes, cellIndex: indexes[0] });
      continue;
    }
    indexes.sort((a, b) => cells[a].txFreqMhz - cells[b].txFreqMhz);
    let run: number[] = [];
    let runHigh = Number.NEGATIVE_INFINITY;
    const flush = (): void => {
      if (run.length === 0) return;
      if (run.length === 1) {
        out.push({ cell: cells[run[0]], memberIndexes: run, cellIndex: run[0] });
      } else {
        out.push(mergeRun(cells, run));
      }
      run = [];
    };
    for (const idx of indexes) {
      const c = cells[idx];
      const low = c.txFreqMhz - c.bwMhz / 2;
      const high = c.txFreqMhz + c.bwMhz / 2;
      if (run.length && low > runHigh + 0.6) flush();
      run.push(idx);
      runHigh = run.length === 1 ? high : Math.max(runHigh, high);
    }
    flush();
  }
  return out;
}

function mergeRun(cells: readonly CellRecord[], run: number[]): LogicalCarrier {
  const members = run.map((i) => cells[i]);
  const lows = members.map((c) => c.txFreqMhz - c.bwMhz / 2);
  const highs = members.map((c) => c.txFreqMhz + c.bwMhz / 2);
  const unionBw = Math.max(...highs) - Math.min(...lows);
  const sumBw = members.reduce((s, c) => s + c.bwMhz, 0);
  const maxBw = Math.max(...members.map((c) => c.bwMhz));
  const freqs = members.map((c) => c.txFreqMhz);
  const fMin = Math.min(...freqs);
  const fMax = Math.max(...freqs);
  let strongest = 0;
  members.forEach((c, i) => {
    if (c.eirpDbm > members[strongest].eirpDbm) strongest = i;
  });
  const rep = members[strongest];
  const limit = rep.tech === '5GNR' ? 100 : rep.tech === 'LTE' || rep.tech === '5GDSS' ? 20 : unionBw;

  let bwMhz: number;
  let eirpDbm: number;
  let txPowerDbm: number;
  let centre: number;
  if (sumBw > 1.25 * unionBw) {
    // Each record already declares the whole carrier.
    let spacing = Number.POSITIVE_INFINITY;
    for (let i = 1; i < freqs.length; i++) {
      const gap = freqs[i] - freqs[i - 1];
      if (gap > 0.01 && gap < spacing) spacing = gap;
    }
    const blockSpan = fMax - fMin + (Number.isFinite(spacing) ? spacing : 0);
    bwMhz = Math.min(Math.max(maxBw, blockSpan), unionBw);
    eirpDbm = rep.eirpDbm;
    txPowerDbm = rep.txPowerDbm;
    centre = (fMin + fMax) / 2;
  } else {
    bwMhz = unionBw;
    eirpDbm = dbSum(members.map((c) => c.eirpDbm));
    txPowerDbm = dbSum(members.map((c) => c.txPowerDbm));
    centre = (Math.min(...lows) + Math.max(...highs)) / 2;
  }
  if (bwMhz > limit) {
    // Keep spectral density when a carrier is capped at the technology's maximum width.
    const trim = 10 * LOG10(bwMhz / limit);
    eirpDbm -= trim;
    txPowerDbm -= trim;
    bwMhz = limit;
  }
  const nearestCentre = members.reduce((a, b) => (Math.abs(b.txFreqMhz - centre) < Math.abs(a.txFreqMhz - centre) ? b : a));
  const cell: CellRecord = {
    ...rep,
    txFreqMhz: Math.round(centre * 1000) / 1000,
    bandMhz: nearestCentre.bandMhz,
    bwMhz: Math.round(bwMhz * 100) / 100,
    eirpDbm: round1(eirpDbm),
    txPowerDbm: round1(txPowerDbm),
    lastChanged: members.reduce((a, c) => (c.lastChanged > a ? c.lastChanged : a), ''),
  };
  return { cell, memberIndexes: run.slice(), cellIndex: run[strongest] };
}

/* -------------------------------------------------------------------------- */
/* Environment                                                                */
/* -------------------------------------------------------------------------- */

/**
 * Clutter category for the empirical model. With a count of sites within
 * 3 km the category follows site density; otherwise it is inferred from the
 * structure: rooftops and poles are urban, tall towers rural.
 */
export function inferEnvironment(
  site: Pick<SiteRecord, 'structType' | 'maxHeightM' | 'siteType'> | null,
  sitesWithin3Km?: number | null,
): Environment {
  if (typeof sitesWithin3Km === 'number' && Number.isFinite(sitesWithin3Km)) {
    if (sitesWithin3Km >= 12) return 'urban';
    if (sitesWithin3Km >= 4) return 'suburban';
    return 'rural';
  }
  if (!site) return 'suburban';
  if (site.structType === 'R' || site.structType === 'P' || site.structType === 'F' || site.siteType !== 'O') return 'urban';
  if (site.maxHeightM >= 55) return 'rural';
  return 'suburban';
}

/** Interference-limited ceiling on SINR when neighbouring cells are not modelled explicitly. */
export const SIR_CEILING_DB: Readonly<Record<Environment, number>> = { urban: 18, suburban: 21, rural: 24 };

/* -------------------------------------------------------------------------- */
/* Signal quality and throughput                                              */
/* -------------------------------------------------------------------------- */

interface TechLinkModel {
  /** Fraction of Shannon capacity achieved. */
  alpha: number;
  /** Highest spectral efficiency per layer, bit/s/Hz. */
  maxSe: number;
  /** Share of resource elements left for user data. */
  dataFraction: number;
}

const TECH_LINK: Readonly<Record<RadioTech, TechLinkModel>> = {
  '5GNR': { alpha: 0.68, maxSe: 7.4, dataFraction: 0.86 },
  '5GDSS': { alpha: 0.62, maxSe: 7.4, dataFraction: 0.78 },
  LTE: { alpha: 0.6, maxSe: 7.0, dataFraction: 0.75 },
  HSPA: { alpha: 0.5, maxSe: 4.0, dataFraction: 1 },
  GSM: { alpha: 0.3, maxSe: 1.2, dataFraction: 1 },
  OTHER: { alpha: 0.5, maxSe: 4.0, dataFraction: 0.75 },
};

/** Share of a cell's capacity one user sees at busy hour, typically, and on a quiet cell. */
const USER_SHARE = { low: 0.1, typical: 0.25, high: 0.5 } as const;

export interface ThroughputEstimate extends DownlinkSpeedEstimate {
  layers: number;
  /** Total spectral efficiency across layers, bit/s/Hz. */
  spectralEfficiency: number;
}

/**
 * Downlink throughput for a cell at a given SINR.
 *
 * A truncated Shannon bound per spatial layer, with transmit power split
 * between layers and a penalty per extra layer for channel correlation
 * (smaller for an AAS, whose beams separate layers better). The rank is the
 * one that maximises throughput, which reproduces rank adaptation: one layer
 * at the cell edge, up to four in strong signal.
 */
export function estimateThroughput(params: CellRfParams, sinrDb: number): ThroughputEstimate {
  const model = TECH_LINK[params.tech] ?? TECH_LINK.OTHER;
  const sinr = 10 ** (sinrDb / 10);
  const layerPenalty = params.antType === 'AAS' ? 0.7 : 0.5;
  let bestSe = 0;
  let bestLayers = 1;
  let correlation = 1;
  for (let layers = 1; layers <= params.maxLayers; layers++) {
    const perLayer = (sinr / layers) * correlation;
    const se = layers * Math.min(model.maxSe, model.alpha * Math.log2(1 + perLayer));
    if (se > bestSe) {
      bestSe = se;
      bestLayers = layers;
    }
    correlation *= layerPenalty;
  }
  const peak = params.occupiedBwMhz * bestSe * params.dlFraction * model.dataFraction;
  return {
    peak,
    low: peak * USER_SHARE.low,
    typical: peak * USER_SHARE.typical,
    high: peak * USER_SHARE.high,
    layers: bestLayers,
    spectralEfficiency: bestSe,
  };
}

export interface SinrOptions {
  /** Summed co-channel interference per resource element, dBm, before the load factor. */
  interferenceDbm?: number | null;
  /** Cap on signal-to-interference for interference that is not modelled explicitly. */
  sirCeilingDb?: number;
}

/**
 * SINR for the data channel given the reference-signal level.
 * Noise is thermal plus a 7 dB receiver noise figure. Interference is the
 * explicit co-channel sum scaled by the neighbour load, bounded by an
 * environment ceiling for whatever was not modelled. An AAS serves data on
 * beams with more gain than its broadcast beam and steers nulls toward
 * other users, so it gains on both terms.
 */
export function estimateSinrDb(params: CellRfParams, rsrpDbm: number, options: SinrOptions = {}): number {
  const aas = params.antType === 'AAS';
  const snrDb = rsrpDbm - params.noiseDbm + (aas ? params.broadcastBackoffDb : 0);
  let sirDb = options.sirCeilingDb ?? 30;
  const interference = options.interferenceDbm;
  if (interference !== null && interference !== undefined && Number.isFinite(interference)) {
    sirDb = Math.min(sirDb, rsrpDbm - (interference + 10 * LOG10(NEIGHBOR_LOAD_FACTOR)));
  }
  if (aas) sirDb += 3;
  const sinr = -10 * LOG10(10 ** (-snrDb / 10) + 10 ** (-sirDb / 10));
  return clamp(sinr, -10, 30);
}

export function qualityTierForScore(score: number, hasService = true): QualityTier {
  if (!hasService || score <= 0) return 'No Signal';
  if (score >= 75) return 'Excellent';
  if (score >= 55) return 'Good';
  if (score >= 35) return 'Fair';
  return 'Weak';
}

export function speedTierForMbps(typicalMbps: number): SpeedTier {
  if (!(typicalMbps > 0)) return 'None';
  if (typicalMbps >= 250) return 'Ultra-fast';
  if (typicalMbps >= 100) return 'Very fast';
  if (typicalMbps >= 40) return 'Fast';
  if (typicalMbps >= 12) return 'Moderate';
  if (typicalMbps >= 3) return 'Basic';
  return 'Minimal';
}

const CAPACITY_SCORE_FLOOR_MBPS = 0.5;
const CAPACITY_SCORE_SPAN = LOG10(600 / CAPACITY_SCORE_FLOOR_MBPS);

/**
 * Coverage quality score, 0–100: 40 % signal strength (−125 dBm → 0,
 * −75 dBm → 100), 20 % SINR (−5 dB → 0, 25 dB → 100) and 40 % capacity
 * (typical speed on a log scale, 0.5 Mbps → 0, 600 Mbps → 100).
 */
export function qualityScore(rsrpDbm: number, sinrDb: number, typicalMbps: number): number {
  const strength = clamp((rsrpDbm + 125) / 50, 0, 1);
  const sinr = clamp((sinrDb + 5) / 30, 0, 1);
  const capacity = clamp(LOG10(Math.max(typicalMbps, 0.01) / CAPACITY_SCORE_FLOOR_MBPS) / CAPACITY_SCORE_SPAN, 0, 1);
  return 100 * (0.4 * strength + 0.2 * sinr + 0.4 * capacity);
}

export interface LinkQuality {
  sinrDb: number;
  qualityScore: number;
  qualityTier: QualityTier;
  speedTier: SpeedTier;
  estDownlinkMbps: DownlinkSpeedEstimate;
  mimoLayers: number;
  hasService: boolean;
}

/** Quality, speed and tier for a cell received at `rsrpDbm`. */
export function evaluateLinkQuality(params: CellRfParams, rsrpDbm: number, options: SinrOptions = {}): LinkQuality {
  const hasService = rsrpDbm >= params.noServiceDbm;
  const sinrDb = estimateSinrDb(params, rsrpDbm, options);
  if (!hasService) {
    return {
      sinrDb: round1(sinrDb),
      qualityScore: 0,
      qualityTier: 'No Signal',
      speedTier: 'None',
      estDownlinkMbps: { low: 0, typical: 0, high: 0, peak: 0 },
      mimoLayers: 0,
      hasService: false,
    };
  }
  const tp = estimateThroughput(params, sinrDb);
  const score = Math.max(1, Math.round(qualityScore(rsrpDbm, sinrDb, tp.typical)));
  return {
    sinrDb: round1(sinrDb),
    qualityScore: score,
    qualityTier: qualityTierForScore(score, true),
    speedTier: speedTierForMbps(tp.typical),
    estDownlinkMbps: {
      low: roundMbps(tp.low),
      typical: roundMbps(tp.typical),
      high: roundMbps(tp.high),
      peak: roundMbps(tp.peak),
    },
    mimoLayers: tp.layers,
    hasService: true,
  };
}

function roundMbps(v: number): number {
  if (v >= 100) return Math.round(v / 5) * 5;
  if (v >= 10) return Math.round(v);
  return Math.round(v * 10) / 10;
}

/* -------------------------------------------------------------------------- */
/* Sector estimate                                                            */
/* -------------------------------------------------------------------------- */

export interface EstimateOptions {
  /** Receiver height above ground (default 1.5 m). */
  rxHeightM?: number;
  /** Clutter environment; inferred from the site when omitted. */
  environment?: Environment;
  /** Index of `cell` in `site.cells`, when `cell` is a merged carrier and cannot be found by identity. */
  cellIndex?: number;
  /** Indexes of every record merged into `cell`. */
  memberCellIndexes?: number[];
  /** Summed co-channel interference per resource element at the receiver, dBm. */
  interferenceDbm?: number | null;
  /** Override the SINR ceiling used for unmodelled interference. */
  sirCeilingDb?: number;
  /** Attach the terrain profile with line of sight and Fresnel zone. */
  includeProfile?: boolean;
  /** Precomputed parameters for `cell`. */
  params?: CellRfParams;
}

function beamAlignment(omni: boolean, horizontalDb: number): BeamAlignment {
  if (omni) return 'Omni';
  if (horizontalDb >= -3) return 'Main Beam';
  if (horizontalDb >= -12) return 'Beam Edge';
  return 'Side/Back Lobe';
}

/** Elevation of a receiver seen from the antenna, degrees, over a 4/3 Earth. */
export function elevationAngleDeg(
  distKm: number,
  txGroundM: number,
  txHeightM: number,
  rxGroundM: number,
  rxHeightM: number,
): number {
  const d = Math.max(distKm * 1000, 1);
  const drop = (d * d) / (2 * EFFECTIVE_EARTH_RADIUS_M);
  return (Math.atan2(rxGroundM + rxHeightM - (txGroundM + txHeightM) - drop, d) * 180) / Math.PI;
}

/**
 * Fast flat-Earth RSRP for ranking candidate sectors before terrain is
 * fetched. Uses the same antenna pattern and empirical model as the full
 * estimate, with a simple penalty beyond the radio horizon.
 */
export function quickRsrpDbm(
  params: CellRfParams,
  distanceKm: number,
  bearingDeg: number,
  environment: Environment,
  rxHeightM = DEFAULT_RX_HEIGHT_M,
): number {
  const d = Math.max(distanceKm, 0.01);
  const offAxis = params.omni ? 0 : angleDiffDeg(bearingDeg, params.azimuthDeg);
  const aH = horizontalAttenuationDb(offAxis, params.horizBwDeg, params.omni, params.antType);
  const aV = verticalAttenuationDb(elevationAngleDeg(d, 0, params.antHeightM, 0, rxHeightM), params.tiltDeg, params.vertBwDeg);
  const loss = empiricalPathLossDb(d, params.freqMhz, params.antHeightM, rxHeightM, environment);
  const beyondHorizonKm = d - (radioHorizonKm(params.antHeightM) + radioHorizonKm(rxHeightM));
  const horizonLoss = beyondHorizonKm > 0 ? Math.min(40, 1.2 * beyondHorizonKm) : 0;
  return (
    params.eirpPerReDbm -
    params.broadcastBackoffDb +
    combinedAttenuationDb(aH, aV) -
    loss -
    horizonLoss -
    params.penetrationLossDb -
    UE_BODY_LOSS_DB
  );
}

/**
 * Full estimate for one sector at one receiver location.
 *
 * @param site            the site the cell belongs to
 * @param cell            a cell record, or a merged carrier from {@link buildLogicalCarriers}
 * @param targetLat       receiver latitude
 * @param targetLng       receiver longitude
 * @param terrainProfile  elevations from the site (first sample) to the receiver (last sample);
 *                        null or `terrainAvailable: false` falls back to smooth ground
 */
export function estimateSectorSignal(
  site: SiteRecord,
  cell: CellRecord,
  targetLat: number,
  targetLng: number,
  terrainProfile: TerrainProfileInput | null | undefined,
  options: EstimateOptions = {},
): SectorSignalEstimate {
  const params = options.params ?? cellRfParams(cell, site);
  const rxHeightM = options.rxHeightM ?? DEFAULT_RX_HEIGHT_M;
  const environment = options.environment ?? inferEnvironment(site);

  const rawDistanceKm = haversineKm(site.lat, site.lng, targetLat, targetLng);
  const distanceKm = Math.max(rawDistanceKm, 0.01);
  const bearingDeg = rawDistanceKm > 0 ? initialBearingDeg(site.lat, site.lng, targetLat, targetLng) : 0;
  const offAxisDeg = params.omni ? 0 : angleDiffDeg(bearingDeg, params.azimuthDeg);

  const hasTerrain =
    !!terrainProfile &&
    terrainProfile.terrainAvailable &&
    Math.min(terrainProfile.distancesKm.length, terrainProfile.elevationsM.length) >= 3;
  let distances: ArrayLike<number>;
  let elevations: ArrayLike<number>;
  if (hasTerrain && terrainProfile) {
    distances = terrainProfile.distancesKm;
    elevations = terrainProfile.elevationsM;
  } else {
    const flatD = new Float64Array(FLAT_SAMPLES);
    for (let i = 0; i < FLAT_SAMPLES; i++) flatD[i] = (distanceKm * i) / (FLAT_SAMPLES - 1);
    distances = flatD;
    elevations = new Float64Array(FLAT_SAMPLES);
  }
  const n = Math.min(distances.length, elevations.length);
  const txGroundM = elevations[0];
  const rxGroundM = elevations[n - 1];

  // Antenna pattern.
  const elevationDeg = elevationAngleDeg(distanceKm, txGroundM, params.antHeightM, rxGroundM, rxHeightM);
  const horizontalDb = horizontalAttenuationDb(offAxisDeg, params.horizBwDeg, params.omni, params.antType);
  const verticalDb = verticalAttenuationDb(elevationDeg, params.tiltDeg, params.vertBwDeg);
  const gainOffsetDb = combinedAttenuationDb(horizontalDb, verticalDb);
  const beamOffset = elevationDeg - params.tiltDeg;
  const verticalAlignment: VerticalAlignment =
    Math.abs(beamOffset) <= params.vertBwDeg / 2 ? 'In Beam' : beamOffset < 0 ? 'Below Beam' : 'Above Beam';

  // Path loss.
  const fresnel = computeFresnelAndDiffraction(distances, elevations, params.antHeightM, rxHeightM, params.freqMhz);
  const excessDb = terrainExcessLossDb(fresnel.diffractionLossDb, distanceKm, params.antHeightM, rxHeightM, params.freqMhz);
  const effectiveHeightM = hasTerrain ? effectiveTxHeightM(distances, elevations, params.antHeightM, n) : params.antHeightM;
  const empiricalDb = empiricalPathLossDb(distanceKm, params.freqMhz, effectiveHeightM, rxHeightM, environment);
  const slantKm = Math.sqrt(distanceKm ** 2 + ((txGroundM + params.antHeightM - rxGroundM - rxHeightM) / 1000) ** 2);
  const freeSpaceDb = freeSpacePathLossDb(slantKm, params.freqMhz);
  const totalPathLossDb = Math.max(freeSpaceDb, empiricalDb + excessDb) + params.penetrationLossDb;

  const rsrpDbm = Math.min(
    -40,
    params.eirpPerReDbm - params.broadcastBackoffDb + gainOffsetDb - totalPathLossDb - UE_BODY_LOSS_DB,
  );

  const sirCeilingDb =
    options.sirCeilingDb ??
    (options.interferenceDbm !== null && options.interferenceDbm !== undefined
      ? 30
      : Math.max(0, SIR_CEILING_DB[environment] + 0.5 * horizontalDb));
  const quality = evaluateLinkQuality(params, rsrpDbm, { interferenceDbm: options.interferenceDbm, sirCeilingDb });

  const cellIndex = options.cellIndex ?? site.cells.indexOf(cell);
  const estimate: SectorSignalEstimate = {
    siteId: site.id,
    cellIndex,
    memberCellIndexes: options.memberCellIndexes ?? (cellIndex >= 0 ? [cellIndex] : []),
    carrier: cell.carrier,
    tech: cell.tech,
    bandMhz: params.bandMhz,
    freqMhz: params.freqMhz,
    bwMhz: cell.bwMhz,
    cellId: cell.cellId,
    pci: cell.pci,
    antType: cell.antType,
    txAntCount: cell.txAntCount,
    dlAllocPct: Math.round(params.dlFraction * 100),

    distanceKm: Math.round(rawDistanceKm * 1000) / 1000,
    bearingDeg: round1(bearingDeg),
    azimuthDeg: params.omni ? null : params.azimuthDeg,
    offAxisDeg: round1(offAxisDeg),
    elevationAngleDeg: Math.round(elevationDeg * 100) / 100,
    tiltDeg: params.tiltDeg,
    beamAlignment: beamAlignment(params.omni, horizontalDb),
    verticalAlignment,
    horizontalAttenuationDb: round1(horizontalDb),
    verticalAttenuationDb: round1(verticalDb),
    antennaGainOffsetDb: round1(gainOffsetDb),

    antHeightM: params.antHeightM,
    effectiveTxHeightM: round1(effectiveHeightM),
    eirpDbm: round1(params.eirpDbm),
    eirpPerReDbm: round1(params.eirpPerReDbm),

    freeSpaceLossDb: round1(freeSpaceDb),
    empiricalLossDb: round1(empiricalDb),
    diffractionLossDb: round1(fresnel.diffractionLossDb),
    terrainExcessLossDb: round1(excessDb),
    penetrationLossDb: params.penetrationLossDb,
    totalPathLossDb: round1(totalPathLossDb),

    rsrpDbm: round1(rsrpDbm),
    sinrDb: quality.sinrDb,
    interferenceDbm:
      options.interferenceDbm !== null && options.interferenceDbm !== undefined ? round1(options.interferenceDbm) : null,
    qualityScore: quality.qualityScore,
    qualityTier: quality.qualityTier,
    speedTier: quality.speedTier,
    estDownlinkMbps: quality.estDownlinkMbps,
    mimoLayers: quality.mimoLayers,

    lineOfSightClear: fresnel.lineOfSightClear,
    minFresnelClearancePct: fresnel.minFresnelClearancePct,
    maxObstructionM: round1(fresnel.maxObstructionM),
    terrainAvailable: hasTerrain,
    environment,
  };
  if (options.includeProfile) estimate.profile = fresnel.points;
  return estimate;
}

/**
 * Re-evaluate an estimate's SINR, speed and score once the co-channel
 * interference at the receiver is known. Mutates and returns the estimate.
 */
export function applyInterference(
  estimate: SectorSignalEstimate,
  params: CellRfParams,
  interferenceDbm: number | null,
  sirCeilingDb = 30,
): SectorSignalEstimate {
  const quality = evaluateLinkQuality(params, estimate.rsrpDbm, { interferenceDbm, sirCeilingDb });
  estimate.sinrDb = quality.sinrDb;
  estimate.interferenceDbm = interferenceDbm !== null && Number.isFinite(interferenceDbm) ? round1(interferenceDbm) : null;
  estimate.qualityScore = quality.qualityScore;
  estimate.qualityTier = quality.qualityTier;
  estimate.speedTier = quality.speedTier;
  estimate.estDownlinkMbps = quality.estDownlinkMbps;
  estimate.mimoLayers = quality.mimoLayers;
  return estimate;
}

/** Horizontal beamwidth the pattern uses for a cell, exposed for display. */
export function effectiveHorizBwDeg(cell: CellRecord): number {
  return isOmniCell(cell) ? 360 : resolveHorizBwDeg(cell.horizBwDeg, cell.antType);
}
