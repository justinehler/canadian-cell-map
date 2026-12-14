"""Build orchestration: ISED zip -> cells -> sites -> changelog -> shards, tiles, meta.

Kept apart from ``build_data.py`` so that ``--check-only`` can run with nothing
but the standard library installed.
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import tempfile
import time
from pathlib import Path

import duckdb

from etl import build_tiles, changelog, normalize, source

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_RAW_DIR = REPO_ROOT / "etl" / "raw"
CACHE_DIR = REPO_ROOT / "etl" / ".cache"
BASELINE_NAME = "snapshot_baseline.json.gz"

_JSON_COMPACT = {"separators": (",", ":"), "ensure_ascii": False}


def log(message: str) -> None:
    print(f"[etl] {message}", flush=True)


def write_atomic(path: Path, text: str) -> None:
    """Write through a same-directory temp file so readers never see a partial file."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(text, encoding="utf-8")
    os.replace(tmp, path)


# --------------------------------------------------------------------------- #
# Build
# --------------------------------------------------------------------------- #


def load_snapshot(location: str | None, label: str) -> dict | None:
    """Read an optional snapshot index; a missing file just means "none"."""
    if not location:
        return None
    path = Path(location)
    if not path.is_file():
        log(f"{label} {path} not found")
        return None
    try:
        snapshot = changelog.read_snapshot(path)
    except changelog.SnapshotVersionError as error:
        # An index built under older classification rules cannot be compared
        # site for site; this build falls back to the bootstrap changelog.
        log(f"{label} ignored: {error}")
        return None
    log(f"{label}: {snapshot.get('dataDate')} ({snapshot.get('siteCount', 0):,} sites)")
    return snapshot


def resolve_source(args: argparse.Namespace) -> tuple[Path, source.SourceInfo]:
    """Locate (or download) the zip and work out its ETag / Last-Modified."""
    if args.zip:
        zip_path = Path(args.zip)
        if not zip_path.is_file():
            raise FileNotFoundError(f"--zip {zip_path} does not exist")
        headers_path = Path(args.headers) if args.headers else zip_path.with_name("headers.txt")
        if headers_path.is_file():
            return zip_path, source.parse_headers_file(headers_path)
        log(f"no response headers at {headers_path}; source ETag/Last-Modified left empty")
        return zip_path, source.SourceInfo(etag="", last_modified="")

    zip_path = DEFAULT_RAW_DIR / "Site_Data_Extract_FX.zip"
    headers_path = Path(args.headers) if args.headers else DEFAULT_RAW_DIR / "headers.txt"
    log(f"downloading {args.source_url}")
    info = source.download_source(zip_path, headers_path, args.source_url)
    log(f"downloaded {zip_path.stat().st_size / 1e6:.1f} MB")
    return zip_path, info


def bulk_refilings(con: duckdb.DuckDBPyConnection) -> set[tuple[str, str]]:
    rows = con.execute(
        "SELECT licensee, CAST(last_changed AS VARCHAR), count(*) FROM cells GROUP BY ALL"
    ).fetchall()
    return changelog.find_bulk_refilings({(licensee, day): n for licensee, day, n in rows})


def site_json(site: dict, cells_json: str) -> str:
    """Serialize a ``SiteRecord`` whose cells are already JSON."""
    head = json.dumps(site, **_JSON_COMPACT)
    return f'{head[:-1]},"cells":{cells_json}}}'


def write_shards(sites: list[dict], cells_json: list[str], shard_dir: Path) -> tuple[list[str], int]:
    """Write one ``ShardFile`` per 0.25 degree cell; remove shards that no longer exist."""
    shard_dir.mkdir(parents=True, exist_ok=True)
    by_shard: dict[str, list[int]] = {}
    for index, site in enumerate(sites):
        by_shard.setdefault(site["shard"], []).append(index)

    total_bytes = 0
    for shard, indexes in by_shard.items():
        indexes.sort(key=lambda i: sites[i]["id"])
        body = ",".join(
            f"{json.dumps(sites[i]['id'])}:{site_json(sites[i], cells_json[i])}" for i in indexes
        )
        text = f'{{"shard":{json.dumps(shard)},"sites":{{{body}}}}}'
        write_atomic(shard_dir / f"{shard}.json", text)
        total_bytes += len(text.encode("utf-8"))

    for stale in shard_dir.glob("*.json"):
        if stale.stem not in by_shard:
            stale.unlink()

    def sort_key(shard: str) -> tuple[int, int]:
        lat_bin, lng_bin = shard.split("_")
        return int(lat_bin), int(lng_bin)

    return sorted(by_shard, key=sort_key), total_bytes


def dataset_stats(sites: list[dict], flags: list[tuple[bool, bool]], con) -> dict:
    """``DatasetMeta.stats``.

    Totals, ``outdoorSites`` and ``byProvince`` count everything in the dataset.
    The 5G counts, ``byCarrier`` and ``byBand`` describe mobile service only, so
    a carrier's numbers never include the fixed wireless network it also owns.
    """
    mobile = f"service = '{normalize.SERVICE_MOBILE}'"
    by_carrier: dict[str, dict] = {}
    by_province: dict[str, dict] = {}
    for site in sites:
        if site["hasMobile"]:
            for carrier in site["carriers"]:
                by_carrier.setdefault(carrier, {"sites": 0, "cells": 0})["sites"] += 1
        row = by_province.setdefault(site["province"] or "XX", {"sites": 0, "cells": 0})
        row["sites"] += 1
        row["cells"] += site["cellCount"]
    for carrier, cells in con.execute(
        f"SELECT carrier, count(*) FROM cells WHERE {mobile} GROUP BY 1"
    ).fetchall():
        by_carrier.setdefault(carrier, {"sites": 0, "cells": 0})["cells"] = cells
    by_band = dict(
        con.execute(
            f"SELECT band, count(*) FROM cells WHERE {mobile} GROUP BY 1 ORDER BY 1"
        ).fetchall()
    )
    fwa_cells = con.execute(f"SELECT count(*) FROM cells WHERE NOT {mobile}").fetchone()[0]
    return {
        "totalSites": len(sites),
        "totalCells": sum(site["cellCount"] for site in sites),
        "fwaOnlySites": sum(site["fwaOnly"] for site in sites),
        "fwaCells": fwa_cells,
        "outdoorSites": sum(site["siteType"] == "O" for site in sites),
        "sitesWith5G": sum(f[0] for site, f in zip(sites, flags) if site["hasMobile"]),
        "sitesWithMidBand5G": sum(f[1] for site, f in zip(sites, flags) if site["hasMobile"]),
        "byCarrier": {
            c: by_carrier[c] for c in normalize.CARRIER_IDS if c in by_carrier
        },
        "byProvince": {p: by_province[p] for p in sorted(by_province)},
        "byBand": {str(band): count for band, count in by_band.items()},
    }


def build(args: argparse.Namespace) -> int:
    started = time.time()
    out_dir = Path(args.out_dir)
    snapshot_out = Path(args.snapshot_out) if args.snapshot_out else out_dir / "snapshot_index.json.gz"

    published = load_snapshot(args.previous_snapshot, "previous snapshot")
    baseline = load_snapshot(args.baseline_snapshot, "baseline snapshot")

    zip_path, info = resolve_source(args)

    # All scratch (extracted CSV, DuckDB spill, tile temp file) lives in one
    # on-disk folder that is removed when the run ends.
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    work_dir = Path(tempfile.mkdtemp(prefix="run-", dir=CACHE_DIR))
    previous_tempdir = tempfile.tempdir
    tempfile.tempdir = str(work_dir)
    try:
        log(f"extracting {zip_path.name}")
        csv_path = source.extract_csv(zip_path, work_dir)

        con = duckdb.connect(str(work_dir / "etl.duckdb"))
        con.execute(f"SET temp_directory = '{work_dir / 'duckdb_tmp'}'")
        if args.memory_limit:
            con.execute(f"SET memory_limit = '{args.memory_limit}'")

        stats = normalize.load_cells(con, csv_path)
        csv_path.unlink()
        log(
            f"rows: {stats.rows_total:,} total, {stats.rows_cellular:,} cellular, "
            f"{stats.rows_valid:,} valid, {stats.rows_current:,} current "
            f"-> {stats.cells:,} cells (data date {stats.data_date})"
        )
        log(f"power units (cells): {stats.power_cells}")
        log(f"fixed wireless cells: {stats.fwa_cells:,} {stats.fwa_networks}")
        log(f"Watt filing batches: {', '.join(stats.watt_batches) or 'none'}")

        site_count = normalize.assign_sites(con)
        log(f"clustered into {site_count:,} sites")

        # What to diff against: normally the published snapshot; on a rebuild of
        # the dataset that is already published, the baseline it was diffed against.
        previous = changelog.choose_diff_base(
            published, baseline, source_etag=info.etag, data_date=stats.data_date
        )
        if published is not None and previous is not published:
            log("published snapshot is this same dataset; diffing against its baseline instead")
        bootstrap = previous is None
        if bootstrap:
            log("no earlier snapshot to compare with; using the bootstrap changelog")
        cutoff = changelog.bootstrap_cutoff(stats.data_date)
        bulk = bulk_refilings(con) if bootstrap else set()
        if bulk:
            log(f"ignoring {len(bulk)} bulk re-filing day(s) in the bootstrap changelog")

        sites: list[dict] = []
        cells_json: list[str] = []
        sectors: list[list[dict]] = []
        flags: list[tuple[bool, bool]] = []
        entries: list[dict] = []
        pending_changes: list[tuple[int, changelog.SiteChange]] = []
        for site in normalize.iter_sites(con):
            index = len(sites)
            flags.append(build_tiles.site_flags(site))
            sectors.append(build_tiles.aggregate_sectors(site))
            entries.append(changelog.snapshot_entry(site))
            if bootstrap:
                change = changelog.bootstrap_change(site, cutoff, bulk)
                if change is not None:
                    pending_changes.append((index, change))
            cells_json.append(json.dumps(site.pop("cells"), **_JSON_COMPACT))
            sites.append(site)

        # Ids are final only after de-duplication; propagate them everywhere.
        normalize.dedupe_site_ids(sites)
        for site, site_sectors in zip(sites, sectors):
            for sector in site_sectors:
                sector["siteId"] = site["id"]
        snapshot = changelog.build_snapshot(
            {site["id"]: entry for site, entry in zip(sites, entries)},
            data_date=stats.data_date,
            generated_at=source.utc_now_iso(),
            source_etag=info.etag,
            source_last_modified=info.last_modified,
        )

        if bootstrap:
            changes = []
            for index, change in pending_changes:
                change.site_id = sites[index]["id"]
                changes.append(change)
            log_data = changelog.build_changelog(
                changes,
                mode="recent_modifications",
                current_date=stats.data_date,
                previous_date=None,
                window_days=changelog.BOOTSTRAP_WINDOW_DAYS,
            )
        else:
            changes = changelog.diff_snapshots(previous, snapshot)
            log_data = changelog.build_changelog(
                changes,
                mode="snapshot_diff",
                current_date=stats.data_date,
                previous_date=previous.get("dataDate") or None,
                window_days=changelog.window_days_between(
                    previous.get("dataDate"), stats.data_date
                ),
            )
        status_by_id = changelog.statuses(changes)
        for site, site_sectors in zip(sites, sectors):
            site["status"] = status_by_id.get(site["id"], "")
            for sector in site_sectors:
                sector["status"] = site["status"]
        log(f"changelog ({log_data['mode']}): {log_data['counts']}")

        shards, shard_bytes = write_shards(sites, cells_json, out_dir / "shards")
        del cells_json
        log(f"wrote {len(shards):,} shards ({shard_bytes / 1e6:.1f} MB)")

        tile_stats = build_tiles.build_pmtiles(
            sites, sectors, flags, out_dir / "towers.pmtiles",
            data_date=stats.data_date, workers=args.workers,
        )
        build_tiles.verify_pmtiles(out_dir / "towers.pmtiles", sites[len(sites) // 2])
        log(
            f"wrote towers.pmtiles: {tile_stats['bytes'] / 1e6:.1f} MB, {tile_stats['tiles']:,} tiles, "
            f"{tile_stats['sectorFeatures']:,} sector features"
        )

        meta = {
            "generatedAt": snapshot["generatedAt"],
            "sourceUrl": args.source_url,
            "sourceLastModified": info.last_modified,
            "sourceEtag": info.etag,
            "dataDate": stats.data_date,
            "shardStepDeg": normalize.SHARD_STEP_DEG,
            "availableShards": shards,
            "stats": dataset_stats(sites, flags, con),
        }
        con.close()
        write_atomic(out_dir / "changelog.json", json.dumps(log_data, **_JSON_COMPACT))
        changelog.write_snapshot(snapshot_out, snapshot)
        # Publish the baseline next to the snapshot so a later rebuild of this same
        # dataset can reproduce this changelog instead of diffing against itself.
        baseline_out = snapshot_out.with_name(BASELINE_NAME)
        if previous is not None:
            changelog.write_snapshot(baseline_out, previous)
        elif baseline_out.exists():
            baseline_out.unlink()
        # meta.json goes last: its presence marks a complete, consistent dataset.
        write_atomic(out_dir / "meta.json", json.dumps(meta, **_JSON_COMPACT))

        log(f"stats: {json.dumps({k: v for k, v in meta['stats'].items() if k.startswith(('total', 'fwa', 'outdoor', 'sitesWith'))})}")
        log(f"by carrier: {json.dumps(meta['stats']['byCarrier'])}")
        log(f"tiles by zoom: {json.dumps(tile_stats['byZoom'])}")
        log(f"snapshot index: {snapshot_out.stat().st_size / 1e6:.2f} MB")
        log(f"done in {time.time() - started:.0f} s")
        return 0
    finally:
        tempfile.tempdir = previous_tempdir
        shutil.rmtree(work_dir, ignore_errors=True)
