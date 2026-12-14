/** What the map shows, how the estimates are made, and where they fall short. */
import { type KeyboardEvent, type ReactNode, useEffect, useRef } from 'react';
import type { DatasetMeta } from '../types/tower';
import { formatDate, formatInt } from '../utils/format';
import { CloseButton } from './ui';

function Ext(props: { href: string; children: ReactNode }): ReactNode {
  return (
    <a href={props.href} target="_blank" rel="noopener noreferrer">
      {props.children}
    </a>
  );
}

export function AboutModal(props: { meta: DatasetMeta | null; onClose: () => void }): ReactNode {
  const { meta } = props;
  const dialogRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => previous?.focus?.();
  }, []);

  // Keep Tab inside the dialog.
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key !== 'Tab') return;
    const focusable = dialogRef.current?.querySelectorAll<HTMLElement>('a[href], button:not([disabled])');
    if (!focusable?.length) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || document.activeElement === dialogRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="modal" onMouseDown={(event) => event.target === event.currentTarget && props.onClose()}>
      <div
        ref={dialogRef}
        className="modal__dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-title"
        tabIndex={-1}
        onKeyDown={onKeyDown}
      >
        <header className="modal__header">
          <h2 id="about-title">About this map</h2>
          <CloseButton label="Close" onClick={props.onClose} />
        </header>
        <div className="modal__body">
          <h3>Tower data</h3>
          <p>
            Sites and cells come from ISED&rsquo;s{' '}
            <Ext href="https://ised-isde.canada.ca/site/spectrum-management-system/en/download-sms-data">
              Spectrum Management System
            </Ext>{' '}
            extract (<code>Site_Data_Extract_FX.zip</code>), published monthly from carrier spectrum licence filings.
            {meta ? (
              <>
                {' '}
                The current build includes {formatInt(meta.stats.totalSites)} sites and {formatInt(meta.stats.totalCells)} cells
                as of {formatDate(meta.dataDate)}.
              </>
            ) : null}{' '}
            Antennas within 25 m are grouped into a single physical site. Fixed wireless and private networks (such as
            Rogers Seaside Wireless, Bell Wireless Home Internet, Xplore and WBS filings) are separated from mobile cell towers
            and hidden by default.
          </p>

          <h3>Elevation</h3>
          <p>
            Terrain profiles use public <Ext href="https://registry.opendata.aws/terrain-tiles/">AWS Terrain Tiles</Ext> (Terrarium
            format, ~30 m near a tower). This is a bare-earth elevation model, so buildings and tree cover are not included.
          </p>

          <h3>Signal estimates</h3>
          <p>
            Filed power values in watts are converted to dBm, then combined with antenna gain and line loss to get EIRP. From
            there, received RSRP accounts for per-resource-element power, distance and clutter path loss, knife-edge terrain
            diffraction across the first Fresnel zone, and 3GPP horizontal/vertical antenna patterns using the filed azimuth,
            beamwidth, and downtilt. Quality scores and speed ranges combine RSRP, estimated SINR, channel bandwidth, and MIMO
            layers.
          </p>

          <h3>Limitations</h3>
          <p>
            All signal and speed figures are modeled estimates, not field measurements. The map has no live tower congestion or
            backhaul data, and no building-level indoor or foliage loss beyond a general clutter term, so indoor reception is
            usually weaker than shown. For 5G active antenna systems (AAS), lobes show the steering envelope rather than a live
            beam. Carrier filings can lag behind on-air changes, and Bell and Telus share radio access across most of Canada
            (controlled by the shared-network toggle).
          </p>

          <h3>Attribution</h3>
          <p>
            Contains information licensed under the{' '}
            <Ext href="https://open.canada.ca/en/open-government-licence-canada">Open Government Licence – Canada</Ext> (
            <Ext href="https://ised-isde.canada.ca/site/spectrum-management-system/en/download-sms-data">ISED</Ext>). Basemaps and
            search: <Ext href="https://www.openstreetmap.org/copyright">OpenStreetMap</Ext>,{' '}
            <Ext href="https://openfreemap.org">OpenFreeMap</Ext>, <Ext href="https://www.openmaptiles.org">OpenMapTiles</Ext>,{' '}
            <Ext href="https://opentopomap.org">OpenTopoMap</Ext>, and <Ext href="https://www.esri.com">Esri</Ext> World Imagery.
            Built with <Ext href="https://maplibre.org">MapLibre GL JS</Ext> and{' '}
            <Ext href="https://protomaps.com/docs/pmtiles">PMTiles</Ext>.
          </p>
        </div>
      </div>
    </div>
  );
}
