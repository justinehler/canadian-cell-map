"""Turn ISED's raw Site Data Extract into normalized cells and physical sites.

The heavy lifting runs as SQL in DuckDB; the rules live in SQL macros defined
here (one source of truth) with thin Python wrappers so they can be unit-tested.

What the live extract looks like (inspected December 2026, 2,202,467 rows):

* Every field is double-quoted and separated by ``","``, but embedded quotes and
  commas are NOT escaped (``""1331 Coker St, Greely, ON K4P 1A1""``). A standard
  CSV parser shifts ~1,000 rows by one or more columns, including 863 real Bell
  LTE rows. Splitting each line on the literal three-character delimiter ``","``
  parses every row into exactly 61 fields, so that is what we do.
* The file is a history, not a snapshot: each licence keeps every past upload
  (e.g. one Bell licence appears with nine upload dates, 2024-11 .. 2025-12).
  Only the latest upload of each licence is its current state (2.18M cellular
  rows -> 1.61M).
* One radio cell is filed once per licensed spectrum block it uses, so a 20 MHz
  LTE carrier spanning four 5 MHz PCS blocks is four rows with four block-centre
  frequencies. Rows are collapsed to one record per physical cell (-> ~0.7M).
* ``bandwidth`` is always MHz in the live file (0.01 .. 50). kHz/Hz are still
  handled defensively.
* ``tx_power`` mixes Watts and dBm; see "Transmit power units" below.
* ``tx_ant_omni_indicator`` is ``D`` (directional) / ``N`` (non-directional),
  never ``Y``. ``N`` rows are indoor/DAS/omni antennas with no beamwidth, but
  ~10k Bell ``N`` rows carry a real sector beamwidth and azimuth, so the flag is
  not trusted on its own: geometry decides.
* Downtilt sign differs by licensee: most file downtilt as a negative elevation
  angle, Vidéotron / Freedom / Xplore file it as a positive number.
* Not every cell is public mobile service: fixed wireless internet (Rogers'
  Seaside Wireless, Bell Wireless Home Internet, Xplore, Cogeco) and private
  networks are filed the same way. Each cell is tagged ``service = 'mobile' |
  'fwa'`` by the rules in ``etl/service.py``; a site's summary fields describe
  its mobile cells whenever it has any.

Personal data in the extract (licensee contact name, phone, e-mail) is never
loaded into any table.
"""

from __future__ import annotations

import math
from collections import Counter
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from datetime import date
from pathlib import Path

import duckdb
import numpy as np

from etl.carriers import CARRIER_IDS, CARRIER_RANK, licensee_key, resolve_carrier
from etl.service import (
    FWA_NETWORK_RANK,
    FWA_NETWORKS,
    SERVICE_FWA,
    SERVICE_MOBILE,
    classify_service,
)

# --------------------------------------------------------------------------- #
# Constants
# --------------------------------------------------------------------------- #

CELL_TECHS: tuple[str, ...] = ("5GNR", "5GDSS", "LTE", "HSPA", "GSM")
TECH_RANK: dict[str, int] = {tech: i for i, tech in enumerate(CELL_TECHS)}
FIVE_G_TECHS = frozenset({"5GNR", "5GDSS"})

BANDS: tuple[int, ...] = (600, 700, 850, 1900, 2100, 2300, 2600, 3500, 3800)
MID_BAND_5G_BANDS = frozenset({3500, 3800})

#: (band, lower MHz inclusive, upper MHz exclusive). ``tx_frequency`` can be a
#: downlink or (for some filings) an uplink centre, so both halves of each
#: paired band are listed. Verified against every licence category in the file.
BAND_RANGES: tuple[tuple[int, float, float], ...] = (
    (600, 610.0, 698.0),  # 600 MHz (B71): 617-652 DL / 663-698 UL
    (700, 698.0, 806.0),  # 700 MHz (B12/13/17/29)
    (850, 806.0, 900.0),  # Cellular 850 (B5/B26)
    (2100, 1695.0, 1800.0),  # AWS-1/3 uplink 1710-1780
    (1900, 1850.0, 2000.0),  # PCS incl. G block (B2/B25)
    (2100, 2000.0, 2025.0),  # AWS-4 lower 2000-2020
    (2100, 2100.0, 2200.5),  # AWS-1/3/4 downlink 2110-2200
    (2300, 2300.0, 2400.0),  # WCS (B30)
    (2600, 2496.0, 2690.5),  # BRS (B7/B38/B41)
    (3500, 3400.0, 3650.0),  # 3500 MHz (n78): 3450-3650
    (3800, 3650.0, 4000.5),  # 3800 MHz (n77) incl. former WBS 3650-3700
)

BAND_GROUPS: dict[int, str] = {
    600: "low", 700: "low", 850: "low",
    1900: "mid", 2100: "mid", 2300: "mid", 2600: "mid",
    3500: "high", 3800: "high",
}

CANADA_LAT = (41.0, 84.0)
CANADA_LNG = (-141.0, -52.0)

SHARD_STEP_DEG = 0.25
CLUSTER_RADIUS_M = 25.0

# -- Transmit power units ---------------------------------------------------- #
#
# ISED does not enforce a unit for ``tx_power`` and licensees disagree. Each
# (licensee, upload_date) "filing batch" is internally consistent, so the unit is
# decided per batch from its value distribution, then a few physically
# impossible rows are overridden individually.
#
# Findings in the December 2026 extract:
#   * dBm: Rogers, Fido, TELUS, SaskTel, Eastlink (Bragg), Xplore, Cogeco,
#     Sogetel and Bell from 2026 on. Values cluster on 40/43/46/49/52 and are
#     never above ~56 (400 W) in batches of up to 230k rows.
#   * Watts: Bell Mobility uploads up to 2025-12-18 (0.252, 6.325, 64.719,
#     155.618 ... these are the exact antilogs of the 24.01 / 38.01 / 48.11 /
#     51.92 dBm values in Bell's later dBm uploads), Vidéotron and Freedom
#     Mobile (40, 73.54, 99.03, 103.09), Tbaytel (20/40/60/80) and Ecotel.
#   * W batches always show their hand: 4-100 % of values exceed 57 (impossible
#     as dBm: > 500 W conducted) or most values carry three decimals. The worst
#     dBm batch has 0.04 % of values above 57.
#
# Batch rule (``classify_power_batches``):
#   1. "W" if >= 1 % of positive values are > 57, or >= 50 % have >= 3 decimals.
#   2. else "dBm" if the batch is large and varied (>= 200 positive values,
#      >= 5 distinct) - a real Watt filing of that size would trip rule 1.
#   3. else undecided (tiny or single-valued batches, e.g. 35,071 Vidéotron
#      rows that are all exactly "40"): inherit from the same licensee's nearest
#      decided batch by upload date; with no decided batch at all, assume dBm.
#
# Row overrides inside a dBm batch (``power_unit`` macro):
#   * value > 57  -> Watts (Bell "67", TELUS "59"/"62": 48 dBm radios).
#   * value < 10  -> Watts (Bell "0.5" = 27 dBm small cells, "9" = 39.5 dBm).
#     10 dBm is the floor for a licensed cell; 12-15 dBm DAS remotes do exist.
#   * value <= 0 or missing (Bell files -0.1 / 0 as a placeholder on ~28k rows)
#     -> "estimated": the median of reported cells of the same carrier, band,
#     site type and antenna class is used instead.
DBM_MAX_PLAUSIBLE = 57.0
DBM_MIN_PLAUSIBLE = 10.0
BATCH_W_SHARE_ABOVE_MAX = 0.01
BATCH_W_SHARE_3_DECIMALS = 0.50
BATCH_DBM_MIN_ROWS = 200
BATCH_DBM_MIN_DISTINCT = 5
FALLBACK_POWER_DBM = {"O": 43.0, "I": 24.0, "U": 43.0}

# -- Bandwidth --------------------------------------------------------------- #
#: Largest channel a single cell of each technology can have (MHz).
TECH_MAX_BW_MHZ = {"GSM": 5.0, "HSPA": 10.0, "LTE": 20.0, "5GNR": 100.0, "5GDSS": 100.0}
DEFAULT_BW_MHZ = {"GSM": 0.2, "HSPA": 5.0, "LTE": 10.0, "5GNR": 10.0, "5GDSS": 10.0}

# -- Antenna defaults --------------------------------------------------------- #
#: Used when gain is missing, 0 or implausible (> 30 dBi), which is ~10 % of rows.
DEFAULT_GAIN_DBI = {"low": 14.5, "mid": 17.5, "high": 24.0}
DEFAULT_OMNI_GAIN_DBI = 2.0
MAX_GAIN_DBI = 30.0
MAX_LINE_LOSS_DB = 30.0
DEFAULT_VERT_BW_DEG = 10.0
DEFAULT_OMNI_VERT_BW_DEG = 60.0
DEFAULT_TDD_DL_PCT = 75
TDD_BANDS = (2300, 3500, 3800)

#: A cell's rows older than this relative to its newest upload are superseded
#: filings left behind by renumbered licences (monthly cycles are >= 28 days
#: apart; one carrier's cycle spans at most ~12 days).
CURRENT_WINDOW_DAYS = 21

PLACEHOLDER_LOCATIONS = ("", ".", "..", "...", "....", "-", "N/A", "NA", "NOSTATIONS", "TBD")

#: Columns we need, by ISED header name (the trailing ``*`` on some is dropped).
REQUIRED_COLUMNS: tuple[str, ...] = (
    "upload_date", "licence_number", "licence_category", "licensee_name", "location",
    "station_type", "tx_radio_manufacturer_code",
    "technology", "cell_id", "physical_id", "province_code", "latitude", "longitude",
    "site_type", "structure_height", "structure_type", "date_last_changed",
    "tx_frequency", "rx_frequency", "bandwidth", "tx_power", "downlink_allocation",
    "tx_ant_type", "tx_number_antennas", "rx_number_antennas", "tx_ant_model_no",
    "tx_ant_manufacturer", "tx_ant_height", "tx_ant_omni_indicator",
    "tx_ant_horiz_beamwidth", "tx_ant_vert_beamwidth", "tx_ant_azimuth",
    "tx_ant_elevation_angle", "tx_ant_gain", "tx_line_loss",
)

CSV_DELIMITER = '","'


# --------------------------------------------------------------------------- #
# SQL macros (single source of truth for the row-level rules)
# --------------------------------------------------------------------------- #


def _band_case(expr: str) -> str:
    whens = " ".join(
        f"WHEN {expr} >= {lo} AND {expr} < {hi} THEN {band}" for band, lo, hi in BAND_RANGES
    )
    return f"CASE {whens} ELSE NULL END"


def _band_group_case(expr: str) -> str:
    whens = " ".join(f"WHEN {band} THEN '{group}'" for band, group in BAND_GROUPS.items())
    return f"CASE {expr} {whens} ELSE NULL END"


def _fwa_network_case(expr: str) -> str:
    whens = " ".join(
        f"WHEN {rank} THEN '{name}'" for name, rank in FWA_NETWORK_RANK.items()
    )
    return f"CASE {expr} {whens} ELSE NULL END"


def _tech_map_case(expr: str, mapping: dict[str, float]) -> str:
    whens = " ".join(f"WHEN '{tech}' THEN {value}" for tech, value in mapping.items())
    return f"CASE {expr} {whens} ELSE NULL END"


MACROS_SQL: tuple[str, ...] = (
    # Trim and drop stray quote characters left by the unescaped source quoting.
    """CREATE OR REPLACE MACRO clean_text(s) AS nullif(trim(replace(s, '"', '')), '')""",
    """CREATE OR REPLACE MACRO to_num(s) AS try_cast(clean_text(s) AS DOUBLE)""",
    # First dash-separated token of a cell id: the PLMN for most licensees
    # ("302720-65500-..."), the bare MNC for Bell ("610-56015-...").
    """CREATE OR REPLACE MACRO plmn_prefix(s) AS CASE
           WHEN contains(coalesce(clean_text(s), ''), '-')
           THEN trim(split_part(clean_text(s), '-', 1))
           ELSE '' END""",
    f"""CREATE OR REPLACE MACRO band_mhz(f) AS {_band_case("f")}""",
    f"""CREATE OR REPLACE MACRO band_group(b) AS {_band_group_case("b")}""",
    # Bandwidth to MHz. No cell channel exceeds 100 MHz below 6 GHz, and no
    # channel is narrower than ~180 kHz, so 100 < b <= 100000 can only be kHz and
    # anything larger can only be Hz.
    """CREATE OR REPLACE MACRO bandwidth_mhz(b) AS CASE
           WHEN b IS NULL OR b <= 0 THEN NULL
           WHEN b > 100000 THEN b / 1000000.0
           WHEN b > 100 THEN b / 1000.0
           ELSE b END""",
    """CREATE OR REPLACE MACRO watts_to_dbm(w) AS 10.0 * log10(w * 1000.0)""",
    f"""CREATE OR REPLACE MACRO power_unit(raw, batch_unit) AS CASE
           WHEN raw IS NULL OR raw <= 0 THEN 'estimated'
           WHEN batch_unit = 'W' THEN 'W'
           WHEN raw > {DBM_MAX_PLAUSIBLE} OR raw < {DBM_MIN_PLAUSIBLE} THEN 'W'
           ELSE 'dBm' END""",
    """CREATE OR REPLACE MACRO power_dbm(raw, unit) AS CASE unit
           WHEN 'W' THEN watts_to_dbm(raw)
           WHEN 'dBm' THEN raw
           ELSE NULL END""",
    # Omni when explicitly flagged (Y/O - the documented values, absent from the
    # live file), when no usable horizontal beamwidth or azimuth is filed, or
    # when the beamwidth is a full circle.
    """CREATE OR REPLACE MACRO is_omni(flag, hbw, az) AS
           coalesce(upper(flag) IN ('Y', 'O'), false)
           OR hbw IS NULL OR hbw <= 0 OR hbw >= 359 OR az IS NULL""",
    """CREATE OR REPLACE MACRO norm_tilt(t, sign) AS CASE
           WHEN t IS NULL THEN 0.0
           ELSE greatest(-90.0, least(90.0,
                sign * (CASE WHEN t > 180 THEN t - 360 ELSE t END))) END""",
    # Channel bandwidth of a cell filed as several licensed blocks. If the
    # declared widths tile the spanned range (sum == span) each row declared its
    # own block and the channel is the sum; otherwise every row declared the
    # full channel and the channel is the largest declared width.
    f"""CREATE OR REPLACE MACRO channel_bw(tech, n_blocks, f_lo, f_hi, bw_lo, bw_hi, bw_sum, bw_max) AS
           CASE
             WHEN bw_max IS NULL THEN {_tech_map_case("tech", DEFAULT_BW_MHZ)}
             WHEN n_blocks > 1
                  AND abs(bw_sum - ((f_hi - f_lo) + (bw_lo + bw_hi) / 2.0))
                      <= greatest(0.6, 0.06 * bw_sum)
                  AND bw_sum <= 1.01 * {_tech_map_case("tech", TECH_MAX_BW_MHZ)}
             THEN bw_sum
             ELSE bw_max END""",
    # Snap 9.99 / 19.9 / 59.94 style declarations to the integer they mean
    # (within 0.6 %, at least 0.06 MHz).
    """CREATE OR REPLACE MACRO snap_bw(b) AS CASE
           WHEN round(b) >= 1 AND abs(b - round(b)) <= greatest(0.06, 0.006 * b) + 1e-9
           THEN round(b)
           ELSE round(b, 2) END""",
)


def install_macros(con: duckdb.DuckDBPyConnection) -> None:
    for statement in MACROS_SQL:
        con.execute(statement)


_macro_connection: duckdb.DuckDBPyConnection | None = None


def _macros() -> duckdb.DuckDBPyConnection:
    global _macro_connection
    if _macro_connection is None:
        _macro_connection = duckdb.connect(":memory:")
        install_macros(_macro_connection)
    return _macro_connection


def band_for_freq(freq_mhz: float | None) -> int | None:
    """Standard band bucket for a TX centre frequency, or None when not cellular."""
    return _macros().execute("SELECT band_mhz(?::DOUBLE)", [freq_mhz]).fetchone()[0]


def band_group(band_mhz: int) -> str | None:
    return BAND_GROUPS.get(band_mhz)


def plmn_prefix(cell_id: str | None) -> str:
    """PLMN prefix of a filed cell id (``""`` when the id has no dash-separated parts)."""
    return _macros().execute("SELECT plmn_prefix(?::VARCHAR)", [cell_id]).fetchone()[0]


def normalize_bandwidth(raw: float | None) -> float | None:
    """Declared bandwidth in MHz (accepts MHz, kHz or Hz input)."""
    return _macros().execute("SELECT bandwidth_mhz(?::DOUBLE)", [raw]).fetchone()[0]


def normalize_power(raw: float | None, batch_unit: str) -> tuple[float | None, str]:
    """Return ``(txPowerDbm, powerUnit)`` for one raw value in a batch of ``batch_unit``.

    ``txPowerDbm`` is None when the unit is ``estimated`` (filled later from peers).
    """
    row = (
        _macros()
        .execute(
            "SELECT power_dbm(v, power_unit(v, u)), power_unit(v, u) "
            "FROM (SELECT ?::DOUBLE AS v, ?::VARCHAR AS u)",
            [raw, batch_unit],
        )
        .fetchone()
    )
    return row[0], row[1]


def channel_bandwidth(tech: str, blocks: Sequence[tuple[float, float]]) -> float:
    """Channel bandwidth (MHz) of a cell from its ``(tx_freq, declared_bw)`` block rows."""
    ordered = sorted(blocks)
    f_lo, bw_lo = ordered[0]
    f_hi, bw_hi = ordered[-1]
    return (
        _macros()
        .execute(
            "SELECT snap_bw(channel_bw(?, ?, ?, ?, ?, ?, ?, ?))",
            [tech, len(ordered), f_lo, f_hi, bw_lo, bw_hi,
             sum(bw for _, bw in ordered), max(bw for _, bw in ordered)],
        )
        .fetchone()[0]
    )


# --------------------------------------------------------------------------- #
# Power batch classification
# --------------------------------------------------------------------------- #


@dataclass(frozen=True)
class PowerBatch:
    """Value statistics of one (licensee, upload_date) filing batch."""

    licensee_key: str
    upload_date: date
    n_positive: int
    n_above_max: int
    n_three_decimals: int
    n_distinct: int


def _batch_evidence(batch: PowerBatch) -> str | None:
    if batch.n_positive <= 0:
        return None
    if (
        batch.n_above_max / batch.n_positive >= BATCH_W_SHARE_ABOVE_MAX
        or batch.n_three_decimals / batch.n_positive >= BATCH_W_SHARE_3_DECIMALS
    ):
        return "W"
    if batch.n_positive >= BATCH_DBM_MIN_ROWS and batch.n_distinct >= BATCH_DBM_MIN_DISTINCT:
        return "dBm"
    return None


def classify_power_batches(batches: Iterable[PowerBatch]) -> dict[tuple[str, date], str]:
    """Decide ``'W'`` or ``'dBm'`` for every batch (rules in the module comment)."""
    batches = list(batches)
    decided: dict[tuple[str, date], str] = {}
    by_licensee: dict[str, list[tuple[date, str]]] = {}
    for batch in batches:
        unit = _batch_evidence(batch)
        if unit is not None:
            decided[(batch.licensee_key, batch.upload_date)] = unit
            by_licensee.setdefault(batch.licensee_key, []).append((batch.upload_date, unit))

    result: dict[tuple[str, date], str] = {}
    for batch in batches:
        key = (batch.licensee_key, batch.upload_date)
        if key in decided:
            result[key] = decided[key]
            continue
        peers = by_licensee.get(batch.licensee_key)
        if not peers:
            result[key] = "dBm"
            continue
        # Nearest decided upload of the same licensee; a later one wins a tie.
        nearest = min(
            peers,
            key=lambda peer: (abs((peer[0] - batch.upload_date).days), -peer[0].toordinal()),
        )
        result[key] = nearest[1]
    return result


# --------------------------------------------------------------------------- #
# Spatial clustering
# --------------------------------------------------------------------------- #

_M_PER_DEG_LAT = 111_320.0


def cluster_points(
    lats: Sequence[float], lngs: Sequence[float], radius_m: float = CLUSTER_RADIUS_M
) -> np.ndarray:
    """Group points closer than ``radius_m`` into clusters (single linkage).

    Returns an integer label per input point. Labels are dense, start at 0 and
    are numbered by each cluster's first member in (lat, lng) order, so the
    result does not depend on input order.

    Implementation: latitude sweep (only points within ``radius_m`` north of the
    current one are compared) feeding a union-find. Single linkage means a chain
    of antennas each within 25 m of the next becomes one site, which is the
    desired behaviour for a rooftop or a tower compound.
    """
    lat = np.asarray(lats, dtype=np.float64)
    lng = np.asarray(lngs, dtype=np.float64)
    n = lat.size
    if n == 0:
        return np.zeros(0, dtype=np.int64)

    order = np.lexsort((lng, lat))
    lat_s = lat[order]
    lng_s = lng[order]
    parent = np.arange(n, dtype=np.int64)

    def find(i: int) -> int:
        root = i
        while parent[root] != root:
            root = parent[root]
        while parent[i] != root:
            parent[i], i = root, parent[i]
        return root

    dlat_deg = radius_m / _M_PER_DEG_LAT
    ends = np.searchsorted(lat_s, lat_s + dlat_deg, side="right")
    cos_lat = np.cos(np.radians(lat_s))
    for i in range(n):
        end = int(ends[i])
        if end <= i + 1:
            continue
        dy = (lat_s[i + 1 : end] - lat_s[i]) * _M_PER_DEG_LAT
        dx = (lng_s[i + 1 : end] - lng_s[i]) * _M_PER_DEG_LAT * cos_lat[i]
        near = np.nonzero(dx * dx + dy * dy <= radius_m * radius_m)[0]
        if near.size == 0:
            continue
        root_i = find(i)
        for j in near:
            root_j = find(i + 1 + int(j))
            if root_j != root_i:
                # Keep the smaller sorted index as root so labels stay ordered.
                if root_j < root_i:
                    root_i, root_j = root_j, root_i
                parent[root_j] = root_i

    roots = np.fromiter((find(i) for i in range(n)), dtype=np.int64, count=n)
    _, dense = np.unique(roots, return_inverse=True)
    labels = np.empty(n, dtype=np.int64)
    labels[order] = dense
    return labels


# --------------------------------------------------------------------------- #
# Site identity
# --------------------------------------------------------------------------- #


def shard_for(lat: float, lng: float) -> str:
    """0.25-degree spatial shard key, ``"{latBin}_{lngBin}"``."""
    return f"{math.floor(lat * 4)}_{math.floor(lng * 4)}"


def site_id_for(lat: float, lng: float, province: str) -> str:
    """Deterministic site id from the cluster centroid (1e-5 deg, ~1 m) and province.

    Example: ``ON-4365321-7938412`` for 43.65321 N, 79.38412 W.
    """
    prov = province if province else "XX"
    return f"{prov}-{round(lat * 1e5):d}-{round(abs(lng) * 1e5):d}"


# --------------------------------------------------------------------------- #
# DuckDB pipeline
# --------------------------------------------------------------------------- #


@dataclass
class LoadStats:
    """Row accounting for one ETL run (reported in the build log)."""

    rows_total: int = 0
    rows_rejected: int = 0
    rows_cellular: int = 0
    rows_bad_coordinates: int = 0
    rows_bad_band: int = 0
    rows_valid: int = 0
    rows_current: int = 0
    cells: int = 0
    fwa_cells: int = 0
    fwa_networks: dict[str, int] = field(default_factory=dict)
    data_date: str = ""
    power_rows: dict[str, int] = field(default_factory=dict)
    power_cells: dict[str, int] = field(default_factory=dict)
    watt_batches: list[str] = field(default_factory=list)
    tilt_flipped_licensees: list[str] = field(default_factory=list)


def read_header(csv_path: Path) -> list[str]:
    """Column names from the first line (BOM, quotes and ``*`` markers removed)."""
    with open(csv_path, "r", encoding="utf-8-sig", newline="") as handle:
        line = handle.readline().rstrip("\r\n")
    return [name.strip().strip('"').rstrip("*").strip() for name in line.split(CSV_DELIMITER)]


def _load_raw(con: duckdb.DuckDBPyConnection, csv_path: Path) -> int:
    header = read_header(csv_path)
    missing = [name for name in REQUIRED_COLUMNS if name not in header]
    if missing:
        raise ValueError(f"ISED CSV is missing expected columns: {', '.join(missing)}")

    columns = ", ".join(f"'c{i}': 'VARCHAR'" for i in range(len(header)))
    first, last = header[0], header[-1]
    selected = []
    for name in REQUIRED_COLUMNS:
        column = f"c{header.index(name)}"
        if name == first:
            # First field keeps its opening quote; last keeps its closing quote.
            column = f"ltrim({column}, '﻿\"')"
        if name == last:
            column = f"rtrim({column}, '\"\r')"
        selected.append(f"{column} AS {name}")

    con.execute(
        f"""
        CREATE OR REPLACE TABLE raw AS
        SELECT {", ".join(selected)}
        FROM read_csv(?, delim = '{CSV_DELIMITER}', quote = '', escape = '', header = false,
                      skip = 1, columns = {{{columns}}}, auto_detect = false,
                      ignore_errors = true, store_rejects = true)
        """,
        [str(csv_path)],
    )
    return con.execute("SELECT count(DISTINCT line) FROM reject_errors").fetchone()[0]


def _tech_list_sql() -> str:
    return ", ".join(f"'{tech}'" for tech in CELL_TECHS)


def load_cells(con: duckdb.DuckDBPyConnection, csv_path: Path) -> LoadStats:
    """Parse the extract and build the ``cells`` table (one row per physical cell)."""
    install_macros(con)
    stats = LoadStats()
    stats.rows_rejected = _load_raw(con, csv_path)
    stats.rows_total = con.execute("SELECT count(*) FROM raw").fetchone()[0]

    # (Licensee, PLMN prefix) -> carrier, resolved in Python once per distinct pair.
    # The PLMN only matters for licensees shared by two networks.
    pairs = con.execute(
        "SELECT DISTINCT licensee_name, plmn_prefix(cell_id) FROM raw"
    ).fetchall()
    con.execute(
        "CREATE OR REPLACE TABLE carrier_map (licensee_name VARCHAR, plmn VARCHAR, "
        "carrier VARCHAR, licensee_key VARCHAR, carrier_rank INTEGER)"
    )
    con.executemany(
        "INSERT INTO carrier_map VALUES (?, ?, ?, ?, ?)",
        [
            (name, plmn, carrier, licensee_key(name), CARRIER_RANK[carrier])
            for name, plmn in pairs
            for carrier in [resolve_carrier(name, plmn)]
        ],
    )

    # Typed cellular rows. ``IS NOT DISTINCT FROM`` keeps a NULL licensee joinable.
    con.execute(
        f"""
        CREATE OR REPLACE TABLE typed AS
        SELECT
            try_cast(clean_text(r.upload_date) AS DATE)              AS upload_date,
            coalesce(clean_text(r.licence_number), '')               AS licence_number,
            coalesce(clean_text(r.licensee_name), '')                AS licensee,
            m.carrier, m.licensee_key, m.carrier_rank, m.plmn,
            coalesce(upper(clean_text(r.licence_category)), '')      AS licence_category,
            coalesce(upper(clean_text(r.tx_radio_manufacturer_code)), '') AS radio_maker,
            clean_text(r.technology)                                 AS tech,
            coalesce(clean_text(r.cell_id), '')                      AS cell_id,
            try_cast(to_num(r.physical_id) AS INTEGER)               AS pci,
            coalesce(upper(clean_text(r.province_code)), '')         AS province,
            round(to_num(r.latitude), 6)                             AS lat,
            round(to_num(r.longitude), 6)                            AS lng,
            CASE WHEN upper(clean_text(r.site_type)) IN ('O', 'I')
                 THEN upper(clean_text(r.site_type)) ELSE 'U' END    AS site_type,
            CASE WHEN upper(clean_text(r.structure_type)) IN ('T','R','P','S','F','M','O')
                 THEN upper(clean_text(r.structure_type)) ELSE 'O' END AS struct_type,
            greatest(0.0, least(700.0, coalesce(to_num(r.structure_height), 0.0))) AS struct_height,
            CASE WHEN upper(clean_text(r.location)) IN
                      ({", ".join(f"'{p}'" for p in PLACEHOLDER_LOCATIONS if p)})
                 THEN '' ELSE coalesce(left(clean_text(r.location), 120), '') END AS location,
            try_cast(clean_text(r.date_last_changed) AS DATE)        AS last_changed,
            to_num(r.tx_frequency)                                   AS tx_freq,
            to_num(r.rx_frequency)                                   AS rx_freq,
            band_mhz(to_num(r.tx_frequency))                         AS band,
            bandwidth_mhz(to_num(r.bandwidth))                       AS bw_decl,
            to_num(r.tx_power)                                       AS raw_power,
            len(split_part(clean_text(r.tx_power), '.', 2))          AS power_decimals,
            try_cast(to_num(r.downlink_allocation) AS INTEGER)       AS dl_alloc,
            CASE WHEN upper(clean_text(r.tx_ant_type)) IN ('AAS', 'NAC', 'NAU')
                 THEN upper(clean_text(r.tx_ant_type)) ELSE 'NAU' END AS ant_type,
            try_cast(to_num(r.tx_number_antennas) AS INTEGER)        AS tx_ants,
            try_cast(to_num(r.rx_number_antennas) AS INTEGER)        AS rx_ants,
            coalesce(left(clean_text(r.tx_ant_model_no), 80), '')    AS ant_model,
            coalesce(left(clean_text(r.tx_ant_manufacturer), 80), '') AS ant_maker,
            to_num(r.tx_ant_height)                                  AS ant_height,
            clean_text(r.tx_ant_omni_indicator)                      AS omni_flag,
            to_num(r.tx_ant_horiz_beamwidth)                         AS hbw,
            to_num(r.tx_ant_vert_beamwidth)                          AS vbw,
            to_num(r.tx_ant_azimuth)                                 AS az,
            to_num(r.tx_ant_elevation_angle)                         AS tilt,
            to_num(r.tx_ant_gain)                                    AS gain,
            to_num(r.tx_line_loss)                                   AS line_loss
        FROM raw r
        JOIN carrier_map m ON r.licensee_name IS NOT DISTINCT FROM m.licensee_name
                          AND plmn_prefix(r.cell_id) = m.plmn
        WHERE clean_text(r.station_type) = 'FX' AND clean_text(r.technology) IN ({_tech_list_sql()})
        """
    )
    con.execute("DROP TABLE raw")
    stats.rows_cellular = con.execute("SELECT count(*) FROM typed").fetchone()[0]

    coords_ok = (
        f"lat BETWEEN {CANADA_LAT[0]} AND {CANADA_LAT[1]} "
        f"AND lng BETWEEN {CANADA_LNG[0]} AND {CANADA_LNG[1]}"
    )
    stats.rows_bad_coordinates = con.execute(
        f"SELECT count(*) FROM typed WHERE NOT coalesce({coords_ok}, false)"
    ).fetchone()[0]
    stats.rows_bad_band = con.execute(
        f"SELECT count(*) FROM typed WHERE coalesce({coords_ok}, false) AND band IS NULL"
    ).fetchone()[0]
    con.execute(
        f"""
        CREATE OR REPLACE TABLE valid AS
        SELECT * REPLACE (coalesce(last_changed, upload_date) AS last_changed)
        FROM typed
        WHERE coalesce({coords_ok}, false) AND band IS NOT NULL AND upload_date IS NOT NULL
        """
    )
    con.execute("DROP TABLE typed")
    stats.rows_valid = con.execute("SELECT count(*) FROM valid").fetchone()[0]
    if stats.rows_valid == 0:
        raise ValueError("no valid cellular rows found in the ISED extract")
    stats.data_date = str(con.execute("SELECT max(upload_date) FROM valid").fetchone()[0])

    # Mobile or fixed wireless, resolved in Python once per distinct combination of
    # the fields the rules read. Only fixed wireless combinations are stored.
    service_columns = "licensee, carrier, plmn, licence_category, tech, band, radio_maker"
    con.execute(
        "CREATE OR REPLACE TABLE service_map (licensee VARCHAR, carrier VARCHAR, plmn VARCHAR, "
        "licence_category VARCHAR, tech VARCHAR, band INTEGER, radio_maker VARCHAR, "
        "fwa_rank INTEGER)"
    )
    fwa_combos = []
    for combo in con.execute(f"SELECT DISTINCT {service_columns} FROM valid").fetchall():
        licensee, carrier, plmn, category, tech, band, maker = combo
        service, network = classify_service(
            licensee=licensee, carrier=carrier, plmn=plmn, licence_category=category,
            tech=tech, band=band, radio_maker=maker,
        )
        if service == SERVICE_FWA:
            fwa_combos.append((*combo, FWA_NETWORK_RANK[network]))
    if fwa_combos:
        con.executemany("INSERT INTO service_map VALUES (?, ?, ?, ?, ?, ?, ?, ?)", fwa_combos)

    # Power unit per filing batch, from the whole upload history (more evidence).
    batches = [
        PowerBatch(*row)
        for row in con.execute(
            f"""
            SELECT licensee_key, upload_date,
                   count(*) FILTER (WHERE raw_power > 0),
                   count(*) FILTER (WHERE raw_power > {DBM_MAX_PLAUSIBLE}),
                   count(*) FILTER (WHERE raw_power > 0 AND power_decimals >= 3),
                   count(DISTINCT raw_power) FILTER (WHERE raw_power > 0)
            FROM valid GROUP BY ALL ORDER BY ALL
            """
        ).fetchall()
    ]
    units = classify_power_batches(batches)
    con.execute(
        "CREATE OR REPLACE TABLE power_batches (licensee_key VARCHAR, upload_date DATE, unit VARCHAR)"
    )
    con.executemany(
        "INSERT INTO power_batches VALUES (?, ?, ?)",
        [(key, day, unit) for (key, day), unit in sorted(units.items())],
    )
    stats.watt_batches = sorted(f"{key} {day}" for (key, day), unit in units.items() if unit == "W")

    # Licensees that file downtilt as a positive number (>= 70 % of non-zero tilts).
    con.execute(
        """
        CREATE OR REPLACE TABLE tilt_sign AS
        SELECT licensee_key,
               CASE WHEN count(*) FILTER (WHERE tilt > 0) >= 20
                     AND count(*) FILTER (WHERE tilt > 0)
                         >= 0.7 * count(*) FILTER (WHERE tilt <> 0)
                    THEN -1.0 ELSE 1.0 END AS sign
        FROM valid WHERE tilt BETWEEN -90 AND 90 GROUP BY licensee_key
        """
    )
    stats.tilt_flipped_licensees = [
        row[0]
        for row in con.execute(
            "SELECT licensee_key FROM tilt_sign WHERE sign < 0 ORDER BY 1"
        ).fetchall()
    ]

    # Current state: latest upload of each licence, then drop a cell's rows that
    # trail its newest filing by more than one upload cycle.
    con.execute(
        f"""
        CREATE OR REPLACE TABLE current AS
        WITH latest AS (
            SELECT v.*
            FROM valid v
            JOIN (SELECT licence_number, max(upload_date) AS upload_date
                  FROM valid GROUP BY licence_number) l USING (licence_number, upload_date)
        ),
        windowed AS (
            SELECT * FROM latest
            QUALIFY upload_date >= max(upload_date)
                    OVER (PARTITION BY carrier, tech, cell_id) - {CURRENT_WINDOW_DAYS}
        )
        SELECT w.*,
               is_omni(omni_flag, hbw, az)                               AS omni,
               power_unit(raw_power, b.unit)                             AS unit,
               power_dbm(raw_power, power_unit(raw_power, b.unit))       AS dbm,
               coalesce(t.sign, 1.0)                                     AS tilt_sign,
               s.fwa_rank
        FROM windowed w
        LEFT JOIN power_batches b USING (licensee_key, upload_date)
        LEFT JOIN tilt_sign t USING (licensee_key)
        LEFT JOIN service_map s USING ({service_columns})
        """
    )
    con.execute("DROP TABLE valid")
    stats.rows_current = con.execute("SELECT count(*) FROM current").fetchone()[0]
    stats.power_rows = dict(
        con.execute("SELECT unit, count(*) FROM current GROUP BY 1 ORDER BY 1").fetchall()
    )

    # One row per physical cell. A cell is (carrier, tech, cell id, band) at one
    # location and azimuth; placeholder ids reused across sites stay separate.
    cell_key = "carrier, tech, cell_id, band, lat, lng, az_key"
    con.execute(
        """
        CREATE OR REPLACE TABLE keyed AS
        SELECT *, CASE WHEN omni THEN -1 ELSE CAST(round(az % 360) AS INTEGER) % 360 END AS az_key
        FROM current
        """
    )
    con.execute("DROP TABLE current")
    con.execute(
        f"""
        CREATE OR REPLACE TABLE channels AS
        WITH blocks AS (
            SELECT {cell_key}, tx_freq, max(bw_decl) AS bw, max(rx_freq) AS rx_freq,
                   min(fwa_rank) AS fwa_rank
            FROM keyed GROUP BY ALL
        )
        SELECT {cell_key},
               -- A cell is fixed wireless when any of its filed blocks is; the most
               -- specific network name wins.
               min(fwa_rank) AS fwa_rank,
               min(tx_freq) AS f_lo, max(tx_freq) AS f_hi,
               arg_min(bw, tx_freq) AS bw_lo, arg_max(bw, tx_freq) AS bw_hi,
               sum(bw) AS bw_sum, max(bw) AS bw_max, count(*) AS n_blocks,
               min(rx_freq) AS rx_lo, max(rx_freq) AS rx_hi
        FROM blocks GROUP BY ALL
        """
    )
    con.execute(
        f"""
        CREATE OR REPLACE TABLE cells_pre AS
        WITH newest AS (
            SELECT * FROM keyed
            QUALIFY row_number() OVER (
                PARTITION BY {cell_key}
                ORDER BY upload_date DESC, last_changed DESC, tx_freq, licence_number,
                         raw_power DESC NULLS LAST, licensee, ant_model, ant_height NULLS LAST,
                         pci NULLS LAST, hbw NULLS LAST, gain NULLS LAST, line_loss NULLS LAST
            ) = 1
        )
        SELECT
            n.carrier, n.carrier_rank, n.licensee,
            CASE WHEN c.fwa_rank IS NULL THEN '{SERVICE_MOBILE}' ELSE '{SERVICE_FWA}' END AS service,
            {_fwa_network_case("c.fwa_rank")}                               AS fwa_network,
            n.tech, n.cell_id, n.pci, n.band, n.az_key,
            n.lat, n.lng, n.province, n.location, n.site_type, n.struct_type, n.struct_height,
            round((c.f_lo + c.f_hi) / 2.0, 3)                               AS tx_freq,
            coalesce(round((c.rx_lo + c.rx_hi) / 2.0, 3), 0.0)              AS rx_freq,
            snap_bw(channel_bw(n.tech, c.n_blocks, c.f_lo, c.f_hi,
                               c.bw_lo, c.bw_hi, c.bw_sum, c.bw_max))       AS bw,
            n.unit, n.dbm, coalesce(n.raw_power, 0.0)                       AS raw_power,
            CASE WHEN n.dl_alloc BETWEEN 1 AND 100 THEN n.dl_alloc
                 WHEN n.band IN ({", ".join(map(str, TDD_BANDS))}) THEN {DEFAULT_TDD_DL_PCT}
                 ELSE 100 END                                               AS dl_alloc,
            n.ant_type,
            greatest(1, least(1024, coalesce(n.tx_ants, 1)))                AS tx_ants,
            greatest(1, least(1024, coalesce(n.rx_ants, 1)))                AS rx_ants,
            round(greatest(0.0, least(700.0,
                  coalesce(n.ant_height, n.struct_height, 0.0))), 1)        AS ant_height,
            n.omni,
            CASE WHEN n.omni THEN NULL ELSE round(n.az % 360, 1) % 360 END  AS azimuth,
            CASE WHEN n.omni THEN 360.0
                 ELSE round(greatest(1.0, least(359.0, n.hbw)), 1) END      AS hbw,
            round(greatest(0.5, least(180.0, coalesce(nullif(n.vbw, 0),
                  CASE WHEN n.omni THEN {DEFAULT_OMNI_VERT_BW_DEG}
                       ELSE {DEFAULT_VERT_BW_DEG} END))), 1)                AS vbw,
            round(norm_tilt(n.tilt, n.tilt_sign), 1)                        AS tilt,
            round(CASE WHEN n.gain > 0 AND n.gain <= {MAX_GAIN_DBI} THEN n.gain
                       WHEN n.omni THEN {DEFAULT_OMNI_GAIN_DBI}
                       ELSE CASE band_group(n.band)
                            WHEN 'low' THEN {DEFAULT_GAIN_DBI["low"]}
                            WHEN 'mid' THEN {DEFAULT_GAIN_DBI["mid"]}
                            ELSE {DEFAULT_GAIN_DBI["high"]} END END, 1)     AS gain,
            round(greatest(0.0, least({MAX_LINE_LOSS_DB},
                  coalesce(n.line_loss, 0.0))), 1)                          AS line_loss,
            n.ant_maker, n.ant_model, n.last_changed
        FROM newest n JOIN channels c USING ({cell_key})
        """
    )
    con.execute("DROP TABLE keyed")
    con.execute("DROP TABLE channels")

    # Fill unreported power from peers: same carrier/band/site type/antenna class,
    # then any carrier, then a fixed fallback (20 W outdoor, 0.25 W indoor).
    fallback = " ".join(f"WHEN '{k}' THEN {v}" for k, v in FALLBACK_POWER_DBM.items())
    con.execute(
        f"""
        CREATE OR REPLACE TABLE cells AS
        WITH by_carrier AS (
            SELECT carrier, band, site_type, omni, median(dbm) AS dbm
            FROM cells_pre WHERE unit <> 'estimated'
            GROUP BY ALL HAVING count(*) >= 20
        ),
        by_band AS (
            SELECT band, site_type, omni, median(dbm) AS dbm
            FROM cells_pre WHERE unit <> 'estimated'
            GROUP BY ALL HAVING count(*) >= 20
        ),
        filled AS (
            SELECT p.* REPLACE (
                round(coalesce(p.dbm, a.dbm, b.dbm,
                               CASE p.site_type {fallback} ELSE 43.0 END), 1) AS dbm)
            FROM cells_pre p
            LEFT JOIN by_carrier a USING (carrier, band, site_type, omni)
            LEFT JOIN by_band b USING (band, site_type, omni)
        )
        SELECT *, round(dbm + gain - line_loss, 1) AS eirp FROM filled
        """
    )
    con.execute("DROP TABLE cells_pre")
    stats.cells = con.execute("SELECT count(*) FROM cells").fetchone()[0]
    stats.power_cells = dict(
        con.execute("SELECT unit, count(*) FROM cells GROUP BY 1 ORDER BY 1").fetchall()
    )
    stats.fwa_networks = dict(
        con.execute(
            f"SELECT fwa_network, count(*) FROM cells WHERE service = '{SERVICE_FWA}' "
            "GROUP BY 1 ORDER BY 2 DESC, 1"
        ).fetchall()
    )
    stats.fwa_cells = sum(stats.fwa_networks.values())
    return stats


def assign_sites(con: duckdb.DuckDBPyConnection, radius_m: float = CLUSTER_RADIUS_M) -> int:
    """Cluster distinct antenna coordinates and add ``site_idx`` to every cell."""
    coords = con.execute("SELECT DISTINCT lat, lng FROM cells ORDER BY lat, lng").fetchnumpy()
    labels = cluster_points(coords["lat"], coords["lng"], radius_m)
    site_label_arrays = {  # noqa: F841 - read by DuckDB through a replacement scan
        "lat": np.asarray(coords["lat"], dtype=np.float64),
        "lng": np.asarray(coords["lng"], dtype=np.float64),
        "site_idx": labels,
    }
    con.execute("CREATE OR REPLACE TABLE coord_sites AS SELECT * FROM site_label_arrays")
    con.execute(
        """
        CREATE OR REPLACE TABLE site_cells AS
        SELECT c.*, s.site_idx FROM cells c JOIN coord_sites s USING (lat, lng)
        """
    )
    return int(labels.max()) + 1 if labels.size else 0


# --------------------------------------------------------------------------- #
# Site assembly
# --------------------------------------------------------------------------- #

_CELL_QUERY_COLUMNS = (
    "site_idx", "lat", "lng", "province", "location", "site_type", "struct_type",
    "struct_height", "carrier", "licensee", "service", "fwa_network", "tech", "cell_id", "pci",
    "tx_freq", "rx_freq",
    "band", "bw", "dbm", "raw_power", "unit", "eirp", "dl_alloc", "ant_type", "tx_ants",
    "rx_ants", "ant_height", "omni", "azimuth", "hbw", "vbw", "tilt", "gain", "line_loss",
    "ant_maker", "ant_model", "last_changed",
)


def _num(value: float | None, digits: int = 1) -> int | float:
    """Round and drop a trailing ``.0`` so JSON stays compact (46.0 -> 46)."""
    if value is None:
        return 0
    rounded = round(float(value), digits)
    return int(rounded) if rounded == int(rounded) else rounded


def cell_record(row: dict) -> dict:
    """``CellRecord`` (src/types/tower.ts) from one ``site_cells`` row."""
    fwa = row["service"] == SERVICE_FWA
    return {
        "carrier": row["carrier"],
        "licensee": row["licensee"],
        "service": SERVICE_FWA if fwa else SERVICE_MOBILE,
        # Optional in the contract: present on fixed wireless cells only.
        **({"fwaNetwork": row["fwa_network"]} if fwa else {}),
        "tech": row["tech"],
        "cellId": row["cell_id"],
        "pci": row["pci"],
        "txFreqMhz": _num(row["tx_freq"], 3),
        "rxFreqMhz": _num(row["rx_freq"], 3),
        "bandMhz": int(row["band"]),
        "bwMhz": _num(row["bw"], 2),
        "txPowerDbm": _num(row["dbm"]),
        "rawTxPower": _num(row["raw_power"], 3),
        "powerUnit": row["unit"],
        "eirpDbm": _num(row["eirp"]),
        "dlAllocPct": int(row["dl_alloc"]),
        "antType": row["ant_type"],
        "txAntCount": int(row["tx_ants"]),
        "rxAntCount": int(row["rx_ants"]),
        "antHeightM": _num(row["ant_height"]),
        "omni": bool(row["omni"]),
        "azimuthDeg": None if row["omni"] or row["azimuth"] is None else _num(row["azimuth"]),
        "horizBwDeg": _num(row["hbw"]),
        "vertBwDeg": _num(row["vbw"]),
        "tiltDeg": _num(row["tilt"]),
        "antGainDbi": _num(row["gain"]),
        "lineLossDb": _num(row["line_loss"]),
        "antMaker": row["ant_maker"],
        "antModel": row["ant_model"],
        "lastChanged": str(row["last_changed"]),
    }


def _mode(values: Iterable[str]) -> str:
    """Most common value; ties resolve alphabetically so output is deterministic."""
    counts = Counter(values)
    if not counts:
        return ""
    best = max(counts.values())
    return min(value for value, count in counts.items() if count == best)


def has_5g(cells: Iterable[dict]) -> bool:
    return any(cell["tech"] in FIVE_G_TECHS for cell in cells)


def has_mid_band_5g(cells: Iterable[dict]) -> bool:
    """True when a 5G NR cell runs on 3500 or 3800 MHz."""
    return any(cell["tech"] == "5GNR" and cell["bandMhz"] in MID_BAND_5G_BANDS for cell in cells)


def summary_cells(cells: Sequence[dict]) -> list[dict]:
    """The cells a site's summary describes: its mobile cells, or all of them
    when the site is fixed wireless only.

    A Bell tower that also carries Bell Wireless Home Internet panels must not
    claim 3500 MHz mobile coverage, while a Seaside or Xplore site still needs
    carriers, bands and technologies of its own.
    """
    mobile = [cell for cell in cells if cell["service"] == SERVICE_MOBILE]
    return mobile or list(cells)


def dominant_fwa_network(cells: Iterable[dict]) -> str | None:
    """Most common ``fwaNetwork`` among fixed wireless cells (None when there are none)."""
    counts = Counter(cell["fwaNetwork"] for cell in cells if cell["service"] == SERVICE_FWA)
    if not counts:
        return None
    return min(counts, key=lambda name: (-counts[name], FWA_NETWORK_RANK.get(name, len(FWA_NETWORKS))))


def build_site(rows: Sequence[dict]) -> dict:
    """``SiteRecord`` (with its cells) from the ``site_cells`` rows of one cluster.

    ``carriers``, ``primaryCarrier``, ``techs``, ``bands`` and ``maxBwMhz`` come
    from :func:`summary_cells`. Everything physical (position, structure, height,
    cell and sector counts) covers every cell on the structure.
    """
    cells = [cell_record(row) for row in rows]
    summary = summary_cells(cells)
    fwa_network = dominant_fwa_network(cells)
    has_fwa = fwa_network is not None
    has_mobile = any(cell["service"] == SERVICE_MOBILE for cell in cells)
    coords = sorted({(row["lat"], row["lng"]) for row in rows})
    lat = round(sum(c[0] for c in coords) / len(coords), 6)
    lng = round(sum(c[1] for c in coords) / len(coords), 6)
    province = _mode(row["province"] for row in rows if row["province"])

    carrier_counts = Counter(cell["carrier"] for cell in summary)
    carriers = sorted(carrier_counts, key=lambda c: (-carrier_counts[c], CARRIER_RANK[c]))
    outdoor_rows = [row for row in rows if row["site_type"] == "O"]
    site_types = {row["site_type"] for row in rows}
    sectors = {
        (cell["carrier"], "omni" if cell["omni"] else round(cell["azimuthDeg"] / 10.0) % 36)
        for cell in cells
    }
    return {
        "id": site_id_for(lat, lng, province),
        "shard": shard_for(lat, lng),
        "lat": lat,
        "lng": lng,
        "province": province,
        "location": _mode(row["location"] for row in rows if row["location"]),
        "siteType": "O" if "O" in site_types else ("I" if "I" in site_types else "U"),
        "structType": _mode(row["struct_type"] for row in (outdoor_rows or rows)),
        "structHeightM": _num(max(row["struct_height"] for row in rows)),
        "carriers": carriers,
        "primaryCarrier": carriers[0],
        "techs": sorted({cell["tech"] for cell in summary}, key=TECH_RANK.__getitem__),
        "bands": sorted({cell["bandMhz"] for cell in summary}),
        "maxBwMhz": max(cell["bwMhz"] for cell in summary),
        "maxHeightM": max(cell["antHeightM"] for cell in cells),
        "cellCount": len(cells),
        "sectorCount": len(sectors),
        "hasMobile": has_mobile,
        "hasFwa": has_fwa,
        "fwaOnly": has_fwa and not has_mobile,
        # Optional in the contract: present when the site has fixed wireless cells.
        **({"fwaNetwork": fwa_network} if has_fwa else {}),
        "status": "",
        "latestChange": max(cell["lastChanged"] for cell in cells),
        "cells": cells,
    }


def iter_sites(con: duckdb.DuckDBPyConnection, batch_size: int = 50_000) -> Iterator[dict]:
    """Yield one ``SiteRecord`` per cluster, cells in a stable order."""
    cursor = con.cursor()
    cursor.execute(
        f"""
        SELECT {", ".join(_CELL_QUERY_COLUMNS)}
        FROM site_cells
        ORDER BY site_idx, carrier_rank, band, list_position({list(CELL_TECHS)!r}, tech),
                 cell_id, az_key, lat, lng, tx_freq
        """
    )
    pending: list[dict] = []
    current_site = None
    while True:
        batch = cursor.fetchmany(batch_size)
        if not batch:
            break
        for values in batch:
            row = dict(zip(_CELL_QUERY_COLUMNS, values))
            if row["site_idx"] != current_site and pending:
                yield build_site(pending)
                pending = []
            current_site = row["site_idx"]
            pending.append(row)
    if pending:
        yield build_site(pending)


def dedupe_site_ids(sites: Sequence[dict]) -> None:
    """Make ids unique in place (``-2``, ``-3`` suffixes) for centroids < 1 m apart."""
    seen: dict[str, int] = {}
    for site in sorted(sites, key=lambda s: (s["id"], s["lat"], s["lng"], -s["cellCount"])):
        count = seen.get(site["id"], 0) + 1
        seen[site["id"]] = count
        if count > 1:
            site["id"] = f"{site['id']}-{count}"


__all__ = [
    "BANDS",
    "BAND_GROUPS",
    "CARRIER_IDS",
    "CELL_TECHS",
    "CLUSTER_RADIUS_M",
    "FIVE_G_TECHS",
    "MID_BAND_5G_BANDS",
    "SERVICE_FWA",
    "SERVICE_MOBILE",
    "SHARD_STEP_DEG",
    "TECH_RANK",
    "LoadStats",
    "PowerBatch",
    "assign_sites",
    "band_for_freq",
    "band_group",
    "build_site",
    "cell_record",
    "channel_bandwidth",
    "classify_power_batches",
    "cluster_points",
    "dedupe_site_ids",
    "dominant_fwa_network",
    "has_5g",
    "has_mid_band_5g",
    "iter_sites",
    "load_cells",
    "normalize_bandwidth",
    "normalize_power",
    "plmn_prefix",
    "read_header",
    "shard_for",
    "site_id_for",
    "summary_cells",
]
