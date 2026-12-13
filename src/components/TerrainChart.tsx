/**
 * Terrain profile between a tower and the test pin: ground silhouette, the
 * direct ray, the first Fresnel zone, and any ground that intrudes into it.
 */
import { type PointerEvent, type ReactNode, useMemo, useState } from 'react';
import type { TerrainProfilePoint } from '../rf/propagation';
import { formatDistance, formatNumber } from '../utils/format';

export interface TerrainChartProps {
  profile: readonly TerrainProfilePoint[];
  /** Carrier colour for the antenna marker. */
  color: string;
  terrainAvailable: boolean;
}

const W = 400;
const H = 200;
const M = { left: 40, right: 12, top: 22, bottom: 24 };
const PLOT_W = W - M.left - M.right;
const PLOT_H = H - M.top - M.bottom;

function niceStep(span: number, target: number): number {
  const raw = span / target;
  const pow = 10 ** Math.floor(Math.log10(Math.max(raw, 1e-6)));
  const unit = raw / pow;
  return (unit >= 5 ? 10 : unit >= 2 ? 5 : unit >= 1 ? 2 : 1) * pow;
}

export function TerrainChart(props: TerrainChartProps): ReactNode {
  const { profile } = props;
  const [cursor, setCursor] = useState<number | null>(null);

  const model = useMemo(() => {
    if (profile.length < 2) return null;
    const maxDist = profile[profile.length - 1].distKm || 1;
    let lo = Number.POSITIVE_INFINITY;
    let hi = Number.NEGATIVE_INFINITY;
    for (const p of profile) {
      lo = Math.min(lo, p.terrainM, p.fresnelLowerM);
      hi = Math.max(hi, p.terrainM, p.fresnelUpperM, p.losM);
    }
    // Keep the ground in frame even when the Fresnel zone dips far below it.
    const groundLo = Math.min(...profile.map((p) => p.terrainM));
    lo = Math.max(lo, groundLo - (hi - groundLo) * 0.25);
    const span = Math.max(hi - lo, 10);
    // Leave room under the lowest ground so the silhouette reads as a solid shape.
    const yMin = Math.min(lo, groundLo - span * 0.22);
    const yMax = hi + span * 0.1;
    const sx = (km: number): number => M.left + (km / maxDist) * PLOT_W;
    const sy = (m: number): number => M.top + (1 - (Math.max(yMin, Math.min(yMax, m)) - yMin) / (yMax - yMin)) * PLOT_H;
    const pt = (km: number, m: number): string => `${sx(km).toFixed(1)} ${sy(m).toFixed(1)}`;
    const base = M.top + PLOT_H;

    const ground = `M${sx(0).toFixed(1)} ${base}L${profile.map((p) => pt(p.distKm, p.terrainM)).join('L')}L${sx(maxDist).toFixed(1)} ${base}Z`;
    const groundLine = `M${profile.map((p) => pt(p.distKm, p.terrainM)).join('L')}`;
    const fresnel =
      `M${profile.map((p) => pt(p.distKm, p.fresnelUpperM)).join('L')}` +
      `L${[...profile].reverse().map((p) => pt(p.distKm, p.fresnelLowerM)).join('L')}Z`;
    const los = `M${pt(profile[0].distKm, profile[0].losM)}L${pt(maxDist, profile[profile.length - 1].losM)}`;

    // Runs of ground that rise into the first Fresnel zone.
    const intrusions: string[] = [];
    let run: TerrainProfilePoint[] = [];
    const flush = (): void => {
      if (run.length >= 2) {
        intrusions.push(
          `M${run.map((p) => pt(p.distKm, p.terrainM)).join('L')}` +
            `L${[...run].reverse().map((p) => pt(p.distKm, Math.min(p.fresnelLowerM, p.terrainM))).join('L')}Z`,
        );
      }
      run = [];
    };
    // The zone pinches to nothing at both ends, so the endpoints always "touch" it; skip them.
    for (let i = 1; i < profile.length - 1; i++) {
      const p = profile[i];
      if (p.terrainM > p.fresnelLowerM + 0.5) run.push(p);
      else flush();
    }
    flush();
    const blocked = profile.some((p, i) => i > 0 && i < profile.length - 1 && p.terrainM > p.losM);

    const step = niceStep(yMax - yMin, 3);
    const yTicks: number[] = [];
    for (let v = Math.ceil(yMin / step) * step; v <= yMax; v += step) yTicks.push(v);

    return { maxDist, sx, sy, ground, groundLine, fresnel, los, intrusions, blocked, yTicks, base };
  }, [profile]);

  if (!model) return <p className="note">No terrain profile for this sector.</p>;

  const onMove = (event: PointerEvent<SVGRectElement>): void => {
    const rect = event.currentTarget.getBoundingClientRect();
    const km = ((event.clientX - rect.left) / rect.width) * model.maxDist;
    let best = 0;
    let bestDelta = Number.POSITIVE_INFINITY;
    for (let i = 0; i < profile.length; i++) {
      const delta = Math.abs(profile[i].distKm - km);
      if (delta < bestDelta) {
        bestDelta = delta;
        best = i;
      }
    }
    setCursor(best);
  };

  const first = profile[0];
  const last = profile[profile.length - 1];
  const at = cursor !== null ? profile[cursor] : null;
  const clearance = at ? at.losM - at.terrainM : 0;

  return (
    <figure className="chart">
      <svg viewBox={`0 0 ${W} ${H}`} className="chart__svg" role="img" aria-label="Terrain profile from tower to pin with line of sight and first Fresnel zone">
        {model.yTicks.map((v) => (
          <g key={v}>
            <line x1={M.left} x2={W - M.right} y1={model.sy(v)} y2={model.sy(v)} className="chart__grid" />
            <text x={M.left - 6} y={model.sy(v)} className="chart__tick" textAnchor="end" dominantBaseline="central">
              {Math.round(v)}
            </text>
          </g>
        ))}
        <text x={M.left - 6} y={M.top - 10} className="chart__tick" textAnchor="end">
          m
        </text>

        <path d={model.fresnel} className="chart__fresnel" />
        <path d={model.ground} className="chart__ground" />
        <path d={model.groundLine} className="chart__ground-line" />
        {model.intrusions.map((d, i) => (
          <path key={i} d={d} className="chart__intrusion" />
        ))}
        <path d={model.los} className={model.blocked ? 'chart__los chart__los--blocked' : 'chart__los'} />

        {/* Tower mast and antenna */}
        <line x1={model.sx(0)} x2={model.sx(0)} y1={model.sy(first.terrainM)} y2={model.sy(first.losM)} className="chart__mast" />
        <circle cx={model.sx(0)} cy={model.sy(first.losM)} r={4} fill={props.color} className="chart__antenna" />
        {/* Receiver */}
        <circle cx={model.sx(model.maxDist)} cy={model.sy(last.losM)} r={3.5} className="chart__receiver" />

        <line x1={M.left} x2={W - M.right} y1={model.base} y2={model.base} className="chart__axis" />
        <text x={M.left} y={H - 7} className="chart__tick" textAnchor="start">
          Tower
        </text>
        <text x={M.left + PLOT_W / 2} y={H - 7} className="chart__tick" textAnchor="middle">
          {formatDistance(model.maxDist / 2)}
        </text>
        <text x={W - M.right} y={H - 7} className="chart__tick" textAnchor="end">
          Pin ({formatDistance(model.maxDist)})
        </text>

        {at ? (
          <g>
            <line x1={model.sx(at.distKm)} x2={model.sx(at.distKm)} y1={M.top} y2={model.base} className="chart__cursor" />
            <circle cx={model.sx(at.distKm)} cy={model.sy(at.terrainM)} r={3} className="chart__cursor-dot" />
            <circle cx={model.sx(at.distKm)} cy={model.sy(at.losM)} r={3} className="chart__cursor-dot chart__cursor-dot--los" />
          </g>
        ) : null}
        <rect
          x={M.left}
          y={M.top}
          width={PLOT_W}
          height={PLOT_H}
          fill="transparent"
          onPointerMove={onMove}
          onPointerDown={onMove}
          onPointerLeave={() => setCursor(null)}
        />
      </svg>
      <figcaption className="chart__caption">
        {at ? (
          <span className="num">
            {formatDistance(at.distKm)} — ground {Math.round(at.terrainM)} m, ray {Math.round(at.losM)} m (
            <span className={clearance < 0 ? 'warn' : undefined}>
              {clearance < 0 ? `${formatNumber(-clearance)} m above ray` : `${formatNumber(clearance)} m clear`}
            </span>
            )
          </span>
        ) : (
          <span className="chart__legend">
            <span className="chart__key chart__key--ground">Ground</span>
            <span className="chart__key chart__key--los">Line of sight</span>
            <span className="chart__key chart__key--fresnel">First Fresnel zone</span>
            {model.intrusions.length ? <span className="chart__key chart__key--intrusion">Obstruction</span> : null}
          </span>
        )}
        {!props.terrainAvailable ? <span className="warn">Flat-earth fallback: elevation tiles unavailable</span> : null}
      </figcaption>
    </figure>
  );
}
