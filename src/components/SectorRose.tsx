/**
 * 360° polar view of a site's sectors. Each band class has its own ring
 * (3500+ innermost, low band outermost, matching reach), split radially by
 * carrier, with a wedge drawn at every sector's azimuth and horizontal
 * beamwidth. Omnidirectional cells are rings at the centre.
 */
import { type KeyboardEvent, type ReactNode, useMemo, useState } from 'react';
import { BANDS, CARRIERS, FWA_COLOR, FWA_LABEL, isFwaCell, sortCarriers } from '../data/carriers';
import { isOmniCell, resolveHorizBwDeg } from '../rf/antenna';
import type { BandGroup, BandMhz, CarrierId, CellRecord } from '../types/tower';
import { BAND_GROUP_SHORT } from '../utils/filters';

export interface RoseCell {
  cell: CellRecord;
  index: number;
}

export interface SectorRoseProps {
  cells: readonly RoseCell[];
  highlight: ReadonlySet<number>;
  selected: ReadonlySet<number>;
  onHover: (indexes: number[]) => void;
  onSelect: (indexes: number[]) => void;
}

interface Wedge {
  key: string;
  carrier: CarrierId;
  /** Built from fixed wireless cells: drawn in the fixed wireless colour, not the owner's. */
  fwa: boolean;
  group: BandGroup | 'omni';
  azimuthDeg: number;
  beamwidthDeg: number;
  indexes: number[];
  bands: BandMhz[];
  rInner: number;
  rOuter: number;
}

const SIZE = 320;
const C = SIZE / 2;
const RINGS: ReadonlyArray<{ group: BandGroup; r0: number; r1: number }> = [
  { group: 'high', r0: 30, r1: 60 },
  { group: 'mid', r0: 60, r1: 90 },
  { group: 'low', r0: 90, r1: 120 },
];
const R_OUTER = 120;
const R_OMNI = 26;
const AZIMUTH_TOLERANCE_DEG = 6;
const DEG = Math.PI / 180;

function polar(r: number, bearingDeg: number): [number, number] {
  return [C + r * Math.sin(bearingDeg * DEG), C - r * Math.cos(bearingDeg * DEG)];
}

function fmt(n: number): string {
  return n.toFixed(2);
}

function wedgePath(rInner: number, rOuter: number, azimuthDeg: number, beamwidthDeg: number): string {
  const bw = Math.min(Math.max(beamwidthDeg, 4), 359.9);
  const a0 = azimuthDeg - bw / 2;
  const a1 = azimuthDeg + bw / 2;
  const large = bw > 180 ? 1 : 0;
  const [x0, y0] = polar(rOuter, a0);
  const [x1, y1] = polar(rOuter, a1);
  const [x2, y2] = polar(rInner, a1);
  const [x3, y3] = polar(rInner, a0);
  return (
    `M${fmt(x0)} ${fmt(y0)}A${rOuter} ${rOuter} 0 ${large} 1 ${fmt(x1)} ${fmt(y1)}` +
    `L${fmt(x2)} ${fmt(y2)}A${rInner} ${rInner} 0 ${large} 0 ${fmt(x3)} ${fmt(y3)}Z`
  );
}

function buildWedges(cells: readonly RoseCell[]): Wedge[] {
  const wedges: Wedge[] = [];

  // Omni cells: one ring per carrier at the centre.
  const omniByCarrier = new Map<CarrierId, RoseCell[]>();
  const directional: RoseCell[] = [];
  for (const entry of cells) {
    if (isOmniCell(entry.cell)) {
      const list = omniByCarrier.get(entry.cell.carrier);
      if (list) list.push(entry);
      else omniByCarrier.set(entry.cell.carrier, [entry]);
    } else {
      directional.push(entry);
    }
  }
  const omniCarriers = sortCarriers(omniByCarrier.keys());
  omniCarriers.forEach((carrier, i) => {
    const members = omniByCarrier.get(carrier) ?? [];
    const step = (R_OMNI - 6) / omniCarriers.length;
    wedges.push({
      key: `omni|${carrier}`,
      carrier,
      fwa: members.every((m) => isFwaCell(m.cell)),
      group: 'omni',
      azimuthDeg: 0,
      beamwidthDeg: 360,
      indexes: members.map((m) => m.index),
      bands: [...new Set(members.map((m) => m.cell.bandMhz))].sort((a, b) => a - b),
      rInner: 6 + step * i,
      rOuter: 6 + step * (i + 1) - 1.5,
    });
  });

  for (const ring of RINGS) {
    const inRing = directional.filter((e) => BANDS[e.cell.bandMhz].group === ring.group);
    const carriers = sortCarriers(inRing.map((e) => e.cell.carrier));
    const step = (ring.r1 - ring.r0) / Math.max(carriers.length, 1);
    carriers.forEach((carrier, slot) => {
      const members = inRing
        .filter((e) => e.cell.carrier === carrier)
        .sort((a, b) => (a.cell.azimuthDeg ?? 0) - (b.cell.azimuthDeg ?? 0));
      const clusters: RoseCell[][] = [];
      for (const member of members) {
        const current = clusters[clusters.length - 1];
        const previous = current?.[current.length - 1];
        if (previous && (member.cell.azimuthDeg ?? 0) - (previous.cell.azimuthDeg ?? 0) <= AZIMUTH_TOLERANCE_DEG) {
          current.push(member);
        } else {
          clusters.push([member]);
        }
      }
      // 358° and 2° are the same sector.
      if (clusters.length > 1) {
        const first = clusters[0];
        const last = clusters[clusters.length - 1];
        const gap = (first[0].cell.azimuthDeg ?? 0) + 360 - (last[last.length - 1].cell.azimuthDeg ?? 0);
        if (gap <= AZIMUTH_TOLERANCE_DEG) {
          clusters[0] = [...last, ...first];
          clusters.pop();
        }
      }
      for (const cluster of clusters) {
        let sin = 0;
        let cos = 0;
        let beamwidth = 0;
        for (const { cell } of cluster) {
          sin += Math.sin((cell.azimuthDeg ?? 0) * DEG);
          cos += Math.cos((cell.azimuthDeg ?? 0) * DEG);
          beamwidth = Math.max(beamwidth, resolveHorizBwDeg(cell.horizBwDeg, cell.antType));
        }
        const azimuth = ((Math.atan2(sin, cos) / DEG) % 360 + 360) % 360;
        wedges.push({
          key: `${ring.group}|${carrier}|${Math.round(azimuth)}`,
          carrier,
          fwa: cluster.every((m) => isFwaCell(m.cell)),
          group: ring.group,
          azimuthDeg: azimuth,
          beamwidthDeg: beamwidth,
          indexes: cluster.map((m) => m.index),
          bands: [...new Set(cluster.map((m) => m.cell.bandMhz))].sort((a, b) => a - b),
          rInner: ring.r0 + step * slot + 1,
          rOuter: ring.r0 + step * (slot + 1) - 1,
        });
      }
    });
  }
  return wedges;
}

function describe(wedge: Wedge): string {
  const carrier = wedge.fwa ? FWA_LABEL : CARRIERS[wedge.carrier].shortName;
  const cells = `${wedge.indexes.length} ${wedge.indexes.length === 1 ? 'cell' : 'cells'}`;
  const bands = `${wedge.bands.join(' / ')} MHz`;
  if (wedge.group === 'omni') return `${carrier} omni, ${bands} (${cells})`;
  return `${carrier} ${Math.round(wedge.azimuthDeg)}° (${Math.round(wedge.beamwidthDeg)}° beam), ${bands} (${cells})`;
}

export function SectorRose(props: SectorRoseProps): ReactNode {
  const { cells, highlight, selected } = props;
  const wedges = useMemo(() => buildWedges(cells), [cells]);
  const [hovered, setHovered] = useState<string | null>(null);

  const hoveredWedge = hovered ? wedges.find((w) => w.key === hovered) : undefined;
  const selectedWedges = wedges.filter((w) => w.indexes.some((i) => selected.has(i)));
  const azimuths = new Set(wedges.filter((w) => w.group !== 'omni').map((w) => Math.round(w.azimuthDeg / 10)));
  const caption = hoveredWedge
    ? describe(hoveredWedge)
    : selectedWedges.length === 1
      ? describe(selectedWedges[0])
      : selectedWedges.length > 1
        ? `${selected.size} cells selected across ${selectedWedges.length} band groups`
        : wedges.length
        ? `${azimuths.size} ${azimuths.size === 1 ? 'azimuth' : 'azimuths'}, ${cells.length} ${cells.length === 1 ? 'cell' : 'cells'}`
        : 'No sectors on file';

  const enter = (wedge: Wedge): void => {
    setHovered(wedge.key);
    props.onHover(wedge.indexes);
  };
  const leave = (): void => {
    setHovered(null);
    props.onHover([]);
  };

  return (
    <figure className="rose">
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="rose__svg" role="group" aria-label="Sector directions">
        {/* Range rings */}
        <circle cx={C} cy={C} r={R_OUTER} className="rose__ring rose__ring--outer" />
        {RINGS.map((ring) => (
          <circle key={ring.group} cx={C} cy={C} r={ring.r0} className="rose__ring" />
        ))}
        {/* Compass ticks */}
        {Array.from({ length: 36 }, (_, i) => {
          const bearing = i * 10;
          const major = bearing % 90 === 0;
          const mid = bearing % 30 === 0;
          const [x0, y0] = polar(R_OUTER, bearing);
          const [x1, y1] = polar(R_OUTER + (major ? 8 : mid ? 5 : 3), bearing);
          return <line key={bearing} x1={x0} y1={y0} x2={x1} y2={y1} className={major ? 'rose__tick rose__tick--major' : 'rose__tick'} />;
        })}
        {(['N', 'E', 'S', 'W'] as const).map((label, i) => {
          const [tx, ty] = polar(R_OUTER + 20, i * 90);
          return (
            <text key={label} x={tx} y={ty} className="rose__compass" textAnchor="middle" dominantBaseline="central">
              {label}
            </text>
          );
        })}
        {/* Cross hairs */}
        <line x1={C} y1={C - R_OUTER} x2={C} y2={C + R_OUTER} className="rose__axis" />
        <line x1={C - R_OUTER} y1={C} x2={C + R_OUTER} y2={C} className="rose__axis" />

        {wedges.map((wedge) => {
          const color = wedge.fwa ? FWA_COLOR : CARRIERS[wedge.carrier].color;
          const isSelected = wedge.indexes.some((i) => selected.has(i));
          const isActive = isSelected || hovered === wedge.key || wedge.indexes.some((i) => highlight.has(i));
          const common = {
            className: `rose__wedge${isActive ? ' is-active' : ''}${isSelected ? ' is-selected' : ''}`,
            fill: color,
            stroke: color,
            tabIndex: 0,
            role: 'button' as const,
            'aria-label': describe(wedge),
            'aria-pressed': isSelected,
            onMouseEnter: () => enter(wedge),
            onMouseLeave: leave,
            onFocus: () => enter(wedge),
            onBlur: leave,
            onClick: () => props.onSelect(wedge.indexes),
            onKeyDown: (event: KeyboardEvent) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                props.onSelect(wedge.indexes);
              }
            },
          };
          if (wedge.group === 'omni') {
            const r = (wedge.rInner + wedge.rOuter) / 2;
            return (
              <circle
                key={wedge.key}
                cx={C}
                cy={C}
                r={r}
                {...common}
                fill="none"
                strokeWidth={Math.max(2.5, wedge.rOuter - wedge.rInner)}
                className={`${common.className} rose__wedge--omni`}
              />
            );
          }
          return <path key={wedge.key} d={wedgePath(wedge.rInner, wedge.rOuter, wedge.azimuthDeg, wedge.beamwidthDeg)} {...common} />;
        })}

        {/* Ring labels, drawn last with a halo so they stay legible over wedges */}
        {RINGS.map((ring) => {
          const [tx, ty] = polar((ring.r0 + ring.r1) / 2, 45);
          return (
            <text key={ring.group} x={tx} y={ty} className="rose__ring-label" textAnchor="middle" dominantBaseline="central">
              {BAND_GROUP_SHORT[ring.group]}
            </text>
          );
        })}
        <circle cx={C} cy={C} r={2} className="rose__centre" />
      </svg>
      <figcaption className="rose__caption num">{caption}</figcaption>
    </figure>
  );
}
