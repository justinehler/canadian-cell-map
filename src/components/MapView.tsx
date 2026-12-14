/**
 * The map: basemaps, the PMTiles tower and sector layers, and every overlay
 * drawn for the current selection (lobes, downtilt arcs, coverage raster,
 * test pin and sightlines).
 *
 * The map instance is created once. React state reaches it through effects
 * that update filters, paint properties and GeoJSON sources in place, so
 * filter changes are evaluated on the GPU without reloading tiles.
 */
import maplibregl, {
  type ExpressionSpecification,
  type GeoJSONSource,
  type ImageSource,
  type LayerSpecification,
  type SourceSpecification,
  type StyleSpecification,
} from 'maplibre-gl';
import { Protocol } from 'pmtiles';
import { type ReactNode, type Ref, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react';
import { CARRIERS, fwaSiteLabel, isSummaryCell } from '../data/carriers';
import { resolveDataUrl } from '../data/shardStore';
import {
  buildDowntiltFootprintFeatures,
  buildSectorLobeFeature,
  buildSiteSectorGeoJSON,
  isOmniCell,
  suggestLobeRadiusKm,
} from '../rf/antenna';
import { heatmapImageCoordinates, heatmapToDataUrl } from '../rf/heatmap';
import type { HeatmapResult } from '../rf/propagation';
import type { CarrierId, SiteRecord } from '../types/tower';
import {
  type BasemapId,
  type FilterState,
  type SectorColorMode,
  recentTowerFilter,
  sectorColor,
  sectorFilter,
  towerColor,
  towerFilter,
  towerNumberByZoom,
  towerStrokeColor,
} from '../utils/filters';
import type { MapViewState } from '../utils/urlState';

export interface SiteRef {
  id: string;
  shard?: string | null;
  lat?: number;
  lng?: number;
}

export interface FlyTarget {
  lat: number;
  lng: number;
  zoom?: number;
  /** [west, south, east, north]; fits the view to the box instead of flying to the point. */
  bounds?: [number, number, number, number] | null;
  /** Keep the target clear of the side panel (or bottom sheet). */
  withPanel?: boolean;
  /** Leave the view alone when the point is already on screen; otherwise pan to it at the current zoom. */
  onlyIfHidden?: boolean;
}

export interface Sightline {
  siteId: string;
  lat: number;
  lng: number;
  color: string;
  active: boolean;
}

export interface MapViewHandle {
  flyTo: (target: FlyTarget) => void;
}

export interface MapViewProps {
  ref?: Ref<MapViewHandle>;
  initialView: MapViewState;
  /** Frame the whole country instead of `initialView` (no view in the URL). */
  fitCanada: boolean;
  basemap: BasemapId;
  filters: FilterState;
  sectorsOn: boolean;
  sectorColorMode: SectorColorMode;
  site: SiteRecord | null;
  /** Position of the selection ring; known before the site record has loaded. */
  selectedPoint: { id: string; lat: number; lng: number } | null;
  /** Colour of the selected site's own dot, which stays visible when the filters hide its tower. */
  selectedColor: string;
  /** Carriers whose lobes are drawn for the selected site; null draws all. */
  lobeCarriers: readonly CarrierId[] | null;
  /** Indexes into `site.cells` to emphasise. */
  highlightCells: readonly number[];
  /** A single cell to outline, with its downtilt ground strike. */
  focusCell: number | null;
  showDowntilt: boolean;
  heatmap: HeatmapResult | null;
  pinMode: boolean;
  pin: { lat: number; lng: number } | null;
  sightlines: readonly Sightline[];
  onSelectSite: (ref: SiteRef) => void;
  onBackgroundClick: () => void;
  onPinPlace: (lat: number, lng: number) => void;
  onViewChange: (view: MapViewState) => void;
  onLobeClick: (cellIndexes: number[]) => void;
}

type GeoData = Parameters<GeoJSONSource['setData']>[0];

const EMPTY: GeoData = { type: 'FeatureCollection', features: [] };
const INK = '#12171c';
const ACCENT = '#134a73';

/** Populated Canada, west coast to Newfoundland. */
/** Lowest zoom in towers.pmtiles; below it the tower layer has no tiles to draw. */
const TILE_MIN_ZOOM = 3;

const CANADA_BOUNDS: [[number, number], [number, number]] = [
  [-139.5, 41.6],
  [-52.3, 62.5],
];

/**
 * The light basemap is OpenFreeMap's Positron vector style: OpenStreetMap
 * data, no API key. CARTO's raster Positron tiles now answer with an
 * "API key required" placeholder, so they cannot be used keyless.
 */
const POSITRON_STYLE_URL = 'https://tiles.openfreemap.org/styles/positron';

type BasemapLayerIds = Record<BasemapId, string[]>;

interface BasemapParts {
  sources: Record<string, SourceSpecification>;
  layers: LayerSpecification[];
  ids: BasemapLayerIds;
  glyphs?: string;
  sprite?: StyleSpecification['sprite'];
}

async function fetchPositron(signal: AbortSignal): Promise<StyleSpecification | null> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 6000);
  signal.addEventListener('abort', () => controller.abort(), { once: true });
  try {
    const res = await fetch(POSITRON_STYLE_URL, { signal: controller.signal });
    if (!res.ok) return null;
    const style = (await res.json()) as StyleSpecification;
    return style && Array.isArray(style.layers) && style.sources ? style : null;
  } catch {
    return null;
  } finally {
    window.clearTimeout(timeout);
  }
}

function buildBasemaps(positron: StyleSpecification | null, active: BasemapId): BasemapParts {
  const osm = link('https://www.openstreetmap.org/copyright', '© OpenStreetMap');
  const sources: Record<string, SourceSpecification> = {
    'basemap-topo': {
      type: 'raster',
      tiles: ['https://tile.opentopomap.org/{z}/{x}/{y}.png'],
      tileSize: 256,
      maxzoom: 17,
      attribution: `${osm}, SRTM | ${link('https://opentopomap.org', '© OpenTopoMap')} (CC-BY-SA)`,
    },
    'basemap-satellite': {
      type: 'raster',
      // ArcGIS tile paths are {z}/{row}/{column}.
      tiles: ['https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}'],
      tileSize: 256,
      maxzoom: 19,
      attribution: `Imagery ${link('https://www.esri.com', '© Esri')}, Maxar, Earthstar Geographics`,
    },
  };
  const ids: BasemapLayerIds = { map: [], topo: ['basemap-topo'], satellite: ['basemap-satellite'] };
  const layers: LayerSpecification[] = [];
  const visibility = (id: BasemapId): 'visible' | 'none' => (active === id ? 'visible' : 'none');
  let glyphs: string | undefined;
  let sprite: StyleSpecification['sprite'];

  if (positron) {
    glyphs = positron.glyphs;
    sprite = positron.sprite;
    for (const layer of positron.layers) {
      const id = `bm-${layer.id}`;
      const hidden = layer.layout?.visibility === 'none';
      if ('source' in layer && typeof layer.source === 'string') {
        const source = positron.sources[layer.source];
        if (!source) continue;
        sources[`bm-${layer.source}`] = source;
        layers.push({ ...layer, id, source: `bm-${layer.source}`, layout: { ...layer.layout, visibility: hidden ? 'none' : visibility('map') } } as LayerSpecification);
      } else {
        layers.push({ ...layer, id, layout: { ...layer.layout, visibility: hidden ? 'none' : visibility('map') } } as LayerSpecification);
      }
      if (!hidden) ids.map.push(id);
    }
  } else {
    // Keyless raster fallback when the vector style cannot be fetched.
    const esri = `${link('https://www.esri.com', '© Esri')}, HERE, Garmin, ${osm} contributors`;
    for (const [id, service] of [
      ['basemap-light', 'World_Light_Gray_Base'],
      ['basemap-light-labels', 'World_Light_Gray_Reference'],
    ] as const) {
      sources[id] = {
        type: 'raster',
        tiles: [`https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/${service}/MapServer/tile/{z}/{y}/{x}`],
        tileSize: 256,
        maxzoom: 16,
        attribution: esri,
      };
      layers.push({ id, type: 'raster', source: id, layout: { visibility: visibility('map') } });
      ids.map.push(id);
    }
  }
  for (const id of ['topo', 'satellite'] as const) {
    layers.push({ id: `basemap-${id}`, type: 'raster', source: `basemap-${id}`, layout: { visibility: visibility(id) } });
  }
  return { sources, layers, ids, glyphs, sprite };
}

const TOWER_RADIUS_STOPS: ReadonlyArray<readonly [number, number]> = [
  [3, 1.7],
  [6, 2.6],
  [9, 4],
  [12, 6],
  [15, 8.5],
];

/** White outline of a carrier dot, by zoom. */
const TOWER_STROKE_STOPS: ReadonlyArray<readonly [number, number]> = [
  [3, 0],
  [5, 0.4],
  [8, 1],
  [12, 1.6],
];

/**
 * A fixed wireless site is a hollow ring with the footprint of a carrier dot:
 * a white centre of this share of the radius, and the rest as coloured outline.
 */
const FWA_RING_FILL = 0.6;

function stopValue(stops: ReadonlyArray<readonly [number, number]>, zoom: number): number {
  if (zoom <= stops[0][0]) return stops[0][1];
  for (let i = 1; i < stops.length; i++) {
    const [z1, v1] = stops[i];
    if (zoom <= z1) {
      const [z0, v0] = stops[i - 1];
      return v0 + ((v1 - v0) * (zoom - z0)) / (z1 - z0);
    }
  }
  return stops[stops.length - 1][1];
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/** Fill radius of a tower circle: the full dot for a carrier site, the ring's centre for fixed wireless. */
function towerRadius(): ExpressionSpecification {
  return towerNumberByZoom(TOWER_RADIUS_STOPS.map(([zoom, r]) => [zoom, r, round2(r * FWA_RING_FILL)] as const));
}

function towerStrokeWidth(): ExpressionSpecification {
  const zooms = [...new Set([...TOWER_STROKE_STOPS, ...TOWER_RADIUS_STOPS].map(([zoom]) => zoom))].sort((a, b) => a - b);
  return towerNumberByZoom(
    zooms.map(
      (zoom) =>
        [
          zoom,
          round2(stopValue(TOWER_STROKE_STOPS, zoom)),
          round2(stopValue(TOWER_RADIUS_STOPS, zoom) * (1 - FWA_RING_FILL)),
        ] as const,
    ),
  );
}

function x(expression: unknown): ExpressionSpecification {
  return expression as ExpressionSpecification;
}

function radiusByZoom(offset = 0): ExpressionSpecification {
  return x(['interpolate', ['linear'], ['zoom'], ...TOWER_RADIUS_STOPS.flatMap(([z, r]) => [z, r + offset])]);
}

function link(href: string, text: string): string {
  return `<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;
}

function buildStyle(props: MapViewProps, basemaps: BasemapParts): StyleSpecification {
  const pmtilesUrl = new URL(resolveDataUrl('data/towers.pmtiles'), window.location.href).href;
  const filter = towerFilter(props.filters);
  const sectorVisibility = props.sectorsOn ? 'visible' : 'none';
  const geojson = { type: 'geojson', data: EMPTY } as const;

  const layers: LayerSpecification[] = [
    { id: 'background', type: 'background', paint: { 'background-color': '#eef1f4' } },
    ...basemaps.layers,
    {
      id: 'sectors-fill',
      type: 'fill',
      source: 'towers',
      'source-layer': 'sectors',
      minzoom: 11,
      layout: { visibility: sectorVisibility },
      // Urban sectors overlap many times over, so each fill is faint and the outline carries the shape.
      paint: { 'fill-color': sectorColor(props.sectorColorMode), 'fill-opacity': 0.045 },
    },
    {
      id: 'sectors-line',
      type: 'line',
      source: 'towers',
      'source-layer': 'sectors',
      minzoom: 11,
      layout: { visibility: sectorVisibility },
      paint: { 'line-color': sectorColor(props.sectorColorMode), 'line-width': 0.7, 'line-opacity': 0.55 },
    },
    {
      id: 'downtilt-fill',
      type: 'fill',
      source: 'downtilt',
      filter: x(['all', ['==', ['get', 'kind'], 'strike-band'], ['==', ['get', 'focus'], 1]]),
      paint: { 'fill-color': x(['get', 'color']), 'fill-opacity': 0.16 },
    },
    {
      id: 'site-lobes-fill',
      type: 'fill',
      source: 'site-lobes',
      paint: {
        'fill-color': x(['get', 'color']),
        'fill-opacity': x(['case', ['==', ['get', 'hl'], 1], 0.4, 0.09]),
      },
    },
    {
      id: 'site-lobes-line',
      type: 'line',
      source: 'site-lobes',
      paint: {
        'line-color': x(['get', 'color']),
        'line-width': x(['case', ['==', ['get', 'hl'], 1], 2.2, 1.1]),
        'line-opacity': 0.95,
      },
    },
    {
      id: 'downtilt-edge',
      type: 'line',
      source: 'downtilt',
      filter: x(['all', ['in', ['get', 'kind'], ['literal', ['inner-edge', 'outer-edge']]], ['==', ['get', 'focus'], 1]]),
      paint: { 'line-color': x(['get', 'color']), 'line-width': 1.2, 'line-dasharray': [3, 2], 'line-opacity': 0.9 },
    },
    {
      id: 'downtilt-main',
      type: 'line',
      source: 'downtilt',
      filter: x(['==', ['get', 'kind'], 'main-strike']),
      paint: {
        'line-color': x(['get', 'color']),
        'line-width': x(['case', ['==', ['get', 'focus'], 1], 2.6, 1.3]),
        'line-opacity': x(['case', ['==', ['get', 'focus'], 1], 1, 0.7]),
      },
    },
    {
      id: 'focus-lobe-fill',
      type: 'fill',
      source: 'focus-lobe',
      paint: { 'fill-color': x(['get', 'color']), 'fill-opacity': 0.3 },
    },
    {
      id: 'focus-lobe-line',
      type: 'line',
      source: 'focus-lobe',
      paint: { 'line-color': INK, 'line-width': 2 },
    },
    {
      id: 'sightlines-casing',
      type: 'line',
      source: 'sightlines',
      filter: x(['==', ['geometry-type'], 'LineString']),
      paint: {
        'line-color': '#ffffff',
        'line-width': x(['case', ['==', ['get', 'active'], 1], 5, 3]),
        'line-opacity': 0.7,
      },
    },
    {
      id: 'sightlines-line',
      type: 'line',
      source: 'sightlines',
      filter: x(['==', ['geometry-type'], 'LineString']),
      paint: {
        'line-color': x(['get', 'color']),
        'line-width': x(['case', ['==', ['get', 'active'], 1], 2.6, 1.3]),
        'line-opacity': x(['case', ['==', ['get', 'active'], 1], 1, 0.6]),
        'line-dasharray': [2.5, 2],
      },
    },
    {
      id: 'towers-recent',
      type: 'circle',
      source: 'towers',
      'source-layer': 'towers',
      filter: recentTowerFilter(props.filters),
      layout: { visibility: props.filters.recentOnly ? 'visible' : 'none' },
      paint: {
        'circle-radius': radiusByZoom(4),
        'circle-opacity': 0,
        'circle-stroke-color': ACCENT,
        'circle-stroke-width': 1.5,
        'circle-stroke-opacity': 0.7,
      },
    },
    {
      id: 'towers-circle',
      type: 'circle',
      source: 'towers',
      'source-layer': 'towers',
      ...(filter ? { filter } : {}),
      paint: {
        'circle-radius': towerRadius(),
        'circle-color': towerColor(props.filters),
        'circle-opacity': 0.96,
        'circle-stroke-color': towerStrokeColor(),
        'circle-stroke-width': towerStrokeWidth(),
      },
    },
    {
      id: 'sightlines-site',
      type: 'circle',
      source: 'sightlines',
      filter: x(['==', ['geometry-type'], 'Point']),
      paint: {
        'circle-radius': x(['case', ['==', ['get', 'active'], 1], 10, 8]),
        'circle-opacity': 0,
        'circle-stroke-color': x(['get', 'color']),
        'circle-stroke-width': x(['case', ['==', ['get', 'active'], 1], 2.4, 1.4]),
      },
    },
    {
      id: 'selected-dot',
      type: 'circle',
      source: 'selected-site',
      paint: {
        'circle-radius': radiusByZoom(),
        'circle-color': x(['get', 'color']),
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 1.6,
      },
    },
    {
      id: 'selected-halo',
      type: 'circle',
      source: 'selected-site',
      paint: {
        'circle-radius': radiusByZoom(6),
        'circle-opacity': 0,
        'circle-stroke-color': '#ffffff',
        'circle-stroke-width': 5,
        'circle-stroke-opacity': 0.9,
      },
    },
    {
      id: 'selected-ring',
      type: 'circle',
      source: 'selected-site',
      paint: {
        'circle-radius': radiusByZoom(6),
        'circle-opacity': 0,
        'circle-stroke-color': INK,
        'circle-stroke-width': 2,
      },
    },
  ];

  return {
    version: 8,
    ...(basemaps.glyphs ? { glyphs: basemaps.glyphs } : {}),
    ...(basemaps.sprite ? { sprite: basemaps.sprite } : {}),
    sources: {
      ...basemaps.sources,
      towers: {
        type: 'vector',
        url: `pmtiles://${pmtilesUrl}`,
        attribution: link(
          'https://ised-isde.canada.ca/site/spectrum-management-system/en/download-sms-data',
          'ISED site data',
        ),
      },
      'site-lobes': geojson,
      'focus-lobe': geojson,
      downtilt: geojson,
      sightlines: geojson,
      'selected-site': geojson,
    },
    layers,
  };
}

interface TowerHit extends SiteRef {
  lat: number;
  lng: number;
  label: string;
}

function splitList(value: unknown): string[] {
  return typeof value === 'string' ? value.split(',').filter(Boolean) : [];
}

function towerLabel(properties: Record<string, unknown>): string {
  const cells = Number(properties.cells) || 0;
  const count = `${cells} ${cells === 1 ? 'cell' : 'cells'}`;
  if (properties.fwaOnly === true) {
    // Named by its network, never by the carrier that owns it.
    const network = typeof properties.fwaNetwork === 'string' ? properties.fwaNetwork : null;
    return `${fwaSiteLabel(network)} (${count})`;
  }
  const carriers = splitList(properties.carriers).map((id) => CARRIERS[id as CarrierId]?.shortName ?? id);
  const techs = splitList(properties.techs);
  const has5g = properties.has5g === true || techs.includes('5GNR') || techs.includes('5GDSS');
  const tech = has5g ? '5G' : techs.includes('LTE') ? 'LTE' : techs.includes('HSPA') ? 'HSPA' : techs.includes('GSM') ? 'GSM' : '';
  const tail = [tech, count].filter(Boolean).join(', ');
  return `${carriers.join(', ') || 'Unknown carrier'} (${tail})`;
}

/** Nearest tower within `tolerancePx` of a screen point. */
function pickTower(map: maplibregl.Map, point: maplibregl.Point, tolerancePx: number): TowerHit | null {
  if (!map.getLayer('towers-circle')) return null;
  const features = map.queryRenderedFeatures(
    [
      [point.x - tolerancePx, point.y - tolerancePx],
      [point.x + tolerancePx, point.y + tolerancePx],
    ],
    { layers: ['towers-circle'] },
  );
  let best: TowerHit | null = null;
  let bestDist = Number.POSITIVE_INFINITY;
  for (const feature of features) {
    const p = feature.properties ?? {};
    const lat = Number(p.lat);
    const lng = Number(p.lng);
    if (typeof p.id !== 'string' || !Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const screen = map.project([lng, lat]);
    const dist = (screen.x - point.x) ** 2 + (screen.y - point.y) ** 2;
    if (dist < bestDist) {
      bestDist = dist;
      best = { id: p.id, shard: typeof p.shard === 'string' ? p.shard : null, lat, lng, label: towerLabel(p) };
    }
  }
  return best;
}

function panelOffset(map: maplibregl.Map): [number, number] {
  const el = map.getContainer();
  if (window.matchMedia('(max-width: 760px)').matches) return [0, -Math.round(el.clientHeight * 0.26)];
  return [-216, 0];
}

/**
 * Boresight length of the selected site's lobes. The lobes mark direction and
 * beamwidth, not coverage, so they are drawn at half the suggested reach to
 * keep a dense urban site readable at street zoom.
 */
function lobeRadiusKm(site: SiteRecord): number {
  return Math.min(3, Math.max(0.2, suggestLobeRadiusKm(site) * 0.5));
}

function setData(map: maplibregl.Map, id: string, data: GeoData): void {
  (map.getSource(id) as GeoJSONSource | undefined)?.setData(data);
}

function createPinElement(): HTMLElement {
  const el = document.createElement('div');
  el.className = 'pin-marker';
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', 'Test pin');
  el.innerHTML =
    '<svg width="30" height="40" viewBox="0 0 30 40" aria-hidden="true">' +
    '<path d="M15 39C15 39 28 24.6 28 14.5C28 7 22.2 1 15 1S2 7 2 14.5C2 24.6 15 39 15 39Z" fill="#12171c" stroke="#ffffff" stroke-width="2"/>' +
    '<circle cx="15" cy="14.5" r="4.6" fill="#ffffff"/></svg>';
  return el;
}

export function MapView(props: MapViewProps): ReactNode {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const markerRef = useRef<maplibregl.Marker | null>(null);
  const propsRef = useRef(props);
  propsRef.current = props;
  const lobeIndexRef = useRef(new Map<string, number[]>());
  const basemapIdsRef = useRef<BasemapLayerIds>({ map: [], topo: [], satellite: [] });
  const [ready, setReady] = useState(false);
  const [hovering, setHovering] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  useImperativeHandle(
    props.ref,
    () => ({
      flyTo(target) {
        const map = mapRef.current;
        if (!map) return;
        const offset = target.withPanel ? panelOffset(map) : ([0, 0] as [number, number]);
        if (target.bounds) {
          const [west, south, east, north] = target.bounds;
          map.fitBounds(
            [
              [west, south],
              [east, north],
            ],
            { padding: 48, maxZoom: 14, offset },
          );
          return;
        }
        if (target.onlyIfHidden) {
          if (map.getBounds().contains([target.lng, target.lat])) return;
          map.easeTo({ center: [target.lng, target.lat], offset, duration: 700 });
          return;
        }
        map.flyTo({
          center: [target.lng, target.lat],
          zoom: target.zoom ?? Math.max(map.getZoom(), 12),
          offset,
          speed: 1.6,
        });
      },
    }),
    [],
  );

  /* ---------------------------------------------------------------------- */
  /* Map lifecycle                                                          */
  /* ---------------------------------------------------------------------- */

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    const abort = new AbortController();
    let dispose: (() => void) | null = null;

    void fetchPositron(abort.signal).then((positron) => {
      if (abort.signal.aborted) return;
      dispose = createMap(container, positron);
    });

    return () => {
      abort.abort();
      dispose?.();
    };
    // The map is created once; later prop changes are applied by the effects below.
  }, []);

  function createMap(container: HTMLDivElement, positron: StyleSpecification | null): () => void {
    const initial = propsRef.current;
    const basemaps = buildBasemaps(positron, initial.basemap);
    basemapIdsRef.current = basemaps.ids;

    const protocol = new Protocol();
    maplibregl.addProtocol('pmtiles', protocol.tile);

    const narrow = window.matchMedia('(max-width: 760px)').matches;
    const map = new maplibregl.Map({
      container,
      style: buildStyle(initial, basemaps),
      ...(initial.fitCanada
        ? narrow
          ? // The country does not fit a phone at the lowest tile zoom, so open on the populated corridor.
            { center: [-84.5, 57] as [number, number], zoom: TILE_MIN_ZOOM }
          : { bounds: CANADA_BOUNDS, fitBoundsOptions: { padding: { top: 64, bottom: 28, left: 372, right: 16 } } }
        : { center: [initial.initialView.lng, initial.initialView.lat] as [number, number], zoom: initial.initialView.zoom }),
      minZoom: TILE_MIN_ZOOM,
      maxZoom: 18,
      attributionControl: false,
      dragRotate: false,
      pitchWithRotate: false,
      touchPitch: false,
      renderWorldCopies: false,
    });
    mapRef.current = map;
    map.touchZoomRotate.disableRotation();
    map.keyboard.disableRotation();
    const attribution = new maplibregl.AttributionControl({ compact: true });
    map.addControl(attribution, 'bottom-right');
    if (narrow) {
      // MapLibre expands the compact control once attributions arrive; on a phone that covers the
      // legend and scale, so start it collapsed behind its info button.
      map.once('load', () => {
        const el = container.querySelector('.maplibregl-ctrl-attrib');
        el?.classList.remove('maplibregl-compact-show');
        el?.removeAttribute('open');
      });
    }
    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'bottom-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric', maxWidth: 110 }), 'bottom-left');

    const popup = new maplibregl.Popup({
      closeButton: false,
      closeOnClick: false,
      offset: 12,
      className: 'tower-tip',
      maxWidth: '280px',
    });

    const reportView = (): void => {
      const center = map.getCenter();
      propsRef.current.onViewChange({ lat: center.lat, lng: center.lng, zoom: map.getZoom() });
    };
    map.on('load', () => {
      setReady(true);
      reportView();
    });
    map.on('error', (event) => {
      const sourceId = (event as { sourceId?: string }).sourceId;
      if (sourceId === 'towers') setLoadError('Tower tiles could not be loaded.');
    });

    map.on('click', (event) => {
      const p = propsRef.current;
      if (p.pinMode) {
        p.onPinPlace(event.lngLat.lat, event.lngLat.lng);
        return;
      }
      const hit = pickTower(map, event.point, 8);
      if (hit) {
        p.onSelectSite({ id: hit.id, shard: hit.shard, lat: hit.lat, lng: hit.lng });
        return;
      }
      if (map.getLayer('site-lobes-fill')) {
        const lobe = map.queryRenderedFeatures(event.point, { layers: ['site-lobes-fill'] })[0];
        const key = lobe?.properties?.key;
        const cells = typeof key === 'string' ? lobeIndexRef.current.get(key) : undefined;
        if (cells?.length) {
          p.onLobeClick(cells);
          return;
        }
      }
      p.onBackgroundClick();
    });

    let frame = 0;
    let pending: maplibregl.Point | null = null;
    const updateHover = (): void => {
      frame = 0;
      if (!pending || propsRef.current.pinMode) {
        popup.remove();
        setHovering(false);
        return;
      }
      const hit = pickTower(map, pending, 5);
      if (!hit) {
        popup.remove();
        setHovering(false);
        return;
      }
      setHovering(true);
      popup.setLngLat([hit.lng, hit.lat]).setText(hit.label).addTo(map);
    };
    map.on('mousemove', (event) => {
      pending = event.point;
      if (!frame) frame = requestAnimationFrame(updateHover);
    });
    map.on('mouseout', () => {
      pending = null;
      if (!frame) frame = requestAnimationFrame(updateHover);
    });
    map.on('movestart', () => popup.remove());

    map.on('moveend', reportView);

    return () => {
      if (frame) cancelAnimationFrame(frame);
      popup.remove();
      markerRef.current?.remove();
      markerRef.current = null;
      map.remove();
      mapRef.current = null;
      maplibregl.removeProtocol('pmtiles');
      setReady(false);
    };
  }

  /* ---------------------------------------------------------------------- */
  /* Basemap, filters and tile-layer styling                                */
  /* ---------------------------------------------------------------------- */

  const { basemap, filters, sectorsOn, sectorColorMode, site, selectedPoint, selectedColor } = props;

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const groups = basemapIdsRef.current;
    for (const id of Object.keys(groups) as BasemapId[]) {
      for (const layerId of groups[id]) {
        if (map.getLayer(layerId)) map.setLayoutProperty(layerId, 'visibility', id === basemap ? 'visible' : 'none');
      }
    }
  }, [ready, basemap]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    map.setFilter('towers-circle', towerFilter(filters));
    map.setPaintProperty('towers-circle', 'circle-color', towerColor(filters));
    map.setFilter('towers-recent', recentTowerFilter(filters));
    map.setLayoutProperty('towers-recent', 'visibility', filters.recentOnly ? 'visible' : 'none');
  }, [ready, filters]);

  const selectedId = selectedPoint?.id ?? null;
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const visibility = sectorsOn ? 'visible' : 'none';
    const filter = sectorFilter(filters, site ? selectedId : null);
    const color = sectorColor(sectorColorMode);
    map.setLayoutProperty('sectors-fill', 'visibility', visibility);
    map.setLayoutProperty('sectors-line', 'visibility', visibility);
    map.setFilter('sectors-fill', filter);
    map.setFilter('sectors-line', filter);
    map.setPaintProperty('sectors-fill', 'fill-color', color);
    map.setPaintProperty('sectors-line', 'line-color', color);
  }, [ready, sectorsOn, sectorColorMode, filters, site, selectedId]);

  // Slow ring pulse on new and upgraded sites while the recent-changes filter is on.
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map || !filters.recentOnly) return;
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    let raf = 0;
    let last = 0;
    const tick = (time: number): void => {
      raf = requestAnimationFrame(tick);
      if (time - last < 60) return;
      last = time;
      const phase = (time % 2400) / 2400;
      if (!map.getLayer('towers-recent')) return;
      map.setPaintProperty('towers-recent', 'circle-radius', radiusByZoom(2.5 + phase * 8));
      map.setPaintProperty('towers-recent', 'circle-stroke-opacity', 0.85 * (1 - phase));
    };
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      if (map.getLayer('towers-recent')) {
        map.setPaintProperty('towers-recent', 'circle-radius', radiusByZoom(4));
        map.setPaintProperty('towers-recent', 'circle-stroke-opacity', 0.7);
      }
    };
  }, [ready, filters.recentOnly]);

  /* ---------------------------------------------------------------------- */
  /* Selected site overlays                                                 */
  /* ---------------------------------------------------------------------- */

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    setData(
      map,
      'selected-site',
      selectedPoint
        ? {
            type: 'FeatureCollection',
            features: [
              {
                type: 'Feature',
                properties: { color: selectedColor },
                geometry: { type: 'Point', coordinates: [selectedPoint.lng, selectedPoint.lat] },
              },
            ],
          }
        : EMPTY,
    );
  }, [ready, selectedPoint, selectedColor]);

  const { lobeCarriers, highlightCells, focusCell, showDowntilt } = props;

  const lobes = useMemo(() => {
    if (!site) return null;
    return buildSiteSectorGeoJSON(site, {
      groupBy: sectorColorMode,
      carriers: lobeCarriers,
      radiusKm: lobeRadiusKm(site),
    });
  }, [site, sectorColorMode, lobeCarriers]);

  useEffect(() => {
    const index = new Map<string, number[]>();
    for (const feature of lobes?.features ?? []) index.set(feature.properties.key, feature.properties.cellIndexes);
    lobeIndexRef.current = index;
  }, [lobes]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    if (!lobes) {
      setData(map, 'site-lobes', EMPTY);
      return;
    }
    const highlighted = new Set(highlightCells);
    setData(map, 'site-lobes', {
      type: 'FeatureCollection',
      features: lobes.features.map((feature) => ({
        type: 'Feature' as const,
        geometry: feature.geometry,
        properties: {
          key: feature.properties.key,
          color: feature.properties.color,
          hl: feature.properties.cellIndexes.some((i) => highlighted.has(i)) ? 1 : 0,
        },
      })),
    });
  }, [ready, lobes, highlightCells]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const cell = site && focusCell !== null ? site.cells[focusCell] : undefined;
    if (!site || !cell) {
      setData(map, 'focus-lobe', EMPTY);
      return;
    }
    const group = lobes?.features.find((f) => f.properties.cellIndexes.includes(focusCell as number));
    const radiusKm = group?.properties.radiusKm ?? lobeRadiusKm(site);
    const feature = buildSectorLobeFeature(site, cell, radiusKm);
    setData(map, 'focus-lobe', {
      type: 'FeatureCollection',
      features: [{ type: 'Feature', geometry: feature.geometry, properties: { color: feature.properties.color } }],
    });
  }, [ready, site, focusCell, lobes]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    if (!site || (!showDowntilt && focusCell === null)) {
      setData(map, 'downtilt', EMPTY);
      return;
    }
    type DowntiltFeature = ReturnType<typeof buildDowntiltFootprintFeatures>['features'][number];
    const features: Array<{
      type: 'Feature';
      geometry: DowntiltFeature['geometry'];
      properties: { kind: string; color: string; focus: number };
    }> = [];
    const add = (cellIndex: number, focus: boolean): void => {
      const cell = site.cells[cellIndex];
      if (!cell) return;
      for (const f of buildDowntiltFootprintFeatures(site, cell).features) {
        if (!focus && f.properties.kind !== 'main-strike') continue;
        features.push({
          type: 'Feature',
          geometry: f.geometry,
          properties: { kind: f.properties.kind, color: f.properties.color, focus: focus ? 1 : 0 },
        });
      }
    };
    if (showDowntilt) {
      // One arc per distinct beam: cells sharing a carrier, azimuth, tilt, height and band class strike the same ground.
      const allowed = lobeCarriers?.length ? new Set(lobeCarriers) : null;
      const inService = isSummaryCell(site);
      const seen = new Set<string>();
      site.cells.forEach((cell, index) => {
        if (index === focusCell || !inService(cell) || (allowed && !allowed.has(cell.carrier))) return;
        const azimuth = isOmniCell(cell) ? 'omni' : Math.round((cell.azimuthDeg ?? 0) / 6);
        const key = `${cell.carrier}|${azimuth}|${cell.tiltDeg}|${cell.antHeightM}|${cell.vertBwDeg}`;
        if (seen.has(key)) return;
        seen.add(key);
        add(index, false);
      });
    }
    if (focusCell !== null) add(focusCell, true);
    setData(map, 'downtilt', { type: 'FeatureCollection', features } as GeoData);
  }, [ready, site, focusCell, showDowntilt, lobeCarriers]);

  /* ---------------------------------------------------------------------- */
  /* Coverage raster                                                        */
  /* ---------------------------------------------------------------------- */

  const { heatmap } = props;
  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    const remove = (): void => {
      if (map.getLayer('heatmap')) map.removeLayer('heatmap');
      if (map.getSource('heatmap')) map.removeSource('heatmap');
    };
    if (!heatmap || heatmap.empty) {
      remove();
      return;
    }
    const url = heatmapToDataUrl(heatmap);
    if (!url) {
      remove();
      return;
    }
    const coordinates = heatmapImageCoordinates(heatmap.bounds);
    const source = map.getSource('heatmap') as ImageSource | undefined;
    if (source) {
      source.updateImage({ url, coordinates });
      return;
    }
    map.addSource('heatmap', { type: 'image', url, coordinates });
    map.addLayer(
      {
        id: 'heatmap',
        type: 'raster',
        source: 'heatmap',
        paint: { 'raster-opacity': 0.88, 'raster-fade-duration': 0, 'raster-resampling': 'linear' },
      },
      'sectors-fill',
    );
  }, [ready, heatmap]);

  /* ---------------------------------------------------------------------- */
  /* Test pin and sightlines                                                */
  /* ---------------------------------------------------------------------- */

  const { pin, sightlines, pinMode } = props;

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    if (!pin) {
      markerRef.current?.remove();
      markerRef.current = null;
      return;
    }
    if (!markerRef.current) {
      const marker = new maplibregl.Marker({ element: createPinElement(), draggable: true, anchor: 'bottom' });
      marker.on('dragend', () => {
        const at = marker.getLngLat();
        propsRef.current.onPinPlace(at.lat, at.lng);
      });
      markerRef.current = marker;
      marker.setLngLat([pin.lng, pin.lat]).addTo(map);
    } else {
      markerRef.current.setLngLat([pin.lng, pin.lat]);
    }
  }, [ready, pin]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    if (!pin || !sightlines.length) {
      setData(map, 'sightlines', EMPTY);
      return;
    }
    // Active line last so it draws over the others.
    const ordered = [...sightlines].sort((a, b) => Number(a.active) - Number(b.active));
    setData(map, 'sightlines', {
      type: 'FeatureCollection',
      features: ordered.flatMap((line) => {
        const properties = { color: line.color, active: line.active ? 1 : 0 };
        return [
          {
            type: 'Feature' as const,
            properties,
            geometry: {
              type: 'LineString' as const,
              coordinates: [
                [line.lng, line.lat],
                [pin.lng, pin.lat],
              ],
            },
          },
          {
            type: 'Feature' as const,
            properties,
            geometry: { type: 'Point' as const, coordinates: [line.lng, line.lat] },
          },
        ];
      }),
    });
  }, [ready, pin, sightlines]);

  const className = ['map', pinMode ? 'map--pin' : '', hovering && !pinMode ? 'map--hover' : ''].filter(Boolean).join(' ');

  return (
    <div className={className}>
      <div ref={containerRef} className="map__canvas" role="application" aria-label="Map of Canadian cell towers" />
      {loadError ? (
        <div className="map__error" role="alert">
          {loadError}
        </div>
      ) : null}
    </div>
  );
}
