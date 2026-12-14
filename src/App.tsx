/**
 * Application shell: owns the selection, filter, coverage and pin-test state
 * and passes it to the map and the panels around it.
 */
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AboutModal } from './components/AboutModal';
import { ChangelogDrawer } from './components/ChangelogDrawer';
import { FilterBar } from './components/FilterBar';
import { HeatmapLegend } from './components/HeatmapLegend';
import { type FlyTarget, MapView, type MapViewHandle, type Sightline, type SiteRef } from './components/MapView';
import { PinTestPanel } from './components/PinTestPanel';
import { Toolbar } from './components/Toolbar';
import { type CarrierTab, type HeatScope, type HeatState, TowerDrawer } from './components/TowerDrawer';
import { BANDS, CARRIERS, FWA_COLOR, isSummaryCell } from './data/carriers';
import { loadChangelog, loadMeta } from './data/shardStore';
import { isRfCancelled } from './rf/engine';
import type { HeatmapMode, PinAnalysisResult, SectorSignalEstimate } from './rf/propagation';
import { analyzePinLocation, cancelHeatmap, cancelPinAnalysis, computeTowerHeatmap } from './rf/rfClient';
import type { CellRecord, ChangelogData, ChangelogEntry, DatasetMeta, SiteRecord } from './types/tower';
import type { BasemapId, FilterState, SectorColorMode } from './utils/filters';
import { copyText } from './utils/format';
import { resolveSite, transmitterPosition } from './utils/siteLookup';
import { type MapViewState, buildPermalink, buildQuery, parseUrlState } from './utils/urlState';

interface Selection {
  ref: SiteRef;
  site: SiteRecord | null;
  loading: boolean;
  error: string | null;
}

interface PinState {
  status: 'running' | 'done' | 'error';
  result: PinAnalysisResult | null;
  error: string | null;
}

const IDLE_HEAT: HeatState = { status: 'idle', result: null, error: null };
const EMPTY_CELLS: number[] = [];

function errorMessage(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

/** Cells that coverage is computed from for a carrier tab: the site's mobile cells unless it has none. */
function coverageCells(site: SiteRecord, tab: CarrierTab): CellRecord[] {
  const inService = isSummaryCell(site);
  return site.cells.filter((c) => inService(c) && (tab === 'all' || c.carrier === tab));
}

export function App(): ReactNode {
  const initial = useMemo(() => parseUrlState(window.location.search), []);
  const mapRef = useRef<MapViewHandle | null>(null);

  /* Dataset ---------------------------------------------------------------- */
  const [meta, setMeta] = useState<DatasetMeta | null>(null);
  const [metaError, setMetaError] = useState<string | null>(null);
  const [changelog, setChangelog] = useState<ChangelogData | null>(null);
  const [changelogError, setChangelogError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    loadMeta().then(
      (data) => alive && setMeta(data),
      (cause) => alive && setMetaError(errorMessage(cause, 'The dataset could not be loaded.')),
    );
    loadChangelog().then(
      (data) => alive && setChangelog(data),
      (cause) => alive && setChangelogError(errorMessage(cause, 'Updates could not be loaded.')),
    );
    return () => {
      alive = false;
    };
  }, []);

  /* Map controls ----------------------------------------------------------- */
  const [filters, setFilters] = useState<FilterState>(initial.filters);
  const [basemap, setBasemap] = useState<BasemapId>(initial.basemap);
  const [sectorsOn, setSectorsOn] = useState(initial.sectors !== null);
  const [sectorColorMode, setSectorColorMode] = useState<SectorColorMode>(initial.sectors ?? 'carrier');
  const [view, setView] = useState<MapViewState>(initial.view);
  const filtersRef = useRef(filters);
  filtersRef.current = filters;

  /* Panels ----------------------------------------------------------------- */
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [fromUpdates, setFromUpdates] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const [panelFocus, setPanelFocus] = useState<'tower' | 'pin'>(initial.site ? 'tower' : 'pin');
  const [toast, setToast] = useState<{ id: number; message: string } | null>(null);

  const showToast = useCallback((message: string) => setToast({ id: Date.now(), message }), []);
  useEffect(() => {
    if (!toast) return;
    const timer = window.setTimeout(() => setToast(null), 2600);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const flyTo = useCallback((target: FlyTarget) => mapRef.current?.flyTo(target), []);

  /* Site selection --------------------------------------------------------- */
  const [selection, setSelection] = useState<Selection | null>(null);
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const selectionSeq = useRef(0);
  const [carrierTab, setCarrierTab] = useState<CarrierTab>('all');
  const [hoverCells, setHoverCells] = useState<number[]>(EMPTY_CELLS);
  const [selectedCells, setSelectedCells] = useState<number[]>(EMPTY_CELLS);
  const [showDowntilt, setShowDowntilt] = useState(false);

  /* Coverage --------------------------------------------------------------- */
  const [heat, setHeat] = useState<HeatState>(IDLE_HEAT);
  const [heatMode, setHeatMode] = useState<HeatmapMode>('rsrp');
  const [heatScope, setHeatScope] = useState<HeatScope>('all');

  const clearHeat = useCallback(() => {
    cancelHeatmap();
    setHeat(IDLE_HEAT);
  }, []);

  const runHeatmap = useCallback((site: SiteRecord, mode: HeatmapMode, scope: HeatScope, tab: CarrierTab) => {
    const pool = coverageCells(site, tab);
    const bands = scope === 'all' ? null : [...new Set(pool.filter((c) => BANDS[c.bandMhz].group === scope).map((c) => c.bandMhz))];
    setHeat((prev) => ({ status: 'running', result: prev.result, error: null }));
    computeTowerHeatmap({
      site,
      mode,
      bandFilter: bands,
      carrierFilter: tab === 'all' ? null : [tab],
    }).then(
      (result) => {
        if (selectionRef.current?.site?.id === site.id) setHeat({ status: 'done', result, error: null });
      },
      (cause) => {
        // A cancelled run was either cleared or superseded; the newer state stands.
        if (isRfCancelled(cause)) return;
        setHeat({ status: 'error', result: null, error: errorMessage(cause, 'Coverage could not be computed.') });
      },
    );
  }, []);

  const clearSelection = useCallback(() => {
    selectionSeq.current += 1;
    cancelHeatmap();
    setHeat(IDLE_HEAT);
    setSelection(null);
    setHoverCells(EMPTY_CELLS);
    setSelectedCells(EMPTY_CELLS);
    setFromUpdates(false);
  }, []);

  const selectSite = useCallback(
    (ref: SiteRef, options: { fly?: boolean; fromUpdates?: boolean; hint?: { lat: number; lng: number } | null } = {}) => {
      setChangelogOpen(false);
      setPanelFocus('tower');
      setFromUpdates(Boolean(options.fromUpdates));
      const hasPoint = ref.lat !== undefined && ref.lng !== undefined;
      if (options.fly && hasPoint) flyTo({ lat: ref.lat as number, lng: ref.lng as number, zoom: 14, withPanel: true });
      if (selectionRef.current?.ref.id === ref.id && !selectionRef.current.error) return;

      const seq = ++selectionSeq.current;
      cancelHeatmap();
      setHeat(IDLE_HEAT);
      setHeatScope('all');
      setHoverCells(EMPTY_CELLS);
      setSelectedCells(EMPTY_CELLS);
      setCarrierTab('all');
      setSelection({ ref, site: null, loading: true, error: null });

      resolveSite(ref.id, { shard: ref.shard, hint: options.hint ?? (hasPoint ? { lat: ref.lat as number, lng: ref.lng as number } : null) }).then(
        (site) => {
          if (selectionSeq.current !== seq) return;
          if (!site) {
            setSelection({ ref, site: null, loading: false, error: 'This site is not in the current dataset.' });
            return;
          }
          setSelection({ ref: { id: site.id, shard: site.shard, lat: site.lat, lng: site.lng }, site, loading: false, error: null });
          // Open on the carrier being filtered for when the tower is shared.
          const wanted = filtersRef.current.carriers;
          if (!site.fwaOnly && wanted.length === 1 && site.carriers.length > 1 && site.carriers.includes(wanted[0])) {
            setCarrierTab(wanted[0]);
          }
          if (options.fly && !hasPoint) flyTo({ lat: site.lat, lng: site.lng, zoom: 14, withPanel: true });
        },
        (cause) => {
          if (selectionSeq.current !== seq) return;
          setSelection({ ref, site: null, loading: false, error: errorMessage(cause, 'The site could not be loaded.') });
        },
      );
    },
    [flyTo],
  );

  const site = selection?.site ?? null;

  const changeCarrierTab = useCallback(
    (tab: CarrierTab) => {
      setCarrierTab(tab);
      setHoverCells(EMPTY_CELLS);
      setSelectedCells(EMPTY_CELLS);
      if (!site) return;
      const pool = coverageCells(site, tab);
      const scope = heatScope !== 'all' && !pool.some((c) => BANDS[c.bandMhz].group === heatScope) ? 'all' : heatScope;
      if (scope !== heatScope) setHeatScope(scope);
      if (heat.status !== 'idle') runHeatmap(site, heatMode, scope, tab);
    },
    [site, heat.status, heatMode, heatScope, runHeatmap],
  );

  const changeHeatMode = useCallback(
    (mode: HeatmapMode) => {
      setHeatMode(mode);
      if (site && heat.status !== 'idle') runHeatmap(site, mode, heatScope, carrierTab);
    },
    [site, heat.status, heatScope, carrierTab, runHeatmap],
  );

  const changeHeatScope = useCallback(
    (scope: HeatScope) => {
      setHeatScope(scope);
      if (site && heat.status !== 'idle') runHeatmap(site, heatMode, scope, carrierTab);
    },
    [site, heat.status, heatMode, carrierTab, runHeatmap],
  );

  /* Pin test --------------------------------------------------------------- */
  const [pinMode, setPinMode] = useState(false);
  const [pin, setPin] = useState<{ lat: number; lng: number } | null>(initial.pin);
  const [pinState, setPinState] = useState<PinState>({ status: 'running', result: null, error: null });
  const [pinSector, setPinSector] = useState(0);

  const placePin = useCallback((lat: number, lng: number) => {
    setPin({ lat, lng });
    setPanelFocus('pin');
    setChangelogOpen(false);
  }, []);

  const closePin = useCallback(() => {
    cancelPinAnalysis();
    setPin(null);
    setPinMode(false);
    setPinState({ status: 'running', result: null, error: null });
  }, []);

  const pinCarriers = filters.carriers;
  const pinMocn = filters.mocn;
  useEffect(() => {
    if (!pin) return;
    let stale = false;
    // Keep the previous numbers on screen only while they describe this same point.
    setPinState((prev) => ({
      status: 'running',
      result: prev.result && prev.result.lat === pin.lat && prev.result.lng === pin.lng ? prev.result : null,
      error: null,
    }));
    analyzePinLocation({
      lat: pin.lat,
      lng: pin.lng,
      carriers: pinCarriers.length ? pinCarriers : null,
      includeMocn: pinMocn,
      maxResults: 16,
    }).then(
      (result) => {
        if (stale) return;
        setPinState({ status: 'done', result, error: null });
        setPinSector(0);
      },
      (cause) => {
        if (stale || isRfCancelled(cause)) return;
        setPinState({ status: 'error', result: null, error: errorMessage(cause, 'The analysis failed.') });
      },
    );
    return () => {
      stale = true;
    };
  }, [pin, pinCarriers, pinMocn]);

  const sightlines = useMemo<Sightline[]>(() => {
    const result = pinState.result;
    if (!pin || !result || result.lat !== pin.lat || result.lng !== pin.lng) return [];
    const bySite = new Map<string, Sightline>();
    for (const sector of result.sectors) {
      if (bySite.has(sector.siteId)) continue;
      const at = transmitterPosition(result.lat, result.lng, sector.bearingDeg, sector.distanceKm);
      bySite.set(sector.siteId, { siteId: sector.siteId, lat: at.lat, lng: at.lng, color: CARRIERS[sector.carrier].color, active: false });
    }
    const active = result.sectors[pinSector];
    const line = active ? bySite.get(active.siteId) : undefined;
    if (active && line) {
      line.active = true;
      line.color = CARRIERS[active.carrier].color;
    }
    return [...bySite.values()];
  }, [pin, pinState.result, pinSector]);

  const inspectFromPin = useCallback(
    (estimate: SectorSignalEstimate) => {
      const result = pinState.result;
      if (!result) return;
      const at = transmitterPosition(result.lat, result.lng, estimate.bearingDeg, estimate.distanceKm);
      selectSite({ id: estimate.siteId, lat: at.lat, lng: at.lng });
      flyTo({ lat: at.lat, lng: at.lng, onlyIfHidden: true, withPanel: true });
    },
    [pinState.result, selectSite, flyTo],
  );

  /* Derived ---------------------------------------------------------------- */
  const panel: 'updates' | 'tower' | 'pin' | null = changelogOpen
    ? 'updates'
    : selection && (panelFocus === 'tower' || !pin)
      ? 'tower'
      : pin
        ? 'pin'
        : null;

  const highlightCells = hoverCells.length ? hoverCells : selectedCells;
  const focusCell = highlightCells.length === 1 ? highlightCells[0] : null;
  const lobeCarriers = useMemo(() => (carrierTab === 'all' ? null : [carrierTab]), [carrierTab]);
  const selectedPoint = useMemo(() => {
    const ref = selection?.ref;
    return ref && ref.lat !== undefined && ref.lng !== undefined ? { id: ref.id, lat: ref.lat, lng: ref.lng } : null;
  }, [selection]);

  const toggleCells = useCallback((indexes: number[]) => {
    setSelectedCells((current) =>
      current.length === indexes.length && indexes.every((i) => current.includes(i)) ? EMPTY_CELLS : indexes,
    );
  }, []);

  /* Permalink -------------------------------------------------------------- */
  const selectedId = selection?.ref.id ?? null;
  const urlState = useMemo(
    () => ({ view, site: selectedId, pin, basemap, filters, sectors: sectorsOn ? sectorColorMode : null }),
    [view, selectedId, pin, basemap, filters, sectorsOn, sectorColorMode],
  );

  useEffect(() => {
    const timer = window.setTimeout(() => {
      window.history.replaceState(window.history.state, '', `${window.location.pathname}?${buildQuery(urlState)}${window.location.hash}`);
    }, 250);
    return () => window.clearTimeout(timer);
  }, [urlState]);

  // Restore a site from the permalink once.
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current || !initial.site) return;
    restored.current = true;
    selectSite({ id: initial.site }, { fly: !initial.hasView, hint: initial.hasView ? initial.view : null });
  }, [initial, selectSite]);

  const share = useCallback(async () => {
    const ok = await copyText(buildPermalink(urlState));
    showToast(ok ? 'Link copied' : 'Could not copy the link');
  }, [urlState, showToast]);

  /* Keyboard --------------------------------------------------------------- */
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      if (aboutOpen) setAboutOpen(false);
      else if (panel === 'updates') setChangelogOpen(false);
      else if (panel === 'tower') clearSelection();
      else if (panel === 'pin') closePin();
      else if (pinMode) setPinMode(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [aboutOpen, panel, pinMode, clearSelection, closePin]);

  const openUpdates = useCallback(() => setChangelogOpen(true), []);
  const selectChange = useCallback(
    (entry: ChangelogEntry) => {
      selectSite({ id: entry.siteId, shard: entry.shard, lat: entry.lat, lng: entry.lng }, { fly: true, fromUpdates: true });
    },
    [selectSite],
  );

  const updatesCount = changelog
    ? changelog.counts.newSites + changelog.counts.upgradedSites + changelog.counts.removedSites
    : null;
  const legend = heat.result && !heat.result.empty ? heat.result : null;

  return (
    <div className="app" data-panel={panel ? 'open' : 'closed'}>
      <MapView
        ref={mapRef}
        initialView={initial.view}
        fitCanada={!initial.hasView}
        basemap={basemap}
        filters={filters}
        sectorsOn={sectorsOn}
        sectorColorMode={sectorColorMode}
        site={site}
        selectedPoint={selectedPoint}
        selectedColor={
          site ? (site.fwaOnly ? FWA_COLOR : CARRIERS[carrierTab === 'all' ? site.primaryCarrier : carrierTab].color) : '#12171c'
        }
        lobeCarriers={lobeCarriers}
        highlightCells={highlightCells}
        focusCell={focusCell}
        showDowntilt={showDowntilt}
        heatmap={legend}
        pinMode={pinMode}
        pin={pin}
        sightlines={sightlines}
        onSelectSite={selectSite}
        onBackgroundClick={clearSelection}
        onPinPlace={placePin}
        onViewChange={setView}
        onLobeClick={toggleCells}
      />

      <FilterBar
        meta={meta}
        metaError={metaError}
        updatesCount={updatesCount}
        filters={filters}
        onFiltersChange={setFilters}
        onOpenUpdates={openUpdates}
        onFlyTo={flyTo}
        onToast={showToast}
      />

      <div className="rightcol">
        <Toolbar
          pinMode={pinMode}
          onPinMode={setPinMode}
          sectorsOn={sectorsOn}
          onSectors={setSectorsOn}
          sectorColorMode={sectorColorMode}
          onSectorColorMode={setSectorColorMode}
          basemap={basemap}
          onBasemap={setBasemap}
          zoom={view.zoom}
          onShare={share}
          onAbout={() => setAboutOpen(true)}
        />

        {panel === 'updates' ? (
          <ChangelogDrawer data={changelog} error={changelogError} onSelect={selectChange} onClose={() => setChangelogOpen(false)} />
        ) : null}

        {panel === 'tower' && selection ? (
          <TowerDrawer
            site={site}
            loading={selection.loading}
            error={selection.error}
            point={selectedPoint}
            carrierTab={carrierTab}
            onCarrierTab={changeCarrierTab}
            hoverCells={hoverCells}
            selectedCells={selectedCells}
            onHoverCells={setHoverCells}
            onSelectCells={setSelectedCells}
            heat={heat}
            heatMode={heatMode}
            onHeatMode={changeHeatMode}
            heatScope={heatScope}
            onHeatScope={changeHeatScope}
            onRunHeatmap={() => site && runHeatmap(site, heatMode, heatScope, carrierTab)}
            onClearHeatmap={clearHeat}
            showDowntilt={showDowntilt}
            onShowDowntilt={setShowDowntilt}
            onBack={fromUpdates ? openUpdates : null}
            onClose={clearSelection}
          />
        ) : null}

        {panel === 'pin' && pin ? (
          <PinTestPanel
            pin={pin}
            status={pinState.status}
            result={pinState.result}
            error={pinState.error}
            mocn={filters.mocn}
            onMocn={(mocn) => setFilters((current) => ({ ...current, mocn }))}
            pinMode={pinMode}
            selectedIndex={pinSector}
            onSelectSector={setPinSector}
            onInspect={inspectFromPin}
            onClose={closePin}
          />
        ) : null}
      </div>

      {legend ? <HeatmapLegend mode={legend.mode} onClear={clearHeat} /> : null}

      {pinMode && !pin ? (
        <div className="hint-chip" role="status">
          Click the map to place a pin
        </div>
      ) : null}

      {toast ? (
        <div key={toast.id} className="toast" role="status" aria-live="polite">
          {toast.message}
        </div>
      ) : null}

      {aboutOpen ? <AboutModal meta={meta} onClose={() => setAboutOpen(false)} /> : null}
    </div>
  );
}
