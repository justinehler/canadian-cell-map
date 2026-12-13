#!/usr/bin/env python3
"""Build every data artifact of the Canadian Cell Map from ISED's Site Data Extract.

    python etl/build_data.py                         # download if needed, then build
    python etl/build_data.py --zip etl/raw/Site_Data_Extract_FX.zip --headers etl/raw/headers.txt
    python etl/build_data.py --previous-snapshot prev/snapshot_index.json.gz \\
                             --baseline-snapshot prev/snapshot_baseline.json.gz
    python etl/build_data.py --check-only --published-meta https://example.org/data/meta.json

Outputs (under ``--out-dir``, default ``public/data``):

    towers.pmtiles           vector tiles, z3..z12 (layers: towers, sectors)
    shards/{lat}_{lng}.json  full site + cell detail per 0.25 degree cell (ShardFile)
    meta.json                DatasetMeta
    changelog.json           ChangelogData
    snapshot_index.json.gz   compact per-site index used for next month's diff
    snapshot_baseline.json.gz  the index this build's changelog was diffed against
                               (absent on a bootstrap build)
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path

if __package__ in (None, ""):  # executed as a script: make the ``etl`` package importable
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from etl import source

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_OUT_DIR = REPO_ROOT / "public" / "data"


# --------------------------------------------------------------------------- #
# --check-only
# --------------------------------------------------------------------------- #


def check_only(args: argparse.Namespace) -> int:
    """Compare ISED's current file with the published dataset; never builds anything.

    Prints a JSON verdict and, inside GitHub Actions, writes ``changed=true|false``
    to ``$GITHUB_OUTPUT``. Exit code is 0 for both verdicts and non-zero only when
    ISED cannot be reached.
    """
    if args.zip and args.headers:
        upstream = source.parse_headers_file(Path(args.headers))
    else:
        upstream = source.head_source(args.source_url)

    published_location = args.published_meta or str(Path(args.out_dir) / "meta.json")
    published = source.load_published_source(published_location)
    changed = args.force or published is None or not upstream.same_as(published)
    verdict = {
        "changed": changed,
        "upstream": {"etag": upstream.etag, "lastModified": upstream.last_modified},
        "published": (
            None
            if published is None
            else {"etag": published.etag, "lastModified": published.last_modified}
        ),
        "publishedMeta": published_location,
    }
    print(json.dumps(verdict, indent=2))
    github_output = os.environ.get("GITHUB_OUTPUT")
    if github_output:
        with open(github_output, "a", encoding="utf-8") as handle:
            handle.write(f"changed={'true' if changed else 'false'}\n")
    return 0


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.split("\n", 1)[0])
    parser.add_argument("--check-only", action="store_true",
                        help="only report whether ISED's file differs from the published dataset")
    parser.add_argument("--zip", help="use this already-downloaded Site_Data_Extract_FX.zip")
    parser.add_argument("--headers",
                        help="saved HTTP response headers of the zip (default: headers.txt beside it)")
    parser.add_argument("--previous-snapshot",
                        help="last run's snapshot_index.json.gz; enables exact snapshot diffing")
    parser.add_argument("--baseline-snapshot",
                        help="published snapshot_baseline.json.gz; used instead of --previous-snapshot "
                             "when that one already describes the extract being built")
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR),
                        help="output directory (default: public/data)")
    parser.add_argument("--snapshot-out",
                        help="where to write the new snapshot index (default: <out-dir>/snapshot_index.json.gz)")
    parser.add_argument("--published-meta",
                        help="URL or path of the published meta.json for --check-only "
                             "(default: <out-dir>/meta.json)")
    parser.add_argument("--source-url", default=source.SOURCE_URL, help="ISED extract URL")
    parser.add_argument("--force", action="store_true",
                        help="with --check-only: report changed regardless of headers")
    parser.add_argument("--workers", type=int, default=None,
                        help="tile encoding processes (default: all CPUs)")
    parser.add_argument("--memory-limit", default=None,
                        help="DuckDB memory limit, e.g. 4GB (default: DuckDB's own)")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.check_only:
        return check_only(args)
    from etl import pipeline  # imported late: needs duckdb, pmtiles, mapbox-vector-tile

    return pipeline.build(args)


if __name__ == "__main__":
    raise SystemExit(main())
