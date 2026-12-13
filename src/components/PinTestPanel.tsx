/**
 * Pin test panel: what each carrier can expect at the dropped pin, the
 * terrain profile to the selected sector, and the ranked serving sectors.
 */
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { CARRIERS, TECH_LABELS, expandCarriersWithMocn, sortCarriers } from '../data/carriers';
import { QUALITY_TIER_COLORS } from '../rf/heatmap';
import type { BeamAlignment, CarrierPinSummary, PinAnalysisResult, SectorSignalEstimate } from '../rf/propagation';
import { metersPerPixel } from '../rf/terrain';
import type { CarrierId } from '../types/tower';
import { formatDistance, formatInt, formatLatLng, formatMbps, formatNumber } from '../utils/format';
import { TerrainChart } from './TerrainChart';
import { CloseButton, CopyValue, Drawer, Spinner, Switch } from './ui';

export interface PinTestPanelProps {
  pin: { lat: number; lng: number };
  status: 'running' | 'done' | 'error';
  result: PinAnalysisResult | null;
  error: string | null;
  mocn: boolean;
  onMocn: (on: boolean) => void;
  /** True while map clicks move the pin. */
  pinMode: boolean;
  /** Index into `result.sectors` of the inspected sector. */
  selectedIndex: number;
  onSelectSector: (index: number) => void;
  onInspect: (estimate: SectorSignalEstimate) => void;
  onClose: () => void;
}

const ALIGNMENT_LABELS: Readonly<Record<BeamAlignment, string>> = {
  'Main Beam': 'Main beam',
  'Beam Edge': 'Beam edge',
  'Side/Back Lobe': 'Side/back',
  Omni: 'Omni',
};

const TIER_LABELS: Readonly<Record<string, string>> = {
  Excellent: 'Excellent',
  Good: 'Good',
  Fair: 'Fair',
  Weak: 'Weak',
  'No Signal': 'No signal',
};

function sameSector(a: SectorSignalEstimate, b: SectorSignalEstimate): boolean {
  return a.siteId === b.siteId && a.cellIndex === b.cellIndex && a.carrier === b.carrier && a.bandMhz === b.bandMhz;
}

function speedRange(estimate: SectorSignalEstimate): string {
  const { low, high } = estimate.estDownlinkMbps;
  if (estimate.qualityTier === 'No Signal' || high <= 0) return 'No service';
  return `${formatMbps(low)}–${formatMbps(high)} Mbps`;
}

function terrainLabel(result: PinAnalysisResult): string {
  if (!result.terrainAvailable || result.terrainZoom === null) return 'Flat-earth fallback';
  const metres = metersPerPixel(result.lat, result.terrainZoom);
  return `${metres < 45 ? 30 : Math.round(metres / 10) * 10} m DEM`;
}

export function PinTestPanel(props: PinTestPanelProps): ReactNode {
  const { result, status, selectedIndex, mocn } = props;
  const [carrierFilter, setCarrierFilter] = useState<CarrierId | null>(null);

  const summaries = useMemo<CarrierPinSummary[]>(() => {
    if (!result) return [];
    return sortCarriers(Object.keys(result.bestByCarrier) as CarrierId[])
      .map((id) => result.bestByCarrier[id])
      .filter((s): s is CarrierPinSummary => Boolean(s));
  }, [result]);

  // Drop a carrier filter that no longer applies to the current result.
  useEffect(() => {
    if (carrierFilter && result && !result.bestByCarrier[carrierFilter]) setCarrierFilter(null);
  }, [carrierFilter, result]);

  const visible = useMemo(() => {
    if (!result) return [];
    const reach = carrierFilter ? new Set(expandCarriersWithMocn([carrierFilter], mocn)) : null;
    return result.sectors
      .map((estimate, index) => ({ estimate, index }))
      .filter((row) => !reach || reach.has(row.estimate.carrier));
  }, [result, carrierFilter, mocn]);

  const selected = result?.sectors[selectedIndex] ?? null;

  const pickCarrier = (summary: CarrierPinSummary): void => {
    const next = carrierFilter === summary.carrier ? null : summary.carrier;
    setCarrierFilter(next);
    if (next && result) {
      const index = result.sectors.findIndex((s) => sameSector(s, summary.best));
      if (index >= 0) props.onSelectSector(index);
    }
  };

  const header = (
    <>
      <div className="drawer__title-row">
        <h2 className="drawer__title">Signal estimate</h2>
        {status === 'running' ? <Spinner label="Analyzing" /> : null}
        <CloseButton label="Remove pin" onClick={props.onClose} />
      </div>
      <div className="drawer__meta">
        <CopyValue label="Pin coordinates" value={formatLatLng(props.pin.lat, props.pin.lng, 5)} />
        {result && result.groundElevationM !== null ? (
          <span>
            Ground <span className="num">{formatInt(result.groundElevationM)} m</span>
          </span>
        ) : null}
        <span className="muted">{props.pinMode ? 'Drag pin or click map to move' : 'Drag pin to move'}</span>
      </div>
      <Switch label="Bell / Telus shared network" checked={mocn} onChange={props.onMocn} />
    </>
  );

  return (
    <Drawer label="Signal test" header={header} className={status === 'running' ? 'is-busy' : ''}>
      {status === 'error' ? (
        <p className="note note--error" role="alert">
          {props.error ?? 'The analysis failed.'}
        </p>
      ) : null}

      {!result && status === 'running' ? <p className="note">Loading nearby sites and terrain</p> : null}

      {result && !result.sectors.length ? (
        <p className="note">
          No serving sectors found within range. <span className="num">{result.sitesInRange}</span> sites checked.
        </p>
      ) : null}

      {summaries.length ? (
        <section className="section" aria-label="Best signal by carrier">
          <ul className="carrier-strip">
            {summaries.map((summary) => {
              const carrier = CARRIERS[summary.carrier];
              const tier = summary.best.qualityTier;
              return (
                <li key={summary.carrier}>
                  <button
                    type="button"
                    className="carrier-card"
                    aria-pressed={carrierFilter === summary.carrier}
                    style={{ borderLeftColor: carrier.color }}
                    onClick={() => pickCarrier(summary)}
                  >
                    <span className="carrier-card__name">{carrier.shortName}</span>
                    <span className="carrier-card__tier" style={{ color: QUALITY_TIER_COLORS[tier] }}>
                      {TIER_LABELS[tier] ?? tier}
                    </span>
                    <span className="carrier-card__rsrp num">{Math.round(summary.best.rsrpDbm)} dBm</span>
                    <span className="carrier-card__sub">
                      {tier === 'No Signal' ? null : <span className="num">~{formatMbps(summary.aggregate.typicalMbps)} Mbps</span>}
                      {summary.viaMocn ? <span> via {CARRIERS[summary.servingCarrier].shortName}</span> : null}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}

      {selected ? (
        <section className="section" aria-labelledby="profile-heading">
          <h3 id="profile-heading" className="section__title">
            Path to {CARRIERS[selected.carrier].shortName}{' '}
            <span className="num muted">
              {TECH_LABELS[selected.tech]} {selected.bandMhz}
            </span>
          </h3>
          {selected.profile?.length ? (
            <TerrainChart profile={selected.profile} color={CARRIERS[selected.carrier].color} terrainAvailable={selected.terrainAvailable} />
          ) : (
            <p className="note">No terrain profile for this sector.</p>
          )}
          <dl className="readout readout--grid">
            <div>
              <dt>Fresnel clearance</dt>
              <dd className={selected.minFresnelClearancePct < 60 ? 'num warn' : 'num'}>
                {formatInt(Math.max(-999, Math.min(999, selected.minFresnelClearancePct)))}%
              </dd>
            </div>
            <div>
              <dt>Diffraction loss</dt>
              <dd className="num">{formatNumber(selected.diffractionLossDb)} dB</dd>
            </div>
            <div>
              <dt>Line of sight</dt>
              <dd className={selected.lineOfSightClear ? undefined : 'warn'}>
                {selected.lineOfSightClear ? 'Clear' : `Blocked by ${formatNumber(selected.maxObstructionM, 0)} m`}
              </dd>
            </div>
            <div>
              <dt>Distance</dt>
              <dd className="num">{formatDistance(selected.distanceKm)}</dd>
            </div>
            <div>
              <dt>Bearing from tower</dt>
              <dd className="num">{Math.round(selected.bearingDeg)}°</dd>
            </div>
            <div>
              <dt>Antenna height</dt>
              <dd className="num">{formatNumber(selected.antHeightM)} m</dd>
            </div>
          </dl>
        </section>
      ) : null}

      {result?.sectors.length ? (
        <section className="section" aria-labelledby="sectors-heading">
          <h3 id="sectors-heading" className="section__title">
            Serving sectors
            {carrierFilter ? (
              <button type="button" className="link-btn" onClick={() => setCarrierFilter(null)}>
                Show all carriers
              </button>
            ) : null}
          </h3>
          <ol className="sector-list">
            {visible.map(({ estimate, index }) => {
              const carrier = CARRIERS[estimate.carrier];
              const tierColor = QUALITY_TIER_COLORS[estimate.qualityTier];
              const active = index === selectedIndex;
              return (
                <li key={`${estimate.siteId}:${estimate.cellIndex}:${index}`} className={`sector-card ${active ? 'is-active' : ''}`} style={{ borderLeftColor: carrier.color }}>
                  <button type="button" className="sector-card__main" aria-pressed={active} onClick={() => props.onSelectSector(index)}>
                    <span className="sector-card__row">
                      <span className="sector-card__title">
                        {TECH_LABELS[estimate.tech]} <span className="num">{estimate.bandMhz} MHz</span>{' '}
                        <span className="num muted">({formatNumber(estimate.bwMhz)} MHz)</span>
                      </span>
                      <span className="sector-card__rsrp num">{Math.round(estimate.rsrpDbm)} dBm</span>
                    </span>
                    <span className="sector-card__row sector-card__row--sub">
                      <span>
                        {carrier.shortName}, <span className="num">{formatDistance(estimate.distanceKm)}</span>
                        <span className={`tag tag--beam tag--${estimate.beamAlignment === 'Main Beam' ? 'main' : estimate.beamAlignment === 'Beam Edge' ? 'edge' : 'off'}`}>
                          {ALIGNMENT_LABELS[estimate.beamAlignment]}
                        </span>
                      </span>
                      <span className="num">{speedRange(estimate)}</span>
                    </span>
                    <span className="sector-card__row sector-card__row--meter">
                      <span className="meter" aria-hidden="true">
                        <span className="meter__fill" style={{ width: `${Math.max(2, Math.min(100, estimate.qualityScore))}%`, background: tierColor }} />
                      </span>
                      <span className="sector-card__score">
                        <span className="num">{Math.round(estimate.qualityScore)}</span>
                        <span style={{ color: tierColor }}>{TIER_LABELS[estimate.qualityTier] ?? estimate.qualityTier}</span>
                      </span>
                    </span>
                  </button>
                  <button type="button" className="link-btn sector-card__inspect" onClick={() => props.onInspect(estimate)}>
                    Open tower
                  </button>
                </li>
              );
            })}
          </ol>
          {!visible.length ? <p className="note">No sectors for this carrier in the top results.</p> : null}
          <p className="footnote num">
            {result.sitesInRange} sites ({result.sectorsEvaluated} sectors), {terrainLabel(result)}, {result.environment} clutter, 1.5 m receiver
          </p>
        </section>
      ) : null}
    </Drawer>
  );
}
