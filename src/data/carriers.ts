/**
 * Carrier, band, technology and structure metadata for the Canadian Cell Map.
 *
 * Everything here is static reference data: display names, map colours, the
 * 3GPP band numbers behind each frequency bucket, and the nominal numerology
 * (subcarrier spacing / resource blocks) the RF engine uses to turn a channel
 * EIRP into a per-resource-element reference signal power.
 */
import type {
  AntennaTypeCode,
  BandGroup,
  BandMhz,
  CarrierId,
  CellRecord,
  RadioTech,
  SiteRecord,
  SiteTypeCode,
  StructureTypeCode,
} from '../types/tower';

/* -------------------------------------------------------------------------- */
/* Colour helpers                                                             */
/* -------------------------------------------------------------------------- */

function hexToRgb(hex: string): [number, number, number] {
  const h = hex.replace('#', '');
  const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  const n = Number.parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2.x contrast ratio between two hex colours (1–21). */
export function contrastRatio(hexA: string, hexB: string): number {
  const a = relativeLuminance(hexA);
  const b = relativeLuminance(hexB);
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

const ON_LIGHT = '#FFFFFF';
const ON_DARK = '#000000';

/**
 * Text colour (black or white) with the higher contrast on `hex`. One of the
 * two always reaches at least 4.58:1, so labels on carrier and band chips
 * meet WCAG AA whatever the fill.
 */
export function readableTextColor(hex: string): string {
  return contrastRatio(hex, ON_LIGHT) >= contrastRatio(hex, ON_DARK) ? ON_LIGHT : ON_DARK;
}

/** `#RRGGBB` → `rgba(r, g, b, a)` for translucent map fills. */
export function hexToRgba(hex: string, alpha: number): string {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/* -------------------------------------------------------------------------- */
/* Carriers                                                                   */
/* -------------------------------------------------------------------------- */

export interface CarrierMeta {
  id: CarrierId;
  /** Full display name. */
  name: string;
  /** Compact label for chips and legends. */
  shortName: string;
  /** Map / legend colour, chosen to stay distinct on light and satellite basemaps. */
  color: string;
  /** Text colour with the best contrast on `color`. */
  onColor: string;
  /** Flanker and sub-brands that ride the same radio network. */
  flankers: readonly string[];
  /** Carriers whose RAN this carrier's subscribers also use (MOCN sharing). */
  mocnPartners: readonly CarrierId[];
  /** Stable legend ordering. */
  order: number;
}

function carrier(
  id: CarrierId,
  order: number,
  name: string,
  shortName: string,
  color: string,
  flankers: readonly string[] = [],
  mocnPartners: readonly CarrierId[] = [],
): CarrierMeta {
  return { id, name, shortName, color, onColor: readableTextColor(color), flankers, mocnPartners, order };
}

export const CARRIERS: Readonly<Record<CarrierId, CarrierMeta>> = {
  bell: carrier('bell', 0, 'Bell', 'Bell', '#00549A', ['Virgin Plus', 'Lucky Mobile'], ['telus']),
  rogers: carrier('rogers', 1, 'Rogers', 'Rogers', '#DA291C', ['Fido', 'Chatr']),
  telus: carrier('telus', 2, 'Telus', 'Telus', '#4B8B00', ['Koodo', 'Public Mobile'], ['bell']),
  videotron: carrier('videotron', 3, 'Videotron / Freedom', 'Videotron', '#D97706', ['Freedom Mobile', 'Fizz']),
  sasktel: carrier('sasktel', 4, 'SaskTel', 'SaskTel', '#0D9488', ['Lüm Mobile']),
  eastlink: carrier('eastlink', 5, 'Eastlink', 'Eastlink', '#7C3AED'),
  tbaytel: carrier('tbaytel', 6, 'Tbaytel', 'Tbaytel', '#0284C7'),
  cogeco: carrier('cogeco', 7, 'Cogeco', 'Cogeco', '#4338CA'),
  sogetel: carrier('sogetel', 8, 'Sogetel', 'Sogetel', '#BE185D'),
  other: carrier('other', 9, 'Other', 'Other', '#475569'),
};

/** Every carrier id in legend order. */
export const CARRIER_IDS: readonly CarrierId[] = (Object.values(CARRIERS) as CarrierMeta[])
  .sort((a, b) => a.order - b.order)
  .map((c) => c.id);

export function getCarrier(id: CarrierId): CarrierMeta {
  return CARRIERS[id] ?? CARRIERS.other;
}

export function carrierColor(id: CarrierId): string {
  return getCarrier(id).color;
}

export function carrierName(id: CarrierId): string {
  return getCarrier(id).name;
}

/** "Bell · Virgin Plus · Lucky Mobile" style brand list. */
export function carrierBrands(id: CarrierId): string[] {
  const meta = getCarrier(id);
  return [meta.shortName, ...meta.flankers];
}

/** Sort carrier ids into legend order (returns a new array). */
export function sortCarriers(ids: Iterable<CarrierId>): CarrierId[] {
  return [...new Set(ids)].sort((a, b) => getCarrier(a).order - getCarrier(b).order);
}

/**
 * Bell and Telus operate a shared radio access network (MOCN): each builds
 * the RAN in different regions and both sets of subscribers use it. A Bell
 * customer in Alberta is served by Telus-licensed sites and vice versa.
 *
 * Given the carriers a user cares about, returns the licensees whose sites
 * can serve them. Order is preserved; partners are appended after the
 * requested carriers. With `includeMocn` false the input is only de-duplicated.
 */
export function expandCarriersWithMocn(carriers: Iterable<CarrierId>, includeMocn: boolean): CarrierId[] {
  const out: CarrierId[] = [];
  const seen = new Set<CarrierId>();
  const requested = [...carriers];
  for (const id of requested) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  if (!includeMocn) return out;
  for (const id of requested) {
    for (const partner of getCarrier(id).mocnPartners) {
      if (!seen.has(partner)) {
        seen.add(partner);
        out.push(partner);
      }
    }
  }
  return out;
}

/** True when a cell licensed to `licensee` can serve a subscriber of any carrier in `subscribers`. */
export function cellServesCarriers(
  licensee: CarrierId,
  subscribers: Iterable<CarrierId>,
  includeMocn: boolean,
): boolean {
  return expandCarriersWithMocn(subscribers, includeMocn).includes(licensee);
}

/** True when `subscriber` reaches `licensee`'s cell only through the MOCN partnership. */
export function isMocnServed(subscriber: CarrierId, licensee: CarrierId): boolean {
  return subscriber !== licensee && getCarrier(subscriber).mocnPartners.includes(licensee);
}

/* -------------------------------------------------------------------------- */
/* Fixed wireless                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Fixed wireless internet and private networks are filed with ISED like mobile
 * cells but cannot serve a phone. The ETL tags them `service: 'fwa'`; the map
 * hides them by default and, when shown, draws them in this colour rather
 * than their owner's, so a Seaside Wireless site never reads as Rogers.
 */
export const FWA_COLOR = '#78716C';
export const FWA_ON_COLOR = readableTextColor(FWA_COLOR);
export const FWA_LABEL = 'Fixed wireless';
export const FWA_SHORT_LABEL = 'FWA';
export const FWA_PRIVATE_LABEL = 'Private network';
export const FWA_ONLY_NOTE = 'Fixed wireless service only, not available to mobile phones.';
export const FWA_PRIVATE_ONLY_NOTE = 'Private network only, not available to mobile phones.';

/** `primary` and `carriers` value of a fixed-wireless-only site in the tower tiles. */
export const FWA_TILE_CARRIER = 'fwa';

/** `fwaNetwork` values that describe a kind of network rather than name one. */
const FWA_UNBRANDED: ReadonlySet<string> = new Set([FWA_LABEL, FWA_PRIVATE_LABEL]);

type ServiceCell = Pick<CellRecord, 'service'>;
type FwaCell = Pick<CellRecord, 'service' | 'fwaNetwork' | 'carrier' | 'licensee'>;

export function isFwaCell(cell: ServiceCell): boolean {
  return cell.service === 'fwa';
}

/** True when a site has at least one mobile cell. */
export function siteHasMobile(site: Pick<SiteRecord, 'cells'>): boolean {
  return site.cells.some((cell) => !isFwaCell(cell));
}

/**
 * The cells a site's summary, sector rose and coverage describe: its mobile
 * cells, or every cell when the site is fixed wireless only.
 */
export function isSummaryCell(site: Pick<SiteRecord, 'cells'>): (cell: ServiceCell) => boolean {
  const mobile = siteHasMobile(site);
  return (cell) => !mobile || !isFwaCell(cell);
}

/** Map and chart colour of a cell: its carrier's, or the fixed wireless colour. */
export function cellColor(cell: Pick<CellRecord, 'service' | 'carrier'>): string {
  return isFwaCell(cell) ? FWA_COLOR : carrierColor(cell.carrier);
}

/** "Fixed wireless", or "Private network" for a private or test network. */
export function fwaKindLabel(network: string | null | undefined): string {
  return network === FWA_PRIVATE_LABEL ? FWA_PRIVATE_LABEL : FWA_LABEL;
}

/** Map tooltip lead for a fixed-wireless-only site: "Fixed wireless: Seaside Wireless". */
export function fwaSiteLabel(network: string | null | undefined): string {
  return network && !FWA_UNBRANDED.has(network) ? `${FWA_LABEL}: ${network}` : fwaKindLabel(network);
}

/**
 * Who runs a fixed wireless cell, for display: the network brand when there
 * is one ("Xplore", "Bell Wireless Home Internet"), otherwise the licensee.
 */
export function fwaOperatorName(cell: FwaCell): string {
  if (cell.fwaNetwork && !FWA_UNBRANDED.has(cell.fwaNetwork)) return cell.fwaNetwork;
  return cell.licensee.replace(/[\s,]+$/, '') || fwaKindLabel(cell.fwaNetwork);
}

/**
 * Operator with its parent when the brand does not already say it:
 * "Seaside Wireless (owned by Rogers)", but plain "Bell Wireless Home Internet".
 */
export function fwaOperatorLabel(cell: FwaCell): string {
  const name = fwaOperatorName(cell);
  if (cell.carrier === 'other' || !cell.fwaNetwork || FWA_UNBRANDED.has(cell.fwaNetwork)) return name;
  const owner = getCarrier(cell.carrier).shortName;
  return name.toLowerCase().includes(owner.toLowerCase()) ? name : `${name} (owned by ${owner})`;
}

/** Hover text for the FWA pill on a cell row. */
export function fwaCellHint(cell: FwaCell): string {
  const kind = cell.fwaNetwork === FWA_PRIVATE_LABEL ? 'private network' : 'fixed wireless';
  return `${fwaOperatorName(cell)}: ${kind}, not for phones`;
}

/** Distinct operators of a site's fixed wireless cells, most cells first. */
export function fwaOperatorLabels(cells: readonly FwaCell[]): string[] {
  const counts = new Map<string, number>();
  for (const cell of cells) {
    if (!isFwaCell(cell)) continue;
    const label = fwaOperatorLabel(cell);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([label]) => label);
}

/* -------------------------------------------------------------------------- */
/* Bands                                                                      */
/* -------------------------------------------------------------------------- */

export type Duplex = 'FDD' | 'TDD' | 'FDD/TDD';

export interface BandMeta {
  bandMhz: BandMhz;
  /** "700 MHz" */
  label: string;
  /** Common spectrum name: "PCS", "AWS", "C-band"… */
  commonName: string;
  /** Compact 3GPP band list, e.g. "n71 / B71". */
  bands3gpp: string;
  lteBands: readonly string[];
  nrBands: readonly string[];
  /**
   * Coverage class. `low` is sub-1 GHz coverage spectrum, `mid` is the
   * 1.9–2.6 GHz capacity layer and `high` is 3.5/3.8 GHz C-band — the layer
   * carriers market as "mid-band 5G" or "5G+".
   */
  group: BandGroup;
  /** Colour used when sectors are drawn by band rather than by carrier. */
  color: string;
  onColor: string;
  duplex: Duplex;
  /** Representative downlink centre frequency (MHz) when a record has none. */
  nominalFreqMhz: number;
  /** Rough usable macro-cell radius by environment, in km. */
  typicalRangeKm: { urban: number; suburban: number; rural: number };
  /** One-line plain-language range description. */
  rangeHint: string;
  /** LTE subcarrier spacing is always 15 kHz. */
  lteScsKhz: 15;
  /** NR subcarrier spacing normally deployed on this band. */
  nrScsKhz: 15 | 30;
  /** Vertical beamwidth assumed when a record omits it (deg). */
  defaultVertBwDeg: number;
}

function band(
  bandMhz: BandMhz,
  commonName: string,
  lteBands: readonly string[],
  nrBands: readonly string[],
  group: BandGroup,
  color: string,
  duplex: Duplex,
  nominalFreqMhz: number,
  typicalRangeKm: BandMeta['typicalRangeKm'],
  rangeHint: string,
  nrScsKhz: 15 | 30,
  defaultVertBwDeg: number,
): BandMeta {
  const lte = lteBands.length ? `B${lteBands.map((b) => b.replace(/^B/, '')).join('/')}` : '';
  const nr = nrBands.join('/');
  // NR-first bands (n71, n78, n77) lead with the NR designation.
  const nrFirst = bandMhz === 600 || bandMhz >= 3500;
  const parts = nrFirst ? [nr, lte] : [lte, nr];
  return {
    bandMhz,
    label: `${bandMhz} MHz`,
    commonName,
    bands3gpp: parts.filter(Boolean).join(' / '),
    lteBands,
    nrBands,
    group,
    color,
    onColor: readableTextColor(color),
    duplex,
    nominalFreqMhz,
    typicalRangeKm,
    rangeHint,
    lteScsKhz: 15,
    nrScsKhz,
    defaultVertBwDeg,
  };
}

export const BANDS: Readonly<Record<BandMhz, BandMeta>> = {
  600: band(600, '600 MHz', ['B71'], ['n71'], 'low', '#DC2626', 'FDD', 635,
    { urban: 4, suburban: 8, rural: 20 }, 'Longest reach; strong indoor and rural coverage', 15, 12),
  700: band(700, '700 MHz', ['B12', 'B13', 'B17', 'B29'], ['n12', 'n13'], 'low', '#EA580C', 'FDD', 740,
    { urban: 3.5, suburban: 7, rural: 18 }, 'Long reach; core LTE coverage layer', 15, 12),
  850: band(850, 'Cellular 850', ['B5', 'B26'], ['n5'], 'low', '#CA8A04', 'FDD', 880,
    { urban: 3, suburban: 6, rural: 15 }, 'Long reach; legacy cellular band', 15, 11),
  1900: band(1900, 'PCS', ['B2', 'B25'], ['n2', 'n25'], 'mid', '#65A30D', 'FDD', 1960,
    { urban: 1.5, suburban: 3, rural: 7 }, 'Balanced reach and capacity', 15, 7),
  2100: band(2100, 'AWS', ['B4', 'B66'], ['n66'], 'mid', '#059669', 'FDD', 2150,
    { urban: 1.4, suburban: 2.8, rural: 6.5 }, 'Balanced reach and capacity; main LTE capacity layer', 15, 7),
  2300: band(2300, 'WCS', ['B30'], ['n30'], 'mid', '#0891B2', 'FDD', 2355,
    { urban: 1.3, suburban: 2.5, rural: 6 }, 'Supplemental capacity', 15, 7),
  2600: band(2600, 'BRS', ['B7', 'B38', 'B41'], ['n7', 'n38', 'n41'], 'mid', '#2563EB', 'FDD/TDD', 2650,
    { urban: 1.1, suburban: 2.2, rural: 5 }, 'High capacity, shorter reach', 15, 6.5),
  3500: band(3500, 'C-band 3.5 GHz', ['B42', 'B43'], ['n78', 'n77'], 'high', '#7C3AED', 'TDD', 3550,
    { urban: 0.7, suburban: 1.4, rural: 3 }, 'Fastest 5G; short reach, mostly outdoors', 30, 6),
  3800: band(3800, 'C-band 3.8 GHz', [], ['n77'], 'high', '#C026D3', 'TDD', 3800,
    { urban: 0.6, suburban: 1.2, rural: 2.7 }, 'Fastest 5G; short reach, mostly outdoors', 30, 6),
};

/** Band buckets in ascending frequency. */
export const BAND_LIST: readonly BandMhz[] = [600, 700, 850, 1900, 2100, 2300, 2600, 3500, 3800];

export const BAND_GROUP_LABELS: Readonly<Record<BandGroup, string>> = {
  low: 'Low band',
  mid: 'Mid band',
  high: 'C-band',
};

export const BAND_GROUP_DESCRIPTIONS: Readonly<Record<BandGroup, string>> = {
  low: '600–850 MHz coverage spectrum',
  mid: '1.9–2.6 GHz capacity spectrum',
  high: '3.5–3.8 GHz 5G spectrum',
};

export function getBand(bandMhz: BandMhz): BandMeta {
  return BANDS[bandMhz] ?? BANDS[2100];
}

export function bandColor(bandMhz: BandMhz): string {
  return getBand(bandMhz).color;
}

export function bandGroupOf(bandMhz: BandMhz): BandGroup {
  return getBand(bandMhz).group;
}

/** Snap an arbitrary downlink frequency to its band bucket. */
export function bandForFrequency(freqMhz: number): BandMhz {
  if (freqMhz < 680) return 600;
  if (freqMhz < 800) return 700;
  if (freqMhz < 1000) return 850;
  if (freqMhz < 2050) return 1900;
  if (freqMhz < 2250) return 2100;
  if (freqMhz < 2450) return 2300;
  if (freqMhz < 3000) return 2600;
  if (freqMhz < 3650) return 3500;
  return 3800;
}

/* -------------------------------------------------------------------------- */
/* Numerology: subcarrier spacing and resource blocks                         */
/* -------------------------------------------------------------------------- */

/** LTE transmission bandwidth configuration (TS 36.104 Table 5.6-1). */
const LTE_RB: ReadonlyArray<readonly [number, number]> = [
  [1.4, 6], [3, 15], [5, 25], [10, 50], [15, 75], [20, 100],
];

/** NR FR1 maximum transmission bandwidth, 15 kHz SCS (TS 38.101-1 Table 5.3.2-1). */
const NR_RB_SCS15: ReadonlyArray<readonly [number, number]> = [
  [5, 25], [10, 52], [15, 79], [20, 106], [25, 133], [30, 160], [40, 216], [50, 270],
];

/** NR FR1 maximum transmission bandwidth, 30 kHz SCS (TS 38.101-1 Table 5.3.2-1). */
const NR_RB_SCS30: ReadonlyArray<readonly [number, number]> = [
  [5, 11], [10, 24], [15, 38], [20, 51], [25, 65], [30, 78], [40, 106], [50, 133],
  [60, 162], [70, 189], [80, 217], [90, 245], [100, 273],
];

function interpolateRb(table: ReadonlyArray<readonly [number, number]>, bwMhz: number): number {
  const first = table[0];
  const last = table[table.length - 1];
  if (bwMhz <= first[0]) return Math.max(1, Math.round((first[1] * bwMhz) / first[0]));
  if (bwMhz >= last[0]) return Math.round((last[1] * bwMhz) / last[0]);
  for (let i = 1; i < table.length; i++) {
    const [bw1, rb1] = table[i];
    if (bwMhz <= bw1) {
      const [bw0, rb0] = table[i - 1];
      return Math.round(rb0 + ((rb1 - rb0) * (bwMhz - bw0)) / (bw1 - bw0));
    }
  }
  return last[1];
}

export interface Numerology {
  /** Subcarrier spacing in kHz. */
  scsKhz: number;
  /** Resource blocks across the channel (12 subcarriers each). */
  resourceBlocks: number;
  /** Occupied transmission bandwidth in MHz. */
  occupiedBwMhz: number;
  /** Whether the technology is OFDM with a per-resource-element reference signal. */
  ofdm: boolean;
}

/**
 * Nominal numerology for a channel.
 *
 * LTE and DSS carriers use the 15 kHz LTE grid. NR uses 30 kHz on TDD
 * spectrum (anything with a downlink allocation below 100 %, or the C-band
 * buckets) and 15 kHz on FDD spectrum. HSPA and GSM are not OFDM; for those
 * the "resource block" count is 1 and the occupied bandwidth is the chip /
 * channel bandwidth.
 */
export function numerologyFor(tech: RadioTech, bandMhz: BandMhz, bwMhz: number, dlAllocPct = 100): Numerology {
  const bw = Number.isFinite(bwMhz) && bwMhz > 0 ? bwMhz : 10;
  if (tech === 'HSPA') {
    const carriers = Math.max(1, Math.round(bw / 5));
    return { scsKhz: 15, resourceBlocks: 1, occupiedBwMhz: 3.84 * carriers, ofdm: false };
  }
  if (tech === 'GSM') {
    return { scsKhz: 15, resourceBlocks: 1, occupiedBwMhz: 0.2, ofdm: false };
  }
  if (tech === '5GNR') {
    const tdd = (dlAllocPct > 0 && dlAllocPct < 100) || getBand(bandMhz).duplex === 'TDD';
    const scsKhz = tdd ? 30 : getBand(bandMhz).nrScsKhz;
    const rb = interpolateRb(scsKhz === 30 ? NR_RB_SCS30 : NR_RB_SCS15, bw);
    return { scsKhz, resourceBlocks: rb, occupiedBwMhz: (rb * 12 * scsKhz) / 1000, ofdm: true };
  }
  // LTE, 5G DSS (rides the LTE grid) and unclassified OFDM-like systems.
  const rb = interpolateRb(LTE_RB, bw);
  return { scsKhz: 15, resourceBlocks: rb, occupiedBwMhz: (rb * 12 * 15) / 1000, ofdm: true };
}

/* -------------------------------------------------------------------------- */
/* Technology                                                                 */
/* -------------------------------------------------------------------------- */

export const TECH_LABELS: Readonly<Record<RadioTech, string>> = {
  '5GNR': '5G NR',
  '5GDSS': '5G DSS',
  LTE: 'LTE',
  HSPA: 'HSPA',
  GSM: 'GSM',
  OTHER: 'Other',
};

export const TECH_DESCRIPTIONS: Readonly<Record<RadioTech, string>> = {
  '5GNR': '5G New Radio on dedicated spectrum',
  '5GDSS': '5G sharing an LTE carrier (dynamic spectrum sharing)',
  LTE: '4G LTE',
  HSPA: '3G HSPA / UMTS',
  GSM: '2G GSM',
  OTHER: 'Other or unclassified technology',
};

/** Higher is newer / more capable: 5GNR > 5GDSS > LTE > HSPA > GSM > OTHER. */
export const TECH_RANK: Readonly<Record<RadioTech, number>> = {
  '5GNR': 5,
  '5GDSS': 4,
  LTE: 3,
  HSPA: 2,
  GSM: 1,
  OTHER: 0,
};

export const TECH_LIST: readonly RadioTech[] = ['5GNR', '5GDSS', 'LTE', 'HSPA', 'GSM', 'OTHER'];

/** Most capable technology in a list. */
export function bestTech(techs: Iterable<RadioTech>): RadioTech {
  let best: RadioTech = 'OTHER';
  for (const t of techs) if (TECH_RANK[t] > TECH_RANK[best]) best = t;
  return best;
}

export function is5G(tech: RadioTech): boolean {
  return tech === '5GNR' || tech === '5GDSS';
}

/* -------------------------------------------------------------------------- */
/* Site, structure and antenna type labels                                    */
/* -------------------------------------------------------------------------- */

export const SITE_TYPE_LABELS: Readonly<Record<SiteTypeCode, string>> = {
  O: 'Outdoor',
  I: 'Indoor',
  U: 'Underground',
};

/** ISED "Site Structure Type Code" values from the spectrum licence site data upload format. */
export const STRUCTURE_TYPE_LABELS: Readonly<Record<StructureTypeCode, string>> = {
  T: 'Tower',
  R: 'Rooftop',
  P: 'Utility pole',
  S: 'Water tower or silo',
  F: 'Street furniture',
  M: 'Transportable',
  O: 'Other',
};

/** ISED antenna type codes: active antenna system, or non-AAS with correlated / uncorrelated ports. */
export const ANTENNA_TYPE_LABELS: Readonly<Record<AntennaTypeCode, string>> = {
  AAS: 'Active antenna (beamforming)',
  NAC: 'Passive antenna, correlated ports',
  NAU: 'Passive antenna, uncorrelated ports',
};

export function siteTypeLabel(code: SiteTypeCode | string | null | undefined): string {
  return SITE_TYPE_LABELS[code as SiteTypeCode] ?? 'Unknown';
}

export function structureTypeLabel(code: StructureTypeCode | string | null | undefined): string {
  return STRUCTURE_TYPE_LABELS[code as StructureTypeCode] ?? 'Unknown structure';
}

export function antennaTypeLabel(code: AntennaTypeCode | string | null | undefined): string {
  return ANTENNA_TYPE_LABELS[code as AntennaTypeCode] ?? 'Unknown antenna';
}
