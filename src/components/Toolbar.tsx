/** Top-right map controls: pin test, sector layer, basemap, share and about. */
import { CircleHelp, Crosshair, Share2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { BAND_GROUP_COLORS, BAND_GROUP_SHORT, type BasemapId, type SectorColorMode } from '../utils/filters';
import { Segmented } from './ui';

const BASEMAP_OPTIONS: ReadonlyArray<{ value: BasemapId; label: string }> = [
  { value: 'map', label: 'Map' },
  { value: 'topo', label: 'Topo' },
  { value: 'satellite', label: 'Satellite' },
];

const COLOR_OPTIONS: ReadonlyArray<{ value: SectorColorMode; label: string }> = [
  { value: 'carrier', label: 'Carrier' },
  { value: 'band', label: 'Band' },
];

/** Sector polygons exist in the tiles from this zoom up. */
export const SECTOR_MIN_ZOOM = 11;

export interface ToolbarProps {
  pinMode: boolean;
  onPinMode: (on: boolean) => void;
  sectorsOn: boolean;
  onSectors: (on: boolean) => void;
  sectorColorMode: SectorColorMode;
  onSectorColorMode: (mode: SectorColorMode) => void;
  basemap: BasemapId;
  onBasemap: (id: BasemapId) => void;
  zoom: number;
  onShare: () => void;
  onAbout: () => void;
}

export function Toolbar(props: ToolbarProps): ReactNode {
  return (
    <div className="toolbar" role="toolbar" aria-label="Map tools">
      <div className="toolbar__group">
        <button
          type="button"
          className="btn btn--tool"
          aria-pressed={props.pinMode}
          title="Click the map to estimate signal at that point"
          onClick={() => props.onPinMode(!props.pinMode)}
        >
          <Crosshair size={16} aria-hidden="true" />
          <span>Test signal</span>
        </button>
      </div>

      <div className="toolbar__group">
        <button
          type="button"
          className="btn btn--tool"
          aria-pressed={props.sectorsOn}
          title="Show antenna sectors when zoomed in"
          onClick={() => props.onSectors(!props.sectorsOn)}
        >
          Sectors
        </button>
        {props.sectorsOn ? (
          <>
            <Segmented
              label="Colour sectors by"
              size="sm"
              value={props.sectorColorMode}
              options={COLOR_OPTIONS}
              onChange={props.onSectorColorMode}
            />
            {props.sectorColorMode === 'band' ? (
              <span className="toolbar__legend" aria-label="Band colours">
                {(['low', 'mid', 'high'] as const).map((group) => (
                  <span key={group} className="toolbar__legend-item">
                    <span className="dot" style={{ background: BAND_GROUP_COLORS[group] }} aria-hidden="true" />
                    {BAND_GROUP_SHORT[group]}
                  </span>
                ))}
              </span>
            ) : null}
            {props.zoom < SECTOR_MIN_ZOOM ? <span className="toolbar__hint">Zoom in to see sectors</span> : null}
          </>
        ) : null}
      </div>

      <div className="toolbar__group">
        <Segmented label="Basemap" size="sm" value={props.basemap} options={BASEMAP_OPTIONS} onChange={props.onBasemap} />
      </div>

      <div className="toolbar__group">
        <button type="button" className="btn btn--tool" title="Copy a link to this view" onClick={props.onShare}>
          <Share2 size={16} aria-hidden="true" />
          <span>Share</span>
        </button>
        <button type="button" className="btn btn--tool btn--icon" aria-label="About" title="About" onClick={props.onAbout}>
          <CircleHelp size={17} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}
