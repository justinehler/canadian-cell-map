/**
 * Terrain elevation from the public AWS Open Data "Terrain Tiles" set
 * (Mapzen Terrarium encoding, ~30 m source data, CORS-enabled, no API key):
 *
 *   https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png
 *
 * Tiles are decoded with fetch + createImageBitmap + OffscreenCanvas, which
 * works inside a Web Worker, and fall back to an <img> + <canvas> on a main
 * thread without OffscreenCanvas. Where neither is available, or the network
 * fails, tiles resolve to null and callers continue with flat terrain.
 */
import { destinationPoint, haversineKm, initialBearingDeg } from './antenna';

export const TERRARIUM_URL_TEMPLATE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
export const TERRAIN_TILE_SIZE = 256;
export const TERRARIUM_MAX_ZOOM = 15;
const TILE_PIXELS = TERRAIN_TILE_SIZE * TERRAIN_TILE_SIZE;
const MAX_MERCATOR_LAT = 85.05112878;
const DEG = Math.PI / 180;
const EQUATOR_KM = 40075.016686;

/** Elevations for one tile, row-major, metres above sea level. */
export type TerrainTile = Float32Array;

/** Loads one tile's elevations, or null when the tile cannot be had. */
export type TileLoader = (z: number, x: number, y: number) => Promise<TerrainTile | null>;

/* -------------------------------------------------------------------------- */
/* Encoding and tile math                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Decode Terrarium RGBA pixels to metres: (R * 256 + G + B / 256) - 32768.
 * `rgba` holds 4 bytes per pixel; alpha is ignored.
 */
export function decodeTerrariumRgba(rgba: ArrayLike<number>, out?: Float32Array): Float32Array {
  const pixels = Math.floor(rgba.length / 4);
  const result = out && out.length >= pixels ? out : new Float32Array(pixels);
  for (let i = 0, p = 0; i < pixels; i++, p += 4) {
    result[i] = rgba[p] * 256 + rgba[p + 1] + rgba[p + 2] / 256 - 32768;
  }
  return result;
}

/** Inverse of {@link decodeTerrariumRgba} for one elevation, as [R, G, B]. Used by tests and fixtures. */
export function encodeTerrariumRgb(elevationM: number): [number, number, number] {
  const v = Math.max(0, Math.min(65535.996, elevationM + 32768));
  const r = Math.floor(v / 256);
  const g = Math.floor(v - r * 256);
  const b = Math.floor((v - r * 256 - g) * 256);
  return [r, g, b];
}

/** Global Web-Mercator pixel coordinates of a point at a zoom level (256 px tiles). */
export function lngLatToWorldPixel(lat: number, lng: number, zoom: number): { x: number; y: number } {
  const scale = TERRAIN_TILE_SIZE * 2 ** zoom;
  const clampedLat = Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
  const sin = Math.sin(clampedLat * DEG);
  return {
    x: ((lng + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
  };
}

/** Tile containing a point. */
export function lngLatToTile(lat: number, lng: number, zoom: number): { x: number; y: number } {
  const n = 2 ** zoom;
  const p = lngLatToWorldPixel(lat, lng, zoom);
  return {
    x: Math.min(n - 1, Math.max(0, Math.floor(p.x / TERRAIN_TILE_SIZE))),
    y: Math.min(n - 1, Math.max(0, Math.floor(p.y / TERRAIN_TILE_SIZE))),
  };
}

/** East–west ground width of one tile at a latitude, in km. */
export function tileWidthKm(lat: number, zoom: number): number {
  return (EQUATOR_KM * Math.cos(lat * DEG)) / 2 ** zoom;
}

/** Ground size of one tile pixel at a latitude, in metres. */
export function metersPerPixel(lat: number, zoom: number): number {
  return (tileWidthKm(lat, zoom) * 1000) / TERRAIN_TILE_SIZE;
}

/**
 * Highest zoom (<= `maxZoom`) at which a square of half-width `radiusKm`
 * around `lat` needs no more than roughly `maxTiles` tiles.
 */
export function chooseTerrainZoom(lat: number, radiusKm: number, maxZoom = 12, maxTiles = 24, minZoom = 7): number {
  for (let z = Math.min(maxZoom, TERRARIUM_MAX_ZOOM); z > minZoom; z--) {
    const perAxis = (2 * radiusKm) / tileWidthKm(lat, z) + 1;
    if (perAxis * perAxis <= maxTiles) return z;
  }
  return minZoom;
}

function tileId(z: number, x: number, y: number): string {
  return `${z}/${x}/${y}`;
}

/* -------------------------------------------------------------------------- */
/* Network loader                                                             */
/* -------------------------------------------------------------------------- */

export interface TerrariumLoaderOptions {
  urlTemplate?: string;
  fetchImpl?: typeof fetch;
  /** Abort a tile request after this long (default 9000 ms). */
  timeoutMs?: number;
}

async function decodeImageBlob(blob: Blob): Promise<TerrainTile | null> {
  const size = TERRAIN_TILE_SIZE;
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
    } catch {
      bitmap = await createImageBitmap(blob);
    }
    try {
      let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;
      if (typeof OffscreenCanvas !== 'undefined') {
        ctx = new OffscreenCanvas(size, size).getContext('2d', { willReadFrequently: true });
      } else if (typeof document !== 'undefined') {
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        ctx = canvas.getContext('2d', { willReadFrequently: true });
      }
      if (!ctx) return null;
      ctx.drawImage(bitmap, 0, 0, size, size);
      return decodeTerrariumRgba(ctx.getImageData(0, 0, size, size).data);
    } finally {
      bitmap.close();
    }
  }
  // Main thread without createImageBitmap: decode through an <img>.
  if (typeof document !== 'undefined' && typeof Image !== 'undefined' && typeof URL !== 'undefined') {
    const url = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('terrain tile image failed to decode'));
        el.src = url;
      });
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(img, 0, 0, size, size);
      return decodeTerrariumRgba(ctx.getImageData(0, 0, size, size).data);
    } finally {
      URL.revokeObjectURL(url);
    }
  }
  return null;
}

/** Whether this environment can decode PNG tiles at all. */
export function canDecodeTerrainTiles(): boolean {
  if (typeof createImageBitmap === 'function') {
    return typeof OffscreenCanvas !== 'undefined' || typeof document !== 'undefined';
  }
  return typeof document !== 'undefined' && typeof Image !== 'undefined';
}

/** Tile loader for the AWS Terrarium set. Never rejects: every failure resolves to null. */
export function createTerrariumLoader(options: TerrariumLoaderOptions = {}): TileLoader {
  const template = options.urlTemplate ?? TERRARIUM_URL_TEMPLATE;
  const timeoutMs = options.timeoutMs ?? 9000;
  return async (z, x, y) => {
    const doFetch = options.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!doFetch || !canDecodeTerrainTiles()) return null;
    const url = template.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y));
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const res = await doFetch(url, { mode: 'cors', credentials: 'omit', signal: controller?.signal });
      if (!res.ok) return null;
      return await decodeImageBlob(await res.blob());
    } catch {
      return null;
    } finally {
      if (timer !== null) clearTimeout(timer);
    }
  };
}

/* -------------------------------------------------------------------------- */
/* Grid: a synchronous sampler over a set of loaded tiles                     */
/* -------------------------------------------------------------------------- */

export interface ElevationProfile {
  /** Distance of each sample from the first point, km. */
  distancesKm: number[];
  /** Ground elevation at each sample, metres above sea level (0 where unknown). */
  elevationsM: number[];
  /** False when the terrain could not be loaded and the elevations are placeholders. */
  terrainAvailable: boolean;
}

/**
 * Immutable snapshot of loaded tiles at one zoom. Holding a grid keeps its
 * tiles alive for the duration of a computation even if the shared cache
 * evicts them, and lets tight loops sample without awaiting.
 */
export class TerrainGrid {
  readonly zoom: number;
  /** Tiles requested for this grid. */
  readonly tilesRequested: number;
  /** Tiles that actually loaded. */
  readonly tilesLoaded: number;

  private readonly tiles: Map<number, TerrainTile>;
  private readonly tilesPerAxis: number;
  private lastKey = -1;
  private lastTile: TerrainTile | undefined;

  constructor(zoom: number, tiles: Map<number, TerrainTile>, tilesRequested: number) {
    this.zoom = zoom;
    this.tiles = tiles;
    this.tilesPerAxis = 2 ** zoom;
    this.tilesRequested = tilesRequested;
    this.tilesLoaded = tiles.size;
  }

  /** True when at least one tile loaded. */
  get available(): boolean {
    return this.tilesLoaded > 0;
  }

  /** Fraction of requested tiles that loaded (0–1). */
  get coverage(): number {
    return this.tilesRequested > 0 ? this.tilesLoaded / this.tilesRequested : 0;
  }

  static numericKey(tilesPerAxis: number, x: number, y: number): number {
    return y * tilesPerAxis + x;
  }

  private pixel(px: number, py: number): number {
    const n = this.tilesPerAxis;
    const maxPx = n * TERRAIN_TILE_SIZE - 1;
    // Wrap longitude, clamp latitude.
    const wx = ((px % (maxPx + 1)) + (maxPx + 1)) % (maxPx + 1);
    const wy = py < 0 ? 0 : py > maxPx ? maxPx : py;
    const key = (wy >> 8) * n + (wx >> 8);
    let tile: TerrainTile | undefined;
    if (key === this.lastKey) {
      tile = this.lastTile;
    } else {
      tile = this.tiles.get(key);
      this.lastKey = key;
      this.lastTile = tile;
    }
    return tile ? tile[(wy & 255) * TERRAIN_TILE_SIZE + (wx & 255)] : Number.NaN;
  }

  /**
   * Bilinearly interpolated ground elevation in metres. Sea floor is clamped
   * to 0 so open water reads as a flat surface. Returns NaN where no tile is
   * loaded.
   */
  sample(lat: number, lng: number): number {
    const p = lngLatToWorldPixel(lat, lng, this.zoom);
    // Pixel centres sit at half-integer world coordinates.
    const fx = p.x - 0.5;
    const fy = p.y - 0.5;
    const x0 = Math.floor(fx);
    const y0 = Math.floor(fy);
    const tx = fx - x0;
    const ty = fy - y0;
    const v00 = this.pixel(x0, y0);
    const v10 = this.pixel(x0 + 1, y0);
    const v01 = this.pixel(x0, y0 + 1);
    const v11 = this.pixel(x0 + 1, y0 + 1);
    let value: number;
    if (v00 === v00 && v10 === v10 && v01 === v01 && v11 === v11) {
      value = (v00 * (1 - tx) + v10 * tx) * (1 - ty) + (v01 * (1 - tx) + v11 * tx) * ty;
    } else {
      // At the edge of the loaded area: use the nearest pixel that exists.
      const nearest = tx < 0.5 ? (ty < 0.5 ? v00 : v01) : ty < 0.5 ? v10 : v11;
      value = nearest === nearest ? nearest : v00 === v00 ? v00 : v10 === v10 ? v10 : v01 === v01 ? v01 : v11;
    }
    return value < 0 ? 0 : value;
  }
}

/* -------------------------------------------------------------------------- */
/* Store: LRU tile cache with in-flight de-duplication                        */
/* -------------------------------------------------------------------------- */

export interface TerrainStoreOptions {
  /** Maximum decoded tiles kept in memory (default 64, ~260 kB each). */
  maxTiles?: number;
  /** Tile source. Defaults to the AWS Terrarium loader. */
  loader?: TileLoader;
  /** How long a failed tile is remembered before it is retried (default 30 s). */
  retryFailedAfterMs?: number;
}

export interface LatLngBounds {
  west: number;
  south: number;
  east: number;
  north: number;
}

/** The slice of the terrain API the RF engine depends on. */
export interface TerrainSource {
  loadGrid(bounds: LatLngBounds, zoom: number): Promise<TerrainGrid>;
  sampleElevationProfile(
    lat1: number,
    lng1: number,
    lat2: number,
    lng2: number,
    numSamples?: number,
    zoom?: number,
  ): Promise<ElevationProfile>;
}

export class TerrainStore implements TerrainSource {
  private readonly maxTiles: number;
  private readonly loader: TileLoader;
  private readonly retryFailedAfterMs: number;

  /** Insertion-ordered: the first key is the least recently used. */
  private readonly cache = new Map<string, TerrainTile>();
  private readonly inFlight = new Map<string, Promise<TerrainTile | null>>();
  private readonly failedAt = new Map<string, number>();

  constructor(options: TerrainStoreOptions = {}) {
    this.maxTiles = Math.max(1, options.maxTiles ?? 64);
    this.loader = options.loader ?? createTerrariumLoader();
    this.retryFailedAfterMs = options.retryFailedAfterMs ?? 30_000;
  }

  /** Tiles currently cached. */
  get cachedTileCount(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
    this.failedAt.clear();
  }

  /** One tile's elevations, from cache when possible. Null when it cannot be loaded. */
  getTile(z: number, x: number, y: number): Promise<TerrainTile | null> {
    const id = tileId(z, x, y);
    const cached = this.cache.get(id);
    if (cached) {
      this.cache.delete(id);
      this.cache.set(id, cached);
      return Promise.resolve(cached);
    }
    const pending = this.inFlight.get(id);
    if (pending) return pending;
    const failed = this.failedAt.get(id);
    if (failed !== undefined) {
      if (Date.now() - failed < this.retryFailedAfterMs) return Promise.resolve(null);
      this.failedAt.delete(id);
    }

    const request = this.loader(z, x, y)
      .catch(() => null)
      .then((tile) => {
        this.inFlight.delete(id);
        if (tile && tile.length >= TILE_PIXELS) {
          this.cache.set(id, tile);
          while (this.cache.size > this.maxTiles) {
            const oldest = this.cache.keys().next().value;
            if (oldest === undefined) break;
            this.cache.delete(oldest);
          }
          return tile;
        }
        this.failedAt.set(id, Date.now());
        if (this.failedAt.size > 512) {
          const oldest = this.failedAt.keys().next().value;
          if (oldest !== undefined) this.failedAt.delete(oldest);
        }
        return null;
      });
    this.inFlight.set(id, request);
    return request;
  }

  private async loadTiles(zoom: number, wanted: Map<number, { x: number; y: number }>): Promise<TerrainGrid> {
    const n = 2 ** zoom;
    const tiles = new Map<number, TerrainTile>();
    await Promise.all(
      [...wanted.values()].map(async ({ x, y }) => {
        const tile = await this.getTile(zoom, x, y);
        if (tile) tiles.set(TerrainGrid.numericKey(n, x, y), tile);
      }),
    );
    return new TerrainGrid(zoom, tiles, wanted.size);
  }

  /** Load every tile covering a lat/lng box (plus a one-pixel margin for interpolation). */
  loadGrid(bounds: LatLngBounds, zoom: number): Promise<TerrainGrid> {
    const z = Math.max(0, Math.min(TERRARIUM_MAX_ZOOM, Math.round(zoom)));
    const n = 2 ** z;
    const nw = lngLatToWorldPixel(bounds.north, bounds.west, z);
    const se = lngLatToWorldPixel(bounds.south, bounds.east, z);
    const x0 = Math.floor((Math.min(nw.x, se.x) - 1) / TERRAIN_TILE_SIZE);
    const x1 = Math.floor((Math.max(nw.x, se.x) + 1) / TERRAIN_TILE_SIZE);
    const y0 = Math.max(0, Math.floor((Math.min(nw.y, se.y) - 1) / TERRAIN_TILE_SIZE));
    const y1 = Math.min(n - 1, Math.floor((Math.max(nw.y, se.y) + 1) / TERRAIN_TILE_SIZE));
    const wanted = new Map<number, { x: number; y: number }>();
    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const wx = ((x % n) + n) % n;
        wanted.set(TerrainGrid.numericKey(n, wx, y), { x: wx, y });
      }
    }
    return this.loadTiles(z, wanted);
  }

  /** Load the tiles under a list of points (each point needs up to four for interpolation). */
  loadGridForPoints(points: ReadonlyArray<{ lat: number; lng: number }>, zoom: number): Promise<TerrainGrid> {
    const z = Math.max(0, Math.min(TERRARIUM_MAX_ZOOM, Math.round(zoom)));
    const n = 2 ** z;
    const maxPx = n * TERRAIN_TILE_SIZE - 1;
    const wanted = new Map<number, { x: number; y: number }>();
    for (const point of points) {
      const p = lngLatToWorldPixel(point.lat, point.lng, z);
      const px0 = Math.floor(p.x - 0.5);
      const py0 = Math.floor(p.y - 0.5);
      for (let dy = 0; dy <= 1; dy++) {
        for (let dx = 0; dx <= 1; dx++) {
          const wx = (((px0 + dx) % (maxPx + 1)) + (maxPx + 1)) % (maxPx + 1);
          const wy = Math.min(maxPx, Math.max(0, py0 + dy));
          const tx = wx >> 8;
          const ty = wy >> 8;
          const key = TerrainGrid.numericKey(n, tx, ty);
          if (!wanted.has(key)) wanted.set(key, { x: tx, y: ty });
        }
      }
    }
    return this.loadTiles(z, wanted);
  }

  /** Ground elevation at a point in metres, or null when terrain is unavailable there. */
  async sampleElevation(lat: number, lng: number, zoom = 12): Promise<number | null> {
    const grid = await this.loadGridForPoints([{ lat, lng }], zoom);
    const value = grid.sample(lat, lng);
    return value === value ? value : null;
  }

  /**
   * Ground elevations along the great circle from point 1 to point 2.
   * Samples that fall on a missing tile are filled from their neighbours;
   * if nothing loaded the profile is all zeros with `terrainAvailable` false.
   */
  async sampleElevationProfile(
    lat1: number,
    lng1: number,
    lat2: number,
    lng2: number,
    numSamples = 64,
    zoom = 12,
  ): Promise<ElevationProfile> {
    const points = profilePoints(lat1, lng1, lat2, lng2, numSamples);
    const grid = await this.loadGridForPoints(points, zoom);
    return sampleProfileFromGrid(grid, points);
  }
}

/** Evenly spaced points along the great circle between two coordinates, with distances. */
export function profilePoints(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
  numSamples: number,
): Array<{ lat: number; lng: number; distKm: number }> {
  const n = Math.max(2, Math.round(numSamples));
  const total = haversineKm(lat1, lng1, lat2, lng2);
  const bearing = total > 0 ? initialBearingDeg(lat1, lng1, lat2, lng2) : 0;
  const points: Array<{ lat: number; lng: number; distKm: number }> = [];
  for (let i = 0; i < n; i++) {
    const distKm = (total * i) / (n - 1);
    if (i === 0) points.push({ lat: lat1, lng: lng1, distKm: 0 });
    else if (i === n - 1) points.push({ lat: lat2, lng: lng2, distKm: total });
    else points.push({ ...destinationPoint(lat1, lng1, bearing, distKm), distKm });
  }
  return points;
}

/** Sample a list of profile points from a loaded grid, filling gaps from neighbouring samples. */
export function sampleProfileFromGrid(
  grid: TerrainGrid,
  points: ReadonlyArray<{ lat: number; lng: number; distKm: number }>,
): ElevationProfile {
  const distancesKm = points.map((p) => p.distKm);
  const elevationsM: number[] = new Array(points.length);
  let known = 0;
  for (let i = 0; i < points.length; i++) {
    const v = grid.available ? grid.sample(points[i].lat, points[i].lng) : Number.NaN;
    elevationsM[i] = v;
    if (v === v) known++;
  }
  if (known === 0) {
    return { distancesKm, elevationsM: elevationsM.map(() => 0), terrainAvailable: false };
  }
  if (known < points.length) {
    // Forward then backward fill so gaps take the nearest known elevation.
    let last = Number.NaN;
    for (let i = 0; i < elevationsM.length; i++) {
      if (elevationsM[i] === elevationsM[i]) last = elevationsM[i];
      else if (last === last) elevationsM[i] = last;
    }
    last = Number.NaN;
    for (let i = elevationsM.length - 1; i >= 0; i--) {
      if (elevationsM[i] === elevationsM[i]) last = elevationsM[i];
      else if (last === last) elevationsM[i] = last;
    }
  }
  // A profile that is mostly gaps is not trustworthy enough to drive diffraction.
  return { distancesKm, elevationsM, terrainAvailable: known / points.length >= 0.6 };
}

/* -------------------------------------------------------------------------- */
/* Default instance                                                           */
/* -------------------------------------------------------------------------- */

let defaultStore: TerrainStore | null = null;

/** Shared terrain store (64-tile LRU) backed by the AWS Terrarium tiles. */
export function getTerrainStore(): TerrainStore {
  if (!defaultStore) defaultStore = new TerrainStore();
  return defaultStore;
}

/** Bilinearly interpolated ground elevation at a point, or null when unavailable. */
export function sampleElevation(lat: number, lng: number, zoom = 12): Promise<number | null> {
  return getTerrainStore().sampleElevation(lat, lng, zoom);
}

/** Ground elevations along the path between two points. */
export function sampleElevationProfile(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
  numSamples = 64,
  zoom = 12,
): Promise<ElevationProfile> {
  return getTerrainStore().sampleElevationProfile(lat1, lng1, lat2, lng2, numSamples, zoom);
}
