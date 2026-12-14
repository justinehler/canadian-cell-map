/**
 * Top-left panel: dataset header, place search and the tower filters. On
 * narrow screens it collapses to its header so the map stays clear.
 */
import { ChevronDown, ChevronUp, LocateFixed, Search, SlidersHorizontal, X } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { BAND_LIST, BANDS, CARRIERS } from '../data/carriers';
import type { BandMhz, CarrierId, DatasetMeta } from '../types/tower';
import { DEFAULT_FILTERS, type FilterState, type TechFilter, activeFilterCount } from '../utils/filters';
import { formatDate, formatInt } from '../utils/format';
import { type PlaceResult, locateUser, parseCoordinates, searchPlaces } from '../utils/geocode';
import type { FlyTarget } from './MapView';
import { Segmented, Spinner, Switch } from './ui';

const MAIN_CARRIERS: readonly CarrierId[] = ['bell', 'rogers', 'telus', 'videotron'];
const MORE_CARRIERS: readonly CarrierId[] = ['sasktel', 'eastlink', 'tbaytel', 'cogeco', 'sogetel', 'other'];

const TECH_OPTIONS: ReadonlyArray<{ value: TechFilter; label: string; title?: string }> = [
  { value: 'all', label: 'All' },
  { value: '5g', label: '5G', title: 'Sites with 5G NR or DSS' },
  { value: 'mid', label: '3500+', title: 'Sites with 5G on 3500 or 3800 MHz' },
];

export interface FilterBarProps {
  meta: DatasetMeta | null;
  metaError: string | null;
  updatesCount: number | null;
  filters: FilterState;
  onFiltersChange: (filters: FilterState) => void;
  onOpenUpdates: () => void;
  onFlyTo: (target: FlyTarget) => void;
  onToast: (message: string) => void;
}

function toggle<T>(list: readonly T[], value: T): T[] {
  return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
}

export function FilterBar(props: FilterBarProps): ReactNode {
  const { filters, onFiltersChange, meta } = props;
  const [open, setOpen] = useState(() => !window.matchMedia('(max-width: 760px)').matches);
  const [moreOpen, setMoreOpen] = useState(() => filters.carriers.some((id) => MORE_CARRIERS.includes(id)));
  const bodyId = useId();
  const moreId = useId();

  const set = (patch: Partial<FilterState>): void => onFiltersChange({ ...filters, ...patch });
  const count = activeFilterCount(filters);
  const showMocn = !filters.carriers.length || filters.carriers.includes('bell') || filters.carriers.includes('telus');

  const carrierPill = (id: CarrierId): ReactNode => {
    const carrier = CARRIERS[id];
    const active = filters.carriers.includes(id);
    return (
      <button
        key={id}
        type="button"
        className="pill pill--carrier"
        aria-pressed={active}
        title={carrier.flankers.length ? `${carrier.name} (${carrier.flankers.join(', ')})` : carrier.name}
        style={active ? { background: carrier.color, borderColor: carrier.color, color: carrier.onColor } : undefined}
        onClick={() => set({ carriers: toggle(filters.carriers, id) })}
      >
        {active ? null : <span className="dot" style={{ background: carrier.color }} aria-hidden="true" />}
        {carrier.name}
      </button>
    );
  };

  return (
    <section className={`filterbar ${open ? 'is-open' : ''}`} aria-label="Search and filters">
      <header className="filterbar__header">
        <div className="filterbar__title">
          <h1>Canadian Cell Map</h1>
          <p className="filterbar__date">
            {meta ? (
              <>
                Updated {formatDate(meta.dataDate)}
              </>
            ) : props.metaError ? (
              'Dataset unavailable'
            ) : (
              'Loading dataset'
            )}
          </p>
        </div>
        <button type="button" className="btn btn--sm" onClick={props.onOpenUpdates}>
          Updates
          {props.updatesCount ? <span className="badge">{formatInt(props.updatesCount)}</span> : null}
        </button>
        <button
          type="button"
          className="icon-btn filterbar__toggle"
          aria-expanded={open}
          aria-controls={bodyId}
          aria-label={open ? 'Hide filters' : 'Show filters'}
          title={open ? 'Hide filters' : 'Filters'}
          onClick={() => setOpen((v) => !v)}
        >
          {open ? <ChevronUp size={18} aria-hidden="true" /> : <SlidersHorizontal size={17} aria-hidden="true" />}
          {!open && count ? <span className="badge badge--corner">{count}</span> : null}
        </button>
      </header>

      <div className="filterbar__body" id={bodyId} hidden={!open}>
        <PlaceSearch onFlyTo={props.onFlyTo} onToast={props.onToast} />

        <div className="field">
          <div className="field__head">
            <span className="field__label">Carriers</span>
            {count ? (
              <button
                type="button"
                className="link-btn"
                onClick={() => onFiltersChange({ ...DEFAULT_FILTERS, mocn: filters.mocn })}
              >
                Reset filters
              </button>
            ) : null}
          </div>
          <div className="pill-row">
            {MAIN_CARRIERS.map(carrierPill)}
            <button
              type="button"
              className="pill pill--more"
              aria-expanded={moreOpen}
              aria-controls={moreId}
              onClick={() => setMoreOpen((v) => !v)}
            >
              More
              {moreOpen ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
            </button>
          </div>
          <div className="pill-row pill-row--more" id={moreId} hidden={!moreOpen}>
            {MORE_CARRIERS.map(carrierPill)}
          </div>
          {showMocn ? (
            <Switch label="Bell / Telus shared network" checked={filters.mocn} onChange={(mocn) => set({ mocn })} />
          ) : null}
        </div>

        <div className="field field--inline">
          <span className="field__label">Technology</span>
          <Segmented label="Technology" size="sm" value={filters.tech} options={TECH_OPTIONS} onChange={(tech) => set({ tech })} />
        </div>

        <div className="field">
          <span className="field__label">Bands (MHz)</span>
          <div className="pill-row" role="group" aria-label="Bands in MHz">
            {BAND_LIST.map((band: BandMhz) => {
              const active = filters.bands.includes(band);
              return (
                <button
                  key={band}
                  type="button"
                  className="pill pill--band num"
                  aria-pressed={active}
                  title={`${BANDS[band].commonName} (${BANDS[band].bands3gpp})`}
                  onClick={() => set({ bands: toggle(filters.bands, band).sort((a, b) => a - b) })}
                >
                  {band}
                </button>
              );
            })}
          </div>
        </div>

        <div className="field field--switches">
          <Switch label="Outdoor only" checked={filters.outdoorOnly} onChange={(outdoorOnly) => set({ outdoorOnly })} />
          <Switch label="Recent changes" checked={filters.recentOnly} onChange={(recentOnly) => set({ recentOnly })} />
          <Switch
            label="Fixed wireless"
            title="Show fixed wireless internet and private network sites, which mobile phones cannot use"
            checked={filters.fwa}
            onChange={(fwa) => set({ fwa })}
          />
        </div>
      </div>
    </section>
  );
}

function PlaceSearch(props: { onFlyTo: (target: FlyTarget) => void; onToast: (message: string) => void }): ReactNode {
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<PlaceResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [locating, setLocating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const listId = useId();

  useEffect(() => () => abortRef.current?.abort(), []);

  const close = (): void => {
    abortRef.current?.abort();
    setResults(null);
    setError(null);
    setBusy(false);
  };

  const submit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const text = query.trim();
    if (!text) return;
    const coords = parseCoordinates(text);
    if (coords) {
      close();
      props.onFlyTo({ ...coords, zoom: 13 });
      return;
    }
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setBusy(true);
    setError(null);
    try {
      const found = await searchPlaces(text, controller.signal);
      if (controller.signal.aborted) return;
      setResults(found);
    } catch (cause) {
      if (controller.signal.aborted) return;
      setResults(null);
      setError(cause instanceof Error ? cause.message : 'Search failed');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };

  const pick = (place: PlaceResult): void => {
    close();
    props.onFlyTo({ lat: place.lat, lng: place.lng, zoom: 13, bounds: place.bounds });
  };

  const locate = async (): Promise<void> => {
    setLocating(true);
    try {
      const at = await locateUser();
      props.onFlyTo({ ...at, zoom: 14 });
    } catch (cause) {
      props.onToast(cause instanceof Error ? cause.message : 'Could not get your location');
    } finally {
      setLocating(false);
    }
  };

  return (
    <div className="search">
      <form className="search__form" role="search" onSubmit={submit}>
        <Search size={16} className="search__icon" aria-hidden="true" />
        <input
          type="search"
          className="search__input"
          placeholder="Place, address or lat, lng"
          aria-label="Search for a place, address or coordinates"
          aria-controls={results ? listId : undefined}
          autoComplete="off"
          spellCheck={false}
          enterKeyHint="search"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            if (results || error) close();
          }}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && (results || error)) {
              event.stopPropagation();
              close();
            }
          }}
        />
        {busy ? <Spinner label="Searching" /> : null}
        {query && !busy ? (
          <button
            type="button"
            className="icon-btn icon-btn--sm"
            aria-label="Clear search"
            onClick={() => {
              setQuery('');
              close();
            }}
          >
            <X size={15} aria-hidden="true" />
          </button>
        ) : null}
        <button
          type="button"
          className="icon-btn icon-btn--sm"
          aria-label="Go to my location"
          title="My location"
          disabled={locating}
          onClick={locate}
        >
          {locating ? <Spinner label="Locating" /> : <LocateFixed size={16} aria-hidden="true" />}
        </button>
      </form>
      {results ? (
        <ul className="search__results" id={listId} aria-label="Search results">
          {results.length ? (
            results.map((place, i) => (
              <li key={`${place.lat},${place.lng},${i}`}>
                <button type="button" className="search__result" onClick={() => pick(place)}>
                  {place.label}
                </button>
              </li>
            ))
          ) : (
            <li className="search__empty">No places found in Canada</li>
          )}
        </ul>
      ) : null}
      {error ? (
        <p className="search__empty" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
