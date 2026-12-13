/** Bottom-left colour key for the coverage raster. */
import { X } from 'lucide-react';
import type { ReactNode } from 'react';
import { HEATMAP_RAMPS, rampCssGradient } from '../rf/heatmap';
import type { HeatmapMode } from '../rf/propagation';

export function HeatmapLegend(props: { mode: HeatmapMode; onClear: () => void }): ReactNode {
  const ramp = HEATMAP_RAMPS[props.mode];
  const ticks =
    props.mode === 'rsrp' ? [-120, -105, -90, -75, -60] : [0, 25, 50, 75, 100];
  return (
    <div className="legend" role="group" aria-label="Coverage legend">
      <div className="legend__head">
        <span className="legend__title">{props.mode === 'rsrp' ? 'RSRP dBm' : 'Quality 0–100'}</span>
        <button type="button" className="icon-btn icon-btn--sm" aria-label="Clear coverage" title="Clear coverage" onClick={props.onClear}>
          <X size={15} aria-hidden="true" />
        </button>
      </div>
      <div className="legend__bar" style={{ background: rampCssGradient(props.mode) }} />
      <div className="legend__ticks num">
        {ticks.map((value) => (
          <span key={value} style={{ left: `${((value - ramp.min) / (ramp.max - ramp.min)) * 100}%` }}>
            {value}
          </span>
        ))}
      </div>
    </div>
  );
}
