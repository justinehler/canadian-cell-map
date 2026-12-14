"""Tests for the ISED ETL: rules, clustering, changelog, tiles and the end-to-end CLI.

The end-to-end tests run the real ``build_data`` CLI on a small synthetic extract
written in ISED's exact on-disk format (BOM, ``*`` header markers, ``","``
delimiter, unescaped embedded quotes).
"""

from __future__ import annotations

import gzip
import json
import math
import re
import zipfile
from datetime import date
from pathlib import Path

import duckdb
import mapbox_vector_tile
import numpy as np
import pytest
from pmtiles.reader import MmapSource, Reader, all_tiles
from pmtiles.tile import Compression, TileType, zxy_to_tileid

from etl import build_data, build_tiles, changelog, normalize, pipeline, service, source
from etl.carriers import CARRIER_IDS, licensee_key, normalize_carrier, resolve_carrier

REPO_ROOT = Path(__file__).resolve().parents[2]
TOWER_TS = REPO_ROOT / "src" / "types" / "tower.ts"
CARRIERS_TS = REPO_ROOT / "src" / "data" / "carriers.ts"

# --------------------------------------------------------------------------- #
# TypeScript contract helpers
# --------------------------------------------------------------------------- #


def ts_interface_fields(name: str) -> list[str]:
    """Top-level field names of ``export interface <name>`` in tower.ts."""
    text = TOWER_TS.read_text(encoding="utf-8")
    match = re.search(rf"export interface {name} \{{(.*?)\n\}}", text, re.DOTALL)
    assert match, f"interface {name} not found in tower.ts"
    fields, depth = [], 0
    for line in match.group(1).splitlines():
        stripped = line.strip()
        if depth == 0:
            field = re.match(r"(\w+)\??:", stripped)
            if field:
                fields.append(field.group(1))
        depth += stripped.count("{") - stripped.count("}")
    return fields


def ts_optional_fields(name: str) -> set[str]:
    """Fields of ``export interface <name>`` declared with ``?:``."""
    text = TOWER_TS.read_text(encoding="utf-8")
    body = re.search(rf"export interface {name} \{{(.*?)\n\}}", text, re.DOTALL).group(1)
    return set(re.findall(r"^  (\w+)\?:", body, re.MULTILINE))


def matches_interface(record: dict, name: str) -> bool:
    """Keys are the interface's fields in order; optional ones may be absent."""
    optional = ts_optional_fields(name)
    expected = [f for f in ts_interface_fields(name) if f not in optional or f in record]
    return list(record) == expected


def ts_nested_fields(interface: str, field: str) -> list[str]:
    """Field names of the inline object type ``<field>: { ... }`` inside an interface."""
    text = TOWER_TS.read_text(encoding="utf-8")
    body = re.search(rf"export interface {interface} \{{(.*?)\n\}}", text, re.DOTALL).group(1)
    nested = re.search(rf"\n  {field}: \{{\n(.*?)\n  \}};", body, re.DOTALL)
    assert nested, f"{interface}.{field} not found in tower.ts"
    return re.findall(r"^    (\w+)\??:", nested.group(1), re.MULTILINE)


def ts_string_const(path: Path, name: str) -> str:
    match = re.search(rf"export const {name} = '([^']*)';", path.read_text(encoding="utf-8"))
    assert match, f"{name} not found in {path.name}"
    return match.group(1)


def ts_union(name: str) -> set:
    """Members of a string/number literal union type in tower.ts."""
    text = TOWER_TS.read_text(encoding="utf-8")
    match = re.search(rf"export type {name} =(.*?);", text, re.DOTALL)
    assert match, f"type {name} not found in tower.ts"
    body = match.group(1)
    strings = set(re.findall(r"'([^']*)'", body))
    return strings or {int(n) for n in re.findall(r"\b\d+\b", body)}


# --------------------------------------------------------------------------- #
# Synthetic ISED extract
# --------------------------------------------------------------------------- #

HEADER = [
    "upload_date*", "licence_number", "reference_number", "subservice_id*", "licence_category*",
    "area_id*", "area_name*", "account_number*", "licensee_name*", "contact_name",
    "business_telephone", "email_address", "location", "station_type", "technology", "cell_id",
    "physical_id", "province_code", "latitude", "longitude", "site_type", "structure_height",
    "structure_type", "date_last_changed", "record_id", "tx_frequency", "rx_frequency",
    "tx_radio_model_number", "rx_radio_model_number", "tx_radio_manufacturer_code",
    "rx_radio_manufacturer_code", "tx_certification_no", "rx_certification_no", "bandwidth",
    "class_emission", "tx_power", "downlink_allocation", "tx_ant_type", "rx_ant_type",
    "tx_number_antennas", "rx_number_antennas", "tx_ant_model_no", "rx_ant_model_no",
    "tx_ant_manufacturer", "rx_ant_manufacturer", "tx_ant_height", "rx_ant_height",
    "tx_ant_omni_indicator", "rx_ant_omni_indicator", "tx_ant_horiz_beamwidth",
    "rx_ant_horiz_beamwidth", "tx_ant_vert_beamwidth", "rx_ant_vert_beamwidth",
    "tx_ant_azimuth", "rx_ant_azimuth", "tx_ant_elevation_angle", "rx_ant_elevation_angle",
    "tx_ant_gain", "rx_ant_gain", "tx_line_loss", "rx_line_loss",
]

BASE_ROW = {
    "upload_date*": "2026-11-28", "licence_number": "L-BELL-1", "reference_number": "Upload",
    "subservice_id*": "872", "licence_category*": "PCS", "area_id*": "2-005",
    "area_name*": "Test area", "account_number*": "0070", "licensee_name*": "Bell Mobility Inc.",
    "contact_name": "Private Person", "business_telephone": "5550100",
    "email_address": "private.person@example.com", "location": "1 Main St",
    "station_type": "FX", "technology": "LTE", "cell_id": "610-1-100", "physical_id": "101",
    "province_code": "ON", "latitude": "43.650000", "longitude": "-79.380000", "site_type": "O",
    "structure_height": "40", "structure_type": "T", "date_last_changed": "2024-05-01",
    "record_id": "R1", "tx_frequency": "1952.5", "rx_frequency": "1872.5",
    "tx_radio_model_number": "RADIO", "rx_radio_model_number": "RADIO",
    "tx_radio_manufacturer_code": "661AF", "rx_radio_manufacturer_code": "661AF",
    "tx_certification_no": "CERT", "rx_certification_no": "CERT", "bandwidth": "20",
    "class_emission": "20M0W7W", "tx_power": "46", "downlink_allocation": "100",
    "tx_ant_type": "NAC", "rx_ant_type": "NAC", "tx_number_antennas": "4",
    "rx_number_antennas": "4", "tx_ant_model_no": "MODEL-A", "rx_ant_model_no": "MODEL-A",
    "tx_ant_manufacturer": "Maker", "rx_ant_manufacturer": "Maker", "tx_ant_height": "35",
    "rx_ant_height": "35", "tx_ant_omni_indicator": "D", "rx_ant_omni_indicator": "D",
    "tx_ant_horiz_beamwidth": "65", "rx_ant_horiz_beamwidth": "65",
    "tx_ant_vert_beamwidth": "7", "rx_ant_vert_beamwidth": "7", "tx_ant_azimuth": "120",
    "rx_ant_azimuth": "120", "tx_ant_elevation_angle": "-4", "rx_ant_elevation_angle": "-4",
    "tx_ant_gain": "17.5", "rx_ant_gain": "17.5", "tx_line_loss": "0.5", "rx_line_loss": "0.5",
}


def row(**overrides: str) -> dict:
    """A full ISED row; keyword names may omit the ``*`` marker."""
    values = dict(BASE_ROW)
    for key, value in overrides.items():
        column = key if key in values else f"{key}*"
        assert column in values, key
        values[column] = value
    return values


# Site A: Bell, Rogers (12 m east) and Telus (15 m north) on one tower.
SITE_A = ("43.650000", "-79.380000")
ROGERS_A = ("43.650000", "-79.379851")
TELUS_A = ("43.650135", "-79.380000")
# Site D: a separate Rogers site 60 m north of site A.
SITE_D = ("43.650540", "-79.380000")
SITE_B = ("45.500000", "-73.600000")  # Videotron, Montreal
SITE_C = ("45.260240", "-75.575650")  # Bell indoor pico, Ottawa
SITE_E = ("51.050000", "-114.070000")  # Calgary (second run only)


def base_rows() -> list[dict]:
    rows: list[dict] = []

    # Bell LTE: one 20 MHz carrier filed against four 5 MHz PCS blocks in two licences.
    for licence, upload, freq in (
        ("L-BELL-1", "2026-11-28", "1952.5"), ("L-BELL-1", "2026-11-28", "1957.5"),
        ("L-BELL-2", "2026-11-30", "1962.5"), ("L-BELL-2", "2026-11-30", "1967.5"),
    ):
        rows.append(row(licence_number=licence, upload_date=upload, tx_frequency=freq,
                        rx_frequency=str(float(freq) - 80)))
    # An earlier, superseded upload of L-BELL-2 with a large, varied set of dBm
    # values: it adds no cells but is what proves Bell's 2026 filings are in dBm.
    for i in range(210):
        rows.append(row(licence_number="L-BELL-2", upload_date="2026-11-28",
                        cell_id=f"610-7-{i}", physical_id=str(i),
                        tx_power=str((37, 40, 43, 46, 49, 52)[i % 6])))
    # Superseded upload of L-BELL-1 (Watts era, other azimuth): must be ignored.
    rows.append(row(upload_date="2025-12-18", tx_power="39.811", tx_ant_azimuth="0"))
    # A cell that only exists in an old licence whose last upload was in Watts.
    rows.append(row(licence_number="L-BELL-OLD", upload_date="2025-12-18", licence_category="MBS",
                    cell_id="610-1-200", physical_id="202", tx_frequency="751", rx_frequency="781",
                    bandwidth="10", tx_power="39.811"))
    # Bell placeholder power (-0.1) -> estimated.
    rows.append(row(licence_number="L-BELL-3", licence_category="AWS", cell_id="610-1-300",
                    physical_id="303", tx_frequency="2140", rx_frequency="1740", bandwidth="15",
                    tx_power="-.1", tx_ant_azimuth="240"))

    # Rogers 5G NR on 3500 MHz: seven 10 MHz blocks, recently changed.
    for i in range(7):
        freq = str(3455 + 10 * i)
        rows.append(row(licensee_name="Rogers Communications Canada Inc.", licence_number=f"L-ROG-{i}",
                        upload_date="2026-11-20", licence_category="3500B", technology="5GNR",
                        cell_id="720-1-1", physical_id="11", latitude=ROGERS_A[0],
                        longitude=ROGERS_A[1], date_last_changed="2026-11-20", tx_frequency=freq,
                        rx_frequency=freq, bandwidth="10", tx_power="52", downlink_allocation="75",
                        tx_ant_type="AAS", tx_number_antennas="64", tx_ant_azimuth="10",
                        tx_ant_gain="24", tx_line_loss="0"))
    # Rogers LTE 700 on the same tower, old.
    rows.append(row(licensee_name="Rogers Communications Canada Inc.", licence_number="L-ROG-700",
                    upload_date="2026-11-20", licence_category="MBS", cell_id="720-1-2",
                    physical_id="12", latitude=ROGERS_A[0], longitude=ROGERS_A[1],
                    tx_frequency="740", rx_frequency="710", bandwidth="10", tx_ant_azimuth="10"))

    # Telus HSPA 850, non-directional antenna with no beamwidth.
    rows.append(row(licensee_name="TELUS Communications Inc.", licence_number="L-TEL-1",
                    upload_date="2026-11-19", licence_category="CELL", technology="HSPA",
                    cell_id="220-1-1", physical_id="", latitude=TELUS_A[0], longitude=TELUS_A[1],
                    tx_frequency="872.5", rx_frequency="827.5", bandwidth="5", tx_power="43",
                    tx_ant_omni_indicator="N", tx_ant_horiz_beamwidth="", tx_ant_vert_beamwidth="",
                    tx_ant_azimuth="0", tx_ant_gain="0", tx_line_loss=""))

    # Site D: Rogers LTE filed in kHz, every cell recently changed -> "new" in bootstrap.
    rows.append(row(licensee_name="Rogers Communications Canada Inc.", licence_number="L-ROG-D",
                    upload_date="2026-11-20", licence_category="MBS", cell_id="720-2-1",
                    physical_id="21", latitude=SITE_D[0], longitude=SITE_D[1],
                    location="2 Side Rd", date_last_changed="2026-11-15", tx_frequency="740",
                    rx_frequency="710", bandwidth="5000"))

    # Site B: Videotron files Watts and positive downtilt. One varied batch proves
    # the unit; the all-"40" batch has to inherit it.
    rows.append(row(licensee_name="Vidéotron ltée", licence_number="L-VID-1",
                    upload_date="2026-11-18", licence_category="AWS", technology="LTE",
                    cell_id="500-1-0", physical_id="1", province_code="QC", latitude=SITE_B[0],
                    longitude=SITE_B[1], location="3 Rue Test", tx_frequency="2115",
                    rx_frequency="1715", bandwidth="10", tx_power="103.09",
                    tx_ant_elevation_angle="4", tx_ant_azimuth="0"))
    for i in range(21):
        rows.append(row(licensee_name="Vidéotron ltée", licence_number="L-VID-2",
                        upload_date="2026-11-24", licence_category="BRS", technology="LTE",
                        cell_id=f"500-1-{i + 1}", physical_id=str(i + 2), province_code="QC",
                        latitude=SITE_B[0], longitude=SITE_B[1], location="3 Rue Test",
                        tx_frequency="2650", rx_frequency="2530", bandwidth="20", tx_power="40",
                        tx_ant_elevation_angle="4", tx_ant_azimuth=str((i * 17) % 360)))

    # Site C: Bell indoor pico with ISED's unescaped quotes and commas in two fields.
    rows.append(row(licence_number="L-BELL-PICO", cell_id="610-9-1", physical_id="91",
                    latitude=SITE_C[0], longitude=SITE_C[1], site_type="I", structure_type="O",
                    location='"1331 Coker St, Greely, ON K4P 1A1"',
                    tx_ant_model_no='"Pico Cell FW2 (1900, 2100 MHz)"', tx_power=".5",
                    tx_ant_omni_indicator="N", tx_ant_horiz_beamwidth="", tx_ant_azimuth="0",
                    tx_ant_gain="0", tx_ant_height="3", structure_height="3"))

    # Rows that must be dropped.
    rows.append(row(licensee_name="The Railway Association of Canada", technology="Other",
                    cell_id="", latitude="50.0", longitude="-100.0"))  # not cellular
    rows.append(row(cell_id="610-1-900", latitude="25.000000"))  # outside Canada
    rows.append(row(cell_id="610-1-901", tx_frequency="450"))  # not a cellular band
    placeholder = {column: "" for column in HEADER}
    placeholder.update({"upload_date*": "2025-08-19", "licence_number": "L-EMPTY",
                        "licensee_name*": "TELUS Communications Inc.", "location": "NOSTATIONS",
                        "station_type": "#N/A"})
    rows.append(placeholder)
    return rows


def second_month_rows() -> list[dict]:
    """Next month's extract: site D is gone, Telus adds 5G at site A, site E is new."""
    rows = [r for r in base_rows() if r["licence_number"] != "L-ROG-D"]
    rows.append(row(licensee_name="TELUS Communications Inc.", licence_number="L-TEL-35",
                    upload_date="2026-12-19", licence_category="3500B", technology="5GNR",
                    cell_id="220-1-2", physical_id="5", latitude=TELUS_A[0], longitude=TELUS_A[1],
                    date_last_changed="2026-12-10", tx_frequency="3605", rx_frequency="3605",
                    bandwidth="50", tx_power="49", tx_ant_type="AAS", tx_ant_azimuth="200"))
    rows.append(row(licensee_name="Bell Mobility Inc.", licence_number="L-BELL-E",
                    upload_date="2026-12-20", cell_id="610-5-1", physical_id="51",
                    province_code="AB", latitude=SITE_E[0], longitude=SITE_E[1],
                    location="5 West Ave", date_last_changed="2026-12-12"))
    return rows


def write_csv(path: Path, rows: list[dict]) -> Path:
    lines = ['"' + '","'.join(HEADER) + '"']
    lines += ['"' + '","'.join(r[column] for column in HEADER) + '"' for r in rows]
    path.write_text("﻿" + "\n".join(lines) + "\n", encoding="utf-8")
    return path


def write_zip(directory: Path, rows: list[dict], etag: str = "abc-123") -> tuple[Path, Path]:
    csv_path = write_csv(directory / "Site_Data_Extract_FX.csv", rows)
    zip_path = directory / "Site_Data_Extract_FX.zip"
    with zipfile.ZipFile(zip_path, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.write(csv_path, "Site_Data_Extract_FX.csv")
    csv_path.unlink()
    headers = directory / "headers.txt"
    headers.write_text(
        "HTTP/1.1 200 OK\r\n"
        "Last-Modified: Tue, 01 Dec 2026 05:07:00 GMT\r\n"
        f'ETag: "{etag}"\r\n'
        "Content-Type: application/zip\r\n",
        encoding="utf-8",
    )
    return zip_path, headers


def all_sites(out_dir: Path) -> dict[str, dict]:
    sites: dict[str, dict] = {}
    for shard_file in sorted((out_dir / "shards").glob("*.json")):
        shard = json.loads(shard_file.read_text(encoding="utf-8"))
        assert shard["shard"] == shard_file.stem
        sites.update(shard["sites"])
    return sites


def site_near(sites: dict[str, dict], coords: tuple[str, str]) -> dict:
    lat, lng = float(coords[0]), float(coords[1])
    return min(sites.values(), key=lambda s: (s["lat"] - lat) ** 2 + (s["lng"] - lng) ** 2)


def cell_by_id(site: dict, cell_id: str) -> dict:
    matches = [cell for cell in site["cells"] if cell["cellId"] == cell_id]
    assert len(matches) == 1, f"{cell_id}: {len(matches)} cells"
    return matches[0]


@pytest.fixture(scope="module")
def first_run(tmp_path_factory) -> Path:
    work = tmp_path_factory.mktemp("month1")
    zip_path, headers = write_zip(work, base_rows())
    out_dir = work / "out"
    code = build_data.main(
        ["--zip", str(zip_path), "--headers", str(headers), "--out-dir", str(out_dir), "--workers", "1"]
    )
    assert code == 0
    return out_dir


@pytest.fixture(scope="module")
def second_run(tmp_path_factory, first_run: Path) -> Path:
    work = tmp_path_factory.mktemp("month2")
    zip_path, headers = write_zip(work, second_month_rows(), etag="def-456")
    out_dir = work / "out"
    code = build_data.main(
        ["--zip", str(zip_path), "--headers", str(headers), "--out-dir", str(out_dir),
         "--previous-snapshot", str(first_run / "snapshot_index.json.gz"), "--workers", "1"]
    )
    assert code == 0
    return out_dir


# --------------------------------------------------------------------------- #
# Carrier mapping
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    ("name", "carrier"),
    [
        ("Bell Mobility Inc.", "bell"),
        ("Bell Canada", "bell"),
        ("Bell MTS, a division of Bell Canada", "bell"),
        ("NorthernTel, Limited Partnership", "bell"),
        ("KMTS", "bell"),
        ("DMTS", "bell"),
        ("Télébec, Société en commandite", "bell"),
        ("Northwestel Inc.", "bell"),
        ("Rogers Communications Canada Inc.", "rogers"),
        ("FIDO SOLUTIONS INC.", "rogers"),
        ("TELUS Communications Inc.", "telus"),
        ("TELUS Communications Company", "telus"),
        ("Telus – Regulatory Affairs", "telus"),
        ("Vidéotron ltée", "videotron"),
        ("Vidéotron Itée", "videotron"),
        ("Videotron Ltd. dba Freedom Mobile", "videotron"),
        ("Freedom Mobile Inc.", "videotron"),
        ("Saskatchewan Telecommunications", "sasktel"),
        ("Sasktel (AWS/PCS)", "sasktel"),
        ("Sasktel Mobility (Cell/PCS)", "sasktel"),
        ("Bragg Communications Inc.", "eastlink"),
        ("Eastlink", "eastlink"),
        ("TBayTel - Mobility", "tbaytel"),
        ("Cogeco Connexion Inc.", "cogeco"),
        ("Sogetel Mobilité inc.", "sogetel"),
        ("Xplore Inc.", "other"),
        ("SSI Micro Ltd.", "other"),
        ("ICE WIRELESS INC.", "other"),
        ("Campbell Scientific", "other"),  # "bell" inside a word is not Bell
        ("", "other"),
        (None, "other"),
    ],
)
def test_carrier_mapping(name, carrier):
    assert normalize_carrier(name) == carrier


def test_carrier_ids_match_typescript_contract():
    assert set(CARRIER_IDS) == ts_union("CarrierId")
    assert set(normalize.BANDS) == ts_union("BandMhz")
    assert set(normalize.CELL_TECHS) <= ts_union("RadioTech")
    assert set(normalize.BAND_GROUPS.values()) == ts_union("BandGroup")


def test_licensee_key_groups_spelling_variants():
    assert licensee_key("ECOTEL inc.") == licensee_key("Ecotel inc.")
    assert licensee_key("Vidéotron ltée") == "videotronltee"


# --------------------------------------------------------------------------- #
# Power: Watts vs dBm
# --------------------------------------------------------------------------- #


def test_watts_are_converted_to_dbm():
    dbm, unit = normalize.normalize_power(40.0, "W")
    assert unit == "W"
    assert dbm == pytest.approx(10 * math.log10(40 * 1000))  # 46.02 dBm
    dbm, unit = normalize.normalize_power(0.252, "W")
    assert (round(dbm, 2), unit) == (24.01, "W")
    dbm, unit = normalize.normalize_power(155.618, "W")
    assert (round(dbm, 2), unit) == (51.92, "W")


def test_dbm_is_preserved():
    assert normalize.normalize_power(46.0, "dBm") == (46.0, "dBm")
    assert normalize.normalize_power(12.5, "dBm") == (12.5, "dBm")  # DAS remote
    assert normalize.normalize_power(56.02, "dBm") == (56.02, "dBm")  # 400 W AAS


def test_impossible_dbm_values_are_watts():
    dbm, unit = normalize.normalize_power(0.5, "dBm")  # 0.5 W small cell
    assert (round(dbm, 2), unit) == (26.99, "W")
    dbm, unit = normalize.normalize_power(67.0, "dBm")  # 67 dBm would be 5 kW
    assert (round(dbm, 2), unit) == (48.26, "W")


@pytest.mark.parametrize("raw", [None, 0.0, -0.1])
def test_missing_power_is_estimated(raw):
    assert normalize.normalize_power(raw, "dBm") == (None, "estimated")
    assert normalize.normalize_power(raw, "W") == (None, "estimated")


def test_power_batch_classification():
    d = date
    batches = [
        # >= 1 % of values above 57 -> Watts.
        normalize.PowerBatch("videotronltee", d(2026, 11, 18), 35_000, 31_000, 0, 6),
        # Single-valued batch (all "40"): undecided, inherits the nearest decided batch.
        normalize.PowerBatch("videotronltee", d(2026, 11, 24), 35_000, 0, 0, 1),
        # Three-decimal antilog values -> Watts even with few values above 57.
        normalize.PowerBatch("bellmobilityinc", d(2025, 12, 17), 6_800, 300, 5_300, 40),
        # Large, varied, nothing above 57 -> dBm.
        normalize.PowerBatch("bellmobilityinc", d(2026, 2, 14), 1_889, 0, 8, 30),
        # Tiny batch between the two: nearest decided upload (15 days vs 44) wins.
        normalize.PowerBatch("bellmobilityinc", d(2026, 1, 30), 51, 0, 0, 4),
        normalize.PowerBatch("rogerscommunicationscanadainc", d(2026, 11, 20), 175_000, 0, 0, 40),
        # 0.04 % above 57 in a dBm batch is not evidence of Watts.
        normalize.PowerBatch("teluscommunicationsinc", d(2026, 11, 19), 195_000, 78, 0, 60),
        # No evidence at all for this licensee -> dBm.
        normalize.PowerBatch("1085459ontarioltd", d(2026, 10, 1), 64, 0, 0, 1),
        normalize.PowerBatch("nopower", d(2026, 10, 1), 0, 0, 0, 0),
    ]
    units = normalize.classify_power_batches(batches)
    assert units[("videotronltee", d(2026, 11, 18))] == "W"
    assert units[("videotronltee", d(2026, 11, 24))] == "W"
    assert units[("bellmobilityinc", d(2025, 12, 17))] == "W"
    assert units[("bellmobilityinc", d(2026, 2, 14))] == "dBm"
    assert units[("bellmobilityinc", d(2026, 1, 30))] == "dBm"
    assert units[("rogerscommunicationscanadainc", d(2026, 11, 20))] == "dBm"
    assert units[("teluscommunicationsinc", d(2026, 11, 19))] == "dBm"
    assert units[("1085459ontarioltd", d(2026, 10, 1))] == "dBm"
    assert units[("nopower", d(2026, 10, 1))] == "dBm"


# --------------------------------------------------------------------------- #
# Bandwidth and bands
# --------------------------------------------------------------------------- #


@pytest.mark.parametrize(
    ("raw", "mhz"),
    [(20, 20), (0.2, 0.2), (100, 100), (200, 0.2), (5000, 5), (20000, 20), (5_000_000, 5),
     (0, None), (-1, None), (None, None)],
)
def test_bandwidth_is_normalized_to_mhz(raw, mhz):
    assert normalize.normalize_bandwidth(raw) == mhz


@pytest.mark.parametrize(
    ("tech", "blocks", "expected"),
    [
        ("LTE", [(1952.5, 20)], 20),
        # Each of four 5 MHz blocks declares the full 20 MHz channel.
        ("LTE", [(1952.5, 20), (1957.5, 20), (1962.5, 20), (1967.5, 20)], 20),
        ("LTE", [(1932.5, 10), (1937.5, 10)], 10),
        # Each row declares its own block: the channel is their sum.
        ("LTE", [(2112.5, 5), (2117.5, 5)], 10),
        ("LTE", [(1935, 10), (1942.5, 5)], 15),
        ("5GNR", [(3455 + 10 * i, 10) for i in range(7)], 70),
        ("5GNR", [(3455 + 10 * i, 9.99) for i in range(6)], 60),
        # Three 10 MHz blocks would be 30 MHz, more than an LTE cell can use.
        ("LTE", [(2115, 10), (2125, 10), (2135, 10)], 10),
        # Non-contiguous blocks are separate carriers, not one wide channel.
        ("LTE", [(2115, 10), (2145, 10)], 10),
        ("LTE", [(740, 9.99)], 10),
        ("HSPA", [(872.5, 4.15)], 4.15),
    ],
)
def test_channel_bandwidth_from_licensed_blocks(tech, blocks, expected):
    assert normalize.channel_bandwidth(tech, blocks) == pytest.approx(expected)


@pytest.mark.parametrize(
    ("freq", "band"),
    [
        (619.5, 600), (695.5, 600), (700.0, 700), (751.0, 700), (782.0, 700), (826.4, 850),
        (869.4, 850), (893.8, 850), (1882.5, 1900), (1952.5, 1900), (1992.5, 1900),
        (1762.5, 2100), (2010.0, 2100), (2140.0, 2100), (2190.0, 2100), (2310.0, 2300),
        (2357.5, 2300), (2500.0, 2600), (2685.0, 2600), (3450.0, 3500), (3645.0, 3500),
        (3650.0, 3800), (3895.0, 3800),
        (450.0, None), (1500.0, None), (2450.0, None), (5800.0, None), (None, None),
    ],
)
def test_band_mapping(freq, band):
    assert normalize.band_for_freq(freq) == band


def test_band_groups():
    assert [normalize.band_group(b) for b in (600, 700, 850)] == ["low"] * 3
    assert [normalize.band_group(b) for b in (1900, 2100, 2300, 2600)] == ["mid"] * 4
    assert [normalize.band_group(b) for b in (3500, 3800)] == ["high"] * 2


# --------------------------------------------------------------------------- #
# Clustering, shards, ids
# --------------------------------------------------------------------------- #

M_PER_DEG = 111_320.0


def north(lat: float, metres: float) -> float:
    return lat + metres / M_PER_DEG


def east(lat: float, lng: float, metres: float) -> float:
    return lng + metres / (M_PER_DEG * math.cos(math.radians(lat)))


def test_points_within_25_m_form_one_site():
    lat, lng = 43.65, -79.38
    lats = [lat, lat, north(lat, 15), north(lat, 60), 45.5]
    lngs = [lng, east(lat, lng, 12), lng, lng, -73.6]
    labels = normalize.cluster_points(lats, lngs)
    assert labels[0] == labels[1] == labels[2]
    assert len({labels[0], labels[3], labels[4]}) == 3
    assert sorted(set(labels.tolist())) == [0, 1, 2]


def test_cluster_boundary_and_chaining():
    lat, lng = 50.0, -100.0
    assert len(set(normalize.cluster_points([lat, north(lat, 24)], [lng, lng]).tolist())) == 1
    assert len(set(normalize.cluster_points([lat, north(lat, 27)], [lng, lng]).tolist())) == 2
    # 20 m steps chain into one compound even though the ends are 40 m apart.
    chain = normalize.cluster_points([lat, north(lat, 20), north(lat, 40)], [lng] * 3)
    assert len(set(chain.tolist())) == 1


def test_cluster_uses_true_distance_at_high_latitude():
    # 0.0003 degrees of longitude is 33 m at the equator but ~8 m at 76 N.
    labels = normalize.cluster_points([76.0, 76.0], [-95.0, -95.0003])
    assert labels[0] == labels[1]
    labels = normalize.cluster_points([76.0, 76.0], [-95.0, east(76.0, -95.0, 30)])
    assert labels[0] != labels[1]


def test_cluster_is_independent_of_input_order():
    rng = np.random.default_rng(7)
    lats = 43.6 + rng.random(400) * 0.01
    lngs = -79.4 + rng.random(400) * 0.01
    labels = normalize.cluster_points(lats, lngs)
    order = rng.permutation(400)
    shuffled = normalize.cluster_points(lats[order], lngs[order])
    assert np.array_equal(labels[order], shuffled)
    assert normalize.cluster_points([], []).size == 0


def test_shard_and_site_id():
    assert normalize.shard_for(43.6532, -79.3832) == "174_-318"
    assert normalize.shard_for(43.75, -79.25) == "175_-317"
    assert normalize.shard_for(60.0001, -140.9999) == "240_-564"
    assert normalize.SHARD_STEP_DEG == 0.25
    assert normalize.site_id_for(43.65321, -79.38412, "ON") == "ON-4365321-7938412"
    assert normalize.site_id_for(43.65321, -79.38412, "") == "XX-4365321-7938412"


def test_duplicate_site_ids_get_suffixes():
    sites = [
        {"id": "ON-1-2", "lat": 1.0, "lng": 2.0, "cellCount": 3},
        {"id": "ON-1-2", "lat": 1.0, "lng": 2.0, "cellCount": 9},
        {"id": "ON-3-4", "lat": 3.0, "lng": 4.0, "cellCount": 1},
    ]
    normalize.dedupe_site_ids(sites)
    assert sorted(site["id"] for site in sites) == ["ON-1-2", "ON-1-2-2", "ON-3-4"]
    assert sites[1]["id"] == "ON-1-2"  # the larger site keeps the plain id


# --------------------------------------------------------------------------- #
# Normalization pipeline on the synthetic extract
# --------------------------------------------------------------------------- #


def test_load_cells_accounting(tmp_path):
    csv_path = write_csv(tmp_path / "site_data.csv", base_rows())
    con = duckdb.connect(":memory:")
    stats = normalize.load_cells(con, csv_path)
    assert stats.rows_rejected == 0
    assert stats.rows_total == len(base_rows())
    assert stats.rows_cellular == len(base_rows()) - 2  # "Other" and the #N/A placeholder
    assert stats.rows_bad_coordinates == 1
    assert stats.rows_bad_band == 1
    assert stats.data_date == "2026-11-30"
    assert stats.watt_batches == [
        "bellmobilityinc 2025-12-18", "videotronltee 2026-11-18", "videotronltee 2026-11-24",
    ]
    assert stats.tilt_flipped_licensees == ["videotronltee"]
    # 3 Bell + 2 Rogers + 1 Telus at A, 1 at D, 22 at B, 1 at C.
    assert stats.cells == 30
    assert stats.fwa_cells == 0 and stats.fwa_networks == {}
    assert normalize.assign_sites(con) == 4
    # No personal data ever reaches a table.
    for (table,) in con.execute("SHOW TABLES").fetchall():
        columns = {c[0] for c in con.execute(f"DESCRIBE {table}").fetchall()}
        assert not columns & {"contact_name", "business_telephone", "email_address"}


def test_missing_columns_are_reported(tmp_path):
    path = tmp_path / "bad.csv"
    path.write_text('"upload_date*","licence_number"\n"2026-11-28","L"\n', encoding="utf-8")
    with pytest.raises(ValueError, match="missing expected columns"):
        normalize.load_cells(duckdb.connect(":memory:"), path)


def test_colocated_carriers_become_one_site(first_run):
    sites = all_sites(first_run)
    assert len(sites) == 4
    site = site_near(sites, SITE_A)
    assert site["carriers"] == ["bell", "rogers", "telus"]
    assert site["primaryCarrier"] == "bell"
    assert site["cellCount"] == 6
    assert site["techs"] == ["5GNR", "LTE", "HSPA"]
    assert site["bands"] == [700, 850, 1900, 2100, 3500]
    assert site["province"] == "ON"
    assert site["siteType"] == "O" and site["structType"] == "T"
    assert site["maxBwMhz"] == 70
    assert site["sectorCount"] == 4  # Bell 120 and 240, Rogers 10, Telus omni
    # Centroid of the three antenna positions; id and shard derive from it.
    assert site["lat"] == pytest.approx(43.650045, abs=1e-6)
    assert site["lng"] == pytest.approx(-79.37995, abs=1e-6)
    assert site["id"] == normalize.site_id_for(site["lat"], site["lng"], "ON")
    assert site["shard"] == normalize.shard_for(site["lat"], site["lng"]) == "174_-318"
    # 60 m away is a different site.
    other = site_near(sites, SITE_D)
    assert other["id"] != site["id"] and other["carriers"] == ["rogers"]


def test_licensed_blocks_collapse_into_one_cell(first_run):
    site = site_near(all_sites(first_run), SITE_A)
    bell = cell_by_id(site, "610-1-100")
    assert bell["txFreqMhz"] == 1960 and bell["rxFreqMhz"] == 1880
    assert bell["bandMhz"] == 1900 and bell["bwMhz"] == 20
    # The superseded 2025 upload (azimuth 0, Watts) did not win.
    assert bell["azimuthDeg"] == 120 and bell["powerUnit"] == "dBm" and bell["txPowerDbm"] == 46
    assert bell["eirpDbm"] == 63  # 46 + 17.5 - 0.5
    assert bell["pci"] == 101 and bell["licensee"] == "Bell Mobility Inc."

    rogers = cell_by_id(site, "720-1-1")
    assert rogers["txFreqMhz"] == 3485 and rogers["bwMhz"] == 70 and rogers["bandMhz"] == 3500
    assert rogers["antType"] == "AAS" and rogers["txAntCount"] == 64
    assert rogers["dlAllocPct"] == 75 and rogers["eirpDbm"] == 76


def test_power_units_in_output(first_run):
    sites = all_sites(first_run)
    site = site_near(sites, SITE_A)
    watts = cell_by_id(site, "610-1-200")  # only filed in the Watts-era licence
    assert watts["powerUnit"] == "W" and watts["rawTxPower"] == 39.811
    assert watts["txPowerDbm"] == 46 and watts["bandMhz"] == 700

    estimated = cell_by_id(site, "610-1-300")
    assert estimated["powerUnit"] == "estimated" and estimated["rawTxPower"] == -0.1
    assert estimated["txPowerDbm"] == 43 and estimated["eirpDbm"] == 60

    videotron = site_near(sites, SITE_B)
    units = {cell["powerUnit"] for cell in videotron["cells"]}
    assert units == {"W"}
    forty = cell_by_id(videotron, "500-1-1")
    assert forty["rawTxPower"] == 40 and forty["txPowerDbm"] == 46  # 46.02 rounded
    assert cell_by_id(videotron, "500-1-0")["txPowerDbm"] == 50.1  # 103.09 W
    # Positive filed downtilt is flipped to the contract's negative-is-down.
    assert {cell["tiltDeg"] for cell in videotron["cells"]} == {-4}
    assert cell_by_id(site, "610-1-100")["tiltDeg"] == -4

    pico = site_near(sites, SITE_C)["cells"][0]
    assert pico["powerUnit"] == "W" and pico["rawTxPower"] == 0.5 and pico["txPowerDbm"] == 27


def test_omni_and_antenna_cleanup(first_run):
    sites = all_sites(first_run)
    telus = cell_by_id(site_near(sites, SITE_A), "220-1-1")
    assert telus["omni"] is True and telus["azimuthDeg"] is None and telus["horizBwDeg"] == 360
    assert telus["pci"] is None and telus["tech"] == "HSPA"
    assert telus["antGainDbi"] == 2 and telus["lineLossDb"] == 0  # defaults for missing/0
    assert telus["vertBwDeg"] == 60 and telus["eirpDbm"] == 45

    bell = cell_by_id(site_near(sites, SITE_A), "610-1-100")
    assert bell["omni"] is False and bell["horizBwDeg"] == 65 and bell["vertBwDeg"] == 7

    kilohertz = site_near(sites, SITE_D)["cells"][0]
    assert kilohertz["bwMhz"] == 5


def test_unescaped_quotes_and_commas_are_parsed(first_run):
    pico_site = site_near(all_sites(first_run), SITE_C)
    assert pico_site["location"] == "1331 Coker St, Greely, ON K4P 1A1"
    assert pico_site["siteType"] == "I" and pico_site["structType"] == "O"
    cell = pico_site["cells"][0]
    assert cell["antModel"] == "Pico Cell FW2 (1900, 2100 MHz)"
    assert cell["antHeightM"] == 3 and cell["omni"] is True


def test_outputs_match_typescript_interfaces(first_run):
    sites = all_sites(first_run)
    assert ts_optional_fields("CellRecord") == {"fwaNetwork"}
    assert ts_optional_fields("SiteRecord") == {"fwaNetwork"}
    for site in sites.values():
        assert matches_interface(site, "SiteRecord")
        # No fixed wireless in this extract, so the optional name is never written.
        assert site["hasMobile"] is True and site["hasFwa"] is False and site["fwaOnly"] is False
        assert "fwaNetwork" not in site
        assert site["siteType"] in ts_union("SiteTypeCode")
        assert site["structType"] in ts_union("StructureTypeCode")
        assert site["status"] in ts_union("ChangeStatus")
        for cell in site["cells"]:
            assert matches_interface(cell, "CellRecord")
            assert cell["service"] == "mobile" and "fwaNetwork" not in cell
            assert cell["carrier"] in ts_union("CarrierId")
            assert cell["tech"] in ts_union("RadioTech")
            assert cell["bandMhz"] in ts_union("BandMhz")
            assert cell["antType"] in ts_union("AntennaTypeCode")
            assert cell["powerUnit"] in {"dBm", "W", "estimated"}
            assert cell["eirpDbm"] == pytest.approx(
                cell["txPowerDbm"] + cell["antGainDbi"] - cell["lineLossDb"], abs=0.11
            )
            assert re.fullmatch(r"\d{4}-\d{2}-\d{2}", cell["lastChanged"])
            assert 1 <= cell["dlAllocPct"] <= 100

    shard = json.loads(next((first_run / "shards").glob("*.json")).read_text(encoding="utf-8"))
    assert list(shard) == ts_interface_fields("ShardFile")

    meta = json.loads((first_run / "meta.json").read_text(encoding="utf-8"))
    assert list(meta) == ts_interface_fields("DatasetMeta")
    assert list(meta["stats"]) == [
        "totalSites", "totalCells", "fwaOnlySites", "fwaCells", "outdoorSites", "sitesWith5G",
        "sitesWithMidBand5G", "byCarrier", "byProvince", "byBand",
    ]
    assert list(meta["stats"]) == ts_nested_fields("DatasetMeta", "stats")
    log = json.loads((first_run / "changelog.json").read_text(encoding="utf-8"))
    assert list(log) == ts_interface_fields("ChangelogData")
    assert all(list(entry) == ts_interface_fields("ChangelogEntry") for entry in log["entries"])


def test_meta_json(first_run):
    meta = json.loads((first_run / "meta.json").read_text(encoding="utf-8"))
    assert meta["sourceEtag"] == "abc-123"
    assert meta["sourceLastModified"] == "2026-12-01T05:07:00Z"
    assert meta["sourceUrl"] == source.SOURCE_URL
    assert meta["dataDate"] == "2026-11-30" and meta["shardStepDeg"] == 0.25
    assert sorted(meta["availableShards"]) == sorted(
        p.stem for p in (first_run / "shards").glob("*.json")
    )
    stats = meta["stats"]
    assert stats["totalSites"] == 4 and stats["totalCells"] == 30
    assert stats["fwaOnlySites"] == 0 and stats["fwaCells"] == 0
    assert stats["outdoorSites"] == 3
    assert stats["sitesWith5G"] == 1 and stats["sitesWithMidBand5G"] == 1
    assert stats["byCarrier"] == {
        "bell": {"sites": 2, "cells": 4},
        "rogers": {"sites": 2, "cells": 3},
        "telus": {"sites": 1, "cells": 1},
        "videotron": {"sites": 1, "cells": 22},
    }
    assert stats["byProvince"] == {"ON": {"sites": 3, "cells": 8}, "QC": {"sites": 1, "cells": 22}}
    assert stats["byBand"] == {
        "700": 3, "850": 1, "1900": 2, "2100": 2, "2600": 21, "3500": 1,
    }
    assert sum(stats["byBand"].values()) == stats["totalCells"] - stats["fwaCells"]


# --------------------------------------------------------------------------- #
# Changelog
# --------------------------------------------------------------------------- #


def entry(lat=43.65, lng=-79.38, province="ON", carriers=None, cells=10, **extra) -> dict:
    """A snapshot entry; ``carriers`` maps carrier -> (techs, bands)."""
    carriers = carriers or {"bell": (["LTE"], [700])}
    techs = sorted({t for ts, _ in carriers.values() for t in ts}, key=normalize.TECH_RANK.get)
    bands = sorted({b for _, bs in carriers.values() for b in bs})
    result = {
        "lat": lat, "lng": lng, "province": province, "location": "1 Main St",
        "carriers": list(carriers), "techs": techs, "bands": bands, "cellCount": cells,
        "has5g": bool(set(techs) & normalize.FIVE_G_TECHS),
        "hasMid5g": any(
            "5GNR" in ts and set(bs) & normalize.MID_BAND_5G_BANDS for ts, bs in carriers.values()
        ),
        "perCarrier": {c: {"techs": list(ts), "bands": list(bs)} for c, (ts, bs) in carriers.items()},
    }
    result.update(extra)
    return result


def snapshot(sites: dict, data_date: str) -> dict:
    return changelog.build_snapshot(sites, data_date=data_date, generated_at="2026-01-01T00:00:00Z")


def test_snapshot_diff_classifies_new_upgraded_removed():
    previous = snapshot(
        {
            "ON-1": entry(carriers={"bell": (["LTE"], [700, 1900])}),
            "ON-2": entry(lat=44.0, carriers={"rogers": (["LTE"], [700])}),
            "ON-3": entry(lat=45.0, carriers={"telus": (["LTE", "HSPA"], [850])}),
            "QC-1": entry(lat=46.0, province="QC", carriers={"videotron": (["LTE"], [2100])}),
        },
        "2026-10-31",
    )
    current = snapshot(
        {
            # Bell gains 5G NR on 3500 MHz.
            "ON-1": entry(carriers={"bell": (["5GNR", "LTE"], [700, 1900, 3500])}),
            # Unchanged.
            "ON-2": entry(lat=44.0, carriers={"rogers": (["LTE"], [700])}),
            # Lost HSPA: a reduction is not an upgrade.
            "ON-3": entry(lat=45.0, carriers={"telus": (["LTE"], [850])}),
            # Brand new site.
            "AB-1": entry(lat=51.0, lng=-114.0, province="AB",
                          carriers={"telus": (["5GNR", "LTE"], [600, 1900])}),
        },
        "2026-11-30",
    )
    changes = {c.site_id: c for c in changelog.diff_snapshots(previous, current)}
    assert {sid: c.change_type for sid, c in changes.items()} == {
        "ON-1": "upgraded", "AB-1": "new", "QC-1": "removed",
    }
    upgraded = changes["ON-1"]
    assert upgraded.added_techs == ["5GNR"] and upgraded.added_bands == [3500]
    assert upgraded.carriers == ["bell"]
    assert upgraded.gained_5g and upgraded.gained_mid5g and upgraded.adds_mid5g
    assert changes["AB-1"].gained_5g and not changes["AB-1"].gained_mid5g
    assert changes["QC-1"].carriers == ["videotron"]

    log = changelog.build_changelog(
        list(changes.values()), mode="snapshot_diff", current_date="2026-11-30",
        previous_date="2026-10-31", window_days=changelog.window_days_between("2026-10-31", "2026-11-30"),
    )
    assert log["mode"] == "snapshot_diff" and log["windowDays"] == 30
    assert log["previousDate"] == "2026-10-31" and log["currentDate"] == "2026-11-30"
    assert log["counts"] == {
        "newSites": 1, "upgradedSites": 1, "removedSites": 1, "new5GSites": 2, "newMidBand5GSites": 1,
    }
    assert log["byProvince"] == {
        "AB": {"newSites": 1, "upgradedSites": 0, "removedSites": 0},
        "ON": {"newSites": 0, "upgradedSites": 1, "removedSites": 0},
        "QC": {"newSites": 0, "upgradedSites": 0, "removedSites": 1},
    }
    assert log["byCarrier"] == {
        "bell": {"newSites": 0, "upgradedSites": 1, "removedSites": 0},
        "telus": {"newSites": 1, "upgradedSites": 0, "removedSites": 0},
        "videotron": {"newSites": 0, "upgradedSites": 0, "removedSites": 1},
    }
    # Significance: new 5G site, then mid-band 5G upgrade, then removal.
    assert [e["siteId"] for e in log["entries"]] == ["AB-1", "ON-1", "QC-1"]
    by_id = {e["siteId"]: e for e in log["entries"]}
    assert by_id["ON-1"]["summary"] == "Bell added 5G NR on 3500 MHz"
    assert by_id["AB-1"]["summary"] == "New Telus site with 5G NR, LTE on 600/1900 MHz"
    assert by_id["QC-1"]["summary"] == "Vidéotron site no longer licensed (LTE)"
    assert by_id["AB-1"]["shard"] == normalize.shard_for(51.0, -114.0)
    assert by_id["ON-1"]["date"] == "2026-11-30"
    assert changelog.statuses(changes.values()) == {"ON-1": "upgraded", "AB-1": "new"}


def test_carrier_joining_a_site_is_an_upgrade_for_that_carrier():
    previous = snapshot({"ON-1": entry(carriers={"bell": (["5GNR", "LTE"], [700, 3500])})}, "2026-10-31")
    current = snapshot(
        {"ON-1": entry(carriers={"bell": (["5GNR", "LTE"], [700, 3500]),
                                 "rogers": (["5GNR", "LTE"], [700, 3500])})},
        "2026-11-30",
    )
    (change,) = changelog.diff_snapshots(previous, current)
    assert change.change_type == "upgraded" and change.carriers == ["rogers"]
    assert change.added_techs == ["5GNR", "LTE"] and change.added_bands == [700, 3500]
    # The site already had mid-band 5G, so it is not a newly 5G site...
    assert not change.gained_5g and not change.gained_mid5g
    # ...but Rogers did add mid-band 5G, which ranks it with the 5G upgrades.
    assert change.adds_mid5g and change.rank == 2


def test_site_level_fallback_without_per_carrier_breakdown():
    old = entry(carriers={"bell": (["LTE"], [700])})
    del old["perCarrier"], old["has5g"], old["hasMid5g"]
    new = entry(carriers={"bell": (["5GNR", "LTE"], [700, 3800])})
    change = changelog.compare_entries("ON-1", old, new)
    assert change.change_type == "upgraded" and change.added_bands == [3800]
    assert change.gained_5g and change.gained_mid5g
    assert changelog.compare_entries("ON-1", new, new) is None


def test_moved_centroid_is_not_reported_as_removed_plus_new():
    lat = 43.65
    previous = snapshot({"ON-A": entry(lat=lat, carriers={"bell": (["LTE"], [700])})}, "2026-10-31")
    # A second carrier 20 m away shifts the centroid by 10 m, changing the id.
    current = snapshot(
        {"ON-B": entry(lat=north(lat, 10),
                       carriers={"bell": (["LTE"], [700]), "telus": (["LTE"], [700])})},
        "2026-11-30",
    )
    (change,) = changelog.diff_snapshots(previous, current)
    assert (change.site_id, change.change_type, change.carriers) == ("ON-B", "upgraded", ["telus"])

    # Beyond the rematch radius it really is a different site.
    far = snapshot({"ON-C": entry(lat=north(lat, 80), carriers={"bell": (["LTE"], [700])})}, "2026-11-30")
    kinds = sorted(c.change_type for c in changelog.diff_snapshots(previous, far))
    assert kinds == ["new", "removed"]


def test_entries_are_capped_but_totals_stay_exact():
    previous = {f"ON-R{i}": entry(lat=60 + i * 0.01) for i in range(300)}
    current = {}
    for i in range(400):  # plain new LTE sites
        current[f"ON-N{i}"] = entry(lat=50 + i * 0.01, cells=i)
    for i in range(300):  # upgrades to mid-band 5G
        site_id = f"ON-U{i}"
        previous[site_id] = entry(lat=55 + i * 0.01)
        current[site_id] = entry(lat=55 + i * 0.01, carriers={"bell": (["5GNR", "LTE"], [700, 3500])})
    changes = changelog.diff_snapshots(snapshot(previous, "2026-10-31"), snapshot(current, "2026-11-30"))
    log = changelog.build_changelog(
        changes, mode="snapshot_diff", current_date="2026-11-30", previous_date="2026-10-31",
        window_days=30,
    )
    assert log["counts"]["newSites"] == 400
    assert log["counts"]["upgradedSites"] == 300
    assert log["counts"]["removedSites"] == 300
    assert log["counts"]["newMidBand5GSites"] == 300
    assert log["byProvince"]["ON"] == {"newSites": 400, "upgradedSites": 300, "removedSites": 300}
    assert len(log["entries"]) == changelog.MAX_ENTRIES == 500
    kinds = [e["changeType"] for e in log["entries"]]
    # Every upgrade outranks plain new sites, and each type keeps its reserved share.
    assert kinds.count("upgraded") == 300
    assert kinds.count("new") == changelog.RESERVED_ENTRIES["new"]
    assert kinds.count("removed") == changelog.RESERVED_ENTRIES["removed"]
    assert kinds == sorted(kinds, key=["upgraded", "new", "removed"].index)
    # Within plain new sites the largest come first.
    new_ids = [e["siteId"] for e in log["entries"] if e["changeType"] == "new"]
    assert new_ids[0] == "ON-N399"


def test_snapshot_roundtrip(tmp_path):
    snap = snapshot({"ON-1": entry(), "AB-1": entry(lat=51.0, province="AB")}, "2026-11-30")
    path = tmp_path / "nested" / "snapshot_index.json.gz"
    changelog.write_snapshot(path, snap)
    assert changelog.read_snapshot(path) == snap
    assert list(changelog.read_snapshot(path)["sites"]) == ["AB-1", "ON-1"]
    first = path.read_bytes()
    changelog.write_snapshot(path, snap)
    assert path.read_bytes() == first  # deterministic bytes

    bad = tmp_path / "bad.json.gz"
    bad.write_bytes(gzip.compress(b'{"version": 99, "sites": {}}'))
    with pytest.raises(ValueError, match="unsupported snapshot version"):
        changelog.read_snapshot(bad)


def bootstrap_site(cells: list[dict]) -> dict:
    return {"id": "ON-1", "lat": 43.65, "lng": -79.38, "province": "ON", "location": "1 Main St",
            "cells": cells}


def cell(carrier="bell", tech="LTE", band=700, changed="2024-01-01", licensee=None,
         service="mobile") -> dict:
    return {"carrier": carrier, "tech": tech, "bandMhz": band, "lastChanged": changed,
            "licensee": licensee or carrier, "service": service}


def test_bootstrap_change_modes():
    cutoff = changelog.bootstrap_cutoff("2026-11-30")
    assert cutoff == "2026-10-31"

    # Nothing recent.
    assert changelog.bootstrap_change(bootstrap_site([cell(), cell(band=1900)]), cutoff) is None

    # Every cell recent -> new site.
    new = changelog.bootstrap_change(
        bootstrap_site([cell(changed="2026-11-10"), cell(tech="5GNR", band=3500, changed="2026-11-12")]),
        cutoff,
    )
    assert new.change_type == "new" and new.date == "2026-11-12"
    assert new.added_techs == ["5GNR", "LTE"] and new.added_bands == [700, 3500]
    assert new.gained_5g and new.gained_mid5g

    # Recent cells bring 5G NR / 3500 MHz to an existing site -> upgraded.
    upgraded = changelog.bootstrap_change(
        bootstrap_site([cell(), cell(band=1900), cell(tech="5GNR", band=3500, changed="2026-11-20"),
                        cell(carrier="rogers", changed="2026-10-31")]),
        cutoff,
    )
    assert upgraded.change_type == "upgraded" and upgraded.date == "2026-11-20"
    assert upgraded.added_techs == ["5GNR", "LTE"] and upgraded.added_bands == [700, 3500]
    assert upgraded.carriers == ["bell", "rogers"]  # Rogers arrived on the cutoff day

    # A recent re-tune that adds nothing is not a change.
    assert changelog.bootstrap_change(
        bootstrap_site([cell(), cell(changed="2026-11-20")]), cutoff
    ) is None

    # A fully re-dated site that still carries HSPA is a re-filing, not a new build.
    assert changelog.bootstrap_change(
        bootstrap_site([cell(changed="2026-11-20"), cell(tech="HSPA", band=850, changed="2026-11-20")]),
        cutoff,
    ) is None


def test_bulk_refilings_are_ignored_in_bootstrap():
    counts = {
        ("Bragg Communications Inc.", "2026-11-27"): 6_613,  # the whole network re-dated
        ("Rogers Communications Canada Inc.", "2026-11-18"): 1_509,
        ("Rogers Communications Canada Inc.", "2020-01-01"): 198_000,
        ("Tiny Wireless", "2026-11-05"): 60,  # all of a tiny network: too small to call
    }
    bulk = changelog.find_bulk_refilings(counts)
    assert bulk == {("Bragg Communications Inc.", "2026-11-27"), ("Rogers Communications Canada Inc.", "2020-01-01")}

    cutoff = changelog.bootstrap_cutoff("2026-11-30")
    site = bootstrap_site(
        [cell(carrier="eastlink", tech="5GNR", band=600, changed="2026-11-27",
              licensee="Bragg Communications Inc.")]
    )
    assert changelog.bootstrap_change(site, cutoff).change_type == "new"
    assert changelog.bootstrap_change(site, cutoff, bulk) is None


def test_bootstrap_changelog_end_to_end(first_run):
    log = json.loads((first_run / "changelog.json").read_text(encoding="utf-8"))
    assert log["mode"] == "recent_modifications"
    assert log["previousDate"] is None and log["windowDays"] == 30
    assert log["currentDate"] == "2026-11-30"
    assert log["counts"] == {
        "newSites": 1, "upgradedSites": 1, "removedSites": 0, "new5GSites": 1, "newMidBand5GSites": 1,
    }
    sites = all_sites(first_run)
    site_a, site_d = site_near(sites, SITE_A), site_near(sites, SITE_D)
    by_id = {e["siteId"]: e for e in log["entries"]}
    assert set(by_id) == {site_a["id"], site_d["id"]}
    upgraded = by_id[site_a["id"]]
    assert upgraded["changeType"] == "upgraded" and upgraded["carriers"] == ["rogers"]
    assert upgraded["addedTechs"] == ["5GNR"] and upgraded["addedBands"] == [3500]
    assert upgraded["date"] == "2026-11-20" and upgraded["shard"] == site_a["shard"]
    assert upgraded["summary"] == "Rogers added 5G NR on 3500 MHz"
    new = by_id[site_d["id"]]
    assert new["changeType"] == "new" and new["date"] == "2026-11-15"
    assert new["location"] == "2 Side Rd"
    # Statuses are stamped on the shard records.
    assert site_a["status"] == "upgraded" and site_d["status"] == "new"
    assert site_near(sites, SITE_B)["status"] == "" and site_near(sites, SITE_C)["status"] == ""
    assert log["byCarrier"]["rogers"] == {"newSites": 1, "upgradedSites": 1, "removedSites": 0}


def test_snapshot_index_contents(first_run):
    snap = changelog.read_snapshot(first_run / "snapshot_index.json.gz")
    sites = all_sites(first_run)
    assert snap["dataDate"] == "2026-11-30" and snap["sourceEtag"] == "abc-123"
    assert snap["siteCount"] == 4 and set(snap["sites"]) == set(sites)
    site_a = site_near(sites, SITE_A)
    index_entry = snap["sites"][site_a["id"]]
    assert set(index_entry) >= {
        "lat", "lng", "province", "location", "carriers", "techs", "bands", "cellCount",
    }
    assert index_entry["carriers"] == ["bell", "rogers", "telus"]
    assert index_entry["techs"] == site_a["techs"] and index_entry["bands"] == site_a["bands"]
    assert index_entry["cellCount"] == 6 and index_entry["hasMid5g"] is True
    assert index_entry["perCarrier"]["rogers"] == {"techs": ["5GNR", "LTE"], "bands": [700, 3500]}


def test_snapshot_diff_end_to_end(first_run, second_run):
    log = json.loads((second_run / "changelog.json").read_text(encoding="utf-8"))
    assert log["mode"] == "snapshot_diff"
    assert log["previousDate"] == "2026-11-30" and log["currentDate"] == "2026-12-20"
    assert log["windowDays"] == 20
    assert log["counts"] == {
        "newSites": 1, "upgradedSites": 1, "removedSites": 1, "new5GSites": 0, "newMidBand5GSites": 0,
    }
    before, after = all_sites(first_run), all_sites(second_run)
    removed_id = site_near(before, SITE_D)["id"]
    site_a, site_e = site_near(after, SITE_A), site_near(after, SITE_E)
    by_id = {e["siteId"]: e for e in log["entries"]}
    assert set(by_id) == {removed_id, site_a["id"], site_e["id"]}
    assert by_id[removed_id]["changeType"] == "removed"
    assert by_id[removed_id]["carriers"] == ["rogers"]
    assert by_id[site_a["id"]]["changeType"] == "upgraded"
    assert by_id[site_a["id"]]["carriers"] == ["telus"]
    assert by_id[site_a["id"]]["addedTechs"] == ["5GNR"]
    assert by_id[site_a["id"]]["addedBands"] == [3500]
    assert by_id[site_e["id"]]["changeType"] == "new" and by_id[site_e["id"]]["province"] == "AB"
    assert log["byProvince"] == {
        "AB": {"newSites": 1, "upgradedSites": 0, "removedSites": 0},
        "ON": {"newSites": 0, "upgradedSites": 1, "removedSites": 1},
    }
    assert log["byCarrier"] == {
        "bell": {"newSites": 1, "upgradedSites": 0, "removedSites": 0},
        "rogers": {"newSites": 0, "upgradedSites": 0, "removedSites": 1},
        "telus": {"newSites": 0, "upgradedSites": 1, "removedSites": 0},
    }
    assert site_a["status"] == "upgraded" and site_e["status"] == "new"
    assert removed_id not in after
    # Shards of sites that no longer exist are not left behind.
    assert sorted(p.stem for p in (second_run / "shards").glob("*.json")) == sorted(
        {site["shard"] for site in after.values()}
    )
    meta = json.loads((second_run / "meta.json").read_text(encoding="utf-8"))
    assert meta["sourceEtag"] == "def-456" and meta["dataDate"] == "2026-12-20"


# --------------------------------------------------------------------------- #
# PMTiles
# --------------------------------------------------------------------------- #


def open_reader(path: Path):
    handle = open(path, "rb")
    return handle, Reader(MmapSource(handle))


def ring_area(ring: list) -> float:
    """Signed area in tile coordinates (y down); positive for an MVT exterior ring."""
    return sum(a[0] * b[1] - b[0] * a[1] for a, b in zip(ring, ring[1:])) / 2


def test_pmtiles_archive_reads_back(first_run):
    path = first_run / "towers.pmtiles"
    sites = all_sites(first_run)
    handle, reader = open_reader(path)
    try:
        header = reader.header()
        assert header["version"] == 3
        assert header["tile_type"] == TileType.MVT
        assert header["tile_compression"] == Compression.GZIP
        assert header["internal_compression"] == Compression.GZIP
        assert (header["min_zoom"], header["max_zoom"]) == (3, 12)
        assert header["clustered"] is True
        lats = [s["lat"] for s in sites.values()]
        lngs = [s["lng"] for s in sites.values()]
        assert header["min_lon_e7"] / 1e7 == pytest.approx(min(lngs), abs=1e-6)
        assert header["max_lon_e7"] / 1e7 == pytest.approx(max(lngs), abs=1e-6)
        assert header["min_lat_e7"] / 1e7 == pytest.approx(min(lats), abs=1e-6)
        assert header["max_lat_e7"] / 1e7 == pytest.approx(max(lats), abs=1e-6)
        assert min(lngs) < header["center_lon_e7"] / 1e7 < max(lngs)
        assert min(lats) < header["center_lat_e7"] / 1e7 < max(lats)
        assert header["center_zoom"] == 3

        metadata = reader.metadata()
        assert [layer["id"] for layer in metadata["vector_layers"]] == ["towers", "sectors"]
        assert metadata["vector_layers"][1]["minzoom"] == 11

        # Tiles are stored in ascending Hilbert tile-id order, as PMTiles v3 requires.
        tile_ids = [zxy_to_tileid(*zxy) for zxy, _ in all_tiles(reader.get_bytes)]
        assert tile_ids == sorted(tile_ids) and len(set(tile_ids)) == len(tile_ids)
        assert header["addressed_tiles_count"] == len(tile_ids)
        zooms = {zxy[0] for zxy, _ in all_tiles(reader.get_bytes)}
        assert zooms == set(range(3, 13))

        site = site_near(sites, SITE_A)
        for z in range(3, 13):
            tile = build_tiles.read_tile(reader, z, *build_tiles.lnglat_to_tile(site["lng"], site["lat"], z))
            assert tile is not None, f"no tile at z{z}"
            towers = {f["properties"]["id"]: f for f in tile["towers"]["features"]}
            assert site["id"] in towers
            assert ("sectors" in tile) == (z >= 11)
            feature = towers[site["id"]]
            assert feature["geometry"]["type"] == "Point"
            x, y = feature["geometry"]["coordinates"]
            assert 0 <= x <= 4096 and 0 <= y <= 4096

        props = towers[site["id"]]["properties"]
        assert props == {
            "id": site["id"], "shard": "174_-318", "lat": site["lat"], "lng": site["lng"],
            "prov": "ON", "primary": "bell", "carriers": ",bell,rogers,telus,",
            "techs": ",5GNR,LTE,HSPA,", "bands": ",700,850,1900,2100,3500,", "has5g": True,
            "hasMid5g": True, "outdoor": True, "struct": "T", "maxHeight": 35, "maxBw": 70,
            "cells": 6, "sectors": 4, "status": "upgraded", "hasFwa": False, "fwaOnly": False,
        }
        assert isinstance(props["has5g"], bool) and isinstance(props["outdoor"], bool)

        sectors = [f for f in tile["sectors"]["features"] if f["properties"]["siteId"] == site["id"]]
        keys = sorted(
            (f["properties"]["carrier"], f["properties"]["bandGroup"], f["properties"]["azm"])
            for f in sectors
        )
        assert keys == [
            ("bell", "low", 120), ("bell", "mid", 120), ("bell", "mid", 240),
            ("rogers", "high", 10), ("rogers", "low", 10), ("telus", "low", 0),
        ]
        for feature in sectors:
            assert set(feature["properties"]) == {
                "siteId", "carrier", "bandGroup", "fwa", "status", "has5g", "azm", "bwH",
                "eirpDbm", "omni",
            }
            assert feature["geometry"]["type"] == "Polygon"
            ring = feature["geometry"]["coordinates"][0]
            assert ring[0] == ring[-1] and 10 <= len(ring) - 1 <= 14
            assert ring_area(ring) > 0
        rogers_high = next(f["properties"] for f in sectors if f["properties"]["bandGroup"] == "high")
        assert rogers_high == {
            "siteId": site["id"], "carrier": "rogers", "bandGroup": "high", "fwa": False,
            "status": "upgraded", "has5g": True, "azm": 10, "bwH": 65, "eirpDbm": 76, "omni": False,
        }
        # Every layer field the style filters on is declared in the TileJSON metadata.
        fields = {layer["id"]: set(layer["fields"]) for layer in metadata["vector_layers"]}
        assert fields["towers"] >= set(props) | {"fwaNetwork"}
        assert fields["sectors"] == set(rogers_high)
        omni = next(f["properties"] for f in sectors if f["properties"]["carrier"] == "telus")
        assert omni["omni"] is True and omni["bwH"] == 360 and omni["has5g"] is False
    finally:
        handle.close()
    assert build_tiles.verify_pmtiles(path, site)["header"]["tile_type"] == "MVT"


def test_lobe_geometry():
    lat, lng, radius = 45.0, -75.0, 600.0

    def polar(point):
        dy = (point[1] - lat) * M_PER_DEG
        dx = (point[0] - lng) * M_PER_DEG * math.cos(math.radians(lat))
        return math.hypot(dx, dy), math.degrees(math.atan2(dx, dy)) % 360

    ring = build_tiles.lobe_ring(lat, lng, azimuth_deg=90.0, horiz_bw_deg=60.0, radius_m=radius)
    assert len(ring) == 13 and ring[0] == ring[-1] == (lng, lat)
    polars = [polar(p) for p in ring[1:-1]]
    peak_r, peak_bearing = max(polars)
    assert peak_r == pytest.approx(radius, rel=1e-3) and peak_bearing == pytest.approx(90.0, abs=0.01)
    # Half-power points (+/- beamwidth / 2) sit at 0.707 R.
    at_half = [r for r, bearing in polars if abs(abs(bearing - 90.0) - 30.0) < 0.01]
    assert len(at_half) == 2 and all(r == pytest.approx(radius * math.sqrt(0.5), rel=1e-3) for r in at_half)
    assert all(30.0 - 1e-6 <= bearing <= 150.0 + 1e-6 for _, bearing in polars)

    circle = build_tiles.omni_ring(lat, lng, 180.0)
    assert len(circle) == 13 and circle[0] == circle[-1]
    assert all(polar(p)[0] == pytest.approx(180.0, rel=1e-3) for p in circle)

    assert build_tiles.SECTOR_RADIUS_M == {"low": 900.0, "mid": 600.0, "high": 400.0}


def synthetic_site(i: int, lat: float, lng: float, outdoor: bool) -> dict:
    return {
        "id": normalize.site_id_for(lat, lng, "ON"), "shard": normalize.shard_for(lat, lng),
        "lat": lat, "lng": lng, "province": "ON", "location": f"{i} Test Rd",
        "siteType": "O" if outdoor else "I", "structType": "T" if outdoor else "O",
        "structHeightM": 40, "carriers": ["bell"], "primaryCarrier": "bell", "techs": ["LTE"],
        "bands": [700], "maxBwMhz": 10, "maxHeightM": 35 if outdoor else 3, "cellCount": 3,
        "sectorCount": 3, "hasMobile": True, "hasFwa": False, "fwaOnly": False, "status": "",
        "latestChange": "2024-01-01",
    }


def test_parallel_build_and_low_zoom_thinning(tmp_path):
    rng = np.random.default_rng(11)
    count = 600
    lats = 43.6 + rng.random(count) * 0.3
    lngs = -79.6 + rng.random(count) * 0.4
    sites = [synthetic_site(i, round(float(lats[i]), 6), round(float(lngs[i]), 6), i % 3 != 0)
             for i in range(count)]
    sectors = [
        [{"siteId": s["id"], "carrier": "bell", "bandGroup": "low", "fwa": False, "status": "",
          "has5g": False, "azm": az, "bwH": 65, "eirpDbm": 60.0, "omni": False}
         for az in (0, 120, 240)]
        for s in sites
    ]
    flags = [(False, False)] * count

    full = tmp_path / "full.pmtiles"
    stats = build_tiles.build_pmtiles(sites, sectors, flags, full, data_date="2026-11-30", workers=2)
    assert stats["sites"] == count and stats["sectorFeatures"] == 3 * count
    assert stats["bytes"] == full.stat().st_size
    assert all(row["thinnedTiles"] == 0 for row in stats["byZoom"].values())

    handle, reader = open_reader(full)
    try:
        assert reader.header()["clustered"] is True
        seen = {z: set() for z in (3, 12)}
        sector_ids = set()
        for (z, _, _), data in all_tiles(reader.get_bytes):
            if z not in seen:
                continue
            tile = mapbox_vector_tile.decode(gzip.decompress(data))
            seen[z].update(f["properties"]["id"] for f in tile.get("towers", {}).get("features", []))
            sector_ids.update(
                f["properties"]["siteId"] for f in tile.get("sectors", {}).get("features", [])
            )
        ids = {s["id"] for s in sites}
        assert seen[3] == ids and seen[12] == ids  # nothing dropped when tiles are small
        assert sector_ids == ids
    finally:
        handle.close()

    # A tiny size limit forces thinning at low zoom only, outdoor sites first.
    thin = tmp_path / "thin.pmtiles"
    limit = 6_000
    thin_stats = build_tiles.build_pmtiles(sites, sectors, flags, thin, workers=1, size_limit=limit)
    assert thin_stats["byZoom"][3]["thinnedTiles"] >= 1
    assert thin_stats["byZoom"][3]["maxTileBytes"] <= limit
    assert thin_stats["byZoom"][12]["thinnedTiles"] == 0
    handle, reader = open_reader(thin)
    try:
        low, high = set(), set()
        for (z, _, _), data in all_tiles(reader.get_bytes):
            tile = mapbox_vector_tile.decode(gzip.decompress(data))
            features = tile.get("towers", {}).get("features", [])
            if z == 3:
                low.update((f["properties"]["id"], f["properties"]["outdoor"]) for f in features)
            if z == build_tiles.THIN_MAX_ZOOM + 1:
                high.update(f["properties"]["id"] for f in features)
        assert 0 < len(low) < count
        kept_outdoor_share = sum(outdoor for _, outdoor in low) / len(low)
        assert kept_outdoor_share > 0.8  # only two thirds of all sites are outdoor
        assert high == {s["id"] for s in sites}  # full detail above the thinning zooms
    finally:
        handle.close()

    with pytest.raises(ValueError, match="without sites"):
        build_tiles.build_pmtiles([], [], [], tmp_path / "empty.pmtiles")


def test_sector_aggregation():
    def sector_cell(carrier, band, azimuth, eirp, tech="LTE", bw=65, service="mobile"):
        return {"carrier": carrier, "bandMhz": band, "tech": tech, "omni": azimuth is None,
                "azimuthDeg": azimuth, "horizBwDeg": 360 if azimuth is None else bw, "eirpDbm": eirp,
                "service": service}

    site = {"id": "ON-1", "status": "upgraded", "cells": [
        sector_cell("bell", 700, 118, 58.0),
        sector_cell("bell", 850, 122, 61.5, tech="5GNR", bw=70),  # same sector, stronger
        sector_cell("bell", 700, 240, 58.0),
        sector_cell("bell", 1900, 120, 62.0),
        sector_cell("bell", 3500, 120, 74.0, tech="5GNR"),
        sector_cell("rogers", 700, None, 40.0),
        sector_cell("rogers", 700, 359, 59.0),  # 359 and 2 degrees share the north sector
        sector_cell("rogers", 600, 2, 57.0),
        # Bell Wireless Home Internet on the same azimuth as Bell's 3500 MHz 5G: its own sector,
        # even though it is the stronger cell.
        sector_cell("bell", 3500, 121, 77.0, service="fwa"),
        sector_cell("other", 3800, 300, 50.0, tech="5GNR", service="fwa"),
    ]}
    features = build_tiles.aggregate_sectors(site)
    summary = [(f["carrier"], f["bandGroup"], f["azm"], f["omni"], f["fwa"]) for f in features]
    assert summary == [
        ("bell", "low", 122, False, False), ("bell", "low", 240, False, False),
        ("bell", "mid", 120, False, False), ("bell", "high", 120, False, False),
        ("rogers", "low", 359, False, False), ("rogers", "low", 0, True, False),
        ("bell", "high", 121, False, True), ("other", "high", 300, False, True),
    ]
    merged = features[0]
    assert merged == {"siteId": "ON-1", "carrier": "bell", "bandGroup": "low", "fwa": False,
                      "status": "upgraded", "has5g": True, "azm": 122, "bwH": 70, "eirpDbm": 61.5,
                      "omni": False}
    assert features[5]["bwH"] == 360 and features[1]["has5g"] is False
    bell_5g, bell_whi = features[3], features[6]
    assert bell_5g["eirpDbm"] == 74.0 and bell_5g["has5g"] is True
    assert bell_whi["eirpDbm"] == 77.0 and bell_whi["has5g"] is False
    assert {f["status"] for f in features} == {"upgraded"}
    # A site whose status is not known yet gets an empty one.
    assert build_tiles.aggregate_sectors({"id": "ON-2", "cells": site["cells"][:1]})[0]["status"] == ""


# --------------------------------------------------------------------------- #
# Fixed wireless and private networks
# --------------------------------------------------------------------------- #

ROGERS = "Rogers Communications Canada Inc."
BELL = "Bell Mobility Inc."
XPLORE = "Xplore Inc."
ORION = "Orion Wireless Partnership (WCS)"

MOBILE = ("mobile", None)
SEASIDE = ("fwa", "Seaside Wireless")
XPLORE_NET = ("fwa", "Xplore")
BELL_WHI = ("fwa", "Bell Wireless Home Internet")
COGECO_FWA = ("fwa", "Cogeco Fixed Wireless")
PRIVATE = ("fwa", "Private network")
GENERIC_FWA = ("fwa", "Fixed wireless")


@pytest.mark.parametrize(
    ("licensee", "plmn", "category", "tech", "band", "maker", "expected"),
    [
        # Seaside Wireless: Rogers-owned, PLMN 302101, TDD-LTE on 3500/3800 MHz.
        (ROGERS, "302101", "3500B", "LTE", 3500, "899A", SEASIDE),
        (ROGERS, "302101", "WBS", "LTE", 3800, "899A", SEASIDE),
        (ROGERS, "302720", "3500B", "LTE", 3500, "661AF", SEASIDE),
        # Rogers' own network on the same spectrum is 5G NR, and stays mobile.
        (ROGERS, "302720", "3500B", "5GNR", 3500, "661AF", MOBILE),
        (ROGERS, "302720", "3800", "5GNR", 3800, "661AF", MOBILE),
        (ROGERS, "302720", "MBS", "LTE", 700, "661AF", MOBILE),
        (ROGERS, "720", "AWS", "5GDSS", 2100, "661AF", MOBILE),
        # Bell Wireless Home Internet: LTE on 3500 MHz.
        (BELL, "610", "3500B", "LTE", 3500, "661AF", BELL_WHI),
        (BELL, "302610", "3800", "LTE", 3800, "661AF", BELL_WHI),
        (BELL, "610", "3500B", "5GNR", 3500, "661AF", MOBILE),
        (BELL, "610", "PCS", "LTE", 1900, "661AF", MOBILE),
        (BELL, "610", "BRS", "LTE", 2600, "661AF", MOBILE),
        (BELL, "", "CELL", "HSPA", 850, "", MOBILE),
        # Xplore: by licensee or by its PLMN, whatever the band or technology.
        (XPLORE, "302000", "BRS", "LTE", 2600, "661AF", XPLORE_NET),
        (XPLORE, "", "3500B", "5GNR", 3500, "661AF", XPLORE_NET),
        ("Xplore Spectrum 1 Inc.", "302000", "3800", "5GNR", 3800, "", XPLORE_NET),
        ("Xplornet Communications Inc.", "", "WCS", "LTE", 2300, "", XPLORE_NET),
        ("Some Rural Licensee Ltd.", "302000", "BRS", "LTE", 2600, "", XPLORE_NET),
        # WBS licences are fixed wireless by definition.
        ("Prairie Fixed Wireless Ltd.", "1", "WBS", "LTE", 3800, "", GENERIC_FWA),
        ("Prairie Fixed Wireless Ltd.", "", "WBS", "5GNR", 3800, "", GENERIC_FWA),
        # Cogeco's fixed wireless is LTE on 3500 MHz or Telrad/Baicells radios.
        ("Cogeco Connexion Inc.", "", "3500B", "LTE", 3500, "661AF", COGECO_FWA),
        ("Cogeco Connexion Inc.", "", "BRS", "LTE", 2600, "899A", COGECO_FWA),
        ("Cogeco Connexion Inc.", "", "BRS", "LTE", 2600, "20982", COGECO_FWA),
        ("Cogeco Connexion Inc.", "", "3500B", "5GNR", 3500, "661AF", MOBILE),
        ("Cogeco Connexion Inc.", "", "BRS", "LTE", 2600, "661AF", MOBILE),
        # Fixed wireless radio makers on anyone else's licence.
        ("Hilltop Broadband Inc.", "", "BRS", "LTE", 2600, "899A", GENERIC_FWA),
        ("Hilltop Broadband Inc.", "", "PCS", "LTE", 1900, "20982", GENERIC_FWA),
        ("Hilltop Broadband Inc.", "", "3500B", "LTE", 3500, "", GENERIC_FWA),
        # Private and test networks.
        ("Dow Chemical Canada ULC", "", "BRS", "LTE", 2600, "", PRIVATE),
        ("Northern Mine Corp.", "999999", "PCS", "LTE", 1900, "", PRIVATE),
        ("Northern Mine Corp.", "001001", "PCS", "LTE", 1900, "", PRIVATE),
        ("Northern Mine Corp.", "00000", "AWS", "5GNR", 2100, "", PRIVATE),
        ("Northern Mine Corp.", "0000", "AWS", "LTE", 2100, "", PRIVATE),
        # Public mobile networks on their ordinary bands.
        ("TELUS Communications Inc.", "220", "3500B", "5GNR", 3500, "661AF", MOBILE),
        ("TELUS Communications Inc.", "220", "CELL", "HSPA", 850, "", MOBILE),
        ("Vidéotron ltée", "500", "AWS", "LTE", 2100, "", MOBILE),
        ("Vidéotron ltée", "302500", "3500B", "5GNR", 3500, "", MOBILE),
        ("Saskatchewan Telecommunications", "302780", "MBS", "LTE", 700, "", MOBILE),
        ("Bragg Communications Inc.", "302270", "AWS", "LTE", 2100, "", MOBILE),
        ("Bragg Communications Inc.", "302270", "600", "5GNR", 600, "", MOBILE),
        ("TBayTel", "302656", "CELL", "HSPA", 850, "", MOBILE),
        ("Ice Wireless Inc.", "302620", "AWS", "LTE", 2100, "", MOBILE),
        ("SSI Micro Ltd.", "302480", "AWS", "LTE", 2100, "", MOBILE),
        ("Keewaytinook Okimakanak (KNet)", "302530", "CELL", "GSM", 850, "", MOBILE),
        # Orion is Bell and Rogers' shared WCS licensee: ordinary mobile spectrum.
        (ORION, "302610", "WCS", "LTE", 2300, "661AF", MOBILE),
        (ORION, "302720", "WCS", "LTE", 2300, "661AF", MOBILE),
    ],
)
def test_service_classification(licensee, plmn, category, tech, band, maker, expected):
    assert service.classify_service(
        licensee=licensee, carrier=resolve_carrier(licensee, plmn), plmn=plmn,
        licence_category=category, tech=tech, band=band, radio_maker=maker,
    ) == expected


def test_service_classification_tolerates_missing_fields():
    assert service.classify_service(
        licensee=None, carrier="other", plmn=None, licence_category=None, tech="LTE", band=700,
        radio_maker=None,
    ) == MOBILE
    assert service.classify_service(
        licensee=" xplore inc. ", carrier="other", plmn=None, licence_category=None, tech="LTE",
        band=700, radio_maker=None,
    ) == XPLORE_NET
    assert service.classify_service(
        licensee="Rural WISP", carrier="other", plmn="", licence_category=" wbs ", tech="LTE",
        band=3800, radio_maker=" 899a ",
    ) == GENERIC_FWA


@pytest.mark.parametrize(
    ("plmn", "private"),
    [
        ("0000", True), ("00000", True), ("000000", True), ("001001", True), ("00101", True),
        ("999999", True), ("99999", True), ("999425", True),
        ("000", False), ("0", False), ("001", False), ("9990001", False), ("", False), (None, False),
        ("302000", False), ("302101", False), ("610", False), ("1", False), ("100100", False),
    ],
)
def test_private_plmn(plmn, private):
    assert service.is_private_plmn(plmn) is private


@pytest.mark.parametrize(
    ("cell_id", "plmn"),
    [
        ("302101-00001-00000080641", "302101"), ("302000-12-3", "302000"), ("610-1-100", "610"),
        ("40 -1-2", "40"), ("12345", ""), ("", ""), (None, ""),
    ],
)
def test_plmn_prefix(cell_id, plmn):
    assert normalize.plmn_prefix(cell_id) == plmn


def test_shared_licensee_resolves_to_the_carrier_on_air():
    assert normalize_carrier(ORION) == "other"
    assert resolve_carrier(ORION, "302610") == "bell"
    assert resolve_carrier(ORION, "302720") == "rogers"
    assert resolve_carrier(ORION, "302999") == "other"
    assert resolve_carrier(ORION) == "other"
    # Everyone else is identified by name alone.
    assert resolve_carrier(BELL, "302720") == "bell"
    assert resolve_carrier(ROGERS, "302101") == "rogers"
    assert resolve_carrier(XPLORE, "302000") == "other"


def test_fixed_wireless_names_match_the_frontend():
    assert service.FWA_GENERIC == ts_string_const(CARRIERS_TS, "FWA_LABEL")
    assert service.FWA_PRIVATE == ts_string_const(CARRIERS_TS, "FWA_PRIVATE_LABEL")
    assert build_tiles.FWA_TILE_CARRIER == ts_string_const(CARRIERS_TS, "FWA_TILE_CARRIER")
    assert build_tiles.FWA_TILE_CARRIER not in CARRIER_IDS
    assert {service.SERVICE_MOBILE, service.SERVICE_FWA} == ts_union("ServiceKind")
    assert len(set(service.FWA_NETWORKS)) == len(service.FWA_NETWORKS) == 6


# Whitehead, NS: the Seaside Wireless site that used to show as a Rogers mobile tower.
WHITEHEAD = ("45.224170", "-61.184400")
XPLORE_SITE = ("46.100000", "-64.800000")  # Xplore only, NB
WISP_SITE = ("50.400000", "-104.600000")  # WBS licence, SK
PRIVATE_SITE = ("53.700000", "-113.200000")  # private LTE, AB
ORION_SITE = ("49.900000", "-97.100000")  # Bell and Rogers on the shared WCS licence, MB
COGECO_SITE = ("44.300000", "-78.300000")  # Cogeco mobile 5G plus its fixed wireless, ON


def fwa_rows() -> list[dict]:
    """The base extract plus fixed wireless: four sites of their own and three shared towers."""
    rows = base_rows()

    def at(coords, province, location):
        return {"latitude": coords[0], "longitude": coords[1], "province_code": province,
                "location": location}

    # Whitehead: one 20 MHz TDD-LTE carrier on two 3500 MHz blocks plus two WBS carriers, all
    # filed recently. As a mobile site it would be "new".
    whitehead = dict(licensee_name=ROGERS, upload_date="2026-11-20", technology="LTE",
                     date_last_changed="2026-11-10", tx_power="27", downlink_allocation="75",
                     tx_radio_manufacturer_code="899A", **at(WHITEHEAD, "NS", "Whitehead"))
    for freq in ("3565", "3575"):
        rows.append(row(licence_number="L-SEA-35", licence_category="3500B",
                        cell_id="302101-00001-00000080641", physical_id="7", tx_frequency=freq,
                        rx_frequency=freq, bandwidth="10", tx_ant_azimuth="90", **whitehead))
    for i, freq in enumerate(("3660", "3690")):
        rows.append(row(licence_number="L-SEA-WBS", licence_category="WBS",
                        cell_id=f"302101-00001-0000008064{i + 2}", physical_id=str(i + 8),
                        tx_frequency=freq, rx_frequency=freq, bandwidth="20",
                        tx_ant_azimuth=str(210 + 120 * i), **whitehead))

    # Bell Wireless Home Internet on Rogers' site D, filed after everything else there.
    rows.append(row(licence_number="L-BELL-WHI", licence_category="3500B", cell_id="610-4-1",
                    physical_id="41", date_last_changed="2026-11-22", tx_frequency="3475",
                    rx_frequency="3475", bandwidth="20", tx_ant_azimuth="300",
                    **at(SITE_D, "ON", "2 Side Rd")))

    # An Xplore 5G NR panel on Videotron's tower (site B), which has no 5G of its own.
    rows.append(row(licensee_name=XPLORE, licence_number="L-XPL-B", upload_date="2026-11-21",
                    licence_category="3500B", technology="5GNR", cell_id="302000-7-1",
                    physical_id="71", date_last_changed="2026-11-21", tx_frequency="3500",
                    rx_frequency="3500", bandwidth="40", tx_ant_azimuth="45",
                    **at(SITE_B, "QC", "3 Rue Test")))

    # An Xplore site of its own: LTE on 2600 MHz and 5G NR on 3500 MHz, all recent.
    for cell_id, category, tech, freq in (
        ("302000-8-1", "BRS", "LTE", "2600"), ("302000-8-2", "3500B", "5GNR", "3520"),
    ):
        rows.append(row(licensee_name=XPLORE, licence_number=f"L-XPL-{category}",
                        upload_date="2026-11-21", licence_category=category, technology=tech,
                        cell_id=cell_id, physical_id="", date_last_changed="2026-11-21",
                        tx_frequency=freq, rx_frequency=freq, bandwidth="20",
                        **at(XPLORE_SITE, "NB", "9 Rural Rd")))

    # A WISP on a WBS licence.
    rows.append(row(licensee_name="Prairie Fixed Wireless Ltd.", licence_number="L-WISP",
                    upload_date="2026-11-21", licence_category="WBS", cell_id="1-1",
                    physical_id="", tx_frequency="3665", rx_frequency="3665", bandwidth="20",
                    **at(WISP_SITE, "SK", "Grain elevator")))

    # Private LTE: Dow by name, a mine by its test PLMN.
    rows.append(row(licensee_name="Dow Chemical Canada ULC", licence_number="L-DOW",
                    upload_date="2026-11-21", licence_category="BRS", cell_id="77-1",
                    physical_id="", tx_frequency="2600", rx_frequency="2600", bandwidth="20",
                    **at(PRIVATE_SITE, "AB", "Plant gate")))
    rows.append(row(licensee_name="Northern Mine Corp.", licence_number="L-MINE",
                    upload_date="2026-11-21", licence_category="PCS", cell_id="999999-1-1",
                    physical_id="", tx_ant_azimuth="200", **at(PRIVATE_SITE, "AB", "Plant gate")))

    # Orion's WCS licence carries Bell and Rogers cells, told apart by PLMN.
    for cell_id, azimuth in (("302610-3-1", "0"), ("302720-3-1", "180")):
        rows.append(row(licensee_name=ORION, licence_number="L-ORION", upload_date="2026-11-21",
                        licence_category="WCS", cell_id=cell_id, physical_id="",
                        tx_frequency="2355", rx_frequency="2355", bandwidth="10",
                        tx_ant_azimuth=azimuth, **at(ORION_SITE, "MB", "5 Portage Ave")))

    # Cogeco: mobile 5G NR next to LTE fixed wireless (3500 MHz, and a Telrad radio on 2600 MHz).
    for cell_id, category, tech, freq, maker in (
        ("9-1", "3500B", "5GNR", "3610", "661AF"), ("9-2", "3500B", "LTE", "3470", "661AF"),
        ("9-3", "BRS", "LTE", "2610", "899A"),
    ):
        rows.append(row(licensee_name="Cogeco Connexion Inc.", licence_number=f"L-COG-{cell_id}",
                        upload_date="2026-11-21", licence_category=category, technology=tech,
                        cell_id=cell_id, physical_id="", tx_frequency=freq, rx_frequency=freq,
                        bandwidth="20", tx_radio_manufacturer_code=maker,
                        **at(COGECO_SITE, "ON", "7 Water St")))
    return rows


@pytest.fixture(scope="module")
def fwa_run(tmp_path_factory) -> Path:
    work = tmp_path_factory.mktemp("fwa")
    zip_path, headers = write_zip(work, fwa_rows(), etag="fwa-789")
    out_dir = work / "out"
    code = build_data.main(
        ["--zip", str(zip_path), "--headers", str(headers), "--out-dir", str(out_dir), "--workers", "1"]
    )
    assert code == 0
    return out_dir


def services(site: dict) -> dict[str, tuple]:
    return {c["cellId"]: (c["carrier"], c["service"], c.get("fwaNetwork")) for c in site["cells"]}


def tower_tile(out_dir: Path, site: dict, zoom: int = 12) -> tuple[dict, list[dict]]:
    """A site's ``towers`` properties and ``sectors`` properties from the built archive."""
    handle, reader = open_reader(out_dir / "towers.pmtiles")
    try:
        tile = build_tiles.read_tile(
            reader, zoom, *build_tiles.lnglat_to_tile(site["lng"], site["lat"], zoom)
        )
    finally:
        handle.close()
    towers = {f["properties"]["id"]: f["properties"] for f in tile["towers"]["features"]}
    sectors = [f["properties"] for f in tile.get("sectors", {}).get("features", [])
               if f["properties"]["siteId"] == site["id"]]
    return towers[site["id"]], sectors


def test_fixed_wireless_load_accounting(tmp_path):
    csv_path = write_csv(tmp_path / "site_data.csv", fwa_rows())
    con = duckdb.connect(":memory:")
    stats = normalize.load_cells(con, csv_path)
    assert stats.cells == 45 and stats.fwa_cells == 12
    assert stats.fwa_networks == {
        "Seaside Wireless": 3, "Xplore": 3, "Bell Wireless Home Internet": 1,
        "Cogeco Fixed Wireless": 2, "Private network": 2, "Fixed wireless": 1,
    }
    assert normalize.assign_sites(con) == 10
    by_service = dict(con.execute("SELECT service, count(*) FROM cells GROUP BY 1").fetchall())
    assert by_service == {"mobile": 33, "fwa": 12}
    # Mobile cells never carry a network name; fixed wireless cells always do.
    assert con.execute(
        "SELECT count(*) FROM cells WHERE (service = 'fwa') <> (fwa_network IS NOT NULL)"
    ).fetchone()[0] == 0
    # The mobile cells are exactly the base extract's plus Orion's two and Cogeco's 5G.
    assert dict(con.execute(
        "SELECT carrier, count(*) FROM cells WHERE service = 'mobile' GROUP BY 1"
    ).fetchall()) == {"bell": 5, "rogers": 4, "telus": 1, "videotron": 22, "cogeco": 1}
    for (table,) in con.execute("SHOW TABLES").fetchall():
        columns = {c[0] for c in con.execute(f"DESCRIBE {table}").fetchall()}
        assert not columns & {"contact_name", "business_telephone", "email_address"}


def test_seaside_site_is_fixed_wireless_only(fwa_run):
    sites = all_sites(fwa_run)
    assert len(sites) == 10
    site = site_near(sites, WHITEHEAD)
    assert site["id"] == "NS-4522417-6118440" and site["province"] == "NS"
    assert site["hasMobile"] is False and site["hasFwa"] is True and site["fwaOnly"] is True
    assert site["fwaNetwork"] == "Seaside Wireless"
    # The shard record keeps the owner; only the map tiles hide it.
    assert site["carriers"] == ["rogers"] and site["primaryCarrier"] == "rogers"
    assert site["techs"] == ["LTE"] and site["bands"] == [3500, 3800]
    assert site["cellCount"] == 3 and site["sectorCount"] == 3 and site["maxBwMhz"] == 20
    assert site["status"] == ""
    assert matches_interface(site, "SiteRecord")
    assert services(site) == {
        "302101-00001-00000080641": ("rogers", "fwa", "Seaside Wireless"),
        "302101-00001-00000080642": ("rogers", "fwa", "Seaside Wireless"),
        "302101-00001-00000080643": ("rogers", "fwa", "Seaside Wireless"),
    }
    main = cell_by_id(site, "302101-00001-00000080641")
    assert main["txFreqMhz"] == 3570 and main["bwMhz"] == 20 and main["bandMhz"] == 3500
    assert main["licensee"] == ROGERS and main["tech"] == "LTE"
    assert {c["bandMhz"] for c in site["cells"] if c is not main} == {3800}
    for cell_record in site["cells"]:
        assert matches_interface(cell_record, "CellRecord")
        assert list(cell_record).index("fwaNetwork") == list(cell_record).index("service") + 1


def test_fixed_wireless_only_tile_properties(fwa_run):
    site = site_near(all_sites(fwa_run), WHITEHEAD)
    props, sectors = tower_tile(fwa_run, site)
    assert props == {
        "id": "NS-4522417-6118440", "shard": site["shard"], "lat": site["lat"], "lng": site["lng"],
        "prov": "NS", "primary": "fwa", "carriers": ",fwa,", "techs": ",LTE,",
        "bands": ",3500,3800,", "has5g": False, "hasMid5g": False, "outdoor": True, "struct": "T",
        "maxHeight": 35, "maxBw": 20, "cells": 3, "sectors": 3, "status": "", "hasFwa": True,
        "fwaOnly": True, "fwaNetwork": "Seaside Wireless",
    }
    assert isinstance(props["fwaOnly"], bool) and isinstance(props["hasFwa"], bool)
    assert "rogers" not in props["carriers"] and "rogers" not in props["primary"]
    # Its sectors keep the owner for colour-by-carrier's sake but are flagged.
    assert sorted((s["carrier"], s["bandGroup"], s["azm"], s["fwa"]) for s in sectors) == [
        ("rogers", "high", 90, True), ("rogers", "high", 210, True), ("rogers", "high", 330, True),
    ]
    assert {s["status"] for s in sectors} == {""}
    # The site is in every zoom's tile, like any other.
    for zoom in range(3, 13):
        assert tower_tile(fwa_run, site, zoom)[0]["fwaOnly"] is True

    for coords, network, carriers in (
        (XPLORE_SITE, "Xplore", ["other"]), (WISP_SITE, "Fixed wireless", ["other"]),
        (PRIVATE_SITE, "Private network", ["other"]),
    ):
        other = site_near(all_sites(fwa_run), coords)
        assert other["fwaOnly"] is True and other["fwaNetwork"] == network
        assert other["carriers"] == carriers
        other_props, other_sectors = tower_tile(fwa_run, other)
        assert other_props["carriers"] == ",fwa," and other_props["primary"] == "fwa"
        assert other_props["fwaOnly"] is True and other_props["fwaNetwork"] == network
        assert other_sectors and all(s["fwa"] is True for s in other_sectors)
    # A fixed-wireless-only site is still described by what it transmits.
    xplore_props = tower_tile(fwa_run, site_near(all_sites(fwa_run), XPLORE_SITE))[0]
    assert xplore_props["techs"] == ",5GNR,LTE," and xplore_props["bands"] == ",2600,3500,"
    assert xplore_props["has5g"] is True and xplore_props["hasMid5g"] is True


def test_mobile_tower_with_fixed_wireless_stays_a_mobile_tower(fwa_run):
    sites = all_sites(fwa_run)

    # Site D: Rogers LTE 700 plus a Bell Wireless Home Internet cell.
    site_d = site_near(sites, SITE_D)
    assert services(site_d) == {
        "720-2-1": ("rogers", "mobile", None),
        "610-4-1": ("bell", "fwa", "Bell Wireless Home Internet"),
    }
    assert site_d["hasMobile"] is True and site_d["hasFwa"] is True and site_d["fwaOnly"] is False
    assert site_d["fwaNetwork"] == "Bell Wireless Home Internet"
    # The summary describes the mobile cell only; Bell does not operate a mobile cell here.
    assert site_d["carriers"] == ["rogers"] and site_d["primaryCarrier"] == "rogers"
    assert site_d["techs"] == ["LTE"] and site_d["bands"] == [700] and site_d["maxBwMhz"] == 5
    assert site_d["cellCount"] == 2 and site_d["sectorCount"] == 2
    assert "fwaNetwork" not in cell_by_id(site_d, "720-2-1")
    assert matches_interface(site_d, "SiteRecord")
    assert all(matches_interface(c, "CellRecord") for c in site_d["cells"])

    props, sectors = tower_tile(fwa_run, site_d)
    assert props["primary"] == "rogers" and props["carriers"] == ",rogers,"
    assert props["bands"] == ",700," and props["techs"] == ",LTE," and props["maxBw"] == 5
    assert props["hasFwa"] is True and props["fwaOnly"] is False
    assert props["fwaNetwork"] == "Bell Wireless Home Internet" and props["cells"] == 2
    assert sorted((s["carrier"], s["bandGroup"], s["fwa"]) for s in sectors) == [
        ("bell", "high", True), ("rogers", "low", False),
    ]

    # Site B: Videotron LTE plus an Xplore 5G NR panel. No mobile 5G here.
    site_b = site_near(sites, SITE_B)
    assert site_b["carriers"] == ["videotron"] and site_b["techs"] == ["LTE"]
    assert site_b["bands"] == [2100, 2600] and site_b["cellCount"] == 23
    assert site_b["hasMobile"] and site_b["hasFwa"] and not site_b["fwaOnly"]
    assert site_b["fwaNetwork"] == "Xplore"
    assert services(site_b)["302000-7-1"] == ("other", "fwa", "Xplore")
    props_b, sectors_b = tower_tile(fwa_run, site_b)
    assert props_b["has5g"] is False and props_b["hasMid5g"] is False
    assert props_b["carriers"] == ",videotron," and props_b["techs"] == ",LTE,"
    xplore_sector = [s for s in sectors_b if s["fwa"]]
    assert [(s["carrier"], s["bandGroup"], s["has5g"]) for s in xplore_sector] == [
        ("other", "high", True),
    ]

    # Cogeco: 5G NR is mobile; LTE on 3500 MHz and the Telrad radio are fixed wireless.
    cogeco = site_near(sites, COGECO_SITE)
    assert services(cogeco) == {
        "9-1": ("cogeco", "mobile", None),
        "9-2": ("cogeco", "fwa", "Cogeco Fixed Wireless"),
        "9-3": ("cogeco", "fwa", "Cogeco Fixed Wireless"),
    }
    assert cogeco["carriers"] == ["cogeco"] and cogeco["techs"] == ["5GNR"]
    assert cogeco["bands"] == [3500] and cogeco["fwaNetwork"] == "Cogeco Fixed Wireless"

    # Site A has no fixed wireless and is exactly what it was.
    site_a = site_near(sites, SITE_A)
    assert site_a["hasFwa"] is False and "fwaNetwork" not in site_a
    assert site_a["carriers"] == ["bell", "rogers", "telus"] and site_a["cellCount"] == 6
    assert tower_tile(fwa_run, site_a)[0]["carriers"] == ",bell,rogers,telus,"


def test_orion_cells_belong_to_bell_and_rogers(fwa_run):
    site = site_near(all_sites(fwa_run), ORION_SITE)
    assert services(site) == {
        "302610-3-1": ("bell", "mobile", None),
        "302720-3-1": ("rogers", "mobile", None),
    }
    assert site["carriers"] == ["bell", "rogers"] and site["bands"] == [2300]
    assert site["hasMobile"] is True and site["hasFwa"] is False and site["province"] == "MB"
    assert {c["licensee"] for c in site["cells"]} == {ORION}
    assert tower_tile(fwa_run, site)[0]["carriers"] == ",bell,rogers,"


def test_fixed_wireless_in_meta_and_changelog(fwa_run):
    sites = all_sites(fwa_run)
    meta = json.loads((fwa_run / "meta.json").read_text(encoding="utf-8"))
    stats = meta["stats"]
    assert stats["totalSites"] == 10 and stats["totalCells"] == 45
    assert stats["fwaOnlySites"] == 4 and stats["fwaCells"] == 12
    assert stats["fwaOnlySites"] == sum(s["fwaOnly"] for s in sites.values())
    assert stats["fwaCells"] == sum(
        c["service"] == "fwa" for s in sites.values() for c in s["cells"]
    )
    # Carrier, band and 5G figures are mobile service only: Rogers gains Orion's cell, not Seaside's.
    assert stats["byCarrier"] == {
        "bell": {"sites": 3, "cells": 5},
        "rogers": {"sites": 3, "cells": 4},
        "telus": {"sites": 1, "cells": 1},
        "videotron": {"sites": 1, "cells": 22},
        "cogeco": {"sites": 1, "cells": 1},
    }
    assert stats["byBand"] == {
        "700": 3, "850": 1, "1900": 2, "2100": 2, "2300": 2, "2600": 21, "3500": 2,
    }
    assert sum(stats["byBand"].values()) == stats["totalCells"] - stats["fwaCells"] == 33
    assert stats["sitesWith5G"] == 2 and stats["sitesWithMidBand5G"] == 2  # site A and Cogeco
    assert stats["outdoorSites"] == 9
    assert stats["byProvince"]["NS"] == {"sites": 1, "cells": 3}
    assert sum(row["cells"] for row in stats["byProvince"].values()) == 45

    # Recently filed fixed wireless is not news: the changelog is the base extract's.
    log = json.loads((fwa_run / "changelog.json").read_text(encoding="utf-8"))
    assert log["counts"] == {
        "newSites": 1, "upgradedSites": 1, "removedSites": 0, "new5GSites": 1, "newMidBand5GSites": 1,
    }
    site_a, site_d = site_near(sites, SITE_A), site_near(sites, SITE_D)
    by_id = {e["siteId"]: e for e in log["entries"]}
    assert set(by_id) == {site_a["id"], site_d["id"]}
    new = by_id[site_d["id"]]
    assert new["changeType"] == "new" and new["carriers"] == ["rogers"]
    assert new["date"] == "2026-11-15" and new["addedBands"] == [700]
    statuses = {s["id"]: s["status"] for s in sites.values() if s["status"]}
    assert statuses == {site_a["id"]: "upgraded", site_d["id"]: "new"}
    # A mixed tower's fixed wireless sector carries the tower's status, for the recent filter.
    assert {s["status"] for s in tower_tile(fwa_run, site_d)[1]} == {"new"}

    snap = changelog.read_snapshot(fwa_run / "snapshot_index.json.gz")
    assert snap["version"] == changelog.SNAPSHOT_VERSION == 2 and snap["siteCount"] == 10
    flagged = {sid for sid, e in snap["sites"].items() if e.get("fwaOnly")}
    assert flagged == {s["id"] for s in sites.values() if s["fwaOnly"]}
    entry_d = snap["sites"][site_d["id"]]
    assert entry_d["carriers"] == ["rogers"] and entry_d["bands"] == [700]
    assert entry_d["cellCount"] == 1 and "fwaOnly" not in entry_d
    assert snap["sites"][site_near(sites, WHITEHEAD)["id"]]["carriers"] == ["rogers"]


def test_bootstrap_ignores_fixed_wireless_cells():
    cutoff = changelog.bootstrap_cutoff("2026-11-30")
    fwa = dict(service="fwa", changed="2026-11-20")
    # A site of nothing but recent fixed wireless is not a new site.
    assert changelog.bootstrap_change(
        bootstrap_site([cell(carrier="rogers", band=3500, **fwa), cell(carrier="rogers", band=3800, **fwa)]),
        cutoff,
    ) is None
    # Fixed wireless 5G arriving on an existing mobile tower is not an upgrade.
    assert changelog.bootstrap_change(
        bootstrap_site([cell(), cell(band=1900), cell(carrier="other", tech="5GNR", band=3500, **fwa)]),
        cutoff,
    ) is None
    # Old fixed wireless does not stop a recent mobile build from being new.
    new = changelog.bootstrap_change(
        bootstrap_site([cell(changed="2026-11-10"),
                        cell(carrier="other", band=3800, service="fwa", changed="2019-01-01")]),
        cutoff,
    )
    assert new.change_type == "new" and new.carriers == ["bell"] and new.added_bands == [700]


def test_snapshot_diff_reports_mobile_service_only():
    fwa = {"rogers": (["LTE"], [3500, 3800])}
    previous = snapshot(
        {
            "ON-1": entry(),
            "NS-1": entry(lat=45.2, lng=-61.2, province="NS", carriers=fwa, fwaOnly=True),
            "NS-2": entry(lat=46.2, lng=-60.2, province="NS", carriers=fwa, fwaOnly=True),
            "NS-3": entry(lat=44.2, lng=-65.2, province="NS", carriers=fwa, fwaOnly=True),
            "ON-9": entry(lat=44.5, carriers={"bell": (["LTE"], [700])}),
        },
        "2026-10-31",
    )
    current = snapshot(
        {
            "ON-1": entry(),
            # Still fixed wireless only, with more on air: nothing to report.
            "NS-1": entry(lat=45.2, lng=-61.2, province="NS", fwaOnly=True,
                          carriers={"rogers": (["5GNR", "LTE"], [3500, 3800])}),
            # Mobile service arrives where there was only fixed wireless: a new site.
            "NS-2": entry(lat=46.2, lng=-60.2, province="NS",
                          carriers={"rogers": (["5GNR", "LTE"], [700, 3500])}),
            # A fixed wireless site that did not exist before (NS-3 is gone, too).
            "NS-4": entry(lat=47.0, lng=-60.5, province="NS", carriers=fwa, fwaOnly=True),
            # Mobile service left; fixed wireless remains.
            "ON-9": entry(lat=44.5, carriers={"bell": (["LTE"], [3500])}, fwaOnly=True),
        },
        "2026-11-30",
    )
    changes = {c.site_id: c for c in changelog.diff_snapshots(previous, current)}
    assert {sid: c.change_type for sid, c in changes.items()} == {"NS-2": "new", "ON-9": "removed"}
    assert changes["NS-2"].carriers == ["rogers"] and changes["NS-2"].gained_5g
    assert changes["NS-2"].added_bands == [700, 3500]
    assert changes["ON-9"].carriers == ["bell"] and changes["ON-9"].date == "2026-11-30"
    assert changelog.statuses(changes.values()) == {"NS-2": "new"}

    # A fixed wireless site that moved a few metres and went mobile is new, not an upgrade.
    moved = snapshot({"NS-5": entry(lat=45.20005, lng=-61.2, province="NS",
                                    carriers={"rogers": (["LTE"], [700])})}, "2026-11-30")
    only_fwa = snapshot({"NS-1": previous["sites"]["NS-1"]}, "2026-10-31")
    (change,) = changelog.diff_snapshots(only_fwa, moved)
    assert change.site_id == "NS-5" and change.change_type == "new"


def test_older_snapshots_are_not_diffed(fwa_run, tmp_path):
    """A snapshot from before the fixed wireless split would report every Seaside site as removed."""
    old = tmp_path / "snapshot_index.json.gz"
    snap = changelog.read_snapshot(fwa_run / "snapshot_index.json.gz")
    old.write_bytes(gzip.compress(json.dumps({**snap, "version": 1}).encode("utf-8")))
    with pytest.raises(changelog.SnapshotVersionError, match="unsupported snapshot version"):
        changelog.read_snapshot(old)
    assert issubclass(changelog.SnapshotVersionError, ValueError)
    assert pipeline.load_snapshot(str(old), "previous snapshot") is None
    current = pipeline.load_snapshot(str(fwa_run / "snapshot_index.json.gz"), "previous snapshot")
    assert current["siteCount"] == 10

    # The build carries on without it and publishes the bootstrap changelog instead.
    zip_path, headers = write_zip(tmp_path, fwa_rows(), etag="fwa-789")
    out_dir = tmp_path / "out"
    code = build_data.main(
        ["--zip", str(zip_path), "--headers", str(headers), "--out-dir", str(out_dir),
         "--previous-snapshot", str(old), "--workers", "1"]
    )
    assert code == 0
    log = json.loads((out_dir / "changelog.json").read_text(encoding="utf-8"))
    assert log["mode"] == "recent_modifications" and log["counts"]["removedSites"] == 0
    assert changelog.read_snapshot(out_dir / "snapshot_index.json.gz")["version"] == 2


def test_summary_cells_and_tower_properties():
    mobile = {"carrier": "bell", "service": "mobile", "tech": "LTE", "bandMhz": 700}
    whi = {"carrier": "bell", "service": "fwa", "fwaNetwork": "Bell Wireless Home Internet",
           "tech": "LTE", "bandMhz": 3500}
    xplore = {"carrier": "other", "service": "fwa", "fwaNetwork": "Xplore", "tech": "5GNR",
              "bandMhz": 3500}
    wisp = {"carrier": "other", "service": "fwa", "fwaNetwork": "Fixed wireless", "tech": "LTE",
            "bandMhz": 3800}
    assert normalize.summary_cells([mobile, whi, xplore]) == [mobile]
    assert normalize.summary_cells([whi, xplore]) == [whi, xplore]
    assert normalize.summary_cells([]) == []
    assert normalize.dominant_fwa_network([mobile]) is None
    assert normalize.dominant_fwa_network([mobile, whi]) == "Bell Wireless Home Internet"
    # Most cells wins; a named network beats an unnamed one on a tie.
    assert normalize.dominant_fwa_network([whi, xplore, xplore]) == "Xplore"
    assert normalize.dominant_fwa_network([wisp, xplore]) == "Xplore"
    assert normalize.dominant_fwa_network([wisp, wisp, xplore]) == "Fixed wireless"

    # Fixed wireless 5G on a mobile tower is not mobile 5G.
    assert build_tiles.site_flags({"cells": [mobile, xplore]}) == (False, False)
    assert build_tiles.site_flags({"cells": [xplore, wisp]}) == (True, True)

    site = synthetic_site(1, 45.22417, -61.1844, outdoor=True)
    plain = build_tiles.tower_properties(site, five_g=False, mid_five_g=False)
    assert plain["primary"] == "bell" and plain["carriers"] == ",bell,"
    assert plain["hasFwa"] is False and plain["fwaOnly"] is False and "fwaNetwork" not in plain
    assert list(plain)[-2:] == ["hasFwa", "fwaOnly"]

    mixed = {**site, "hasFwa": True, "fwaNetwork": "Xplore"}
    props = build_tiles.tower_properties(mixed, five_g=False, mid_five_g=False)
    assert props["primary"] == "bell" and props["carriers"] == ",bell,"
    assert props["hasFwa"] is True and props["fwaOnly"] is False and props["fwaNetwork"] == "Xplore"

    seaside = {**site, "carriers": ["rogers"], "primaryCarrier": "rogers", "hasMobile": False,
               "hasFwa": True, "fwaOnly": True, "fwaNetwork": "Seaside Wireless",
               "bands": [3500, 3800], "status": "new"}
    props = build_tiles.tower_properties(seaside, five_g=False, mid_five_g=False)
    assert props["primary"] == "fwa" and props["carriers"] == ",fwa,"
    assert props["fwaOnly"] is True and props["fwaNetwork"] == "Seaside Wireless"
    assert props["bands"] == ",3500,3800,"
    assert set(props) <= {field for layer in build_tiles.vector_layers() if layer["id"] == "towers"
                          for field in layer["fields"]}

    # When low-zoom tiles are thinned, any mobile site outranks any fixed-wireless-only one.
    pico = synthetic_site(2, 45.3, -61.2, outdoor=False)
    assert build_tiles._priority(pico, False, False) > build_tiles._priority(seaside, True, True)


# --------------------------------------------------------------------------- #
# Source freshness check
# --------------------------------------------------------------------------- #


def test_header_parsing():
    assert source.normalize_etag('"4718075-6618b7f0a6500"') == "4718075-6618b7f0a6500"
    assert source.normalize_etag('W/"abc"') == "abc"
    assert source.normalize_etag(None) == ""
    assert source.http_date_to_iso("Tue, 01 Dec 2026 05:07:00 GMT") == "2026-12-01T05:07:00Z"
    assert source.http_date_to_iso("not a date") == ""
    info = source.source_info_from_headers({"ETAG": '"x-1"', "last-modified": "Tue, 01 Dec 2026 05:07:00 GMT"})
    assert info == source.SourceInfo("x-1", "2026-12-01T05:07:00Z")


def test_source_identity_comparison():
    a = source.SourceInfo("x-1", "2026-12-01T05:07:00Z")
    assert a.same_as(source.SourceInfo("x-1", "2026-12-02T00:00:00Z"))  # ETag is authoritative
    assert not a.same_as(source.SourceInfo("x-2", "2026-12-01T05:07:00Z"))
    assert a.same_as(source.SourceInfo("", "2026-12-01T05:07:00Z"))  # falls back to the date
    assert not a.same_as(source.SourceInfo("", ""))
    assert not source.SourceInfo("", "").same_as(source.SourceInfo("", ""))


def test_extract_csv_requires_a_single_csv(tmp_path):
    archive_path = tmp_path / "two.zip"
    with zipfile.ZipFile(archive_path, "w") as archive:
        archive.writestr("a.csv", "x")
        archive.writestr("../b.csv", "y")
    with pytest.raises(ValueError, match="exactly one CSV"):
        source.extract_csv(archive_path, tmp_path / "out")

    evil = tmp_path / "evil.zip"
    with zipfile.ZipFile(evil, "w") as archive:
        archive.writestr("../../escape.csv", "payload")
    extracted = source.extract_csv(evil, tmp_path / "safe")
    assert extracted == tmp_path / "safe" / "site_data.csv"  # archive path is never used
    assert extracted.read_text() == "payload" and not (tmp_path / "escape.csv").exists()


def test_check_only(first_run, tmp_path, monkeypatch, capsys):
    zip_path, headers = write_zip(tmp_path, base_rows()[:1], etag="abc-123")
    github_output = tmp_path / "github_output.txt"
    monkeypatch.setenv("GITHUB_OUTPUT", str(github_output))
    args = ["--check-only", "--zip", str(zip_path), "--headers", str(headers)]

    # Same ETag as the published meta.json -> unchanged.
    assert build_data.main(args + ["--published-meta", str(first_run / "meta.json")]) == 0
    assert json.loads(capsys.readouterr().out)["changed"] is False

    # Nothing published yet -> changed.
    assert build_data.main(args + ["--published-meta", str(tmp_path / "missing.json")]) == 0
    verdict = json.loads(capsys.readouterr().out)
    assert verdict["changed"] is True and verdict["published"] is None

    # Different upstream ETag -> changed; --force always reports changed.
    _, new_headers = write_zip(tmp_path, base_rows()[:1], etag="new-999")
    changed_args = ["--check-only", "--zip", str(zip_path), "--headers", str(new_headers),
                    "--published-meta", str(first_run / "meta.json")]
    assert build_data.main(changed_args) == 0
    assert json.loads(capsys.readouterr().out)["changed"] is True
    assert build_data.main(args + ["--published-meta", str(first_run / "meta.json"), "--force"]) == 0
    assert json.loads(capsys.readouterr().out)["changed"] is True

    assert github_output.read_text().splitlines() == [
        "changed=false", "changed=true", "changed=true", "changed=true",
    ]
    # --check-only never builds anything.
    assert not (tmp_path / "public").exists()


def test_build_leaves_no_scratch_behind(first_run, second_run):
    leftovers = list(pipeline.CACHE_DIR.glob("run-*")) if pipeline.CACHE_DIR.exists() else []
    assert leftovers == []
    expected = ["changelog.json", "meta.json", "shards", "snapshot_index.json.gz", "towers.pmtiles"]
    assert sorted(p.name for p in first_run.iterdir()) == expected  # bootstrap: no baseline
    assert sorted(p.name for p in second_run.iterdir()) == sorted(expected + [pipeline.BASELINE_NAME])


def test_check_only_needs_only_the_standard_library():
    """The daily freshness check must not import the heavy build dependencies."""
    import subprocess
    import sys

    script = str(REPO_ROOT / "etl" / "build_data.py")
    code = (
        "import runpy, sys\n"
        f"sys.argv = [{script!r}, '--help']\n"
        "try:\n"
        f"    runpy.run_path({script!r}, run_name='__main__')\n"
        "except SystemExit:\n"
        "    pass\n"
        "heavy = {'duckdb', 'numpy', 'pmtiles', 'mapbox_vector_tile', 'shapely'} & set(sys.modules)\n"
        "assert not heavy, heavy\n"
    )
    result = subprocess.run(
        [sys.executable, "-c", code], capture_output=True, text=True, check=False
    )
    assert result.returncode == 0, result.stderr


def test_rebuilding_the_published_dataset_keeps_its_changelog(first_run, second_run, tmp_path):
    """A forced redeploy of the same extract must not diff the dataset against itself."""
    zip_path, headers = write_zip(tmp_path, second_month_rows(), etag="def-456")
    out_dir = tmp_path / "out"
    code = build_data.main(
        ["--zip", str(zip_path), "--headers", str(headers), "--out-dir", str(out_dir),
         "--previous-snapshot", str(second_run / "snapshot_index.json.gz"),
         "--baseline-snapshot", str(second_run / pipeline.BASELINE_NAME), "--workers", "1"]
    )
    assert code == 0
    rebuilt = json.loads((out_dir / "changelog.json").read_text(encoding="utf-8"))
    original = json.loads((second_run / "changelog.json").read_text(encoding="utf-8"))
    assert rebuilt == original and rebuilt["counts"]["newSites"] == 1
    assert changelog.read_snapshot(out_dir / pipeline.BASELINE_NAME)["dataDate"] == "2026-11-30"

    # The same rebuild without a baseline falls back to the bootstrap changelog.
    out_dir2 = tmp_path / "out2"
    code = build_data.main(
        ["--zip", str(zip_path), "--headers", str(headers), "--out-dir", str(out_dir2),
         "--previous-snapshot", str(second_run / "snapshot_index.json.gz"), "--workers", "1"]
    )
    assert code == 0
    fallback = json.loads((out_dir2 / "changelog.json").read_text(encoding="utf-8"))
    assert fallback["mode"] == "recent_modifications"
    assert not (out_dir2 / pipeline.BASELINE_NAME).exists()


def test_choose_diff_base():
    published = {"sourceEtag": "e2", "dataDate": "2026-11-30"}
    baseline = {"sourceEtag": "e1", "dataDate": "2026-10-31"}
    pick = changelog.choose_diff_base
    assert pick(None, baseline, source_etag="e3", data_date="2026-12-31") is None
    assert pick(published, baseline, source_etag="e3", data_date="2026-12-31") is published
    assert pick(published, baseline, source_etag="e2", data_date="2026-11-30") is baseline
    assert pick(published, None, source_etag="e2", data_date="2026-11-30") is None
    # A re-published extract with the same data date but a new ETag is a new dataset.
    assert pick(published, baseline, source_etag="e9", data_date="2026-11-30") is published
    # Without ETags the data date decides.
    assert pick({"dataDate": "2026-11-30"}, baseline, source_etag="", data_date="2026-11-30") is baseline
    assert pick(published, baseline, source_etag="", data_date="2026-12-31") is published
