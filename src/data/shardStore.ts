/// <reference types="vite/client" />
/**
 * Loader for the static dataset the ETL publishes under `public/data/`:
 *
 *   data/meta.json            dataset manifest + list of non-empty shards
 *   data/changelog.json       monthly deployment changelog
 *   data/shards/{key}.json    full site + cell detail for one 0.25° grid cell
 *
 * The store resolves every URL against Vite's `BASE_URL`, so the app works
 * both at the domain root and under a sub-path such as `/cell-map/`. Shards
 * are held in an LRU cache, concurrent requests for the same shard share one
 * fetch, and only shards listed in `meta.availableShards` are ever requested,
 * so empty ocean and tundra cells never produce a 404.
 */
import type { ChangelogData, DatasetMeta, ShardFile, SiteRecord } from '../types/tower';

/** Grid step of the detail shards, in degrees. Must match the ETL. */
export const SHARD_STEP_DEG = 0.25;
const SHARDS_PER_DEG = 1 / SHARD_STEP_DEG;

const KM_PER_DEG_LAT = 110.574;
const KM_PER_DEG_LNG_EQUATOR = 111.32;
const EARTH_RADIUS_KM = 6371.0088;
const DEG = Math.PI / 180;

/* -------------------------------------------------------------------------- */
/* Grid math                                                                  */
/* -------------------------------------------------------------------------- */

/** Shard key for a coordinate: `${floor(lat * 4)}_${floor(lng * 4)}`. */
export function getShardKey(lat: number, lng: number): string {
  return `${Math.floor(lat * SHARDS_PER_DEG)}_${Math.floor(lng * SHARDS_PER_DEG)}`;
}

export interface ShardBounds {
  latIndex: number;
  lngIndex: number;
  south: number;
  west: number;
  north: number;
  east: number;
}

/** Inverse of {@link getShardKey}; null for malformed keys. */
export function parseShardKey(key: string): ShardBounds | null {
  const match = /^(-?\d+)_(-?\d+)$/.exec(key);
  if (!match) return null;
  const latIndex = Number(match[1]);
  const lngIndex = Number(match[2]);
  return {
    latIndex,
    lngIndex,
    south: latIndex * SHARD_STEP_DEG,
    west: lngIndex * SHARD_STEP_DEG,
    north: (latIndex + 1) * SHARD_STEP_DEG,
    east: (lngIndex + 1) * SHARD_STEP_DEG,
  };
}

/** Every shard key intersecting a lat/lng box (inclusive of both edges). */
export function shardKeysForBounds(south: number, west: number, north: number, east: number): string[] {
  const s = Math.max(-90, Math.min(south, north));
  const n = Math.min(90, Math.max(south, north));
  const w = Math.max(-180, Math.min(west, east));
  const e = Math.min(180, Math.max(west, east));
  const lat0 = Math.floor(s * SHARDS_PER_DEG);
  const lat1 = Math.floor(n * SHARDS_PER_DEG);
  const lng0 = Math.floor(w * SHARDS_PER_DEG);
  const lng1 = Math.floor(e * SHARDS_PER_DEG);
  const keys: string[] = [];
  for (let la = lat0; la <= lat1; la++) {
    for (let lo = lng0; lo <= lng1; lo++) keys.push(`${la}_${lo}`);
  }
  return keys;
}

/** Lat/lng box enclosing a circle of `radiusKm` around a point. */
export function boundsAround(
  lat: number,
  lng: number,
  radiusKm: number,
): { south: number; west: number; north: number; east: number } {
  const r = Math.max(0, radiusKm);
  const dLat = r / KM_PER_DEG_LAT;
  const south = Math.max(-90, lat - dLat);
  const north = Math.min(90, lat + dLat);
  // Longitude degrees shrink toward the pole, so size the box at its most poleward edge.
  const widestLat = Math.min(89.5, Math.max(Math.abs(south), Math.abs(north)));
  const dLng = r / (KM_PER_DEG_LNG_EQUATOR * Math.cos(widestLat * DEG));
  return { south, north, west: Math.max(-180, lng - dLng), east: Math.min(180, lng + dLng) };
}

/** Shard keys whose cells can contain a point within `radiusKm` of the given point. */
export function shardKeysNear(lat: number, lng: number, radiusKm: number): string[] {
  const b = boundsAround(lat, lng, radiusKm);
  return shardKeysForBounds(b.south, b.west, b.north, b.east);
}

function haversineKm(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const dLat = (lat2 - lat1) * DEG;
  const dLng = (lng2 - lng1) * DEG;
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(a)));
}

/* -------------------------------------------------------------------------- */
/* Base path                                                                  */
/* -------------------------------------------------------------------------- */

/** Normalise a base path / URL so it always ends in exactly one slash. */
export function normalizeBaseUrl(base: string | null | undefined): string {
  const trimmed = (base ?? '').trim();
  if (!trimmed) return '/';
  return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

/** The app's deployment base (`/`, `/cell-map/`, `./`…), from Vite. */
export function appBaseUrl(): string {
  let base: string | undefined;
  try {
    base = import.meta.env?.BASE_URL;
  } catch {
    base = undefined;
  }
  return normalizeBaseUrl(base);
}

/**
 * The deployment base as an absolute URL. Needed when handing the base to a
 * Web Worker, where a relative base would resolve against the worker script.
 */
export function absoluteAppBaseUrl(): string {
  const base = appBaseUrl();
  const origin =
    typeof document !== 'undefined' && document.baseURI
      ? document.baseURI
      : typeof location !== 'undefined'
        ? location.href
        : undefined;
  if (!origin) return base;
  try {
    return new URL(base, origin).href;
  } catch {
    return base;
  }
}

/* -------------------------------------------------------------------------- */
/* Store                                                                      */
/* -------------------------------------------------------------------------- */

export class ShardStoreError extends Error {
  readonly status: number | null;
  readonly url: string;

  constructor(message: string, url: string, status: number | null = null) {
    super(message);
    this.name = 'ShardStoreError';
    this.url = url;
    this.status = status;
  }
}

export interface ShardStoreOptions {
  /** Deployment base path or absolute URL. Defaults to Vite's `BASE_URL`. */
  baseUrl?: string;
  /** Injectable fetch, for tests and non-browser hosts. */
  fetchImpl?: typeof fetch;
  /** Maximum shards kept in memory (default 40). */
  maxCachedShards?: number;
}

export interface NearbySite {
  site: SiteRecord;
  distanceKm: number;
}

export interface LoadNearOptions {
  /** Rejects with an `AbortError` once aborted. In-flight shard fetches still complete and are cached. */
  signal?: AbortSignal;
}

function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

export class ShardStore {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly maxCachedShards: number;

  private metaPromise: Promise<DatasetMeta> | null = null;
  private meta: DatasetMeta | null = null;
  private available: Set<string> | null = null;
  private changelogPromise: Promise<ChangelogData> | null = null;

  /** Insertion-ordered: the first key is the least recently used. `null` marks a shard that does not exist. */
  private readonly shards = new Map<string, ShardFile | null>();
  private readonly inFlight = new Map<string, Promise<ShardFile | null>>();

  constructor(options: ShardStoreOptions = {}) {
    this.baseUrl = options.baseUrl !== undefined ? normalizeBaseUrl(options.baseUrl) : appBaseUrl();
    this.fetchImpl = options.fetchImpl;
    this.maxCachedShards = Math.max(1, options.maxCachedShards ?? 40);
  }

  /** Resolve a path such as `data/meta.json` against the deployment base. */
  resolveUrl(path: string): string {
    return `${this.baseUrl}${path.replace(/^\/+/, '')}`;
  }

  private async fetchJson<T>(path: string, init?: RequestInit): Promise<T | null> {
    const url = this.resolveUrl(path);
    const doFetch = this.fetchImpl ?? (typeof fetch === 'function' ? fetch : undefined);
    if (!doFetch) throw new ShardStoreError('fetch is not available in this environment', url);
    let res: Response;
    try {
      res = await doFetch(url, init);
    } catch (cause) {
      throw new ShardStoreError(`Network error loading ${path}: ${(cause as Error)?.message ?? cause}`, url);
    }
    if (res.status === 404) return null;
    if (!res.ok) throw new ShardStoreError(`HTTP ${res.status} loading ${path}`, url, res.status);
    try {
      return (await res.json()) as T;
    } catch {
      throw new ShardStoreError(`Malformed JSON in ${path}`, url, res.status);
    }
  }

  /** Dataset manifest. Cached; a failed load is not cached, so the next call retries. */
  loadMeta(options: { force?: boolean } = {}): Promise<DatasetMeta> {
    if (options.force) this.metaPromise = null;
    if (!this.metaPromise) {
      const promise = this.fetchJson<DatasetMeta>('data/meta.json', { cache: 'no-cache' }).then((meta) => {
        if (!meta) throw new ShardStoreError('Dataset manifest data/meta.json was not found', this.resolveUrl('data/meta.json'), 404);
        const previousVersion = this.meta ? this.versionOf(this.meta) : null;
        this.meta = meta;
        this.available = new Set(meta.availableShards ?? []);
        // A new dataset invalidates every cached shard.
        if (previousVersion !== null && previousVersion !== this.versionOf(meta)) this.shards.clear();
        return meta;
      });
      this.metaPromise = promise;
      promise.catch(() => {
        if (this.metaPromise === promise) this.metaPromise = null;
      });
    }
    return this.metaPromise;
  }

  /** Monthly deployment changelog. Cached the same way as the manifest. */
  loadChangelog(options: { force?: boolean } = {}): Promise<ChangelogData> {
    if (options.force) this.changelogPromise = null;
    if (!this.changelogPromise) {
      const promise = this.fetchJson<ChangelogData>('data/changelog.json', { cache: 'no-cache' }).then((data) => {
        if (!data) throw new ShardStoreError('Changelog data/changelog.json was not found', this.resolveUrl('data/changelog.json'), 404);
        return data;
      });
      this.changelogPromise = promise;
      promise.catch(() => {
        if (this.changelogPromise === promise) this.changelogPromise = null;
      });
    }
    return this.changelogPromise;
  }

  private versionOf(meta: DatasetMeta): string {
    return meta.generatedAt || meta.dataDate || meta.sourceEtag || '';
  }

  /** Whether the manifest lists this shard. Null until the manifest has loaded. */
  hasShard(shardKey: string): boolean | null {
    return this.available ? this.available.has(shardKey) : null;
  }

  private touch(key: string, value: ShardFile | null): void {
    this.shards.delete(key);
    this.shards.set(key, value);
    while (this.shards.size > this.maxCachedShards) {
      const oldest = this.shards.keys().next().value;
      if (oldest === undefined) break;
      this.shards.delete(oldest);
    }
  }

  /**
   * Load one detail shard. Resolves to null when the shard does not exist
   * (not listed in the manifest, or a 404). Rejects on network/HTTP errors.
   */
  async loadShard(shardKey: string): Promise<ShardFile | null> {
    if (this.shards.has(shardKey)) {
      const cached = this.shards.get(shardKey) ?? null;
      this.touch(shardKey, cached);
      return cached;
    }
    const pending = this.inFlight.get(shardKey);
    if (pending) return pending;

    const request = (async (): Promise<ShardFile | null> => {
      // The manifest tells us which shards exist; skip the request entirely for the rest.
      const meta = await this.loadMeta().catch(() => null);
      if (meta && this.available && !this.available.has(shardKey)) return null;
      const version = meta ? this.versionOf(meta) : '';
      const query = version ? `?v=${encodeURIComponent(version)}` : '';
      const shard = await this.fetchJson<ShardFile>(`data/shards/${shardKey}.json${query}`);
      if (shard && (typeof shard !== 'object' || !shard.sites)) {
        throw new ShardStoreError(`Shard ${shardKey} has an unexpected shape`, this.resolveUrl(`data/shards/${shardKey}.json`));
      }
      return shard;
    })();

    this.inFlight.set(shardKey, request);
    try {
      const shard = await request;
      this.touch(shardKey, shard);
      return shard;
    } finally {
      this.inFlight.delete(shardKey);
    }
  }

  /** Full record for one site, or null when the shard or site is missing. */
  async loadSite(siteId: string, shardKey: string): Promise<SiteRecord | null> {
    const shard = await this.loadShard(shardKey);
    return shard?.sites?.[siteId] ?? null;
  }

  /** Sites within `radiusKm` of a point, nearest first, each with its distance. */
  async loadSitesNearWithDistance(
    lat: number,
    lng: number,
    radiusKm: number,
    options: LoadNearOptions = {},
  ): Promise<NearbySite[]> {
    const { signal } = options;
    if (signal?.aborted) throw abortError();
    const meta = await this.loadMeta();
    if (signal?.aborted) throw abortError();
    const available = this.available ?? new Set(meta.availableShards ?? []);
    const keys = shardKeysNear(lat, lng, radiusKm).filter((key) => available.has(key));
    const shards = await Promise.all(keys.map((key) => this.loadShard(key)));
    if (signal?.aborted) throw abortError();

    const out: NearbySite[] = [];
    for (const shard of shards) {
      if (!shard) continue;
      for (const id in shard.sites) {
        const site = shard.sites[id];
        const distanceKm = haversineKm(lat, lng, site.lat, site.lng);
        if (distanceKm <= radiusKm) out.push({ site, distanceKm });
      }
    }
    out.sort((a, b) => a.distanceKm - b.distanceKm || (a.site.id < b.site.id ? -1 : 1));
    return out;
  }

  /** Sites within `radiusKm` of a point, nearest first. */
  async loadSitesNear(
    lat: number,
    lng: number,
    radiusKm: number,
    options: LoadNearOptions = {},
  ): Promise<SiteRecord[]> {
    const near = await this.loadSitesNearWithDistance(lat, lng, radiusKm, options);
    return near.map((n) => n.site);
  }

  /** Drop every cached shard, manifest and changelog. */
  clear(): void {
    this.shards.clear();
    this.inFlight.clear();
    this.metaPromise = null;
    this.changelogPromise = null;
    this.meta = null;
    this.available = null;
  }

  /** Number of shards currently held in memory (including known-missing markers). */
  get cachedShardCount(): number {
    return this.shards.size;
  }
}

/* -------------------------------------------------------------------------- */
/* Default instance                                                           */
/* -------------------------------------------------------------------------- */

let defaultStore: ShardStore | null = null;

/** The app-wide store, created on first use against Vite's `BASE_URL`. */
export function getShardStore(): ShardStore {
  if (!defaultStore) defaultStore = new ShardStore();
  return defaultStore;
}

export function loadMeta(options?: { force?: boolean }): Promise<DatasetMeta> {
  return getShardStore().loadMeta(options);
}

export function loadChangelog(options?: { force?: boolean }): Promise<ChangelogData> {
  return getShardStore().loadChangelog(options);
}

export function loadShard(shardKey: string): Promise<ShardFile | null> {
  return getShardStore().loadShard(shardKey);
}

export function loadSite(siteId: string, shardKey: string): Promise<SiteRecord | null> {
  return getShardStore().loadSite(siteId, shardKey);
}

export function loadSitesNear(
  lat: number,
  lng: number,
  radiusKm: number,
  options?: LoadNearOptions,
): Promise<SiteRecord[]> {
  return getShardStore().loadSitesNear(lat, lng, radiusKm, options);
}

export function loadSitesNearWithDistance(
  lat: number,
  lng: number,
  radiusKm: number,
  options?: LoadNearOptions,
): Promise<NearbySite[]> {
  return getShardStore().loadSitesNearWithDistance(lat, lng, radiusKm, options);
}

/** Resolve a dataset-relative path (e.g. `data/towers.pmtiles`) against the deployment base. */
export function resolveDataUrl(path: string): string {
  return getShardStore().resolveUrl(path);
}
