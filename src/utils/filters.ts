/**
 * Map filter state and the MapLibre expressions derived from it. The tower
 * tiles carry comma-wrapped lists (`",bell,rogers,"`), so membership is a
 * substring test the GPU-side filter can evaluate without a round trip.
 */
import type { ExpressionSpecification, FilterSpecification } from 'maplibre-gl';
import { BANDS, CARRIERS, CARRIER_IDS, expandCarriersWithMocn } from '../data/carriers';
import type { BandGroup, BandMhz, CarrierId } from '../types/tower';

export type TechFilter = 'all' | '5g' | 'mid';
export type BasemapId = 'map' | 'topo' | 'satellite';
export type SectorColorMode = 'carrier' | 'band';

export interface FilterState {
  /** Selected carriers; empty means every carrier. */
  carriers: CarrierId[];
  /** Treat Bell and Telus as one network. */
  mocn: boolean;
  tech: TechFilter;
  /** Selected band buckets; empty means every band. */
  bands: BandMhz[];
  outdoorOnly: boolean;
  recentOnly: boolean;
}

export const DEFAULT_FILTERS: FilterState = {
  carriers: [],
  mocn: true,
  tech: 'all',
  bands: [],
  outdoorOnly: false,
  recentOnly: false,
};

export const BAND_GROUP_COLORS: Readonly<Record<BandGroup, string>> = {
  low: BANDS[700].color,
  mid: BANDS[2100].color,
  high: BANDS[3500].color,
};

export const BAND_GROUP_SHORT: Readonly<Record<BandGroup, string>> = {
  low: 'Low',
  mid: 'Mid',
  high: '3500+',
};

/** Licensees whose sites match the carrier selection; empty when nothing is selected. */
export function effectiveCarriers(filters: Pick<FilterState, 'carriers' | 'mocn'>): CarrierId[] {
  return filters.carriers.length ? expandCarriersWithMocn(filters.carriers, filters.mocn) : [];
}

export function activeFilterCount(filters: FilterState): number {
  return (
    filters.carriers.length +
    filters.bands.length +
    (filters.tech !== 'all' ? 1 : 0) +
    (filters.outdoorOnly ? 1 : 0) +
    (filters.recentOnly ? 1 : 0)
  );
}

const RECENT: unknown[] = ['in', ['get', 'status'], ['literal', ['new', 'upgraded']]];

function towerClauses(filters: FilterState): unknown[] {
  const clauses: unknown[] = [];
  const carriers = effectiveCarriers(filters);
  if (carriers.length) clauses.push(['any', ...carriers.map((id) => ['in', `,${id},`, ['get', 'carriers']])]);
  if (filters.tech === '5g') clauses.push(['==', ['get', 'has5g'], true]);
  if (filters.tech === 'mid') clauses.push(['==', ['get', 'hasMid5g'], true]);
  if (filters.bands.length) clauses.push(['any', ...filters.bands.map((b) => ['in', `,${b},`, ['get', 'bands']])]);
  if (filters.outdoorOnly) clauses.push(['==', ['get', 'outdoor'], true]);
  if (filters.recentOnly) clauses.push(RECENT);
  return clauses;
}

function combine(clauses: unknown[]): FilterSpecification | null {
  if (!clauses.length) return null;
  return ['all', ...clauses] as unknown as FilterSpecification;
}

/** Filter for the `towers` tile layer; null shows everything. */
export function towerFilter(filters: FilterState): FilterSpecification | null {
  return combine(towerClauses(filters));
}

/** Filter for the ring drawn around new and upgraded sites. */
export function recentTowerFilter(filters: FilterState): FilterSpecification {
  return ['all', ...towerClauses({ ...filters, recentOnly: false }), RECENT] as unknown as FilterSpecification;
}

/**
 * Filter for the `sectors` tile layer. Sector polygons carry a carrier and a
 * band group only, so outdoor and recent-change filters cannot apply to them.
 */
export function sectorFilter(filters: FilterState, excludeSiteId: string | null): FilterSpecification | null {
  const clauses: unknown[] = [];
  const carriers = effectiveCarriers(filters);
  if (carriers.length) clauses.push(['in', ['get', 'carrier'], ['literal', carriers]]);
  if (filters.tech === '5g') clauses.push(['==', ['get', 'has5g'], true]);
  if (filters.tech === 'mid') {
    clauses.push(['==', ['get', 'has5g'], true]);
    clauses.push(['==', ['get', 'bandGroup'], 'high']);
  }
  if (filters.bands.length) {
    const groups = [...new Set(filters.bands.map((b) => BANDS[b].group))];
    clauses.push(['in', ['get', 'bandGroup'], ['literal', groups]]);
  }
  if (excludeSiteId) clauses.push(['!=', ['get', 'siteId'], excludeSiteId]);
  return combine(clauses);
}

const CARRIER_COLOR_BY_PRIMARY: unknown[] = [
  'match',
  ['get', 'primary'],
  ...CARRIER_IDS.filter((id) => id !== 'other').flatMap((id) => [id, CARRIERS[id].color]),
  CARRIERS.other.color,
];

/**
 * Tower circle colour. Normally the site's primary carrier; with a carrier
 * selection active, the first selected carrier present on the site, so a
 * shared tower shows in the colour of the network being looked at.
 */
export function towerColor(filters: FilterState): ExpressionSpecification {
  const carriers = effectiveCarriers(filters);
  if (!carriers.length) return CARRIER_COLOR_BY_PRIMARY as unknown as ExpressionSpecification;
  const cases: unknown[] = ['case'];
  for (const id of carriers) cases.push(['in', `,${id},`, ['get', 'carriers']], CARRIERS[id].color);
  cases.push(CARRIER_COLOR_BY_PRIMARY);
  return cases as unknown as ExpressionSpecification;
}

export function sectorColor(mode: SectorColorMode): ExpressionSpecification {
  if (mode === 'band') {
    return [
      'match',
      ['get', 'bandGroup'],
      'low',
      BAND_GROUP_COLORS.low,
      'mid',
      BAND_GROUP_COLORS.mid,
      'high',
      BAND_GROUP_COLORS.high,
      CARRIERS.other.color,
    ] as unknown as ExpressionSpecification;
  }
  return [
    'match',
    ['get', 'carrier'],
    ...CARRIER_IDS.filter((id) => id !== 'other').flatMap((id) => [id, CARRIERS[id].color]),
    CARRIERS.other.color,
  ] as unknown as ExpressionSpecification;
}
