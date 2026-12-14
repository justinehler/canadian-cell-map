"""Tell public mobile service apart from fixed wireless and private networks.

ISED's Site Data Extract lists every station that uses a cellular technology on
commercial mobile spectrum, whoever it serves. A mobile phone cannot attach to a
good share of them:

* Rogers bought Seaside Wireless and inherited its fixed wireless network in Nova
  Scotia and New Brunswick: 160 sites of TDD-LTE on 3500 MHz and the 3650-3700
  MHz WBS band, all on Telrad radios, all filed under PLMN ``302101``.
* Bell Wireless Home Internet is LTE on 3500 MHz (band 42), filed by Bell
  Mobility next to its mobile cells, often on the same tower.
* Xplore runs rural fixed wireless internet (LTE and 5G NR) under PLMN ``302000``.
* Cogeco runs LTE on 3500 MHz for rural internet (Telrad, Baicells and Nokia).
* ``WBS`` (Wireless Broadband Services, 3650-3700 MHz) licences are held by
  wireless ISPs and private networks only.
* A few stations carry a test or private-use PLMN (``001-01``, ``999-xx``, zeros).

Those cells are classified ``fwa`` here; everything else stays ``mobile``. The
rules are deliberately narrow: a cell is ``fwa`` only on direct evidence, so a
public mobile cell is never hidden by a guess.

Cells classified ``fwa`` in the December 2026 extract: 19,182 Xplore, 1,330 Bell
Wireless Home Internet, 561 Seaside Wireless, 36 Cogeco, 31 Dow Chemical and 85
other WBS, band 42/43 LTE or private-PLMN cells (21,225 of 698,969).
"""

from __future__ import annotations

import re

from etl.carriers import fold_name

SERVICE_MOBILE = "mobile"
SERVICE_FWA = "fwa"

FWA_SEASIDE = "Seaside Wireless"
FWA_XPLORE = "Xplore"
FWA_BELL = "Bell Wireless Home Internet"
FWA_COGECO = "Cogeco Fixed Wireless"
FWA_PRIVATE = "Private network"
FWA_GENERIC = "Fixed wireless"

#: Every ``fwaNetwork`` value, most specific first. The position is the rank used
#: when the rows of one cell, or the cells of one site, disagree.
FWA_NETWORKS: tuple[str, ...] = (
    FWA_SEASIDE, FWA_XPLORE, FWA_BELL, FWA_COGECO, FWA_PRIVATE, FWA_GENERIC,
)
FWA_NETWORK_RANK: dict[str, int] = {name: i for i, name in enumerate(FWA_NETWORKS)}

SEASIDE_PLMN = "302101"
XPLORE_PLMN = "302000"
WBS_CATEGORY = "WBS"
#: No Canadian carrier offers phone service on LTE band 42/43 (3500/3800 MHz);
#: mobile use of this spectrum is 5G NR only.
FWA_LTE_BANDS = frozenset({3500, 3800})
#: ISED manufacturer codes of vendors that only build fixed wireless base stations.
FWA_RADIO_MAKERS = frozenset({"899A", "20982"})  # Telrad, Baicells

_XPLORE = re.compile(r"\bxplore\b|\bxplornet\b")
_PRIVATE_LICENSEES = re.compile(r"\bdow chemical\b")

#: Carrier that owns the fixed wireless LTE network on band 42/43.
_LTE_NETWORK_BY_CARRIER = {"bell": FWA_BELL, "cogeco": FWA_COGECO, "rogers": FWA_SEASIDE}


def is_private_plmn(plmn: str | None) -> bool:
    """True for a test or private-use PLMN prefix of a cell id.

    ITU reserves MCC 001 for test networks and MCC 999 for private networks;
    all-zero prefixes are placeholders filed by operators that have no PLMN.
    Bell files its cell ids without the MCC (``610``, ``880``), so short
    prefixes are never treated as private.
    """
    if not plmn or not plmn.isdigit():
        return False
    if len(plmn) >= 4 and set(plmn) == {"0"}:
        return True
    return len(plmn) in (5, 6) and plmn[:3] in ("001", "999")


def classify_service(
    *,
    licensee: str | None,
    carrier: str,
    plmn: str | None,
    licence_category: str | None,
    tech: str,
    band: int | None,
    radio_maker: str | None,
) -> tuple[str, str | None]:
    """Return ``(service, fwaNetwork)`` for one filed row.

    ``service`` is ``'mobile'`` or ``'fwa'``; ``fwaNetwork`` is None for mobile
    rows. The first matching rule names the network.
    """
    plmn = (plmn or "").strip()
    category = (licence_category or "").strip().upper()
    maker = (radio_maker or "").strip().upper()
    folded = fold_name(licensee)

    if plmn == SEASIDE_PLMN:
        return SERVICE_FWA, FWA_SEASIDE
    if plmn == XPLORE_PLMN or _XPLORE.search(folded):
        return SERVICE_FWA, FWA_XPLORE
    if _PRIVATE_LICENSEES.search(folded):
        return SERVICE_FWA, FWA_PRIVATE
    if tech == "LTE" and band in FWA_LTE_BANDS:
        return SERVICE_FWA, _LTE_NETWORK_BY_CARRIER.get(carrier, FWA_GENERIC)
    if category == WBS_CATEGORY:
        return SERVICE_FWA, FWA_GENERIC
    if maker in FWA_RADIO_MAKERS:
        return SERVICE_FWA, FWA_COGECO if carrier == "cogeco" else FWA_GENERIC
    if is_private_plmn(plmn):
        return SERVICE_FWA, FWA_PRIVATE
    return SERVICE_MOBILE, None
