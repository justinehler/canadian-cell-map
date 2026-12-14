"""Map ISED legal licensee names to the normalized ``CarrierId`` of src/types/tower.ts.

ISED files spectrum licences under legal entities, several per commercial network
(e.g. "Bell Mobility Inc.", "Bell Canada", "Bell MTS, a division of Bell Canada").
The rules below are matched against an accent-stripped, lower-cased copy of the
name, in order; the first hit wins. Anything unmatched is ``other``.

Licensee names present in the December 2026 extract (cellular technologies only):

    bell       Bell Mobility Inc. / Bell Canada / Bell MTS, a division of Bell Canada
    rogers     Rogers Communications Canada Inc. / FIDO SOLUTIONS INC.
    telus      TELUS Communications Inc. / TELUS Communications Company /
               Telus – Regulatory Affairs
    videotron  Vidéotron ltée / "Vidéotron Itée" (sic) / Videotron Ltd. dba Freedom Mobile
    sasktel    Saskatchewan Telecommunications / Sasktel (AWS/PCS) / Sasktel Mobility ... /
               Sasktel (BRS) ... / Sasktel (PCS) ...
    eastlink   Bragg Communications Inc.
    tbaytel    TBayTel - Mobility
    cogeco     Cogeco Connexion Inc.
    sogetel    Sogetel Mobilité inc.
    other      Xplore Inc., Xplore Spectrum 1 Network LP, SSI Micro, Ice Wireless, Ecotel, ...

One licensee is shared: "Orion Wireless Partnership (WCS)" holds the 2300 MHz WCS
licences Bell and Rogers use for LTE band 30. Its cells are attributed by the
PLMN in their cell id (``302610`` Bell, ``302720`` Rogers); see ``resolve_carrier``.

The carrier is who owns the station, not what it is used for. Fixed wireless and
private networks keep their owner here and are told apart in ``etl/service.py``.
"""

from __future__ import annotations

import re
import unicodedata

CARRIER_IDS: tuple[str, ...] = (
    "bell",
    "rogers",
    "telus",
    "videotron",
    "sasktel",
    "eastlink",
    "tbaytel",
    "cogeco",
    "sogetel",
    "other",
)

CARRIER_NAMES: dict[str, str] = {
    "bell": "Bell",
    "rogers": "Rogers",
    "telus": "Telus",
    "videotron": "Vidéotron",
    "sasktel": "SaskTel",
    "eastlink": "Eastlink",
    "tbaytel": "Tbaytel",
    "cogeco": "Cogeco",
    "sogetel": "Sogetel",
    "other": "Other",
}

#: Canonical ordering, used to break ties deterministically.
CARRIER_RANK: dict[str, int] = {cid: i for i, cid in enumerate(CARRIER_IDS)}

# Ordered (carrier, pattern) rules. Order matters: "Videotron Ltd. dba Freedom
# Mobile" must hit videotron, and Bell's regional subsidiaries must not be
# shadowed by a looser rule.
_RULES: tuple[tuple[str, re.Pattern[str]], ...] = tuple(
    (carrier, re.compile(pattern))
    for carrier, pattern in (
        # Quebecor: Vidéotron, Freedom Mobile (acquired from Shaw in 2023), Fizz.
        ("videotron", r"videotron|freedom mobile|\bfizz\b|quebecor|wind mobile|globalive"),
        # BCE: Bell Mobility, Bell Canada, Bell MTS, Bell Aliant and the regional
        # operators it owns (NorthernTel, Télébec, Northwestel, KMTS, DMTS).
        (
            "bell",
            (
                r"\bbell\b|\bmts\b|manitoba telecom|northerntel|northern telephone|telebec"
                r"|northwestel|\bkmts\b|kenora municipal|\bdmts\b|dryden municipal"
                r"|virgin (mobile|plus)|lucky mobile|latitude wireless"
            ),
        ),
        # Rogers: Rogers Communications, Fido, chatr, and Shaw's remaining licences.
        ("rogers", r"\brogers\b|\bfido\b|\bchatr\b|\bshaw\b|cityfone"),
        ("telus", r"\btelus\b|\bkoodo\b|public mobile"),
        ("sasktel", r"sasktel|saskatchewan telecommunications"),
        ("eastlink", r"eastlink|\bbragg\b"),
        ("tbaytel", r"tbaytel|thunder bay telephone"),
        ("cogeco", r"\bcogeco\b"),
        ("sogetel", r"sogetel"),
    )
)


def fold_name(name: str | None) -> str:
    """Lower-case, strip accents and collapse punctuation to single spaces."""
    if not name:
        return ""
    decomposed = unicodedata.normalize("NFKD", name)
    ascii_only = "".join(ch for ch in decomposed if not unicodedata.combining(ch))
    return re.sub(r"[^a-z0-9]+", " ", ascii_only.lower()).strip()


def licensee_key(name: str | None) -> str:
    """Stable key grouping spelling variants of one legal entity ("ECOTEL inc." = "Ecotel inc.")."""
    return fold_name(name).replace(" ", "")


def normalize_carrier(name: str | None) -> str:
    """Return the ``CarrierId`` for a legal licensee name (``other`` when unknown)."""
    folded = fold_name(name)
    if not folded:
        return "other"
    for carrier, pattern in _RULES:
        if pattern.search(folded):
            return carrier
    return "other"


#: Licensees shared by several networks: licensee key prefix -> {PLMN prefix: carrier}.
_SHARED_LICENSEES: dict[str, dict[str, str]] = {
    "orionwirelesspartnership": {"302610": "bell", "302720": "rogers"},
}


def resolve_carrier(name: str | None, plmn: str | None = "") -> str:
    """``CarrierId`` for a licensee and the PLMN prefix of one of its cell ids.

    Identical to :func:`normalize_carrier` except for joint licensees, whose
    cells belong to whichever partner's PLMN they broadcast.
    """
    key = licensee_key(name)
    for prefix, by_plmn in _SHARED_LICENSEES.items():
        if key.startswith(prefix):
            return by_plmn.get((plmn or "").strip(), "other")
    return normalize_carrier(name)
