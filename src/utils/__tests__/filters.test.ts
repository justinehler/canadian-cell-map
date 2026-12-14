/**
 * The map filters and paint expressions, run through MapLibre's own
 * evaluator against features shaped like the ones in `towers.pmtiles`.
 */
import { expression, featureFilter, validateStyleMin } from '@maplibre/maplibre-gl-style-spec';
import type { ExpressionSpecification, FilterSpecification } from 'maplibre-gl';
import { describe, expect, it } from 'vitest';
import { CARRIERS, FWA_COLOR } from '../../data/carriers';
import {
  DEFAULT_FILTERS,
  type FilterState,
  activeFilterCount,
  recentTowerFilter,
  sectorColor,
  sectorFilter,
  towerColor,
  towerFilter,
  towerNumberByZoom,
  towerStrokeColor,
} from '../filters';
import { buildQuery, parseUrlState } from '../urlState';

type Props = Record<string, unknown>;

const TOWERS: Record<string, Props> = {
  bell: { id: 'bell', primary: 'bell', carriers: ',bell,telus,', bands: ',700,2100,3500,', has5g: true, hasMid5g: true, outdoor: true, status: '', hasFwa: false, fwaOnly: false },
  rogers: { id: 'rogers', primary: 'rogers', carriers: ',rogers,', bands: ',700,2100,', has5g: false, hasMid5g: false, outdoor: true, status: 'new', hasFwa: false, fwaOnly: false },
  // A Bell tower that also carries Wireless Home Internet: a mobile site like any other.
  mixed: { id: 'mixed', primary: 'bell', carriers: ',bell,', bands: ',700,1900,', has5g: false, hasMid5g: false, outdoor: true, status: '', hasFwa: true, fwaOnly: false },
  // Whitehead, NS: Rogers-owned Seaside Wireless, nothing a phone can use.
  seaside: { id: 'seaside', primary: 'fwa', carriers: ',fwa,', bands: ',3500,3800,', has5g: false, hasMid5g: false, outdoor: true, status: '', hasFwa: true, fwaOnly: true, fwaNetwork: 'Seaside Wireless' },
  xplore: { id: 'xplore', primary: 'fwa', carriers: ',fwa,', bands: ',2500,3500,', has5g: true, hasMid5g: true, outdoor: true, status: 'upgraded', hasFwa: true, fwaOnly: true, fwaNetwork: 'Xplore' },
  // Built before the fixed wireless split: no flags at all.
  legacy: { id: 'legacy', primary: 'telus', carriers: ',telus,', bands: ',850,', has5g: false, hasMid5g: false, outdoor: false, status: '' },
};

const SECTORS: Record<string, Props> = {
  bellMid: { id: 'bellMid', siteId: 'bell', carrier: 'bell', bandGroup: 'mid', has5g: false, fwa: false, status: '' },
  rogersLow: { id: 'rogersLow', siteId: 'rogers', carrier: 'rogers', bandGroup: 'low', has5g: false, fwa: false, status: 'new' },
  bellWhi: { id: 'bellWhi', siteId: 'mixed', carrier: 'bell', bandGroup: 'high', has5g: false, fwa: true, status: '' },
  seaside: { id: 'seaside', siteId: 'seaside', carrier: 'rogers', bandGroup: 'high', has5g: false, fwa: true, status: '' },
  xplore: { id: 'xplore', siteId: 'xplore', carrier: 'other', bandGroup: 'high', has5g: true, fwa: true, status: 'upgraded' },
  legacy: { id: 'legacy', siteId: 'legacy', carrier: 'telus', bandGroup: 'low', has5g: false },
};

function filters(overrides: Partial<FilterState> = {}): FilterState {
  return { ...DEFAULT_FILTERS, ...overrides };
}

function shown(filter: FilterSpecification | null, features: Record<string, Props>, geometry: 'Point' | 'Polygon'): string[] {
  const type = geometry === 'Point' ? 1 : 3;
  const test = filter ? featureFilter(filter).filter : () => true;
  return Object.values(features)
    .filter((properties) => test({ zoom: 12 }, { type, properties }))
    .map((properties) => String(properties.id))
    .sort();
}

const towers = (state: FilterState) => shown(towerFilter(state), TOWERS, 'Point');
const sectors = (state: FilterState, exclude: string | null = null) => shown(sectorFilter(state, exclude), SECTORS, 'Polygon');

function paint(value: ExpressionSpecification, type: 'color' | 'number', properties: Props, zoom = 12): unknown {
  const parsed = expression.createPropertyExpression(value, {
    type,
    'property-type': 'data-driven',
    expression: { interpolated: true, parameters: ['zoom', 'feature'] },
  } as Parameters<typeof expression.createPropertyExpression>[1]);
  if (parsed.result === 'error') throw new Error(parsed.value.map((e) => e.message).join('; '));
  const out = parsed.value.evaluate({ zoom }, { type: 1, properties } as never);
  return type === 'color' ? String(out) : out;
}

const rgba = (hex: string) => paint(['to-color', hex] as unknown as ExpressionSpecification, 'color', {});

describe('fixed wireless filter', () => {
  it('is off by default and hides fixed wireless sites and sectors', () => {
    expect(DEFAULT_FILTERS.fwa).toBe(false);
    expect(towers(filters())).toEqual(['bell', 'legacy', 'mixed', 'rogers']);
    expect(sectors(filters())).toEqual(['bellMid', 'legacy', 'rogersLow']);
  });

  it('shows them when switched on', () => {
    expect(towers(filters({ fwa: true }))).toEqual(['bell', 'legacy', 'mixed', 'rogers', 'seaside', 'xplore']);
    expect(sectors(filters({ fwa: true }))).toEqual(['bellMid', 'bellWhi', 'legacy', 'rogersLow', 'seaside', 'xplore']);
    expect(towerFilter(filters({ fwa: true }))).toBeNull();
  });

  it('never matches a fixed wireless site to the carrier that owns it', () => {
    const rogers = filters({ carriers: ['rogers'] });
    expect(towers(rogers)).toEqual(['rogers']);
    expect(sectors(rogers)).toEqual(['rogersLow']);
    // Bell selected with MOCN: Bell and Telus mobile towers, not the Wireless Home Internet sector.
    const bell = filters({ carriers: ['bell'] });
    expect(towers(bell)).toEqual(['bell', 'legacy', 'mixed']);
    expect(sectors(bell)).toEqual(['bellMid', 'legacy']);
  });

  it('adds fixed wireless to a carrier selection when switched on', () => {
    const state = filters({ carriers: ['rogers'], fwa: true });
    expect(towers(state)).toEqual(['rogers', 'seaside', 'xplore']);
    expect(sectors(state)).toEqual(['bellWhi', 'rogersLow', 'seaside', 'xplore']);
  });

  it('keeps the other filters working on fixed wireless', () => {
    expect(towers(filters({ fwa: true, recentOnly: true }))).toEqual(['rogers', 'xplore']);
    expect(towers(filters({ fwa: true, bands: [3800] }))).toEqual(['seaside']);
    expect(towers(filters({ fwa: true, tech: '5g' }))).toEqual(['bell', 'xplore']);
    expect(towers(filters({ fwa: true, outdoorOnly: true }))).not.toContain('legacy');
    expect(shown(recentTowerFilter(filters()), TOWERS, 'Point')).toEqual(['rogers']);
    expect(shown(recentTowerFilter(filters({ fwa: true })), TOWERS, 'Point')).toEqual(['rogers', 'xplore']);
  });

  it('applies the recent filter to sectors', () => {
    expect(sectors(filters({ recentOnly: true }))).toEqual(['rogersLow']);
    expect(sectors(filters({ recentOnly: true, fwa: true }))).toEqual(['rogersLow', 'xplore']);
    expect(sectors(filters({ fwa: true }), 'seaside')).not.toContain('seaside');
  });

  it('counts as an active filter and round-trips through the URL', () => {
    expect(activeFilterCount(filters())).toBe(0);
    expect(activeFilterCount(filters({ fwa: true }))).toBe(1);
    expect(parseUrlState('').filters.fwa).toBe(false);
    expect(parseUrlState('?fwa=1').filters.fwa).toBe(true);
    expect(parseUrlState('?fwa=0').filters.fwa).toBe(false);

    const base = parseUrlState('?lat=45.22&lng=-61.18&zoom=12');
    const on = buildQuery({ ...base, filters: filters({ fwa: true }) });
    expect(new URLSearchParams(on).get('fwa')).toBe('1');
    expect(parseUrlState(on).filters.fwa).toBe(true);
    expect(new URLSearchParams(buildQuery({ ...base, filters: filters() })).has('fwa')).toBe(false);
  });
});

describe('fixed wireless paint', () => {
  it('draws a fixed wireless site as a stone ring, whatever carrier is selected', () => {
    for (const state of [filters({ fwa: true }), filters({ fwa: true, carriers: ['rogers'] })]) {
      expect(paint(towerColor(state), 'color', TOWERS.seaside)).toBe(rgba('#ffffff'));
      expect(paint(towerColor(state), 'color', TOWERS.rogers)).toBe(rgba(CARRIERS.rogers.color));
    }
    expect(paint(towerColor(filters()), 'color', TOWERS.mixed)).toBe(rgba(CARRIERS.bell.color));
    expect(paint(towerColor(filters()), 'color', TOWERS.legacy)).toBe(rgba(CARRIERS.telus.color));
    expect(paint(towerStrokeColor(), 'color', TOWERS.seaside)).toBe(rgba(FWA_COLOR));
    expect(paint(towerStrokeColor(), 'color', TOWERS.mixed)).toBe(rgba('#ffffff'));
    expect(paint(towerStrokeColor(), 'color', TOWERS.legacy)).toBe(rgba('#ffffff'));
  });

  it('interpolates sizes by zoom separately for fixed wireless sites', () => {
    const size = towerNumberByZoom([
      [4, 2, 1],
      [12, 6, 3],
      [16, 8, 8],
    ]);
    expect(paint(size, 'number', TOWERS.bell, 8)).toBeCloseTo(4);
    expect(paint(size, 'number', TOWERS.seaside, 8)).toBeCloseTo(2);
    expect(paint(size, 'number', TOWERS.legacy, 12)).toBeCloseTo(6);
    expect(paint(size, 'number', TOWERS.seaside, 16)).toBeCloseTo(8);
  });

  it('colours fixed wireless sectors apart from their owner', () => {
    expect(paint(sectorColor('carrier'), 'color', SECTORS.seaside)).toBe(rgba(FWA_COLOR));
    expect(paint(sectorColor('carrier'), 'color', SECTORS.bellWhi)).toBe(rgba(FWA_COLOR));
    expect(paint(sectorColor('carrier'), 'color', SECTORS.rogersLow)).toBe(rgba(CARRIERS.rogers.color));
    expect(paint(sectorColor('carrier'), 'color', SECTORS.legacy)).toBe(rgba(CARRIERS.telus.color));
    expect(paint(sectorColor('band'), 'color', SECTORS.seaside)).toBe(paint(sectorColor('band'), 'color', { bandGroup: 'high' }));
  });

  it('produces a style MapLibre accepts', () => {
    const state = filters({ fwa: true, carriers: ['rogers'], recentOnly: true, bands: [3500], tech: '5g' });
    const size = towerNumberByZoom([
      [4, 2, 1],
      [12, 6, 3],
    ]);
    const errors = validateStyleMin({
      version: 8,
      sources: { towers: { type: 'vector', url: 'pmtiles://towers.pmtiles' } },
      layers: [
        {
          id: 'towers',
          type: 'circle',
          source: 'towers',
          'source-layer': 'towers',
          filter: towerFilter(state) as FilterSpecification,
          paint: {
            'circle-color': towerColor(state),
            'circle-stroke-color': towerStrokeColor(),
            'circle-radius': size,
            'circle-stroke-width': size,
          },
        },
        { id: 'recent', type: 'circle', source: 'towers', 'source-layer': 'towers', filter: recentTowerFilter(state) },
        {
          id: 'sectors',
          type: 'fill',
          source: 'towers',
          'source-layer': 'sectors',
          filter: sectorFilter(state, 'NS-4522417-6118440') as FilterSpecification,
          paint: { 'fill-color': sectorColor('carrier') },
        },
        { id: 'sectors-band', type: 'fill', source: 'towers', 'source-layer': 'sectors', paint: { 'fill-color': sectorColor('band') } },
      ],
    });
    expect(errors.map((e) => e.message)).toEqual([]);
  });
});
