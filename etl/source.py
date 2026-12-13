"""Access to ISED's Site Data Extract: HTTP freshness checks, download, and safe extraction."""

from __future__ import annotations

import email.utils
import json
import shutil
import urllib.error
import urllib.request
import zipfile
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

SOURCE_URL = "https://www.ic.gc.ca/engineering/SMS_TAFL_Files/Site_Data_Extract_FX.zip"
USER_AGENT = "canadian-cell-map-etl"
_TIMEOUT_S = 60


@dataclass(frozen=True)
class SourceInfo:
    """Identity of one published version of the extract."""

    etag: str  # without quotes or weak-validator prefix; "" when unknown
    last_modified: str  # ISO 8601 UTC ("2026-12-01T05:07:00Z"); "" when unknown

    def same_as(self, other: SourceInfo) -> bool:
        """True when both describe the same upstream file.

        ETag is authoritative when both sides have one; Last-Modified is the fallback.
        Two unknowns are never "the same" so a missing record always triggers a rebuild.
        """
        if self.etag and other.etag:
            return self.etag == other.etag
        if self.last_modified and other.last_modified:
            return self.last_modified == other.last_modified
        return False


def normalize_etag(value: str | None) -> str:
    """Strip the weak prefix and surrounding quotes from an ETag header value."""
    if not value:
        return ""
    value = value.strip()
    value = value.removeprefix("W/")
    return value.strip('"')


def http_date_to_iso(value: str | None) -> str:
    """Convert an HTTP date ("Tue, 01 Dec 2026 05:07:00 GMT") to ISO 8601 UTC."""
    if not value:
        return ""
    try:
        parsed = email.utils.parsedate_to_datetime(value.strip())
    except (TypeError, ValueError):
        return ""
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    return parsed.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def source_info_from_headers(headers: dict[str, str]) -> SourceInfo:
    lowered = {k.lower(): v for k, v in headers.items()}
    return SourceInfo(
        etag=normalize_etag(lowered.get("etag")),
        last_modified=http_date_to_iso(lowered.get("last-modified")),
    )


def parse_headers_file(path: Path) -> SourceInfo:
    """Read a saved ``curl -D``/``curl -I`` response-header dump."""
    headers: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        if ":" in line and not line.upper().startswith("HTTP/"):
            key, _, value = line.partition(":")
            headers[key.strip()] = value.strip()
    return source_info_from_headers(headers)


def head_source(url: str = SOURCE_URL) -> SourceInfo:
    """HEAD the ISED extract and return its current ETag / Last-Modified."""
    request = urllib.request.Request(url, method="HEAD", headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(request, timeout=_TIMEOUT_S) as response:
        return source_info_from_headers(dict(response.headers.items()))


def download_source(dest_zip: Path, headers_out: Path, url: str = SOURCE_URL) -> SourceInfo:
    """Download the extract to ``dest_zip`` and save its response headers next to it."""
    dest_zip.parent.mkdir(parents=True, exist_ok=True)
    request = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    tmp = dest_zip.with_name(dest_zip.name + ".part")
    with urllib.request.urlopen(request, timeout=_TIMEOUT_S) as response, open(tmp, "wb") as out:
        headers = dict(response.headers.items())
        shutil.copyfileobj(response, out, length=1 << 20)
    tmp.replace(dest_zip)
    headers_out.write_text(
        "".join(f"{key}: {value}\n" for key, value in headers.items()), encoding="utf-8"
    )
    return source_info_from_headers(headers)


def load_published_source(location: str) -> SourceInfo | None:
    """Read ``sourceEtag``/``sourceLastModified`` from a published meta.json (URL or path).

    Returns None when nothing is published yet (404 / missing file), which callers
    treat as "changed".
    """
    try:
        if location.startswith(("http://", "https://")):
            request = urllib.request.Request(location, headers={"User-Agent": USER_AGENT})
            with urllib.request.urlopen(request, timeout=_TIMEOUT_S) as response:
                meta = json.loads(response.read().decode("utf-8"))
        else:
            meta = json.loads(Path(location).read_text(encoding="utf-8"))
    except (urllib.error.URLError, FileNotFoundError, json.JSONDecodeError, TimeoutError):
        return None
    if not isinstance(meta, dict):
        return None
    return SourceInfo(
        etag=normalize_etag(str(meta.get("sourceEtag") or "")),
        last_modified=str(meta.get("sourceLastModified") or ""),
    )


def extract_csv(zip_path: Path, work_dir: Path) -> Path:
    """Extract the single CSV member to ``work_dir/site_data.csv``.

    The member is streamed to a fixed file name, so archive paths are never used
    to build a filesystem path.
    """
    work_dir.mkdir(parents=True, exist_ok=True)
    out_path = work_dir / "site_data.csv"
    with zipfile.ZipFile(zip_path) as archive:
        members = [m for m in archive.infolist() if m.filename.lower().endswith(".csv")]
        if len(members) != 1:
            raise ValueError(f"expected exactly one CSV in {zip_path}, found {len(members)}")
        with archive.open(members[0]) as src, open(out_path, "wb") as dst:
            shutil.copyfileobj(src, dst, length=1 << 20)
    return out_path


def utc_now_iso() -> str:
    return datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
