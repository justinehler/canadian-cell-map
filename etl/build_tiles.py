"""Build ``towers.pmtiles``: a PMTiles v3 archive of gzip-compressed vector tiles.

Layers
------
``towers``  (z3..z12, Point)   one feature per physical site.
``sectors`` (z11..z12, Polygon) one radiation-lobe polygon per
            (site, service, carrier, band group, sector azimuth), or a small
            circle for omnidirectional antennas.

Fixed wireless is kept apart from mobile service in both layers. A site with no
mobile cells is written with ``carriers = ",fwa,"`` and ``primary = "fwa"`` so
that no carrier filter can match it, and a sector built from fixed wireless
cells carries ``fwa = true``. The map hides both unless asked to show them.

MapLibre overzooms z12 for anything closer. Tiles are encoded in parallel with
``mapbox_vector_tile`` and written in ascending tile-id (Hilbert) order, which
is what makes the archive "clustered" in PMTiles terms.
"""

from __future__ import annotations

import gzip
import math
import multiprocessing
import os
from collections.abc import Mapping, Sequence
from pathlib import Path

import mapbox_vector_tile
import numpy as np
from pmtiles.reader import MmapSource, Reader
from pmtiles.tile import Compression, TileType, zxy_to_tileid
from pmtiles.writer import Writer
from shapely.geometry import Point, Polygon

from etl.normalize import BAND_GROUPS, FIVE_G_TECHS, has_5g, has_mid_band_5g, summary_cells
from etl.service import SERVICE_FWA

MIN_ZOOM = 3
MAX_ZOOM = 12
SECTOR_MIN_ZOOM = 11
EXTENT = 4096
#: Points this close to a tile edge are also written to the neighbouring tile so
#: circles and labels are not cut at the seam (64/4096 = 8 px on a 512 px tile).
POINT_BUFFER = 64
POLYGON_BUFFER = 8

#: Low-zoom tiles are thinned only when their compressed size exceeds this.
TILE_SIZE_LIMIT = 400_000
THIN_MAX_ZOOM = 7
_THIN_GRIDS = (2048, 1448, 1024, 724, 512, 362, 256, 181, 128, 90, 64)

#: Display radius of a sector lobe by band group (a map symbol, not coverage).
SECTOR_RADIUS_M = {"low": 900.0, "mid": 600.0, "high": 400.0}
OMNI_RADIUS_FACTOR = 0.3
LOBE_POINTS = 11  # + apex = 12 vertices
OMNI_POINTS = 12
_BAND_GROUP_ORDER = {"low": 0, "mid": 1, "high": 2}

#: Value of ``primary`` and the only member of ``carriers`` on a fixed-wireless-only site.
FWA_TILE_CARRIER = "fwa"

_M_PER_DEG_LAT = 111_320.0
_MVT_OPTIONS = {"y_coord_down": True, "extents": EXTENT}

ATTRIBUTION = (
    "Contains information licensed under the Open Government Licence – Canada "
    "(ISED Spectrum Management System)"
)


# --------------------------------------------------------------------------- #
# Feature preparation
# --------------------------------------------------------------------------- #


def _wrap(values: Sequence) -> str:
    """Comma-wrapped list (``",bell,rogers,"``) so styles can test ``",bell,"`` membership."""
    return "," + ",".join(str(v) for v in values) + "," if values else ","


def tower_properties(site: Mapping, *, five_g: bool, mid_five_g: bool) -> dict:
    """Properties of a ``towers`` feature.

    On a fixed-wireless-only site ``primary`` and ``carriers`` name the
    pseudo-carrier ``fwa`` instead of the owner, so selecting Rogers never
    lights up a Seaside Wireless site. The owner stays in the site's cells.
    """
    fwa_only = bool(site["fwaOnly"])
    properties = {
        "id": site["id"],
        "shard": site["shard"],
        "lat": site["lat"],
        "lng": site["lng"],
        "prov": site["province"],
        "primary": FWA_TILE_CARRIER if fwa_only else site["primaryCarrier"],
        "carriers": _wrap([FWA_TILE_CARRIER] if fwa_only else site["carriers"]),
        "techs": _wrap(site["techs"]),
        "bands": _wrap(site["bands"]),
        "has5g": five_g,
        "hasMid5g": mid_five_g,
        "outdoor": site["siteType"] == "O",
        "struct": site["structType"],
        "maxHeight": site["maxHeightM"],
        "maxBw": site["maxBwMhz"],
        "cells": site["cellCount"],
        "sectors": site["sectorCount"],
        "status": site["status"],
        "hasFwa": bool(site["hasFwa"]),
        "fwaOnly": fwa_only,
    }
    if site.get("fwaNetwork"):
        properties["fwaNetwork"] = site["fwaNetwork"]
    return properties


def site_flags(site: Mapping) -> tuple[bool, bool]:
    """``(has5g, hasMid5g)`` for a site that still carries its cells.

    Judged on the cells the site summary describes, so fixed wireless 5G on a
    mobile tower (an Xplore panel on a Bell site) does not count as mobile 5G.
    """
    cells = summary_cells(site["cells"])
    return has_5g(cells), has_mid_band_5g(cells)


def aggregate_sectors(site: Mapping) -> list[dict]:
    """Collapse a site's cells into sector features.

    Cells are grouped by (service, carrier, band group) and, within a group, by
    azimuth to the nearest 10 degrees (or "omni"). Each group keeps the azimuth,
    beamwidth and EIRP of its strongest cell. Mobile and fixed wireless cells
    never share a sector, so ``fwa`` is exact. ``status`` repeats the site's
    change status (set once the changelog is known) for the recent-changes filter.
    """
    best: dict[tuple, dict] = {}
    five_g: dict[tuple, bool] = {}
    for cell in site["cells"]:
        group = BAND_GROUPS[cell["bandMhz"]]
        bucket = "omni" if cell["omni"] else round(cell["azimuthDeg"] / 10.0) % 36
        key = (cell["service"] == SERVICE_FWA, cell["carrier"], group, bucket)
        five_g[key] = five_g.get(key, False) or cell["tech"] in FIVE_G_TECHS
        if key not in best or cell["eirpDbm"] > best[key]["eirpDbm"]:
            best[key] = cell

    features = []
    for key in sorted(
        best, key=lambda k: (k[0], k[1], _BAND_GROUP_ORDER[k[2]], str(k[3]).zfill(4))
    ):
        fwa, carrier, group, _ = key
        cell = best[key]
        features.append(
            {
                "siteId": site["id"],
                "carrier": carrier,
                "bandGroup": group,
                "fwa": fwa,
                "status": site.get("status", ""),
                "has5g": five_g[key],
                "azm": 0 if cell["omni"] else round(cell["azimuthDeg"]) % 360,
                "bwH": 360 if cell["omni"] else cell["horizBwDeg"],
                "eirpDbm": cell["eirpDbm"],
                "omni": bool(cell["omni"]),
            }
        )
    return features


def _offset(lat: float, lng: float, bearing_deg: float, distance_m: float) -> tuple[float, float]:
    theta = math.radians(bearing_deg)
    dlat = distance_m * math.cos(theta) / _M_PER_DEG_LAT
    dlng = distance_m * math.sin(theta) / (_M_PER_DEG_LAT * math.cos(math.radians(lat)))
    return lng + dlng, lat + dlat


def lobe_ring(
    lat: float, lng: float, azimuth_deg: float, horiz_bw_deg: float, radius_m: float
) -> list[tuple[float, float]]:
    """Closed (lng, lat) ring of a cosine radiation lobe: apex at the site + 11 points.

    ``r(phi) = R * cos(pi/2 * phi / W)`` for off-boresight angle ``phi`` in
    ``[-W, W]`` with ``W`` equal to the half-power beamwidth, so the lobe is at
    0.707 R (-3 dB in field strength) exactly at +/- beamwidth/2 and closes to a
    null at +/- beamwidth. ``W`` is clamped to 20..170 degrees to stay drawable.
    """
    half_extent = min(170.0, max(20.0, float(horiz_bw_deg)))
    apex = (lng, lat)
    ring = [apex]
    for i in range(1, LOBE_POINTS + 1):
        phi = -half_extent + 2.0 * half_extent * i / (LOBE_POINTS + 1)
        r = radius_m * math.cos(math.pi / 2.0 * phi / half_extent)
        ring.append(_offset(lat, lng, azimuth_deg + phi, r))
    ring.append(apex)
    return ring


def omni_ring(lat: float, lng: float, radius_m: float) -> list[tuple[float, float]]:
    """Closed (lng, lat) ring of a small circle marking an omnidirectional antenna."""
    ring = [_offset(lat, lng, 360.0 * i / OMNI_POINTS, radius_m) for i in range(OMNI_POINTS)]
    ring.append(ring[0])
    return ring


def sector_ring(lat: float, lng: float, sector: Mapping) -> list[tuple[float, float]]:
    radius = SECTOR_RADIUS_M[sector["bandGroup"]]
    if sector["omni"]:
        return omni_ring(lat, lng, radius * OMNI_RADIUS_FACTOR)
    return lobe_ring(lat, lng, sector["azm"], sector["bwH"], radius)


def _world_x(lng: np.ndarray) -> np.ndarray:
    return (lng + 180.0) / 360.0


def _world_y(lat: np.ndarray) -> np.ndarray:
    rad = np.radians(lat)
    return (1.0 - np.log(np.tan(rad) + 1.0 / np.cos(rad)) / math.pi) / 2.0


def _priority(site: Mapping, five_g: bool, mid_five_g: bool) -> float:
    """Which sites survive low-zoom thinning: outdoor macro sites and fresh changes first.

    Fixed-wireless-only sites rank below every mobile site: they are hidden by
    default, and one that won its grid cell would leave a hole in the map.
    """
    return (
        (-5000.0 if site["fwaOnly"] else 0.0)
        + (1000.0 if site["siteType"] == "O" else 0.0)
        + (600.0 if site["status"] else 0.0)
        + (120.0 if mid_five_g else 0.0)
        + (60.0 if five_g else 0.0)
        + min(float(site["maxHeightM"]), 150.0)
        + 0.5 * min(int(site["cellCount"]), 200)
    )


# --------------------------------------------------------------------------- #
# Tile encoding (runs in worker processes)
# --------------------------------------------------------------------------- #

_STATE: dict = {}


def _init_worker(state: dict) -> None:
    _STATE.clear()
    _STATE.update(state)


def _gzip(data: bytes) -> bytes:
    return gzip.compress(data, compresslevel=6, mtime=0)


def _tower_layer(z: int, x: int, y: int, site_idx: np.ndarray) -> dict:
    scale = float(1 << z)
    px = np.rint((_STATE["site_wx"][site_idx] * scale - x) * EXTENT).astype(np.int64)
    py = np.rint((_STATE["site_wy"][site_idx] * scale - y) * EXTENT).astype(np.int64)
    props = _STATE["tower_props"]
    return {
        "name": "towers",
        "features": [
            {"geometry": Point(int(px[k]), int(py[k])), "properties": props[int(i)]}
            for k, i in enumerate(site_idx)
        ],
    }


def _sector_layer(z: int, x: int, y: int, sector_idx: np.ndarray) -> dict | None:
    scale = float(1 << z)
    rings_x, rings_y = _STATE["ring_wx"], _STATE["ring_wy"]
    lengths = _STATE["ring_len"]
    props = _STATE["sector_props"]
    features = []
    for i in sector_idx:
        i = int(i)
        n = int(lengths[i])
        xs = np.rint((rings_x[i, :n] * scale - x) * EXTENT).astype(np.int64)
        ys = np.rint((rings_y[i, :n] * scale - y) * EXTENT).astype(np.int64)
        ring: list[tuple[int, int]] = []
        for point in zip(xs.tolist(), ys.tolist()):
            if not ring or point != ring[-1]:
                ring.append(point)
        if len(ring) < 4 or ring[0] != ring[-1]:
            continue  # collapsed to a point or a line at this zoom
        polygon = Polygon(ring)
        if polygon.area <= 0:
            continue
        features.append({"geometry": polygon, "properties": props[i]})
    if not features:
        return None
    return {"name": "sectors", "features": features}


def _thin(z: int, x: int, y: int, site_idx: np.ndarray, grid: int) -> np.ndarray:
    """Keep the highest-priority site in each cell of a ``grid`` x ``grid`` raster."""
    scale = float(1 << z)
    gx = np.floor((_STATE["site_wx"][site_idx] * scale - x) * grid).astype(np.int64)
    gy = np.floor((_STATE["site_wy"][site_idx] * scale - y) * grid).astype(np.int64)
    cell = gx * 100_003 + gy
    order = np.lexsort((site_idx, -_STATE["site_priority"][site_idx], cell))
    first = np.ones(order.size, dtype=bool)
    first[1:] = cell[order][1:] != cell[order][:-1]
    return np.sort(site_idx[order[first]])


def _encode_tile(task: tuple) -> tuple[int, bytes, int, int, int]:
    z, x, y, site_idx, sector_idx = task
    layers = []
    kept = int(site_idx.size)
    if site_idx.size:
        layers.append(_tower_layer(z, x, y, site_idx))
    if sector_idx is not None and sector_idx.size:
        layer = _sector_layer(z, x, y, sector_idx)
        if layer is not None:
            layers.append(layer)
    data = _gzip(mapbox_vector_tile.encode(layers, default_options=_MVT_OPTIONS))

    if z <= THIN_MAX_ZOOM and len(data) > _STATE["size_limit"] and site_idx.size > 1:
        for grid in _THIN_GRIDS:
            thinned = _thin(z, x, y, site_idx, grid)
            # Skip grids that cannot bring the tile under the limit.
            if thinned.size > site_idx.size * _STATE["size_limit"] / len(data) * 1.05:
                continue
            candidate = _gzip(
                mapbox_vector_tile.encode(
                    [_tower_layer(z, x, y, thinned)], default_options=_MVT_OPTIONS
                )
            )
            data, kept = candidate, int(thinned.size)
            if len(candidate) <= _STATE["size_limit"]:
                break
    return zxy_to_tileid(z, x, y), data, z, int(site_idx.size), kept


# --------------------------------------------------------------------------- #
# Tile planning and archive writing
# --------------------------------------------------------------------------- #


def _group(tile_x: np.ndarray, tile_y: np.ndarray, index: np.ndarray, z: int) -> dict:
    """``{(x, y): sorted unique feature indexes}`` for tiles inside the zoom's range."""
    n = 1 << z
    ok = (tile_x >= 0) & (tile_x < n) & (tile_y >= 0) & (tile_y < n)
    tile_x, tile_y, index = tile_x[ok], tile_y[ok], index[ok]
    key = tile_x.astype(np.int64) * n + tile_y
    order = np.lexsort((index, key))
    key, index = key[order], index[order]
    starts = np.flatnonzero(np.r_[True, key[1:] != key[:-1]])
    ends = np.r_[starts[1:], key.size]
    return {
        (int(key[s]) // n, int(key[s]) % n): np.unique(index[s:e]) for s, e in zip(starts, ends)
    }


def _plan_points(wx: np.ndarray, wy: np.ndarray, z: int) -> dict:
    scale = float(1 << z)
    fx, fy = wx * scale, wy * scale
    tx, ty = np.floor(fx).astype(np.int64), np.floor(fy).astype(np.int64)
    px, py = (fx - tx) * EXTENT, (fy - ty) * EXTENT
    index = np.arange(wx.size, dtype=np.int64)
    xs, ys, idx = [], [], []
    for dx in (-1, 0, 1):
        in_x = (
            np.ones(wx.size, dtype=bool)
            if dx == 0
            else (px < POINT_BUFFER if dx < 0 else px > EXTENT - POINT_BUFFER)
        )
        for dy in (-1, 0, 1):
            in_y = (
                np.ones(wx.size, dtype=bool)
                if dy == 0
                else (py < POINT_BUFFER if dy < 0 else py > EXTENT - POINT_BUFFER)
            )
            mask = in_x & in_y
            xs.append(tx[mask] + dx)
            ys.append(ty[mask] + dy)
            idx.append(index[mask])
    return _group(np.concatenate(xs), np.concatenate(ys), np.concatenate(idx), z)


def _plan_polygons(ring_wx: np.ndarray, ring_wy: np.ndarray, ring_len: np.ndarray, z: int) -> dict:
    if ring_len.size == 0:
        return {}
    scale = float(1 << z)
    valid = np.arange(ring_wx.shape[1])[None, :] < ring_len[:, None]
    pad = POLYGON_BUFFER / EXTENT
    min_x = np.floor(np.where(valid, ring_wx, np.inf).min(axis=1) * scale - pad).astype(np.int64)
    max_x = np.floor(np.where(valid, ring_wx, -np.inf).max(axis=1) * scale + pad).astype(np.int64)
    min_y = np.floor(np.where(valid, ring_wy, np.inf).min(axis=1) * scale - pad).astype(np.int64)
    max_y = np.floor(np.where(valid, ring_wy, -np.inf).max(axis=1) * scale + pad).astype(np.int64)
    index = np.arange(ring_len.size, dtype=np.int64)
    xs, ys, idx = [], [], []
    span_x = int((max_x - min_x).max())
    span_y = int((max_y - min_y).max())
    for dx in range(span_x + 1):
        for dy in range(span_y + 1):
            mask = (min_x + dx <= max_x) & (min_y + dy <= max_y)
            xs.append(min_x[mask] + dx)
            ys.append(min_y[mask] + dy)
            idx.append(index[mask])
    return _group(np.concatenate(xs), np.concatenate(ys), np.concatenate(idx), z)


def vector_layers() -> list[dict]:
    """TileJSON ``vector_layers`` describing both layers."""
    return [
        {
            "id": "towers",
            "minzoom": MIN_ZOOM,
            "maxzoom": MAX_ZOOM,
            "fields": {
                "id": "String", "shard": "String", "lat": "Number", "lng": "Number",
                "prov": "String", "primary": "String", "carriers": "String", "techs": "String",
                "bands": "String", "has5g": "Boolean", "hasMid5g": "Boolean",
                "outdoor": "Boolean", "struct": "String", "maxHeight": "Number",
                "maxBw": "Number", "cells": "Number", "sectors": "Number", "status": "String",
                "hasFwa": "Boolean", "fwaOnly": "Boolean", "fwaNetwork": "String",
            },
        },
        {
            "id": "sectors",
            "minzoom": SECTOR_MIN_ZOOM,
            "maxzoom": MAX_ZOOM,
            "fields": {
                "siteId": "String", "carrier": "String", "bandGroup": "String",
                "fwa": "Boolean", "status": "String", "has5g": "Boolean", "azm": "Number",
                "bwH": "Number", "eirpDbm": "Number", "omni": "Boolean",
            },
        },
    ]


def build_pmtiles(
    sites: Sequence[Mapping],
    sectors: Sequence[Sequence[Mapping]],
    flags: Sequence[tuple[bool, bool]],
    out_path: Path,
    *,
    data_date: str = "",
    workers: int | None = None,
    size_limit: int = TILE_SIZE_LIMIT,
) -> dict:
    """Write the archive.

    ``sites`` are ``SiteRecord`` dicts (cells not needed), ``sectors[i]`` the
    output of :func:`aggregate_sectors` for ``sites[i]`` and ``flags[i]`` its
    ``(has5g, hasMid5g)``. Returns size and tile statistics.
    """
    if not sites:
        raise ValueError("cannot build tiles without sites")
    lat = np.array([s["lat"] for s in sites], dtype=np.float64)
    lng = np.array([s["lng"] for s in sites], dtype=np.float64)
    site_wx, site_wy = _world_x(lng), _world_y(lat)

    tower_props = [
        tower_properties(site, five_g=f[0], mid_five_g=f[1]) for site, f in zip(sites, flags)
    ]
    priority = np.array(
        [_priority(site, f[0], f[1]) for site, f in zip(sites, flags)], dtype=np.float64
    )

    # Sector rings in world coordinates, low bands first so high bands draw on top.
    flat = [
        (site_i, sector)
        for site_i, site_sectors in enumerate(sectors)
        for sector in site_sectors
    ]
    flat.sort(key=lambda item: _BAND_GROUP_ORDER[item[1]["bandGroup"]])
    max_len = max(LOBE_POINTS + 2, OMNI_POINTS + 1)
    ring_wx = np.zeros((len(flat), max_len), dtype=np.float64)
    ring_wy = np.zeros((len(flat), max_len), dtype=np.float64)
    ring_len = np.zeros(len(flat), dtype=np.int64)
    sector_props = []
    for i, (site_i, sector) in enumerate(flat):
        ring = sector_ring(float(lat[site_i]), float(lng[site_i]), sector)
        coords = np.array(ring, dtype=np.float64)
        ring_len[i] = len(ring)
        ring_wx[i, : len(ring)] = _world_x(coords[:, 0])
        ring_wy[i, : len(ring)] = _world_y(coords[:, 1])
        sector_props.append(dict(sector))

    tasks = []
    for z in range(MIN_ZOOM, MAX_ZOOM + 1):
        point_tiles = _plan_points(site_wx, site_wy, z)
        polygon_tiles = (
            _plan_polygons(ring_wx, ring_wy, ring_len, z) if z >= SECTOR_MIN_ZOOM else {}
        )
        for xy in sorted(set(point_tiles) | set(polygon_tiles)):
            tasks.append(
                (z, xy[0], xy[1], point_tiles.get(xy, np.zeros(0, dtype=np.int64)),
                 polygon_tiles.get(xy))
            )
    # Largest tiles first so the pool is not left waiting on one straggler.
    tasks.sort(key=lambda t: -(t[3].size + (0 if t[4] is None else 3 * t[4].size)))

    state = {
        "site_wx": site_wx, "site_wy": site_wy, "site_priority": priority,
        "tower_props": tower_props, "ring_wx": ring_wx, "ring_wy": ring_wy,
        "ring_len": ring_len, "sector_props": sector_props, "size_limit": size_limit,
    }
    worker_count = max(1, workers or os.cpu_count() or 1)
    if worker_count == 1 or len(tasks) < 64:
        _init_worker(state)
        results = [_encode_tile(task) for task in tasks]
    else:
        methods = multiprocessing.get_all_start_methods()
        context = multiprocessing.get_context("fork" if "fork" in methods else None)
        with context.Pool(worker_count, initializer=_init_worker, initargs=(state,)) as pool:
            results = list(pool.imap_unordered(_encode_tile, tasks, chunksize=8))

    results.sort(key=lambda r: r[0])
    out_path.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = out_path.with_name(out_path.name + ".tmp")
    west, east = float(lng.min()), float(lng.max())
    south, north = float(lat.min()), float(lat.max())
    header = {
        "version": 3,
        "tile_type": TileType.MVT,
        "tile_compression": Compression.GZIP,
        "min_zoom": MIN_ZOOM,
        "max_zoom": MAX_ZOOM,
        "min_lon_e7": math.floor(west * 1e7),
        "min_lat_e7": math.floor(south * 1e7),
        "max_lon_e7": math.ceil(east * 1e7),
        "max_lat_e7": math.ceil(north * 1e7),
        "center_zoom": MIN_ZOOM,
        "center_lon_e7": round((west + east) / 2 * 1e7),
        "center_lat_e7": round((south + north) / 2 * 1e7),
    }
    metadata = {
        "name": "Canadian cell towers",
        "description": (
            "Cellular and fixed wireless sites and antenna sectors from ISED's Site Data Extract"
        ),
        "attribution": ATTRIBUTION,
        "type": "overlay",
        "version": data_date,
        "vector_layers": vector_layers(),
    }
    with open(tmp_path, "wb") as handle:
        writer = Writer(handle)
        for tile_id, data, _, _, _ in results:
            writer.write_tile(tile_id, data)
        writer.finalize(header, metadata)
    os.replace(tmp_path, out_path)

    by_zoom: dict[int, dict] = {}
    for _, data, z, total, kept in results:
        row = by_zoom.setdefault(z, {"tiles": 0, "bytes": 0, "maxTileBytes": 0, "thinnedTiles": 0})
        row["tiles"] += 1
        row["bytes"] += len(data)
        row["maxTileBytes"] = max(row["maxTileBytes"], len(data))
        row["thinnedTiles"] += int(kept < total)
    return {
        "bytes": out_path.stat().st_size,
        "tiles": len(results),
        "sites": len(sites),
        "sectorFeatures": len(flat),
        "byZoom": {z: by_zoom[z] for z in sorted(by_zoom)},
    }


# --------------------------------------------------------------------------- #
# Verification
# --------------------------------------------------------------------------- #


def lnglat_to_tile(lng: float, lat: float, z: int) -> tuple[int, int]:
    n = 1 << z
    x = math.floor(float(_world_x(np.float64(lng))) * n)
    y = math.floor(float(_world_y(np.float64(lat))) * n)
    return min(max(x, 0), n - 1), min(max(y, 0), n - 1)


def read_tile(reader: Reader, z: int, x: int, y: int) -> dict | None:
    """Fetch and decode one tile (None when the archive has no such tile)."""
    data = reader.get(z, x, y)
    if data is None:
        return None
    return mapbox_vector_tile.decode(gzip.decompress(data), default_options={"y_coord_down": True})


def verify_pmtiles(path: Path, sample: Mapping) -> dict:
    """Open the archive with ``pmtiles.reader`` and check header, order and a sample site.

    ``sample`` is any site of the dataset; its tower must be readable at every
    zoom from ``THIN_MAX_ZOOM + 1`` up, and its z12 tile must carry sectors.
    Raises ``ValueError`` on any inconsistency.
    """
    with open(path, "rb") as handle:
        reader = Reader(MmapSource(handle))
        header = reader.header()
        problems = []
        if header["tile_type"] != TileType.MVT:
            problems.append(f"tile_type is {header['tile_type']}")
        if header["tile_compression"] != Compression.GZIP:
            problems.append(f"tile_compression is {header['tile_compression']}")
        if (header["min_zoom"], header["max_zoom"]) != (MIN_ZOOM, MAX_ZOOM):
            problems.append(f"zoom range is {header['min_zoom']}..{header['max_zoom']}")
        if not header["clustered"]:
            problems.append("tiles are not in Hilbert order (clustered flag unset)")
        layer_ids = [layer["id"] for layer in reader.metadata().get("vector_layers", [])]
        if layer_ids != ["towers", "sectors"]:
            problems.append(f"vector_layers are {layer_ids}")

        for z in range(THIN_MAX_ZOOM + 1, MAX_ZOOM + 1):
            tile = read_tile(reader, z, *lnglat_to_tile(sample["lng"], sample["lat"], z))
            ids = (
                {f["properties"]["id"] for f in tile["towers"]["features"]}
                if tile and "towers" in tile
                else set()
            )
            if sample["id"] not in ids:
                problems.append(f"site {sample['id']} missing from its z{z} tile")
        tile = read_tile(reader, MAX_ZOOM, *lnglat_to_tile(sample["lng"], sample["lat"], MAX_ZOOM))
        if not tile or not tile.get("sectors", {}).get("features"):
            problems.append(f"z{MAX_ZOOM} tile of {sample['id']} has no sectors layer")
        if problems:
            raise ValueError(f"{path}: " + "; ".join(problems))
        return {
            "header": {
                key: (value.name if hasattr(value, "name") else value)
                for key, value in header.items()
            }
        }
