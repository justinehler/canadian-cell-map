import { describe, expect, it } from 'vitest';
import type { DatasetMeta, ShardFile, SiteRecord } from '../../types/tower';
import {
  ShardStore,
  ShardStoreError,
  boundsAround,
  getShardKey,
  normalizeBaseUrl,
  parseShardKey,
  shardKeysForBounds,
  shardKeysNear,
} from '../shardStore';

function site(id: string, lat: number, lng: number): SiteRecord {
  return { id, lat, lng, cells: [] } as unknown as SiteRecord;
}

function shard(key: string, sites: SiteRecord[]): ShardFile {
  return { shard: key, sites: Object.fromEntries(sites.map((s) => [s.id, s])) };
}

function meta(availableShards: string[], generatedAt = '2026-12-01T00:00:00Z'): DatasetMeta {
  return { generatedAt, shardStepDeg: 0.25, availableShards } as unknown as DatasetMeta;
}

interface FakeServer {
  fetchImpl: typeof fetch;
  requests: string[];
  count(fragment: string): number;
}

/** In-memory static host: maps URL paths (query stripped) to JSON bodies or HTTP statuses. */
function fakeServer(files: Record<string, unknown>, statuses: Record<string, number> = {}, delayMs = 0): FakeServer {
  const requests: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requests.push(url);
    if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs));
    const path = url.split('?')[0];
    if (statuses[path]) return new Response('error', { status: statuses[path] });
    if (!(path in files)) return new Response('not found', { status: 404 });
    return new Response(JSON.stringify(files[path]), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, requests, count: (fragment) => requests.filter((r) => r.includes(fragment)).length };
}

describe('shard grid', () => {
  it('keys coordinates on a 0.25° grid', () => {
    expect(getShardKey(45.3, -75.7)).toBe('181_-303');
    expect(getShardKey(45.0, -75.0)).toBe('180_-300');
    expect(getShardKey(45.2499, -75.0001)).toBe('180_-301');
    expect(getShardKey(-0.1, 0.1)).toBe('-1_0');
    expect(getShardKey(49.2827, -123.1207)).toBe('197_-493');
  });

  it('round-trips keys to bounds', () => {
    expect(parseShardKey('181_-303')).toEqual({ latIndex: 181, lngIndex: -303, south: 45.25, west: -75.75, north: 45.5, east: -75.5 });
    expect(parseShardKey('nope')).toBeNull();
    expect(parseShardKey('1_2_3')).toBeNull();
    for (const [lat, lng] of [
      [43.65, -79.38],
      [53.5461, -113.4938],
      [60.72, -135.05],
    ]) {
      const b = parseShardKey(getShardKey(lat, lng))!;
      expect(lat).toBeGreaterThanOrEqual(b.south);
      expect(lat).toBeLessThan(b.north);
      expect(lng).toBeGreaterThanOrEqual(b.west);
      expect(lng).toBeLessThan(b.east);
    }
  });

  it('enumerates the shards covering a box or a radius', () => {
    expect(shardKeysForBounds(45.1, -75.6, 45.3, -75.4)).toEqual(['180_-303', '180_-302', '181_-303', '181_-302']);
    expect(shardKeysForBounds(45.1, -75.4, 45.1, -75.4)).toEqual(['180_-302']);
    const near = shardKeysNear(45.3, -75.7, 35);
    expect(near).toContain(getShardKey(45.3, -75.7));
    // A point 35 km away in each cardinal direction is covered.
    const b = boundsAround(45.3, -75.7, 35);
    expect(near).toContain(getShardKey(b.north, -75.7));
    expect(near).toContain(getShardKey(b.south, -75.7));
    expect(near).toContain(getShardKey(45.3, b.east));
    expect(near).toContain(getShardKey(45.3, b.west));
    expect((b.north - b.south) * 110.574).toBeCloseTo(70, 0);
    // The box is wider in degrees of longitude at high latitude.
    const arctic = boundsAround(68, -133, 35);
    expect(arctic.east - arctic.west).toBeGreaterThan(b.east - b.west);
    expect(near.length).toBeLessThan(40);
  });
});

describe('base path', () => {
  it('normalises the deployment base', () => {
    expect(normalizeBaseUrl('/')).toBe('/');
    expect(normalizeBaseUrl('/cell-map')).toBe('/cell-map/');
    expect(normalizeBaseUrl('/cell-map/')).toBe('/cell-map/');
    expect(normalizeBaseUrl('')).toBe('/');
    expect(normalizeBaseUrl(undefined)).toBe('/');
    expect(normalizeBaseUrl('https://example.test/app')).toBe('https://example.test/app/');
  });

  it('resolves dataset paths under a sub-path deployment', async () => {
    const server = fakeServer({ '/cell-map/data/meta.json': meta([]) });
    const store = new ShardStore({ baseUrl: '/cell-map', fetchImpl: server.fetchImpl });
    expect(store.resolveUrl('data/meta.json')).toBe('/cell-map/data/meta.json');
    expect(store.resolveUrl('/data/towers.pmtiles')).toBe('/cell-map/data/towers.pmtiles');
    await store.loadMeta();
    expect(server.requests).toEqual(['/cell-map/data/meta.json']);
    expect(new ShardStore({ fetchImpl: server.fetchImpl }).resolveUrl('data/meta.json')).toBe('/data/meta.json');
  });
});

describe('ShardStore', () => {
  const key = getShardKey(45.3, -75.7); // 181_-303
  const neighbourKey = getShardKey(45.3, -75.4); // 181_-302
  const files = {
    '/data/meta.json': meta([key, neighbourKey]),
    '/data/changelog.json': { months: [] },
    [`/data/shards/${key}.json`]: shard(key, [site('a', 45.3, -75.7), site('b', 45.35, -75.72), site('c', 45.45, -75.55)]),
    [`/data/shards/${neighbourKey}.json`]: shard(neighbourKey, [site('d', 45.31, -75.45), site('e', 45.49, -75.26)]),
  };

  it('caches the manifest and changelog', async () => {
    const server = fakeServer(files, {}, 2);
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl });
    expect(store.hasShard(key)).toBeNull();
    const [m1, m2] = await Promise.all([store.loadMeta(), store.loadMeta()]);
    expect(m1).toBe(m2);
    expect(await store.loadMeta()).toBe(m1);
    expect(server.count('meta.json')).toBe(1);
    expect(store.hasShard(key)).toBe(true);
    expect(store.hasShard('0_0')).toBe(false);

    const c1 = await store.loadChangelog();
    expect(await store.loadChangelog()).toBe(c1);
    expect(server.count('changelog.json')).toBe(1);

    await store.loadMeta({ force: true });
    expect(server.count('meta.json')).toBe(2);
  });

  it('shares in-flight shard requests and caches the result', async () => {
    const server = fakeServer(files, {}, 2);
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl });
    const [s1, s2, s3] = await Promise.all([store.loadShard(key), store.loadShard(key), store.loadShard(key)]);
    expect(s1).toBe(s2);
    expect(s2).toBe(s3);
    expect(Object.keys(s1!.sites)).toEqual(['a', 'b', 'c']);
    expect(await store.loadShard(key)).toBe(s1);
    expect(server.count('/shards/')).toBe(1);
    // Shard URLs carry the dataset version so a new publish is never served stale.
    expect(server.requests.find((r) => r.includes('/shards/'))).toBe(`/data/shards/${key}.json?v=2026-12-01T00%3A00%3A00Z`);
  });

  it('never requests shards the manifest does not list', async () => {
    const server = fakeServer(files);
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl });
    expect(await store.loadShard('100_100')).toBeNull();
    expect(await store.loadSite('a', '100_100')).toBeNull();
    expect(server.count('/shards/')).toBe(0);
  });

  it('loads a site by id', async () => {
    const server = fakeServer(files);
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl });
    expect((await store.loadSite('b', key))!.id).toBe('b');
    expect(await store.loadSite('missing', key)).toBeNull();
    expect(server.count('/shards/')).toBe(1);
  });

  it('returns nearby sites sorted by distance without a single 404', async () => {
    const server = fakeServer(files);
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl });
    const near = await store.loadSitesNearWithDistance(45.3, -75.7, 25);
    expect(near.map((n) => n.site.id)).toEqual(['a', 'b', 'd', 'c']);
    expect(near[0].distanceKm).toBe(0);
    const distances = near.map((n) => n.distanceKm);
    expect(distances).toEqual([...distances].sort((x, y) => x - y));
    expect(distances.every((d) => d <= 25)).toBe(true);
    // 'e' is ~40 km away.
    expect((await store.loadSitesNear(45.3, -75.7, 45)).map((s) => s.id)).toEqual(['a', 'b', 'd', 'c', 'e']);
    expect((await store.loadSitesNear(45.3, -75.7, 3)).map((s) => s.id)).toEqual(['a']);
    // Only the two published shards were requested, once each, out of the dozens the radius touches.
    expect(server.count('/shards/')).toBe(2);
    expect(shardKeysNear(45.3, -75.7, 45).length).toBeGreaterThan(10);
  });

  it('evicts the least recently used shard', async () => {
    const keys = ['1_1', '1_2', '1_3'];
    const many: Record<string, unknown> = { '/data/meta.json': meta(keys) };
    for (const k of keys) many[`/data/shards/${k}.json`] = shard(k, [site(`s${k}`, 0.3, 0.3)]);
    const server = fakeServer(many);
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl, maxCachedShards: 2 });
    await store.loadShard('1_1');
    await store.loadShard('1_2');
    await store.loadShard('1_1'); // refresh 1_1
    await store.loadShard('1_3'); // evicts 1_2
    expect(store.cachedShardCount).toBe(2);
    await store.loadShard('1_1');
    expect(server.count('1_1.json')).toBe(1);
    await store.loadShard('1_2');
    expect(server.count('1_2.json')).toBe(2);
  });

  it('treats a missing shard file as empty and remembers it', async () => {
    const server = fakeServer({ '/data/meta.json': meta(['5_5']) });
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl });
    expect(await store.loadShard('5_5')).toBeNull();
    expect(await store.loadShard('5_5')).toBeNull();
    expect(server.count('5_5.json')).toBe(1);
  });

  it('rejects on server errors and retries afterwards', async () => {
    const statuses: Record<string, number> = { [`/data/shards/${key}.json`]: 500 };
    const server = fakeServer(files, statuses);
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl });
    await expect(store.loadShard(key)).rejects.toBeInstanceOf(ShardStoreError);
    await expect(store.loadShard(key)).rejects.toMatchObject({ status: 500 });
    delete statuses[`/data/shards/${key}.json`];
    expect((await store.loadShard(key))!.shard).toBe(key);

    const broken = new ShardStore({ baseUrl: '/', fetchImpl: fakeServer({}, { '/data/meta.json': 503 }).fetchImpl });
    await expect(broken.loadMeta()).rejects.toMatchObject({ name: 'ShardStoreError', status: 503 });
    const missing = new ShardStore({ baseUrl: '/', fetchImpl: fakeServer({}).fetchImpl });
    await expect(missing.loadMeta()).rejects.toMatchObject({ status: 404 });
    await expect(missing.loadSitesNear(45, -75, 10)).rejects.toBeInstanceOf(ShardStoreError);
  });

  it('drops cached shards when a new dataset is published', async () => {
    const live: Record<string, unknown> = { ...files };
    const server = fakeServer(live);
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl });
    await store.loadShard(key);
    expect(store.cachedShardCount).toBe(1);
    live['/data/meta.json'] = meta([key], '2027-01-01T00:00:00Z');
    await store.loadMeta({ force: true });
    expect(store.cachedShardCount).toBe(0);
    expect(store.hasShard(neighbourKey)).toBe(false);
    await store.loadShard(key);
    expect(server.requests[server.requests.length - 1]).toContain('v=2027-01-01');
  });

  it('honours an abort signal', async () => {
    const server = fakeServer(files, {}, 2);
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl });
    const controller = new AbortController();
    const pending = store.loadSitesNear(45.3, -75.7, 25, { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    // The store is still usable.
    expect((await store.loadSitesNear(45.3, -75.7, 3)).map((s) => s.id)).toEqual(['a']);
  });

  it('clears everything on request', async () => {
    const server = fakeServer(files);
    const store = new ShardStore({ baseUrl: '/', fetchImpl: server.fetchImpl });
    await store.loadShard(key);
    store.clear();
    expect(store.cachedShardCount).toBe(0);
    expect(store.hasShard(key)).toBeNull();
    await store.loadShard(key);
    expect(server.count('meta.json')).toBe(2);
  });
});
