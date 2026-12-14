/**
 * Map filter state and the MapLibre expressions derived from it. The tower
 * tiles carry comma-wrapped lists (`",bell,rogers,"`), so membership is a
 * substring test the GPU-side filter can evaluate without a round trip.
 *
 * Fixed wireless is a layer of its own. Sites without mobile cells carry
 * `fwaOnly` (and `carriers = ",fwa,"`, so no carrier can match them) and
 * sectors built from fixed wireless cells carry `fwa`. Both are hidden unless
 * `filters.fwa` is on; when it is, they are shown alongside whatever carriers
 * are selected and still obey the technology, band, outdoor and recent filters.
 */
import type { ExpressionSpecification, FilterSpecification } from 'maplibre-gl';
import { BANDS, CARRIERS, CARRIER_IDS, FWA_COLOR, expandCarriersWithMocn } from '../data/carriers';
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
  /** Show fixed wireless and private network sites. Off by default. */
  fwa: boolean;
}

export const DEFAULT_FILTERS: FilterState = {
  carriers: [],
  mocn: true,
  tech: 'all',
  bands: [],
  outdoorOnly: false,
  recentOnly: false,
  fwa: false,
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
    (filters.recentOnly ? 1 : 0) +
    (filters.fwa ? 1 : 0)
  );
}

const RECENT: unknown[] = ['in', ['get', 'status'], ['literal', ['new', 'upgraded']]];
/** Tower feature of a site with no mobile cells. Absent on older tiles, which then count as mobile. */
const FWA_ONLY_SITE: unknown[] = ['==', ['get', 'fwaOnly'], true];
const MOBILE_SITE: unknown[] = ['!=', ['get', 'fwaOnly'], true];
/** Sector feature built from fixed wireless cells. */
const FWA_SECTOR: unknown[] = ['==', ['get', 'fwa'], true];
const MOBILE_SECTOR: unknown[] = ['!=', ['get', 'fwa'], true];

function towerClauses(filters: FilterState): unknown[] {
  const clauses: unknown[] = [];
  const carriers = effectiveCarriers(filters);
  if (!filters.fwa) clauses.push(MOBILE_SITE);
  if (carriers.length) {
    clauses.push([
      'any',
      ...carriers.map((id) => ['in', `,${id},`, ['get', 'carriers']]),
      // A carrier selection never matches a fixed wireless site; the switch adds them back.
      ...(filters.fwa ? [FWA_ONLY_SITE] : []),
    ]);
  }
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
 * Filter for the `sectors` tile layer. Sector polygons carry a carrier, a
 * band group, the fixed wireless flag and their site's change status; they do
 * not know whether the site is outdoor, so that filter cannot apply to them.
 */
export function sectorFilter(filters: FilterState, excludeSiteId: string | null): FilterSpecification | null {
  const clauses: unknown[] = [];
  const carriers = effectiveCarriers(filters);
  if (!filters.fwa) clauses.push(MOBILE_SECTOR);
  if (carriers.length) {
    const selected = ['in', ['get', 'carrier'], ['literal', carriers]];
    // A fixed wireless sector keeps its owner as `carrier`, so it has to be excluded by flag.
    clauses.push(filters.fwa ? ['any', ['all', MOBILE_SECTOR, selected], FWA_SECTOR] : selected);
  }
  if (filters.recentOnly) clauses.push(RECENT);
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

const TOWER_FWA_FILL = '#ffffff';
const TOWER_STROKE = '#ffffff';

/**
 * Tower circle colour. Normally the site's primary carrier; with a carrier
 * selection active, the first selected carrier present on the site, so a
 * shared tower shows in the colour of the network being looked at. A fixed
 * wireless site is a hollow ring: white here, coloured by {@link towerStrokeColor}.
 */
export function towerColor(filters: FilterState): ExpressionSpecification {
  const carriers = effectiveCarriers(filters);
  const cases: unknown[] = ['case', FWA_ONLY_SITE, TOWER_FWA_FILL];
  for (const id of carriers) cases.push(['in', `,${id},`, ['get', 'carriers']], CARRIERS[id].color);
  cases.push(CARRIER_COLOR_BY_PRIMARY);
  return cases as unknown as ExpressionSpecification;
}

/** Tower outline: white around a carrier dot, the fixed wireless colour around a hollow one. */
export function towerStrokeColor(): ExpressionSpecification {
  return ['case', FWA_ONLY_SITE, FWA_COLOR, TOWER_STROKE] as unknown as ExpressionSpecification;
}

/**
 * Zoom-interpolated number that differs for fixed wireless sites. Each stop is
 * `[zoom, mobileValue, fwaValue]`; the zoom interpolation has to stay outermost.
 */
export function towerNumberByZoom(stops: ReadonlyArray<readonly [number, number, number]>): ExpressionSpecification {
  return [
    'interpolate',
    ['linear'],
    ['zoom'],
    ...stops.flatMap(([zoom, mobile, fwa]) => [zoom, mobile === fwa ? mobile : ['case', FWA_ONLY_SITE, fwa, mobile]]),
  ] as unknown as ExpressionSpecification;
}

/**
 * Sector colour. Fixed wireless sectors take the fixed wireless colour when
 * colouring by carrier; by band they keep their band colour like any other.
 */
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
    'case',
    FWA_SECTOR,
    FWA_COLOR,
    [
      'match',
      ['get', 'carrier'],
      ...CARRIER_IDS.filter((id) => id !== 'other').flatMap((id) => [id, CARRIERS[id].color]),
      CARRIERS.other.color,
    ],
  ] as unknown as ExpressionSpecification;
}
