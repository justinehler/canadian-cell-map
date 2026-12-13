/**
 * Shared fixtures for the RF and data tests: record factories and a
 * synthetic terrain source that renders an analytic elevation function into
 * real 256 px tiles, so tests exercise the same tile, cache and bilinear
 * sampling code the app uses.
 */
import type { CellRecord, SiteRecord } from '../../types/tower';
import { type TileLoader, TERRAIN_TILE_SIZE, TerrainStore } from '../terrain';

export function makeCell(overrides: Partial<CellRecord> = {}): CellRecord {
  return {
    carrier: 'bell',
    licensee: 'Bell Mobility Inc.',
    tech: 'LTE',
    cellId: '',
    pci: 1,
    txFreqMhz: 2140,
    rxFreqMhz: 1740,
    bandMhz: 2100,
    bwMhz: 20,
    txPowerDbm: 46,
    rawTxPower: 46,
    powerUnit: 'dBm',
    eirpDbm: 62,
    dlAllocPct: 100,
    antType: 'NAC',
    txAntCount: 4,
    rxAntCount: 4,
    antHeightM: 30,
    omni: false,
    azimuthDeg: 90,
    horizBwDeg: 65,
    vertBwDeg: 7,
    tiltDeg: -4,
    antGainDbi: 17,
    lineLossDb: 0.5,
    antMaker: 'Commscope',
    antModel: 'TEST-65',
    lastChanged: '2026-01-01',
    ...overrides,
  };
}

export function makeSite(cells: CellRecord[], overrides: Partial<SiteRecord> = {}): SiteRecord {
  const lat = overrides.lat ?? 51.0;
  const lng = overrides.lng ?? -114.0;
  return {
    id: 'site-1',
    shard: `${Math.floor(lat * 4)}_${Math.floor(lng * 4)}`,
    lat,
    lng,
    province: 'AB',
    location: '1 Test Road',
    siteType: 'O',
    structType: 'T',
    structHeightM: 35,
    carriers: [...new Set(cells.map((c) => c.carrier))],
    primaryCarrier: cells[0]?.carrier ?? 'other',
    techs: [...new Set(cells.map((c) => c.tech))],
    bands: [...new Set(cells.map((c) => c.bandMhz))].sort((a, b) => a - b),
    maxBwMhz: Math.max(0, ...cells.map((c) => c.bwMhz)),
    maxHeightM: Math.max(0, ...cells.map((c) => c.antHeightM)),
    cellCount: cells.length,
    sectorCount: new Set(cells.map((c) => c.azimuthDeg)).size,
    status: '',
    latestChange: '2026-01-01',
    cells,
    ...overrides,
  };
}

/** Tile loader that evaluates `elevationAt` at every pixel centre. */
export function syntheticTileLoader(
  elevationAt: (lat: number, lng: number) => number,
  onLoad?: (z: number, x: number, y: number) => void,
): TileLoader {
  return async (z, x, y) => {
    onLoad?.(z, x, y);
    const size = TERRAIN_TILE_SIZE;
    const world = size * 2 ** z;
    const tile = new Float32Array(size * size);
    for (let py = 0; py < size; py++) {
      const wy = (y * size + py + 0.5) / world;
      const lat = (Math.atan(Math.sinh(Math.PI * (1 - 2 * wy))) * 180) / Math.PI;
      for (let px = 0; px < size; px++) {
        const lng = ((x * size + px + 0.5) / world) * 360 - 180;
        tile[py * size + px] = elevationAt(lat, lng);
      }
    }
    return tile;
  };
}

export function syntheticTerrain(elevationAt: (lat: number, lng: number) => number, maxTiles = 64): TerrainStore {
  return new TerrainStore({ loader: syntheticTileLoader(elevationAt), maxTiles });
}

/** East–west offset in km of a longitude from a reference meridian at a latitude. */
export function eastKm(lng: number, lng0: number, lat0: number): number {
  return (lng - lng0) * 111.32 * Math.cos((lat0 * Math.PI) / 180);
}
