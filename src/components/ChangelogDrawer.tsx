/** Monthly deployment changes: counters, filters and the list of changed sites. */
import { type ReactNode, useMemo, useState } from 'react';
import { CARRIERS, sortCarriers } from '../data/carriers';
import type { CarrierId, ChangelogData, ChangelogEntry } from '../types/tower';
import { formatDate, formatInt, formatLocation } from '../utils/format';
import { CarrierDot, CloseButton, Drawer, Spinner } from './ui';

export interface ChangelogDrawerProps {
  data: ChangelogData | null;
  error: string | null;
  onSelect: (entry: ChangelogEntry) => void;
  onClose: () => void;
}

type ChangeFilter = 'all' | ChangelogEntry['changeType'];

const CHANGE_LABELS: Readonly<Record<ChangelogEntry['changeType'], string>> = {
  new: 'New',
  upgraded: 'Upgraded',
  removed: 'Removed',
};

export function ChangelogDrawer(props: ChangelogDrawerProps): ReactNode {
  const { data } = props;
  const [province, setProvince] = useState('all');
  const [carrier, setCarrier] = useState<'all' | CarrierId>('all');
  const [change, setChange] = useState<ChangeFilter>('all');

  const provinces = useMemo(() => (data ? Object.keys(data.byProvince).sort() : []), [data]);
  const carriers = useMemo(() => (data ? sortCarriers(Object.keys(data.byCarrier) as CarrierId[]) : []), [data]);

  const entries = useMemo(() => {
    if (!data) return [];
    return data.entries.filter(
      (e) =>
        (province === 'all' || e.province === province) &&
        (carrier === 'all' || e.carriers.includes(carrier)) &&
        (change === 'all' || e.changeType === change),
    );
  }, [data, province, carrier, change]);

  const total = data ? data.counts.newSites + data.counts.upgradedSites + data.counts.removedSites : 0;

  const header = (
    <>
      <div className="drawer__title-row">
        <h2 className="drawer__title">Updates</h2>
        <CloseButton label="Close updates" onClick={props.onClose} />
      </div>
      {data ? (
        <div className="drawer__meta">
          <span>
            Updated {formatDate(data.currentDate)}
          </span>
          <span className="muted">
            {data.mode === 'recent_modifications' ? (
              <>
                Modified in the last {data.windowDays} days (switches to monthly diff on next update)
              </>
            ) : (
              <>
                Changes since {formatDate(data.previousDate)}
              </>
            )}
          </span>
        </div>
      ) : null}
    </>
  );

  if (!data) {
    return (
      <Drawer label="Updates" header={header}>
        <div className="drawer__state">{props.error ? <p role="alert">{props.error}</p> : <Spinner label="Loading updates" />}</div>
      </Drawer>
    );
  }

  return (
    <Drawer label="Updates" header={header}>
      <dl className="counters">
        <div>
          <dt>New sites</dt>
          <dd>{formatInt(data.counts.newSites)}</dd>
        </div>
        <div>
          <dt>Upgraded</dt>
          <dd>{formatInt(data.counts.upgradedSites)}</dd>
        </div>
        <div>
          <dt>New 5G</dt>
          <dd>{formatInt(data.counts.new5GSites)}</dd>
        </div>
        <div>
          <dt>Mid-band 5G</dt>
          <dd>{formatInt(data.counts.newMidBand5GSites)}</dd>
        </div>
      </dl>

      <div className="select-row">
        <label className="select">
          <span className="sr-only">Province</span>
          <select value={province} onChange={(event) => setProvince(event.target.value)}>
            <option value="all">All provinces</option>
            {provinces.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
        <label className="select">
          <span className="sr-only">Carrier</span>
          <select value={carrier} onChange={(event) => setCarrier(event.target.value as 'all' | CarrierId)}>
            <option value="all">All carriers</option>
            {carriers.map((id) => (
              <option key={id} value={id}>
                {CARRIERS[id].name}
              </option>
            ))}
          </select>
        </label>
        <label className="select">
          <span className="sr-only">Change type</span>
          <select value={change} onChange={(event) => setChange(event.target.value as ChangeFilter)}>
            <option value="all">All changes</option>
            <option value="new">New</option>
            <option value="upgraded">Upgraded</option>
            <option value="removed">Removed</option>
          </select>
        </label>
      </div>

      <p className="footnote">
        {formatInt(entries.length)} shown
        {data.entries.length < total ? ` (latest ${formatInt(data.entries.length)} of ${formatInt(total)})` : ''}
      </p>

      {entries.length ? (
        <ul className="changelog">
          {entries.map((entry) => (
            <li key={`${entry.siteId}:${entry.changeType}`}>
              <button
                type="button"
                className="changelog__item"
                disabled={entry.changeType === 'removed'}
                onClick={() => props.onSelect(entry)}
              >
                <span className="changelog__top">
                  <span className={`tag tag--${entry.changeType}`}>{CHANGE_LABELS[entry.changeType]}</span>
                  <span className="changelog__carriers">
                    {sortCarriers(entry.carriers).map((id) => (
                      <span key={id} className="cell-carrier">
                        <CarrierDot color={CARRIERS[id].color} />
                        {CARRIERS[id].shortName}
                      </span>
                    ))}
                  </span>
                  <span className="changelog__date">{formatDate(entry.date)}</span>
                </span>
                <span className="changelog__place">
                  {formatLocation(entry.location)} <span className="muted">{entry.province}</span>
                </span>
                <span className="changelog__summary">{entry.summary}</span>
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="note">No changes match these filters.</p>
      )}
    </Drawer>
  );
}
