"""Monthly deployment changelog: snapshot index, snapshot-to-snapshot diff, bootstrap.

Two modes produce the same ``ChangelogData`` shape (src/types/tower.ts):

``snapshot_diff``
    Exact comparison of this run's snapshot index with the previous run's
    (``--previous-snapshot``). A site is ``new`` when it did not exist,
    ``removed`` when it no longer exists, and ``upgraded`` when a carrier at the
    site gained a technology or a band it did not have there before (which
    includes a carrier arriving on an existing structure).

``recent_modifications``
    Bootstrap for the first run, when there is nothing to compare against. Cells
    whose ISED ``date_last_changed`` falls in the last 30 days stand in for "what
    changed": the site's older cells are treated as the previous state and run
    through the same comparison. Bulk administrative re-filings (a licensee
    re-dating a large share of its network on one day, e.g. every Eastlink cell
    on 2026-11-27) are excluded so they do not show up as thousands of fake
    deployments.

The snapshot index is a small gzip JSON keyed by ``siteId``. It stores, per
site, ``lat, lng, province, location, carriers, techs, bands, cellCount`` plus
``has5g``/``hasMid5g`` flags and a per-carrier tech/band breakdown used for
carrier-level attribution.

The changelog reports mobile service only. A site's entry describes its mobile
cells; a site with none (fixed wireless or a private network) stays in the index
with ``fwaOnly`` set, so that it can be recognized next month, but never produces
a change. A fixed wireless site that gains mobile cells is a new site, and a
site that loses its last mobile cell is a removed one. Version 1 indexes predate
this split and are rejected (``SnapshotVersionError``) rather than diffed.
"""

from __future__ import annotations

import gzip
import json
import math
import os
from collections.abc import Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import date, timedelta
from pathlib import Path

from etl.carriers import CARRIER_NAMES, CARRIER_RANK
from etl.normalize import (
    FIVE_G_TECHS,
    MID_BAND_5G_BANDS,
    TECH_RANK,
    has_5g,
    has_mid_band_5g,
    shard_for,
    summary_cells,
)
from etl.service import SERVICE_MOBILE

SNAPSHOT_VERSION = 2
BOOTSTRAP_WINDOW_DAYS = 30
MAX_ENTRIES = 500
#: Slots guaranteed to each change type before the rest is filled by significance.
RESERVED_ENTRIES = {"new": 150, "upgraded": 150, "removed": 50}
#: A site whose centroid moved (a carrier joined a few metres away) keeps its
#: history when the old and new centroids are this close.
REMATCH_RADIUS_M = 40.0

#: A (licensee, date_last_changed) group is a bulk re-filing when it covers at
#: least this share of the licensee's cells and at least this many cells.
BULK_REFILE_MIN_SHARE = 0.10
BULK_REFILE_MIN_CELLS = 200

#: Nobody builds a new site with 2G/3G in it: a site whose cells were all re-dated
#: and that still carries these is a re-filing, not a new build (bootstrap only).
LEGACY_TECHS = frozenset({"GSM", "HSPA"})

_TECH_LABELS = {"5GNR": "5G NR", "5GDSS": "5G DSS", "LTE": "LTE", "HSPA": "HSPA", "GSM": "GSM"}
_M_PER_DEG_LAT = 111_320.0


# --------------------------------------------------------------------------- #
# Snapshot index
# --------------------------------------------------------------------------- #


def _sorted_techs(techs: Iterable[str]) -> list[str]:
    return sorted(set(techs), key=lambda t: TECH_RANK.get(t, len(TECH_RANK)))


def _sorted_carriers(carriers: Iterable[str]) -> list[str]:
    return sorted(set(carriers), key=lambda c: CARRIER_RANK.get(c, len(CARRIER_RANK)))


class SnapshotVersionError(ValueError):
    """A snapshot index written by an incompatible version of the ETL."""


def entry_from_cells(cells: Sequence[dict], site: Mapping) -> dict:
    """Snapshot entry for ``site`` as it would look with only ``cells`` on air."""
    per_carrier: dict[str, dict[str, set]] = {}
    for cell in cells:
        profile = per_carrier.setdefault(cell["carrier"], {"techs": set(), "bands": set()})
        profile["techs"].add(cell["tech"])
        profile["bands"].add(cell["bandMhz"])
    carriers = _sorted_carriers(per_carrier)
    return {
        "lat": site["lat"],
        "lng": site["lng"],
        "province": site["province"],
        "location": site["location"],
        "carriers": carriers,
        "techs": _sorted_techs(cell["tech"] for cell in cells),
        "bands": sorted({cell["bandMhz"] for cell in cells}),
        "cellCount": len(cells),
        "has5g": has_5g(cells),
        "hasMid5g": has_mid_band_5g(cells),
        "perCarrier": {
            carrier: {
                "techs": _sorted_techs(per_carrier[carrier]["techs"]),
                "bands": sorted(per_carrier[carrier]["bands"]),
            }
            for carrier in carriers
        },
    }


def snapshot_entry(site: Mapping) -> dict:
    """Snapshot entry for a full ``SiteRecord`` (needs ``site['cells']``).

    Built from the site's mobile cells; a site without any is described by its
    fixed wireless cells and flagged ``fwaOnly``.
    """
    entry = entry_from_cells(summary_cells(site["cells"]), site)
    if site["fwaOnly"]:
        entry["fwaOnly"] = True
    return entry


def build_snapshot(
    entries: Mapping[str, dict],
    *,
    data_date: str,
    generated_at: str,
    source_etag: str = "",
    source_last_modified: str = "",
) -> dict:
    return {
        "version": SNAPSHOT_VERSION,
        "dataDate": data_date,
        "generatedAt": generated_at,
        "sourceEtag": source_etag,
        "sourceLastModified": source_last_modified,
        "siteCount": len(entries),
        "sites": {site_id: entries[site_id] for site_id in sorted(entries)},
    }


def write_snapshot(path: Path, snapshot: Mapping) -> None:
    """Write the index as deterministic gzip JSON (atomic replace)."""
    payload = json.dumps(snapshot, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    with open(tmp, "wb") as raw, gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as out:
        out.write(payload)
    os.replace(tmp, path)


def read_snapshot(path: Path) -> dict:
    with gzip.open(path, "rb") as handle:
        snapshot = json.loads(handle.read().decode("utf-8"))
    if not isinstance(snapshot, dict) or not isinstance(snapshot.get("sites"), dict):
        raise ValueError(f"{path} is not a snapshot index")
    if snapshot.get("version") != SNAPSHOT_VERSION:
        raise SnapshotVersionError(
            f"{path}: unsupported snapshot version {snapshot.get('version')!r} "
            f"(this build reads version {SNAPSHOT_VERSION})"
        )
    return snapshot


def is_same_dataset(snapshot: Mapping, *, source_etag: str, data_date: str) -> bool:
    """True when ``snapshot`` was built from the extract that is being built now."""
    if snapshot.get("sourceEtag") and source_etag:
        return snapshot["sourceEtag"] == source_etag
    return snapshot.get("dataDate") == data_date


def choose_diff_base(
    published: Mapping | None, baseline: Mapping | None, *, source_etag: str, data_date: str
) -> Mapping | None:
    """Pick the snapshot to diff the current build against.

    ``published`` is the latest published snapshot index and ``baseline`` the
    snapshot the published changelog was computed against. Normally the answer
    is ``published``. When the published dataset is the very extract being
    rebuilt (a forced redeploy), diffing against it would produce an empty
    changelog, so the baseline is used again; with no baseline the build falls
    back to the bootstrap changelog (None).
    """
    if published is None:
        return None
    if is_same_dataset(published, source_etag=source_etag, data_date=data_date):
        return baseline
    return published


# --------------------------------------------------------------------------- #
# Change classification
# --------------------------------------------------------------------------- #


@dataclass
class SiteChange:
    """One changed site, before it is rendered as a ``ChangelogEntry``."""

    site_id: str
    change_type: str  # 'new' | 'upgraded' | 'removed'
    entry: Mapping  # snapshot entry describing the site (current, or previous if removed)
    carriers: list[str]
    added_techs: list[str] = field(default_factory=list)
    added_bands: list[int] = field(default_factory=list)
    gained_5g: bool = False  # the site as a whole has 5G now and did not before
    gained_mid5g: bool = False  # ... mid-band (3500/3800 MHz) 5G
    adds_5g: bool = False  # some carrier added a 5G technology
    adds_mid5g: bool = False  # some carrier added mid-band 5G
    date: str = ""

    @property
    def rank(self) -> int:
        """Significance, most important first."""
        if self.change_type == "new":
            if self.gained_mid5g:
                return 0
            return 1 if self.gained_5g else 5
        if self.change_type == "upgraded":
            if self.adds_mid5g:
                return 2
            return 3 if self.adds_5g else 4
        return 6


def _entry_flags(entry: Mapping) -> tuple[bool, bool]:
    techs, bands = set(entry.get("techs", ())), set(entry.get("bands", ()))
    has5g = entry.get("has5g")
    mid5g = entry.get("hasMid5g")
    if has5g is None:
        has5g = bool(techs & FIVE_G_TECHS)
    if mid5g is None:
        mid5g = "5GNR" in techs and bool(bands & MID_BAND_5G_BANDS)
    return bool(has5g), bool(mid5g)


def _profiles(entry: Mapping) -> dict[str, tuple[set, set]]:
    """Per-carrier (techs, bands). Entries without a breakdown fall back to site-level sets."""
    per_carrier = entry.get("perCarrier")
    if per_carrier:
        return {c: (set(p["techs"]), set(p["bands"])) for c, p in per_carrier.items()}
    techs, bands = set(entry.get("techs", ())), set(entry.get("bands", ()))
    return {carrier: (set(techs), set(bands)) for carrier in entry.get("carriers", ())}


def _is_mid5g(techs: set, bands: set) -> bool:
    return "5GNR" in techs and bool(bands & MID_BAND_5G_BANDS)


def compare_entries(site_id: str, previous: Mapping | None, current: Mapping) -> SiteChange | None:
    """Classify the change from ``previous`` to ``current`` (None when nothing was gained)."""
    cur_5g, cur_mid = _entry_flags(current)
    if previous is None:
        return SiteChange(
            site_id=site_id,
            change_type="new",
            entry=current,
            carriers=list(current["carriers"]),
            added_techs=list(current["techs"]),
            added_bands=list(current["bands"]),
            gained_5g=cur_5g,
            gained_mid5g=cur_mid,
            adds_5g=cur_5g,
            adds_mid5g=cur_mid,
        )

    prev_profiles = _profiles(previous)
    added_techs: set = set()
    added_bands: set = set()
    carriers: list[str] = []
    adds_5g = adds_mid5g = False
    for carrier, (techs, bands) in _profiles(current).items():
        prev_techs, prev_bands = prev_profiles.get(carrier, (set(), set()))
        new_techs, new_bands = techs - prev_techs, bands - prev_bands
        if not new_techs and not new_bands:
            continue
        carriers.append(carrier)
        added_techs |= new_techs
        added_bands |= new_bands
        adds_5g = adds_5g or bool(new_techs & FIVE_G_TECHS)
        adds_mid5g = adds_mid5g or (
            _is_mid5g(techs, bands) and not _is_mid5g(prev_techs, prev_bands)
        )
    if not carriers:
        return None
    prev_5g, prev_mid = _entry_flags(previous)
    return SiteChange(
        site_id=site_id,
        change_type="upgraded",
        entry=current,
        carriers=_sorted_carriers(carriers),
        added_techs=_sorted_techs(added_techs),
        added_bands=sorted(added_bands),
        gained_5g=cur_5g and not prev_5g,
        gained_mid5g=cur_mid and not prev_mid,
        adds_5g=adds_5g,
        adds_mid5g=adds_mid5g,
    )


def _distance_m(a: Mapping, b: Mapping) -> float:
    dy = (a["lat"] - b["lat"]) * _M_PER_DEG_LAT
    dx = (a["lng"] - b["lng"]) * _M_PER_DEG_LAT * math.cos(math.radians(a["lat"]))
    return math.hypot(dx, dy)


def _rematch(
    gone: Mapping[str, Mapping], appeared: Mapping[str, Mapping], radius_m: float
) -> dict[str, str]:
    """Pair disappeared ids with appeared ids whose centroids are within ``radius_m``.

    Returns ``{current_id: previous_id}``; each id is used at most once, closest pairs first.
    """
    cell_deg = 0.001  # ~111 m grid, comfortably larger than the radius
    grid: dict[tuple[int, int], list[str]] = {}
    for site_id, entry in gone.items():
        key = (math.floor(entry["lat"] / cell_deg), math.floor(entry["lng"] / cell_deg))
        grid.setdefault(key, []).append(site_id)

    candidates: list[tuple[float, str, str]] = []
    for cur_id, entry in appeared.items():
        gx, gy = math.floor(entry["lat"] / cell_deg), math.floor(entry["lng"] / cell_deg)
        for dx in (-1, 0, 1):
            for dy in (-1, 0, 1):
                for prev_id in grid.get((gx + dx, gy + dy), ()):
                    distance = _distance_m(entry, gone[prev_id])
                    if distance <= radius_m:
                        candidates.append((distance, cur_id, prev_id))

    pairs: dict[str, str] = {}
    used_prev: set[str] = set()
    for _, cur_id, prev_id in sorted(candidates):
        if cur_id not in pairs and prev_id not in used_prev:
            pairs[cur_id] = prev_id
            used_prev.add(prev_id)
    return pairs


def diff_snapshots(previous: Mapping, current: Mapping) -> list[SiteChange]:
    """Exact site-level diff between two snapshot indexes."""
    prev_sites: Mapping[str, Mapping] = previous["sites"]
    cur_sites: Mapping[str, Mapping] = current["sites"]
    current_date = current.get("dataDate", "")

    gone = {sid: e for sid, e in prev_sites.items() if sid not in cur_sites}
    appeared = {sid: e for sid, e in cur_sites.items() if sid not in prev_sites}
    moved = _rematch(gone, appeared, REMATCH_RADIUS_M)  # current id -> previous id
    moved_prev = set(moved.values())

    changes: list[SiteChange] = []
    for site_id, entry in cur_sites.items():
        if site_id in prev_sites:
            before = prev_sites[site_id]
        elif site_id in moved:
            before = prev_sites[moved[site_id]]
        else:
            before = None
        had_mobile = before is not None and not before.get("fwaOnly")
        if entry.get("fwaOnly"):
            # Fixed wireless only now: nothing to report unless mobile service left.
            change = (
                SiteChange(
                    site_id=site_id,
                    change_type="removed",
                    entry=before,
                    carriers=list(before.get("carriers", ())),
                )
                if had_mobile
                else None
            )
        else:
            change = compare_entries(site_id, before if had_mobile else None, entry)
        if change is not None:
            change.date = current_date
            changes.append(change)
    for site_id, entry in gone.items():
        if site_id in moved_prev or entry.get("fwaOnly"):
            continue
        changes.append(
            SiteChange(
                site_id=site_id,
                change_type="removed",
                entry=entry,
                carriers=list(entry.get("carriers", ())),
                date=current_date,
            )
        )
    return changes


# --------------------------------------------------------------------------- #
# Bootstrap (no previous snapshot)
# --------------------------------------------------------------------------- #


def bootstrap_cutoff(data_date: str, window_days: int = BOOTSTRAP_WINDOW_DAYS) -> str:
    """First ``date_last_changed`` that counts as recent (ISO date)."""
    return (date.fromisoformat(data_date) - timedelta(days=window_days)).isoformat()


def find_bulk_refilings(
    cells_by_licensee_date: Mapping[tuple[str, str], int],
) -> set[tuple[str, str]]:
    """(licensee, date_last_changed) groups that are administrative mass re-filings."""
    totals: dict[str, int] = {}
    for (licensee, _), count in cells_by_licensee_date.items():
        totals[licensee] = totals.get(licensee, 0) + count
    return {
        (licensee, day)
        for (licensee, day), count in cells_by_licensee_date.items()
        if count >= BULK_REFILE_MIN_CELLS and count >= BULK_REFILE_MIN_SHARE * totals[licensee]
    }


def bootstrap_change(
    site: Mapping, cutoff: str, bulk_refilings: set[tuple[str, str]] = frozenset()
) -> SiteChange | None:
    """Classify one site from the ``lastChanged`` dates of its cells (needs ``site['cells']``).

    Only mobile cells count; a fixed-wireless-only site never produces a change.
    """
    cells = [cell for cell in site["cells"] if cell["service"] == SERVICE_MOBILE]
    if not cells:
        return None
    recent_flags = [
        cell["lastChanged"] >= cutoff
        and (cell["licensee"], cell["lastChanged"]) not in bulk_refilings
        for cell in cells
    ]
    if not any(recent_flags):
        return None
    older = [cell for cell, recent in zip(cells, recent_flags) if not recent]
    if not older and any(cell["tech"] in LEGACY_TECHS for cell in cells):
        return None
    current = entry_from_cells(cells, site)
    previous = entry_from_cells(older, site) if older else None
    change = compare_entries(site["id"], previous, current)
    if change is None:
        return None
    involved = set(change.carriers)
    change.date = max(
        cell["lastChanged"]
        for cell, recent in zip(cells, recent_flags)
        if recent and cell["carrier"] in involved
    )
    return change


# --------------------------------------------------------------------------- #
# ChangelogData
# --------------------------------------------------------------------------- #


def _join(items: Sequence[str]) -> str:
    return ", ".join(items)


def summarize(change: SiteChange) -> str:
    """One-line human summary of a change."""
    names = [
        "independent operator" if c == "other" else CARRIER_NAMES.get(c, c)
        for c in change.carriers
    ]
    who = " + ".join(names) if names else "unknown operator"
    lead = who[0].upper() + who[1:]
    if change.change_type == "removed":
        techs = _join([_TECH_LABELS.get(t, t) for t in change.entry.get("techs", ())])
        return f"{lead} site no longer licensed" + (f" ({techs})" if techs else "")
    techs = _join([_TECH_LABELS.get(t, t) for t in change.added_techs])
    bands = "/".join(str(b) for b in change.added_bands)
    if change.change_type == "new":
        detail = techs or "service"
        return f"New {who} site with {detail}" + (f" on {bands} MHz" if bands else "")
    who = lead
    if techs and bands:
        return f"{who} added {techs} on {bands} MHz"
    if techs:
        return f"{who} added {techs}"
    return f"{who} added {bands} MHz"


def changelog_entry(change: SiteChange) -> dict:
    entry = change.entry
    return {
        "siteId": change.site_id,
        "shard": shard_for(entry["lat"], entry["lng"]),
        "lat": entry["lat"],
        "lng": entry["lng"],
        "province": entry["province"],
        "location": entry["location"],
        "carriers": list(change.carriers),
        "changeType": change.change_type,
        "summary": summarize(change),
        "addedTechs": list(change.added_techs),
        "addedBands": list(change.added_bands),
        "date": change.date,
    }


def _order_key(change: SiteChange) -> tuple:
    # Most significant first, then newest, then largest, then a stable id.
    return (
        change.rank,
        tuple(-ord(ch) for ch in change.date),
        -int(change.entry.get("cellCount", 0)),
        change.site_id,
    )


def select_entries(changes: Sequence[SiteChange], max_entries: int = MAX_ENTRIES) -> list[SiteChange]:
    """Most significant changes, with a guaranteed share for each change type."""
    ordered = sorted(changes, key=_order_key)
    if len(ordered) <= max_entries:
        return ordered
    chosen: set[int] = set()
    taken = {kind: 0 for kind in RESERVED_ENTRIES}
    for index, change in enumerate(ordered):
        quota = RESERVED_ENTRIES.get(change.change_type, 0)
        if taken.get(change.change_type, 0) < quota:
            chosen.add(index)
            taken[change.change_type] += 1
    for index in range(len(ordered)):
        if len(chosen) >= max_entries:
            break
        chosen.add(index)
    return [ordered[index] for index in sorted(chosen)][:max_entries]


def _bump(table: dict, key: str, kind: str) -> None:
    row = table.setdefault(key, {"newSites": 0, "upgradedSites": 0, "removedSites": 0})
    row[{"new": "newSites", "upgraded": "upgradedSites", "removed": "removedSites"}[kind]] += 1


def build_changelog(
    changes: Sequence[SiteChange],
    *,
    mode: str,
    current_date: str,
    previous_date: str | None,
    window_days: int,
    max_entries: int = MAX_ENTRIES,
) -> dict:
    """``ChangelogData``: exact totals over all changes, entries capped for fast loading."""
    counts = {
        "newSites": 0,
        "upgradedSites": 0,
        "removedSites": 0,
        "new5GSites": 0,
        "newMidBand5GSites": 0,
    }
    by_province: dict[str, dict] = {}
    by_carrier: dict[str, dict] = {}
    for change in changes:
        kind = change.change_type
        counts[{"new": "newSites", "upgraded": "upgradedSites", "removed": "removedSites"}[kind]] += 1
        counts["new5GSites"] += int(change.gained_5g)
        counts["newMidBand5GSites"] += int(change.gained_mid5g)
        _bump(by_province, change.entry.get("province") or "XX", kind)
        for carrier in change.carriers:
            _bump(by_carrier, carrier, kind)
    return {
        "mode": mode,
        "currentDate": current_date,
        "previousDate": previous_date,
        "windowDays": window_days,
        "counts": counts,
        "byProvince": {key: by_province[key] for key in sorted(by_province)},
        "byCarrier": {
            key: by_carrier[key] for key in sorted(by_carrier, key=lambda c: CARRIER_RANK.get(c, 99))
        },
        "entries": [changelog_entry(change) for change in select_entries(changes, max_entries)],
    }


def window_days_between(previous_date: str | None, current_date: str) -> int:
    if not previous_date:
        return BOOTSTRAP_WINDOW_DAYS
    try:
        return max(0, (date.fromisoformat(current_date) - date.fromisoformat(previous_date)).days)
    except ValueError:
        return 0


def statuses(changes: Iterable[SiteChange]) -> dict[str, str]:
    """``siteId -> 'new' | 'upgraded'`` for stamping ``SiteRecord.status`` and the tiles."""
    return {c.site_id: c.change_type for c in changes if c.change_type in ("new", "upgraded")}
