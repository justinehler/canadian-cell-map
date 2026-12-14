/**
 * Tower coverage heatmap.
 *
 * The site is evaluated on a polar grid — azimuth rays × range rings — rather
 * than per pixel. Each ray samples the DEM once; every ring along it reuses
 * that profile for knife-edge diffraction, effective antenna height and the
 * vertical antenna pattern. The frequency-independent part of the
 * diffraction geometry is computed once per ray, ring and antenna height and
 * shared by every band on the site. The polar result is then bilinearly
 * resampled into an RGBA image aligned to Web Mercator.
 */
import type { BandMhz, CarrierId, RadioTech, SiteRecord } from '../types/tower';
import { getBand, isSummaryCell } from '../data/carriers';
import { EARTH_RADIUS_KM, EFFECTIVE_EARTH_RADIUS_M, SLA_V_DB, A_MAX_DB, angleDiffDeg, horizontalAttenuationDb } from './antenna';
import { type EngineDeps, engineNow, throwIfCancelled } from './engine';
import {
  type CellRfParams,
  DEFAULT_RX_HEIGHT_M,
  type Environment,
  type HeatmapMode,
  type HeatmapResult,
  type QualityTier,
  SIR_CEILING_DB,
  UE_BODY_LOSS_DB,
  analyzePathGeometry,
  buildLogicalCarriers,
  cellRfParams,
  createPathGeometry,
  diffractionLossFromGeometry,
  embeddedGrazingLossDb,
  empiricalPathLossDb,
  estimateSinrDb,
  estimateThroughput,
  freeSpacePathLossDb,
  inferEnvironment,
  qualityScore,
} from './propagation';
import { type TerrainGrid, chooseTerrainZoom } from './terrain';

const DEG = Math.PI / 180;
/** Great-circle kilometres per degree on the same sphere the geodesy helpers use. */
const KM_PER_DEG = (Math.PI * EARTH_RADIUS_KM) / 180;

/* -------------------------------------------------------------------------- */
/* Colour ramps                                                               */
/* -------------------------------------------------------------------------- */

export interface RampStop {
  value: number;
  /** [r, g, b, a] with every channel 0–255. */
  rgba: readonly [number, number, number, number];
  label?: string;
}

export interface HeatmapRamp {
  label: string;
  unit: string;
  min: number;
  max: number;
  stops: readonly RampStop[];
}

/**
 * Colour ramps for the two heatmap modes. Weak signal is deep red, fading to
 * transparent at the edge of service; strong signal runs through amber and
 * green to teal. Exported so legends are drawn from the same stops.
 */
export const HEATMAP_RAMPS: Readonly<Record<HeatmapMode, HeatmapRamp>> = {
  rsrp: {
    label: 'Signal strength',
    unit: 'dBm',
    min: -128,
    max: -55,
    stops: [
      { value: -128, rgba: [127, 29, 29, 0] },
      { value: -122, rgba: [153, 27, 27, 120], label: 'Edge' },
      { value: -114, rgba: [220, 38, 38, 165], label: 'Weak' },
      { value: -106, rgba: [234, 88, 12, 180] },
      { value: -98, rgba: [234, 179, 8, 190], label: 'Fair' },
      { value: -90, rgba: [132, 204, 22, 195] },
      { value: -80, rgba: [22, 163, 74, 205], label: 'Good' },
      { value: -68, rgba: [13, 148, 136, 215], label: 'Excellent' },
      { value: -55, rgba: [14, 116, 144, 220] },
    ],
  },
  quality: {
    label: 'Coverage quality',
    unit: 'score',
    min: 0,
    max: 100,
    stops: [
      { value: 0, rgba: [127, 29, 29, 0] },
      { value: 8, rgba: [153, 27, 27, 120] },
      { value: 22, rgba: [220, 38, 38, 165], label: 'Weak' },
      { value: 35, rgba: [234, 88, 12, 180], label: 'Fair' },
      { value: 46, rgba: [234, 179, 8, 190] },
      { value: 55, rgba: [132, 204, 22, 195], label: 'Good' },
      { value: 75, rgba: [22, 163, 74, 205], label: 'Excellent' },
      { value: 90, rgba: [13, 148, 136, 215] },
      { value: 100, rgba: [14, 116, 144, 220] },
    ],
  },
};

/** Badge colours for the quality tiers, matching the heatmap ramps. */
export const QUALITY_TIER_COLORS: Readonly<Record<QualityTier, string>> = {
  Excellent: '#0D9488',
  Good: '#16A34A',
  Fair: '#D97706',
  Weak: '#DC2626',
  'No Signal': '#64748B',
};

/** Interpolated [r, g, b, a] for a value on a ramp. */
export function rampColor(mode: HeatmapMode, value: number): [number, number, number, number] {
  const stops = HEATMAP_RAMPS[mode].stops;
  if (!(value > stops[0].value)) return [...stops[0].rgba];
  for (let i = 1; i < stops.length; i++) {
    const hi = stops[i];
    if (value <= hi.value) {
      const lo = stops[i - 1];
      const t = (value - lo.value) / (hi.value - lo.value);
      return [0, 1, 2, 3].map((c) => Math.round(lo.rgba[c] + (hi.rgba[c] - lo.rgba[c]) * t)) as [
        number,
        number,
        number,
        number,
      ];
    }
  }
  return [...stops[stops.length - 1].rgba];
}

/** CSS colour for a value on a ramp; `opaque` drops the ramp's translucency for legends and badges. */
export function rampColorCss(mode: HeatmapMode, value: number, opaque = false): string {
  const [r, g, b, a] = rampColor(mode, value);
  return opaque ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${(a / 255).toFixed(3)})`;
}

/** CSS `linear-gradient` stops for a legend bar (opaque colours, left = weak). */
export function rampCssGradient(mode: HeatmapMode): string {
  const ramp = HEATMAP_RAMPS[mode];
  const parts = ramp.stops
    .slice(1)
    .map((s) => `rgb(${s.rgba[0]}, ${s.rgba[1]}, ${s.rgba[2]}) ${(((s.value - ramp.min) / (ramp.max - ramp.min)) * 100).toFixed(1)}%`);
  return `linear-gradient(to right, ${parts.join(', ')})`;
}

const LUT_SIZE = 512;
const lutCache = new Map<HeatmapMode, Uint8ClampedArray>();

function rampLut(mode: HeatmapMode): Uint8ClampedArray {
  let lut = lutCache.get(mode);
  if (!lut) {
    const ramp = HEATMAP_RAMPS[mode];
    lut = new Uint8ClampedArray(LUT_SIZE * 4);
    for (let i = 0; i < LUT_SIZE; i++) {
      const [r, g, b, a] = rampColor(mode, ramp.min + ((ramp.max - ramp.min) * i) / (LUT_SIZE - 1));
      lut[i * 4] = r;
      lut[i * 4 + 1] = g;
      lut[i * 4 + 2] = b;
      lut[i * 4 + 3] = a;
    }
    lutCache.set(mode, lut);
  }
  return lut;
}

/* -------------------------------------------------------------------------- */
/* Request                                                                    */
/* -------------------------------------------------------------------------- */

/**
 * Coverage is computed for the site's mobile cells. Fixed wireless cells on a
 * mobile tower are left out; a fixed-wireless-only site is computed from its
 * fixed wireless cells, so the tool still works on a site opened on purpose.
 */
export interface HeatmapRequest {
  site: SiteRecord;
  /** Only include cells licensed to these carriers (null / empty = all). */
  carrierFilter?: readonly CarrierId[] | null;
  /** Only include these band buckets (null / empty = all). */
  bandFilter?: readonly BandMhz[] | null;
  /** Only include these technologies (null / empty = all). */
  techFilter?: readonly RadioTech[] | null;
  /** Output image is `gridSize` × `gridSize` pixels (default 140, 32–512). */
  gridSize?: number;
  /** Radius to cover. Defaults to {@link suggestHeatmapRadiusKm}. */
  radiusKm?: number;
  /** `rsrp` colours by signal strength, `quality` by the capacity-aware quality score. */
  mode?: HeatmapMode;
  /** Azimuth rays (default 120, 36–360). */
  rays?: number;
  /** Range rings (default 60, 16–160). */
  rings?: number;
  /** Receiver height above ground (default 1.5 m). */
  rxHeightM?: number;
  /** Clutter environment; inferred when omitted. */
  environment?: Environment;
  /** Count of sites within 3 km, used to infer the environment. */
  sitesWithin3Km?: number;
}

/** A radius that shows where a site's signal runs out: its longest-reaching band, scaled by antenna height. */
export function suggestHeatmapRadiusKm(
  site: SiteRecord,
  options: { bands?: readonly BandMhz[] | null; environment?: Environment } = {},
): number {
  const env = options.environment ?? inferEnvironment(site);
  const bands = options.bands?.length ? options.bands : site.bands;
  const lowest = (bands.length ? Math.min(...bands) : 2100) as BandMhz;
  const range = getBand(lowest).typicalRangeKm[env];
  const heightFactor = Math.min(1.8, Math.max(0.6, Math.sqrt(Math.max(site.maxHeightM, 5) / 30)));
  let radius = range * 1.5 * heightFactor;
  if (site.siteType !== 'O') radius = Math.min(radius, 1.5);
  return Math.round(Math.min(40, Math.max(1, radius)) * 2) / 2;
}

/** MapLibre image-source corner coordinates for a heatmap: top-left, top-right, bottom-right, bottom-left. */
export function heatmapImageCoordinates(
  bounds: readonly [number, number, number, number],
): [[number, number], [number, number], [number, number], [number, number]] {
  const [west, south, east, north] = bounds;
  return [
    [west, north],
    [east, north],
    [east, south],
    [west, south],
  ];
}

/** Paint a heatmap onto a canvas (main thread or worker). Null when no canvas is available. */
export function heatmapToCanvas(result: Pick<HeatmapResult, 'width' | 'height' | 'rgba'>): HTMLCanvasElement | OffscreenCanvas | null {
  let canvas: HTMLCanvasElement | OffscreenCanvas | null = null;
  if (typeof document !== 'undefined') {
    const el = document.createElement('canvas');
    el.width = result.width;
    el.height = result.height;
    canvas = el;
  } else if (typeof OffscreenCanvas !== 'undefined') {
    canvas = new OffscreenCanvas(result.width, result.height);
  }
  if (!canvas || typeof ImageData === 'undefined') return null;
  const ctx = canvas.getContext('2d') as CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D | null;
  if (!ctx) return null;
  ctx.putImageData(new ImageData(result.rgba, result.width, result.height), 0, 0);
  return canvas;
}

/** PNG data URL for a heatmap, for a map image source. Null outside a DOM. */
export function heatmapToDataUrl(result: Pick<HeatmapResult, 'width' | 'height' | 'rgba'>): string | null {
  if (typeof document === 'undefined') return null;
  const canvas = heatmapToCanvas(result) as HTMLCanvasElement | null;
  return canvas ? canvas.toDataURL('image/png') : null;
}

/* -------------------------------------------------------------------------- */
/* Computation                                                                */
/* -------------------------------------------------------------------------- */

/** Terrain samples between consecutive rings, so narrow ridges are not stepped over. */
const SAMPLES_PER_RING = 3;
const SINR_LUT_MIN_DB = -10;
const SINR_LUT_STEP_DB = 0.5;
const SINR_LUT_SIZE = 81;

interface HeatCell {
  params: CellRfParams;
  heightGroup: number;
  combo: number;
  /** eirpPerRe − broadcast back-off − penetration − body loss. */
  baseDbm: number;
  /** Horizontal attenuation per ray. */
  horizontal: Float32Array;
  /** Indexes of co-channel cells on other sectors of this site. */
  interferers: number[];
  /** Offsets that convert each interferer's per-RE power to this cell's RE bandwidth. */
  interfererAdjDb: number[];
  /** 100·(0.2·sinr + 0.4·capacity) part of the quality score, indexed by SINR. */
  scoreLut: Float32Array;
}

function mercatorY(latDeg: number): number {
  return Math.log(Math.tan(Math.PI / 4 + (latDeg * DEG) / 2));
}

function inverseMercatorY(y: number): number {
  return (2 * Math.atan(Math.exp(y)) - Math.PI / 2) / DEG;
}

function emptyResult(
  size: number,
  bounds: [number, number, number, number],
  radiusKm: number,
  mode: HeatmapMode,
  environment: Environment,
): HeatmapResult {
  return {
    width: size,
    height: size,
    rgba: new Uint8ClampedArray(size * size * 4),
    bounds,
    maxRadiusKm: radiusKm,
    terrainAvailable: false,
    computeMs: 0,
    terrainFetchMs: 0,
    mode,
    terrainZoom: null,
    carrierCount: 0,
    environment,
    empty: true,
  };
}

/**
 * Compute a coverage raster for one site.
 *
 * Each pixel is the best signal (or best quality score) among the site's
 * cells that pass the filters: mobile cells, or fixed wireless cells when the
 * site has no mobile ones. Rejects with `RfCancelledError` if
 * `deps.isCancelled` turns true.
 */
export async function computeTowerHeatmap(request: HeatmapRequest, deps: EngineDeps): Promise<HeatmapResult> {
  const { site } = request;
  const mode: HeatmapMode = request.mode === 'quality' ? 'quality' : 'rsrp';
  const size = Math.round(Math.min(512, Math.max(32, request.gridSize ?? 140)));
  const nRays = Math.round(Math.min(360, Math.max(36, request.rays ?? 120)));
  const nRings = Math.round(Math.min(160, Math.max(16, request.rings ?? 60)));
  const rxHeightM = request.rxHeightM ?? DEFAULT_RX_HEIGHT_M;
  const environment = request.environment ?? inferEnvironment(site, request.sitesWithin3Km);

  const carrierFilter = request.carrierFilter?.length ? new Set(request.carrierFilter) : null;
  const bandFilter = request.bandFilter?.length ? new Set(request.bandFilter) : null;
  const techFilter = request.techFilter?.length ? new Set(request.techFilter) : null;
  const inService = isSummaryCell(site);
  const carriers = buildLogicalCarriers(site.cells).filter(
    ({ cell }) =>
      inService(cell) &&
      (!carrierFilter || carrierFilter.has(cell.carrier)) &&
      (!bandFilter || bandFilter.has(cell.bandMhz)) &&
      (!techFilter || techFilter.has(cell.tech)),
  );

  const radiusKm = Math.min(
    60,
    Math.max(
      0.3,
      request.radiusKm ??
        suggestHeatmapRadiusKm(site, { bands: [...new Set(carriers.map((c) => c.cell.bandMhz))], environment }),
    ),
  );
  const lat0 = site.lat;
  const lng0 = site.lng;
  const kx = KM_PER_DEG * Math.cos(lat0 * DEG);
  const ky = KM_PER_DEG;
  const west = lng0 - radiusKm / kx;
  const east = lng0 + radiusKm / kx;
  const south = lat0 - radiusKm / ky;
  const north = lat0 + radiusKm / ky;
  const bounds: [number, number, number, number] = [west, south, east, north];

  if (carriers.length === 0) return emptyResult(size, bounds, radiusKm, mode, environment);

  // --- Terrain ---------------------------------------------------------------
  throwIfCancelled(deps);
  const fetchStart = engineNow(deps);
  const zoom = chooseTerrainZoom(lat0, radiusKm, 12, 24);
  let grid: TerrainGrid | null = null;
  try {
    grid = await deps.terrain.loadGrid({ west, south, east, north }, zoom);
  } catch {
    grid = null;
  }
  const terrainAvailable = !!grid && grid.available && grid.coverage >= 0.5;
  const terrainFetchMs = engineNow(deps) - fetchStart;
  throwIfCancelled(deps);
  const computeStart = engineNow(deps);

  // --- Group cells so shared work is done once -------------------------------
  const params = carriers.map(({ cell }) => cellRfParams(cell, site));

  const heights = [...new Set(params.map((p) => p.antHeightM))].sort((a, b) => a - b);
  const heightTolerance = Math.max(2, (heights[heights.length - 1] - heights[0]) / 4);
  const heightGroups: number[] = [];
  const heightGroupOf = new Map<number, number>();
  {
    let start = Number.NEGATIVE_INFINITY;
    let members: number[] = [];
    const close = (): void => {
      if (!members.length) return;
      const mean = members.reduce((s, v) => s + v, 0) / members.length;
      for (const h of members) heightGroupOf.set(h, heightGroups.length);
      heightGroups.push(mean);
      members = [];
    };
    for (const h of heights) {
      if (members.length && h - start > heightTolerance) close();
      if (!members.length) start = h;
      members.push(h);
    }
    close();
  }

  // Frequencies within a few percent share one diffraction and path-loss evaluation.
  const freqGroups: number[] = [];
  const freqGroupOf = new Map<number, number>();
  {
    const buckets = new Map<number, number[]>();
    for (const p of params) {
      const step = p.freqMhz < 1000 ? 20 : 50;
      const key = Math.round(p.freqMhz / step) * step;
      const list = buckets.get(key);
      if (list) list.push(p.freqMhz);
      else buckets.set(key, [p.freqMhz]);
    }
    for (const [key, list] of buckets) {
      freqGroupOf.set(key, freqGroups.length);
      freqGroups.push(list.reduce((s, v) => s + v, 0) / list.length);
    }
  }
  const freqGroupFor = (f: number): number => {
    const step = f < 1000 ? 20 : 50;
    return freqGroupOf.get(Math.round(f / step) * step) ?? 0;
  };

  // A combo is one (height group, frequency group) pair actually in use.
  const comboHeight: number[] = [];
  const comboFreq: number[] = [];
  const comboIndex = new Map<string, number>();
  const combosByHeight: number[][] = heightGroups.map(() => []);

  const cells: HeatCell[] = params.map((p) => {
    const hg = heightGroupOf.get(p.antHeightM) ?? 0;
    const fg = freqGroupFor(p.freqMhz);
    const key = `${hg}:${fg}`;
    let combo = comboIndex.get(key);
    if (combo === undefined) {
      combo = comboHeight.length;
      comboIndex.set(key, combo);
      comboHeight.push(hg);
      comboFreq.push(fg);
      combosByHeight[hg].push(combo);
    }
    const horizontal = new Float32Array(nRays);
    for (let a = 0; a < nRays; a++) {
      const bearing = (360 * a) / nRays;
      horizontal[a] = horizontalAttenuationDb(
        p.omni ? 0 : angleDiffDeg(bearing, p.azimuthDeg),
        p.horizBwDeg,
        p.omni,
        p.antType,
      );
    }
    return {
      params: p,
      heightGroup: hg,
      combo,
      baseDbm: p.eirpPerReDbm - p.broadcastBackoffDb - p.penetrationLossDb - UE_BODY_LOSS_DB,
      horizontal,
      interferers: [],
      interfererAdjDb: [],
      scoreLut: new Float32Array(0),
    };
  });
  const nCells = cells.length;
  const nCombos = comboHeight.length;

  const wantQuality = mode === 'quality';
  let anyInterference = false;
  if (wantQuality) {
    for (let i = 0; i < nCells; i++) {
      const a = cells[i].params;
      const lut = new Float32Array(SINR_LUT_SIZE);
      for (let s = 0; s < SINR_LUT_SIZE; s++) {
        const sinr = SINR_LUT_MIN_DB + s * SINR_LUT_STEP_DB;
        // Strength contributes nothing at −125 dBm, leaving the SINR and capacity terms.
        lut[s] = qualityScore(-125, sinr, estimateThroughput(a, sinr).typical);
      }
      cells[i].scoreLut = lut;
      for (let j = 0; j < nCells; j++) {
        if (i === j) continue;
        const b = cells[j].params;
        const overlap = Math.abs(a.freqMhz - b.freqMhz) < (a.bwMhz + b.bwMhz) / 2 - 0.05;
        if (!overlap) continue;
        // Same azimuth on the same channel is the same radio filed twice (e.g. LTE + DSS), not interference.
        const sameSector = a.omni && b.omni ? true : !a.omni && !b.omni && Math.abs(angleDiffDeg(a.azimuthDeg, b.azimuthDeg)) <= 10;
        if (sameSector) continue;
        cells[i].interferers.push(j);
        cells[i].interfererAdjDb.push(10 * Math.log10(a.scsKhz / b.scsKhz));
        anyInterference = true;
      }
    }
  }

  // --- Per-ring tables -------------------------------------------------------
  const nSamples = nRings * SAMPLES_PER_RING + 1;
  const stepKm = radiusKm / (nSamples - 1);
  const dist = new Float64Array(nSamples);
  for (let s = 0; s < nSamples; s++) dist[s] = s * stepKm;
  const ringKm = new Float64Array(nRings + 1);
  for (let k = 0; k <= nRings; k++) ringKm[k] = (radiusKm * k) / nRings;

  // Grazing loss of a smooth path and free-space floor, per combo and ring.
  const baseline = new Float32Array(nCombos * (nRings + 1));
  const freeSpace = new Float32Array(nCombos * (nRings + 1));
  for (let c = 0; c < nCombos; c++) {
    const h = heightGroups[comboHeight[c]];
    const f = freqGroups[comboFreq[c]];
    for (let k = 1; k <= nRings; k++) {
      baseline[c * (nRings + 1) + k] = embeddedGrazingLossDb(ringKm[k], h, rxHeightM, f);
      const slant = Math.sqrt(ringKm[k] ** 2 + ((h - rxHeightM) / 1000) ** 2);
      freeSpace[c * (nRings + 1) + k] = freeSpacePathLossDb(slant, f);
    }
  }

  // --- Polar evaluation ------------------------------------------------------
  const elev = new Float64Array(nSamples);
  const cumulative = new Float64Array(nSamples + 1);
  const geometry = createPathGeometry();
  const elevationAngle = new Float32Array(heightGroups.length * (nRings + 1));
  const pathLoss = new Float32Array(nCombos * (nRings + 1));
  const rsrp = new Float64Array(nCells);
  const linear = new Float64Array(nCells);
  const nodes = new Float32Array(nRays * (nRings + 1));
  const sirCeiling = SIR_CEILING_DB[environment];
  const floorValue = HEATMAP_RAMPS[mode].min - 20;
  const baseElevation = terrainAvailable && grid ? grid.sample(lat0, lng0) : 0;
  const txGround = baseElevation === baseElevation ? baseElevation : 0;
  const earthCurve = 1 / (2 * EFFECTIVE_EARTH_RADIUS_M);
  let centreValue = floorValue;

  for (let a = 0; a < nRays; a++) {
    if (a % 16 === 0 && a > 0) {
      if (deps.yieldToEventLoop) await deps.yieldToEventLoop();
      throwIfCancelled(deps);
    }
    const theta = (2 * Math.PI * a) / nRays;
    const sinT = Math.sin(theta);
    const cosT = Math.cos(theta);

    // Terrain along the ray.
    elev[0] = txGround;
    cumulative[0] = 0;
    cumulative[1] = txGround;
    for (let s = 1; s < nSamples; s++) {
      let e = txGround;
      if (terrainAvailable && grid) {
        const d = dist[s];
        const v = grid.sample(lat0 + (d * cosT) / ky, lng0 + (d * sinT) / kx);
        if (v === v) e = v;
      }
      elev[s] = e;
      cumulative[s + 1] = cumulative[s] + e;
    }

    // Geometry per antenna height and ring; loss per combo.
    for (let g = 0; g < heightGroups.length; g++) {
      const antH = heightGroups[g];
      const combos = combosByHeight[g];
      for (let k = 1; k <= nRings; k++) {
        const idx = k * SAMPLES_PER_RING;
        const d = ringKm[k];
        analyzePathGeometry(dist, elev, idx + 1, antH, rxHeightM, geometry);

        const dM = d * 1000;
        elevationAngle[g * (nRings + 1) + k] =
          Math.atan2(elev[idx] + rxHeightM - (txGround + antH) - dM * dM * earthCurve, dM) / DEG;

        // Effective height above the average terrain toward the receiver (ITU-R P.1546).
        let effH = antH;
        if (terrainAvailable && d > 3) {
          const from = d >= 15 ? 3 : 0.2 * d;
          const to = d >= 15 ? 15 : d;
          const i0 = Math.min(idx, Math.ceil(from / stepKm));
          const i1 = Math.min(idx, Math.floor(to / stepKm));
          if (i1 >= i0) {
            const mean = (cumulative[i1 + 1] - cumulative[i0]) / (i1 - i0 + 1);
            const above = txGround + antH - mean;
            const blended = d >= 15 ? above : antH + ((above - antH) * (d - 3)) / 12;
            effH = Math.min(Math.max(blended, antH), Math.max(antH, 400));
          }
        }

        for (let ci = 0; ci < combos.length; ci++) {
          const c = combos[ci];
          const f = freqGroups[comboFreq[c]];
          const at = c * (nRings + 1) + k;
          const excess = diffractionLossFromGeometry(geometry, f) - baseline[at];
          const loss = empiricalPathLossDb(d, f, effH, rxHeightM, environment) + excess;
          pathLoss[at] = loss > freeSpace[at] ? loss : freeSpace[at];
        }
      }
    }

    // Best cell at every ring.
    for (let k = 1; k <= nRings; k++) {
      let best = floorValue;
      for (let i = 0; i < nCells; i++) {
        const cell = cells[i];
        const p = cell.params;
        const ratio = (elevationAngle[cell.heightGroup * (nRings + 1) + k] - p.tiltDeg) / p.vertBwDeg;
        const vertical = Math.min(12 * ratio * ratio, SLA_V_DB);
        const pattern = Math.min(vertical - cell.horizontal[a], A_MAX_DB);
        const level = cell.baseDbm - pattern - pathLoss[cell.combo * (nRings + 1) + k];
        rsrp[i] = level;
        if (!wantQuality && level > best) best = level;
      }
      if (wantQuality) {
        if (anyInterference) for (let i = 0; i < nCells; i++) linear[i] = 10 ** (rsrp[i] / 10);
        for (let i = 0; i < nCells; i++) {
          const cell = cells[i];
          const level = rsrp[i];
          if (level < cell.params.noServiceDbm) continue;
          let interferenceDbm: number | null = null;
          if (cell.interferers.length) {
            let sum = 0;
            for (let q = 0; q < cell.interferers.length; q++) {
              sum += linear[cell.interferers[q]] * 10 ** (cell.interfererAdjDb[q] / 10);
            }
            if (sum > 0) interferenceDbm = 10 * Math.log10(sum);
          }
          const sinr = estimateSinrDb(cell.params, level, { interferenceDbm, sirCeilingDb: sirCeiling });
          const lutIndex = Math.min(
            SINR_LUT_SIZE - 1,
            Math.max(0, Math.round((sinr - SINR_LUT_MIN_DB) / SINR_LUT_STEP_DB)),
          );
          const strength = Math.min(1, Math.max(0, (level + 125) / 50));
          const score = Math.max(1, cell.scoreLut[lutIndex] + 40 * strength);
          if (score > best) best = score;
        }
      }
      nodes[a * (nRings + 1) + k] = best;
      if (k === 1 && best > centreValue) centreValue = best;
    }
  }
  // Every ray meets at the tower; use the strongest innermost ring there.
  for (let a = 0; a < nRays; a++) nodes[a * (nRings + 1)] = centreValue;

  throwIfCancelled(deps);

  // --- Resample to a Web-Mercator-aligned image -----------------------------
  const rgba = new Uint8ClampedArray(size * size * 4);
  const lut = rampLut(mode);
  const ramp = HEATMAP_RAMPS[mode];
  const lutScale = (LUT_SIZE - 1) / (ramp.max - ramp.min);
  const mercNorth = mercatorY(north);
  const mercSouth = mercatorY(south);
  const fadeStart = radiusKm * 0.965;
  const fadeSpan = radiusKm - fadeStart;
  const rayScale = nRays / (2 * Math.PI);
  const ringScale = nRings / radiusKm;
  const stride = nRings + 1;

  for (let j = 0; j < size; j++) {
    const lat = inverseMercatorY(mercNorth + ((mercSouth - mercNorth) * (j + 0.5)) / size);
    const y = (lat - lat0) * ky;
    for (let i = 0; i < size; i++) {
      const x = (west + ((east - west) * (i + 0.5)) / size - lng0) * kx;
      const d = Math.sqrt(x * x + y * y);
      if (d >= radiusKm) continue;

      const ringF = d * ringScale;
      const k0 = Math.min(nRings - 1, Math.floor(ringF));
      const tr = ringF - k0;
      let rayF = Math.atan2(x, y) * rayScale;
      if (rayF < 0) rayF += nRays;
      const a0 = Math.floor(rayF) % nRays;
      const a1 = (a0 + 1) % nRays;
      const ta = rayF - Math.floor(rayF);

      const v00 = nodes[a0 * stride + k0];
      const v10 = nodes[a1 * stride + k0];
      const v01 = nodes[a0 * stride + k0 + 1];
      const v11 = nodes[a1 * stride + k0 + 1];
      const value = (v00 * (1 - ta) + v10 * ta) * (1 - tr) + (v01 * (1 - ta) + v11 * ta) * tr;
      if (!(value > ramp.min)) continue;

      const li = Math.min(LUT_SIZE - 1, Math.round((value - ramp.min) * lutScale)) * 4;
      const o = (j * size + i) * 4;
      rgba[o] = lut[li];
      rgba[o + 1] = lut[li + 1];
      rgba[o + 2] = lut[li + 2];
      rgba[o + 3] = d > fadeStart ? (lut[li + 3] * (radiusKm - d)) / fadeSpan : lut[li + 3];
    }
  }

  return {
    width: size,
    height: size,
    rgba,
    bounds,
    maxRadiusKm: radiusKm,
    terrainAvailable,
    computeMs: Math.round((engineNow(deps) - computeStart) * 10) / 10,
    terrainFetchMs: Math.round(terrainFetchMs * 10) / 10,
    mode,
    terrainZoom: terrainAvailable ? zoom : null,
    carrierCount: nCells,
    environment,
    empty: false,
  };
}
