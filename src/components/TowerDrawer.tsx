/**
 * Site detail panel: header, carrier tabs, sector rose, terrain coverage
 * controls, band summary and the full cell table.
 *
 * The rose, coverage and band summary describe the site's mobile cells. Fixed
 * wireless cells on a mobile tower appear only in the cell table, marked FWA.
 * A fixed-wireless-only site is named by its network, never by the carrier
 * that owns it or that carrier's mobile brands.
 */
import { ArrowDown, ArrowLeft, ArrowUp } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import {
  BANDS,
  BAND_GROUP_LABELS,
  CARRIERS,
  FWA_COLOR,
  FWA_ONLY_NOTE,
  FWA_ON_COLOR,
  FWA_PRIVATE_LABEL,
  FWA_PRIVATE_ONLY_NOTE,
  FWA_SHORT_LABEL,
  TECH_LABELS,
  TECH_RANK,
  antennaTypeLabel,
  fwaCellHint,
  fwaKindLabel,
  fwaOperatorLabels,
  fwaOperatorName,
  isFwaCell,
  isSummaryCell,
  siteTypeLabel,
  sortCarriers,
  structureTypeLabel,
} from '../data/carriers';
import { isOmniCell } from '../rf/antenna';
import { type HeatmapMode, type HeatmapResult, buildLogicalCarriers } from '../rf/propagation';
import { metersPerPixel } from '../rf/terrain';
import type { BandGroup, BandMhz, CarrierId, CellRecord, RadioTech, SiteRecord } from '../types/tower';
import { BAND_GROUP_SHORT } from '../utils/filters';
import { formatDate, formatLatLng, formatLocation, formatNumber, formatTilt } from '../utils/format';
import { type RoseCell, SectorRose } from './SectorRose';
import { CarrierDot, CloseButton, CopyValue, Drawer, FwaDot, Segmented, Spinner, Switch } from './ui';

export type HeatScope = 'all' | BandGroup;
export type CarrierTab = 'all' | CarrierId;

export interface HeatState {
  status: 'idle' | 'running' | 'done' | 'error';
  result: HeatmapResult | null;
  error: string | null;
}

export interface TowerDrawerProps {
  site: SiteRecord | null;
  loading: boolean;
  error: string | null;
  /** Known before the record loads, for the header. */
  point: { lat: number; lng: number } | null;
  carrierTab: CarrierTab;
  onCarrierTab: (tab: CarrierTab) => void;
  hoverCells: readonly number[];
  selectedCells: readonly number[];
  onHoverCells: (indexes: number[]) => void;
  onSelectCells: (indexes: number[]) => void;
  heat: HeatState;
  heatMode: HeatmapMode;
  onHeatMode: (mode: HeatmapMode) => void;
  heatScope: HeatScope;
  onHeatScope: (scope: HeatScope) => void;
  onRunHeatmap: () => void;
  onClearHeatmap: () => void;
  showDowntilt: boolean;
  onShowDowntilt: (on: boolean) => void;
  /** Present when the drawer was opened from the updates list. */
  onBack?: (() => void) | null;
  onClose: () => void;
}

const MODE_OPTIONS: ReadonlyArray<{ value: HeatmapMode; label: string }> = [
  { value: 'rsrp', label: 'Signal (RSRP)' },
  { value: 'quality', label: 'Quality' },
];

type SortKey =
  | 'carrier'
  | 'tech'
  | 'band'
  | 'freq'
  | 'bw'
  | 'eirp'
  | 'power'
  | 'azimuth'
  | 'tilt'
  | 'height'
  | 'mimo'
  | 'pci'
  | 'cellId'
  | 'antenna'
  | 'changed';

interface Column {
  key: SortKey;
  label: string;
  title?: string;
  numeric?: boolean;
  value: (cell: CellRecord) => number | string;
}

const COLUMNS: readonly Column[] = [
  { key: 'tech', label: 'Tech', value: (c) => -TECH_RANK[c.tech] },
  { key: 'band', label: 'Band', numeric: true, value: (c) => c.bandMhz },
  { key: 'freq', label: 'TX MHz', numeric: true, value: (c) => c.txFreqMhz },
  { key: 'bw', label: 'BW', title: 'Channel bandwidth, MHz', numeric: true, value: (c) => c.bwMhz },
  { key: 'eirp', label: 'EIRP', title: 'Effective isotropic radiated power, dBm', numeric: true, value: (c) => c.eirpDbm },
  { key: 'power', label: 'Power', title: 'Transmitter power, dBm', numeric: true, value: (c) => c.txPowerDbm },
  { key: 'azimuth', label: 'Az / beam', title: 'Azimuth and horizontal beamwidth', numeric: true, value: (c) => (isOmniCell(c) ? -1 : (c.azimuthDeg ?? 0)) },
  { key: 'tilt', label: 'Tilt', numeric: true, value: (c) => c.tiltDeg },
  { key: 'height', label: 'Height', title: 'Antenna height above ground', numeric: true, value: (c) => c.antHeightM },
  { key: 'mimo', label: 'MIMO', value: (c) => c.txAntCount * 1000 + c.rxAntCount },
  { key: 'pci', label: 'PCI', numeric: true, value: (c) => c.pci ?? -1 },
  { key: 'cellId', label: 'Cell ID', value: (c) => c.cellId },
  { key: 'antenna', label: 'Antenna', value: (c) => c.antModel },
  { key: 'changed', label: 'Changed', value: (c) => c.lastChanged },
];

const CARRIER_COLUMN: Column = {
  key: 'carrier',
  label: 'Carrier',
  value: (c) => CARRIERS[c.carrier].order,
};

function mimoLabel(tx: number, rx: number): string {
  if (!tx && !rx) return '';
  return `${tx}T${rx}R`;
}

function structureLine(site: SiteRecord): string {
  const structure = structureTypeLabel(site.structType).toLowerCase();
  const height = site.structHeightM > 0 ? `${formatNumber(site.structHeightM)} m ${structure}` : structure;
  return `${siteTypeLabel(site.siteType)} ${height}`;
}

interface BandRow {
  band: BandMhz;
  techs: RadioTech[];
  maxBw: number;
  mimo: string;
  aas: boolean;
  sectors: number;
  cells: number;
}

function bandRows(entries: readonly RoseCell[]): BandRow[] {
  const cells = entries.map((e) => e.cell);
  // ISED files one record per licence block; merge them so bandwidth reflects the radio carrier.
  const logical = buildLogicalCarriers(cells);
  const rows = new Map<BandMhz, BandRow & { azimuths: Set<string>; tx: number; rx: number }>();
  for (const cell of cells) {
    let row = rows.get(cell.bandMhz);
    if (!row) {
      row = { band: cell.bandMhz, techs: [], maxBw: 0, mimo: '', aas: false, sectors: 0, cells: 0, azimuths: new Set(), tx: 0, rx: 0 };
      rows.set(cell.bandMhz, row);
    }
    row.cells += 1;
    if (!row.techs.includes(cell.tech)) row.techs.push(cell.tech);
    if (cell.antType === 'AAS') row.aas = true;
    if (cell.txAntCount > row.tx || (cell.txAntCount === row.tx && cell.rxAntCount > row.rx)) {
      row.tx = cell.txAntCount;
      row.rx = cell.rxAntCount;
    }
    row.azimuths.add(isOmniCell(cell) ? `${cell.carrier}:omni` : `${cell.carrier}:${Math.round((cell.azimuthDeg ?? 0) / 10)}`);
  }
  for (const carrier of logical) {
    const row = rows.get(carrier.cell.bandMhz);
    if (row) row.maxBw = Math.max(row.maxBw, carrier.cell.bwMhz);
  }
  return [...rows.values()]
    .sort((a, b) => a.band - b.band)
    .map((row) => ({
      band: row.band,
      techs: row.techs.sort((a, b) => TECH_RANK[b] - TECH_RANK[a]),
      maxBw: row.maxBw,
      mimo: mimoLabel(row.tx, row.rx),
      aas: row.aas,
      sectors: row.azimuths.size,
      cells: row.cells,
    }));
}

const FWA_TAG_STYLE = { background: FWA_COLOR, color: FWA_ON_COLOR } as const;

/** Name shown for a cell in the carrier column: its carrier, or the operator of an independent fixed wireless cell. */
function cellOwnerName(cell: CellRecord): string {
  return isFwaCell(cell) && cell.carrier === 'other' ? fwaOperatorName(cell) : CARRIERS[cell.carrier].shortName;
}

function terrainLabel(result: HeatmapResult, lat: number): string {
  if (!result.terrainAvailable || result.terrainZoom === null) return 'Flat-earth fallback';
  const metres = metersPerPixel(lat, result.terrainZoom);
  const rounded = metres < 45 ? 30 : Math.round(metres / 10) * 10;
  return `${rounded} m DEM`;
}

export function TowerDrawer(props: TowerDrawerProps): ReactNode {
  const { site, carrierTab, hoverCells, selectedCells, heat } = props;
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: 'band', dir: 1 });
  const tableRef = useRef<HTMLTableSectionElement | null>(null);
  const selectionFromTable = useRef(false);

  const carriers = useMemo(() => (site ? sortCarriers(site.carriers) : []), [site]);
  const entries = useMemo<RoseCell[]>(() => {
    if (!site) return [];
    return site.cells
      .map((cell, index) => ({ cell, index }))
      .filter((entry) => carrierTab === 'all' || entry.cell.carrier === carrierTab);
  }, [site, carrierTab]);

  // What the rose, coverage scope and band summary describe: mobile cells, unless the site has none.
  const summaryEntries = useMemo<RoseCell[]>(() => {
    if (!site) return [];
    const inService = isSummaryCell(site);
    return entries.filter((entry) => inService(entry.cell));
  }, [site, entries]);
  const fwaOnly = site?.fwaOnly === true;
  const fwaOperators = useMemo(() => (site?.hasFwa ? fwaOperatorLabels(site.cells) : []), [site]);

  const highlight = useMemo(() => new Set(hoverCells.length ? hoverCells : selectedCells), [hoverCells, selectedCells]);
  const selected = useMemo(() => new Set(selectedCells), [selectedCells]);
  const bands = useMemo(() => bandRows(summaryEntries), [summaryEntries]);

  // Fixed wireless cells can belong to an operator that has no mobile cells here, so count owners in the table itself.
  const showCarrierColumn = carrierTab === 'all' && new Set(entries.map((e) => e.cell.carrier)).size > 1;
  const columns = useMemo(() => (showCarrierColumn ? [CARRIER_COLUMN, ...COLUMNS] : COLUMNS), [showCarrierColumn]);

  const sorted = useMemo(() => {
    const column = [CARRIER_COLUMN, ...COLUMNS].find((c) => c.key === sort.key) ?? COLUMNS[1];
    return [...entries].sort((a, b) => {
      const va = column.value(a.cell);
      const vb = column.value(b.cell);
      const primary = typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb));
      if (primary) return primary * sort.dir;
      return a.cell.bandMhz - b.cell.bandMhz || (a.cell.azimuthDeg ?? -1) - (b.cell.azimuthDeg ?? -1) || a.index - b.index;
    });
  }, [entries, sort]);

  // Bring the first selected row into view when the selection came from the rose or the map.
  useEffect(() => {
    if (selectionFromTable.current) {
      selectionFromTable.current = false;
      return;
    }
    if (!selectedCells.length) return;
    const row = tableRef.current?.querySelector<HTMLElement>(`[data-cell="${selectedCells[0]}"]`);
    row?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }, [selectedCells]);

  const scopeOptions = useMemo(() => {
    const present = new Set(summaryEntries.map((e) => BANDS[e.cell.bandMhz].group));
    return [
      { value: 'all' as HeatScope, label: 'All' },
      ...(['low', 'mid', 'high'] as const).map((group) => ({
        value: group as HeatScope,
        label: BAND_GROUP_SHORT[group],
        disabled: !present.has(group),
        title: BAND_GROUP_LABELS[group],
      })),
    ];
  }, [summaryEntries]);

  const selectRow = (index: number): void => {
    selectionFromTable.current = true;
    props.onSelectCells(selectedCells.length === 1 && selectedCells[0] === index ? [] : [index]);
  };

  const header = (
    <>
      <div className="drawer__title-row">
        {props.onBack ? (
          <button type="button" className="icon-btn" aria-label="Back to updates" title="Back to updates" onClick={props.onBack}>
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
        ) : null}
        <h2 className="drawer__title">{site ? formatLocation(site.location) : props.error ? 'Site unavailable' : 'Loading site'}</h2>
        {fwaOnly ? (
          <span className="tag" style={FWA_TAG_STYLE}>
            {fwaKindLabel(site?.fwaNetwork)}
          </span>
        ) : null}
        {site?.status ? <span className={`tag tag--${site.status}`}>{site.status === 'new' ? 'New' : 'Upgraded'}</span> : null}
        <CloseButton label="Close site" onClick={props.onClose} />
      </div>
      {site ? (
        <div className="drawer__meta">
          <CopyValue label="Coordinates" value={formatLatLng(site.lat, site.lng)} />
          <span>
            {structureLine(site)}, {site.province}
          </span>
          {site.latestChange ? (
            <span>
              Updated {formatDate(site.latestChange)}
            </span>
          ) : null}
        </div>
      ) : props.point ? (
        <div className="drawer__meta">
          <span className="num">{formatLatLng(props.point.lat, props.point.lng)}</span>
        </div>
      ) : null}
    </>
  );

  if (!site) {
    return (
      <Drawer label="Site detail" header={header}>
        <div className="drawer__state">
          {props.error ? <p role="alert">{props.error}</p> : props.loading ? <Spinner label="Loading site" /> : null}
        </div>
      </Drawer>
    );
  }

  const result = heat.result;
  const running = heat.status === 'running';

  return (
    <Drawer label="Site detail" header={header}>
      {fwaOnly ? (
        <div className="fwa-summary">
          <div className="single-carrier">
            <FwaDot />
            <span>{fwaOperators.join(', ')}</span>
          </div>
          <p className="note">{site.fwaNetwork === FWA_PRIVATE_LABEL ? FWA_PRIVATE_ONLY_NOTE : FWA_ONLY_NOTE}</p>
        </div>
      ) : carriers.length > 1 ? (
        <div className="tabs" role="group" aria-label="Carriers on this site">
          {(['all', ...carriers] as CarrierTab[]).map((tab) => {
            const count = tab === 'all' ? site.cells.length : site.cells.filter((c) => c.carrier === tab).length;
            return (
              <button
                key={tab}
                type="button"
                className="tab"
                aria-pressed={carrierTab === tab}
                onClick={() => props.onCarrierTab(tab)}
              >
                {tab === 'all' ? null : <CarrierDot color={CARRIERS[tab].color} />}
                {tab === 'all' ? 'All' : CARRIERS[tab].shortName}
                <span className="tab__count">{count}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="single-carrier">
          <CarrierDot color={CARRIERS[site.primaryCarrier].color} />
          <span>{CARRIERS[site.primaryCarrier].name}</span>
          {CARRIERS[site.primaryCarrier].flankers.length ? (
            <span className="muted">{CARRIERS[site.primaryCarrier].flankers.join(', ')}</span>
          ) : null}
        </div>
      )}
      {!fwaOnly && fwaOperators.length ? (
        <p className="note fwa-also">
          <FwaDot />
          <span>Fixed wireless also on this site: {fwaOperators.join(', ')}</span>
        </p>
      ) : null}

      <section className="section" aria-label="Sector directions">
        <SectorRose
          cells={summaryEntries}
          highlight={highlight}
          selected={selected}
          onHover={props.onHoverCells}
          onSelect={(indexes) => {
            const same = indexes.length === selectedCells.length && indexes.every((i) => selected.has(i));
            props.onSelectCells(same ? [] : indexes);
          }}
        />
      </section>

      <section className="section" aria-labelledby="coverage-heading">
        <h3 id="coverage-heading" className="section__title">
          Terrain coverage
        </h3>
        <div className="coverage__controls">
          <Segmented label="Coverage measure" size="sm" value={props.heatMode} options={MODE_OPTIONS} onChange={props.onHeatMode} />
          <Segmented label="Bands included" size="sm" value={props.heatScope} options={scopeOptions} onChange={props.onHeatScope} />
        </div>
        <div className="coverage__actions">
          <button type="button" className="btn btn--primary" disabled={running} onClick={props.onRunHeatmap}>
            {running ? <Spinner label="Computing coverage" /> : null}
            {running ? 'Computing' : result ? 'Run again' : 'Run terrain coverage'}
          </button>
          {result || running ? (
            <button type="button" className="btn" onClick={props.onClearHeatmap}>
              {running ? 'Cancel' : 'Clear'}
            </button>
          ) : null}
        </div>
        {heat.status === 'error' ? (
          <p className="note note--error" role="alert">
            {heat.error ?? 'Coverage could not be computed.'}
          </p>
        ) : null}
        {result && heat.status === 'done' ? (
          result.empty ? (
            <p className="note">No cells match this scope.</p>
          ) : (
            <dl className="readout">
              <div>
                <dt>Radius</dt>
                <dd className="num">{formatNumber(result.maxRadiusKm)} km</dd>
              </div>
              <div>
                <dt>Terrain</dt>
                <dd className={result.terrainAvailable ? 'num' : 'num warn'}>{terrainLabel(result, site.lat)}</dd>
              </div>
              <div>
                <dt>Channels</dt>
                <dd className="num">{result.carrierCount}</dd>
              </div>
            </dl>
          )
        ) : null}
        <Switch label="Show downtilt arcs" checked={props.showDowntilt} onChange={props.onShowDowntilt} />
      </section>

      <section className="section" aria-labelledby="bands-heading">
        <h3 id="bands-heading" className="section__title">
          Bands and capacity
        </h3>
        <div className="table-wrap">
          <table className="table table--bands">
            <thead>
              <tr>
                <th scope="col">Band</th>
                <th scope="col">Tech</th>
                <th scope="col" className="is-num" title="Widest radio carrier, MHz">
                  Max BW
                </th>
                <th scope="col">MIMO</th>
                <th scope="col" className="is-num">
                  Sectors
                </th>
              </tr>
            </thead>
            <tbody>
              {bands.map((row) => (
                <tr key={row.band}>
                  <th scope="row">
                    <span className="band-chip num" style={{ background: BANDS[row.band].color, color: BANDS[row.band].onColor }}>
                      {row.band}
                    </span>
                    <span className="band-3gpp num">{BANDS[row.band].bands3gpp}</span>
                  </th>
                  <td className="wrap">{row.techs.map((t) => TECH_LABELS[t].replace(' ', '\u00a0')).join(', ')}</td>
                  <td className="num is-num">{formatNumber(row.maxBw)} MHz</td>
                  <td>
                    <span className="num">{row.mimo}</span>
                    {row.aas ? (
                      <span className="tag tag--aas" title={antennaTypeLabel('AAS')}>
                        AAS
                      </span>
                    ) : null}
                  </td>
                  <td className="num is-num">{row.sectors}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="section" aria-labelledby="cells-heading">
        <h3 id="cells-heading" className="section__title">
          Cells <span className="muted">{entries.length}</span>
        </h3>
        <div className="table-wrap table-wrap--cells">
          <table className="table table--cells">
            <thead>
              <tr>
                {columns.map((column) => {
                  const active = sort.key === column.key;
                  return (
                    <th
                      key={column.key}
                      scope="col"
                      className={column.numeric ? 'is-num' : undefined}
                      aria-sort={active ? (sort.dir === 1 ? 'ascending' : 'descending') : 'none'}
                    >
                      <button
                        type="button"
                        className="th-btn"
                        title={column.title}
                        onClick={() => setSort((s) => ({ key: column.key, dir: s.key === column.key ? (s.dir === 1 ? -1 : 1) : 1 }))}
                      >
                        {column.label}
                        {active ? (
                          sort.dir === 1 ? (
                            <ArrowUp size={12} aria-hidden="true" />
                          ) : (
                            <ArrowDown size={12} aria-hidden="true" />
                          )
                        ) : null}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody ref={tableRef} onMouseLeave={() => props.onHoverCells([])}>
              {sorted.map(({ cell, index }) => {
                const omni = isOmniCell(cell);
                return (
                  <tr
                    key={index}
                    data-cell={index}
                    tabIndex={0}
                    className={`${highlight.has(index) ? 'is-active' : ''} ${selected.has(index) ? 'is-selected' : ''}`}
                    aria-selected={selected.has(index)}
                    onMouseEnter={() => props.onHoverCells([index])}
                    onFocus={() => props.onHoverCells([index])}
                    onBlur={() => props.onHoverCells([])}
                    onClick={() => selectRow(index)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        selectRow(index);
                      }
                    }}
                  >
                    {showCarrierColumn ? (
                      <td>
                        <span className="cell-carrier">
                          {isFwaCell(cell) ? <FwaDot /> : <CarrierDot color={CARRIERS[cell.carrier].color} />}
                          {cellOwnerName(cell)}
                        </span>
                      </td>
                    ) : null}
                    <td>
                      {TECH_LABELS[cell.tech]}
                      {!fwaOnly && isFwaCell(cell) ? (
                        <span className="tag tag--fwa" style={FWA_TAG_STYLE} title={fwaCellHint(cell)}>
                          {FWA_SHORT_LABEL}
                        </span>
                      ) : null}
                    </td>
                    <td className="num is-num">{cell.bandMhz}</td>
                    <td className="num is-num">{formatNumber(cell.txFreqMhz, 1)}</td>
                    <td className="num is-num">{formatNumber(cell.bwMhz)}</td>
                    <td className="num is-num">{formatNumber(cell.eirpDbm)}</td>
                    <td className="num is-num">
                      {formatNumber(cell.txPowerDbm)}
                      {cell.powerUnit === 'W' ? (
                        <span className="unit-tag" title={`Filed as ${formatNumber(cell.rawTxPower, 2)} W, converted to dBm`}>
                          W
                        </span>
                      ) : cell.powerUnit === 'estimated' ? (
                        <span className="unit-tag" title="Not filed; estimated from typical values for this band">
                          est
                        </span>
                      ) : null}
                    </td>
                    <td className="num is-num">
                      {omni ? 'Omni' : `${formatNumber(cell.azimuthDeg ?? 0)}° / ${formatNumber(cell.horizBwDeg)}°`}
                    </td>
                    <td className="num is-num">{formatTilt(cell.tiltDeg)}</td>
                    <td className="num is-num">{formatNumber(cell.antHeightM)} m</td>
                    <td>
                      <span className="num">{mimoLabel(cell.txAntCount, cell.rxAntCount)}</span>
                      {cell.antType === 'AAS' ? (
                        <span className="tag tag--aas" title={antennaTypeLabel('AAS')}>
                          AAS
                        </span>
                      ) : null}
                    </td>
                    <td className="num is-num">{cell.pci ?? ''}</td>
                    <td className="num">{cell.cellId}</td>
                    <td title={[cell.antMaker, antennaTypeLabel(cell.antType)].filter(Boolean).join(', ')}>{cell.antModel}</td>
                    <td>{formatDate(cell.lastChanged)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </Drawer>
  );
}
