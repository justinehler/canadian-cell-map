/**
 * Permalink state: the map view, selection and filters round-trip through
 * the query string so a copied link reopens the same picture.
 */
import { BAND_LIST, CARRIER_IDS } from '../data/carriers';
import type { BandMhz, CarrierId } from '../types/tower';
import { type BasemapId, DEFAULT_FILTERS, type FilterState, type SectorColorMode, type TechFilter } from './filters';

export interface MapViewState {
  lat: number;
  lng: number;
  zoom: number;
}

export interface UrlState {
  view: MapViewState;
  /** True when the URL carried an explicit view. */
  hasView: boolean;
  site: string | null;
  pin: { lat: number; lng: number } | null;
  basemap: BasemapId;
  filters: FilterState;
  sectors: SectorColorMode | null;
}

export const DEFAULT_VIEW: MapViewState = { lat: 53.5, lng: -96.5, zoom: 3.8 };

const BASEMAPS: readonly BasemapId[] = ['map', 'topo', 'satellite'];
const TECHS: readonly TechFilter[] = ['all', '5g', 'mid'];

function num(value: string | null, min: number, max: number): number | null {
  if (value === null || value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function list(value: string | null): string[] {
  return value ? value.split(',').map((v) => v.trim()).filter(Boolean) : [];
}

function flag(value: string | null, fallback: boolean): boolean {
  if (value === null) return fallback;
  return value === '1' || value === 'true';
}

export function parseUrlState(search: string): UrlState {
  const q = new URLSearchParams(search);
  const lat = num(q.get('lat'), -90, 90);
  const lng = num(q.get('lng'), -180, 180);
  const zoom = num(q.get('zoom'), 1, 20);
  const hasView = lat !== null && lng !== null;

  let pin: UrlState['pin'] = null;
  const pinParts = list(q.get('pin'));
  if (pinParts.length === 2) {
    const pLat = num(pinParts[0], -90, 90);
    const pLng = num(pinParts[1], -180, 180);
    if (pLat !== null && pLng !== null) pin = { lat: pLat, lng: pLng };
  }

  const basemap = q.get('basemap') as BasemapId | null;
  const tech = q.get('tech') as TechFilter | null;
  const sectors = q.get('sectors');
  const site = q.get('site');

  return {
    view: hasView ? { lat: lat as number, lng: lng as number, zoom: zoom ?? 12 } : DEFAULT_VIEW,
    hasView,
    site: site && /^[\w.-]{1,64}$/.test(site) ? site : null,
    pin,
    basemap: basemap && BASEMAPS.includes(basemap) ? basemap : 'map',
    sectors: sectors === 'carrier' || sectors === 'band' ? sectors : null,
    filters: {
      carriers: list(q.get('carriers')).filter((id): id is CarrierId => CARRIER_IDS.includes(id as CarrierId)),
      mocn: flag(q.get('mocn'), DEFAULT_FILTERS.mocn),
      tech: tech && TECHS.includes(tech) ? tech : 'all',
      bands: list(q.get('bands'))
        .map(Number)
        .filter((b): b is BandMhz => BAND_LIST.includes(b as BandMhz)),
      outdoorOnly: flag(q.get('outdoor'), false),
      recentOnly: flag(q.get('recent'), false),
      fwa: flag(q.get('fwa'), DEFAULT_FILTERS.fwa),
    },
  };
}

export interface UrlStateInput {
  view: MapViewState;
  site: string | null;
  pin: { lat: number; lng: number } | null;
  basemap: BasemapId;
  filters: FilterState;
  sectors: SectorColorMode | null;
}

export function buildQuery(state: UrlStateInput): string {
  const q = new URLSearchParams();
  q.set('lat', state.view.lat.toFixed(5));
  q.set('lng', state.view.lng.toFixed(5));
  q.set('zoom', state.view.zoom.toFixed(2));
  if (state.site) q.set('site', state.site);
  if (state.pin) q.set('pin', `${state.pin.lat.toFixed(5)},${state.pin.lng.toFixed(5)}`);
  if (state.basemap !== 'map') q.set('basemap', state.basemap);
  const f = state.filters;
  if (f.carriers.length) q.set('carriers', f.carriers.join(','));
  if (!f.mocn) q.set('mocn', '0');
  if (f.tech !== 'all') q.set('tech', f.tech);
  if (f.bands.length) q.set('bands', f.bands.join(','));
  if (f.outdoorOnly) q.set('outdoor', '1');
  if (f.recentOnly) q.set('recent', '1');
  if (f.fwa) q.set('fwa', '1');
  if (state.sectors) q.set('sectors', state.sectors);
  // Commas are safe in a query string and keep the link readable.
  return q.toString().replace(/%2C/g, ',');
}

export function buildPermalink(state: UrlStateInput): string {
  return `${window.location.origin}${window.location.pathname}?${buildQuery(state)}`;
}
