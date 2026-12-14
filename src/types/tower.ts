export type CarrierId =
  | 'bell'
  | 'rogers'
  | 'telus'
  | 'videotron'
  | 'sasktel'
  | 'eastlink'
  | 'tbaytel'
  | 'cogeco'
  | 'sogetel'
  | 'other';

export type RadioTech = '5GNR' | '5GDSS' | 'LTE' | 'HSPA' | 'GSM' | 'OTHER';

export type BandMhz = 600 | 700 | 850 | 1900 | 2100 | 2300 | 2600 | 3500 | 3800;

export type BandGroup = 'low' | 'mid' | 'high';

export type SiteTypeCode = 'O' | 'I' | 'U';

export type StructureTypeCode = 'T' | 'R' | 'P' | 'S' | 'F' | 'M' | 'O';

export type AntennaTypeCode = 'AAS' | 'NAC' | 'NAU';

export type ChangeStatus = '' | 'new' | 'upgraded';

/**
 * What a cell is used for. `mobile` is public mobile phone service. `fwa` is
 * fixed wireless internet or a private network: licensed and filed the same
 * way, but a phone cannot attach to it.
 */
export type ServiceKind = 'mobile' | 'fwa';

export interface CellRecord {
  /** Normalized carrier identifier */
  carrier: CarrierId;
  /** Original legal licensee name from ISED */
  licensee: string;
  /** Public mobile service, or fixed wireless / private network */
  service: ServiceKind;
  /**
   * Fixed wireless network the cell belongs to; set only when `service` is
   * `fwa`. One of 'Seaside Wireless', 'Xplore', 'Bell Wireless Home Internet',
   * 'Cogeco Fixed Wireless', 'Private network' or 'Fixed wireless'.
   */
  fwaNetwork?: string;
  /** Radio technology */
  tech: RadioTech;
  /** 3GPP Cell Global ID / ECI / NCI */
  cellId: string;
  /** Physical Cell ID (PCI) for LTE/5G, null if absent */
  pci: number | null;
  /** TX centre frequency in MHz */
  txFreqMhz: number;
  /** RX centre frequency in MHz (0 if unidirectional) */
  rxFreqMhz: number;
  /** Standard cellular band bucket in MHz */
  bandMhz: BandMhz;
  /** Channel bandwidth in MHz */
  bwMhz: number;
  /** Normalized transmitter power in dBm */
  txPowerDbm: number;
  /** Raw tx_power value from ISED CSV */
  rawTxPower: number;
  /** Inferred original power unit ('dBm' | 'W' | 'estimated') */
  powerUnit: 'dBm' | 'W' | 'estimated';
  /** Computed EIRP in dBm (txPowerDbm + antGainDbi - lineLossDb) */
  eirpDbm: number;
  /** Downlink TDD/FDD allocation percentage (1-100) */
  dlAllocPct: number;
  /** Antenna array type */
  antType: AntennaTypeCode;
  /** TX / RX MIMO antenna elements */
  txAntCount: number;
  rxAntCount: number;
  /** Antenna height above ground level (meters) */
  antHeightM: number;
  /** Omnidirectional flag */
  omni: boolean;
  /** Horizontal azimuth in degrees clockwise from true north (null if omni) */
  azimuthDeg: number | null;
  /** Horizontal 3 dB half-power beamwidth in degrees (360 if omni) */
  horizBwDeg: number;
  /** Vertical 3 dB half-power beamwidth in degrees */
  vertBwDeg: number;
  /** Vertical elevation / tilt angle in degrees (negative = downtilt) */
  tiltDeg: number;
  /** Antenna gain in dBi */
  antGainDbi: number;
  /** Feeder/line loss in dB */
  lineLossDb: number;
  /** Antenna hardware metadata */
  antMaker: string;
  antModel: string;
  /** Date of last modification (YYYY-MM-DD) */
  lastChanged: string;
}

/**
 * A physical site. `carriers`, `primaryCarrier`, `techs`, `bands` and
 * `maxBwMhz` describe the site's mobile cells whenever it has any, so fixed
 * wireless panels on a mobile tower never add to its mobile summary. On a
 * fixed-wireless-only site they describe its fixed wireless cells, and
 * `carriers` names the owner (Rogers for Seaside Wireless). `cells` always
 * lists every cell on the structure.
 */
export interface SiteRecord {
  id: string;
  shard: string;
  lat: number;
  lng: number;
  province: string;
  location: string;
  siteType: SiteTypeCode;
  structType: StructureTypeCode;
  structHeightM: number;
  carriers: CarrierId[];
  primaryCarrier: CarrierId;
  techs: RadioTech[];
  bands: BandMhz[];
  maxBwMhz: number;
  maxHeightM: number;
  cellCount: number;
  sectorCount: number;
  /** At least one cell is public mobile service */
  hasMobile: boolean;
  /** At least one cell is fixed wireless or a private network */
  hasFwa: boolean;
  /** No mobile cells at all: hidden from the map unless fixed wireless is shown */
  fwaOnly: boolean;
  /** Most common `fwaNetwork` among the site's fixed wireless cells; set only when `hasFwa` */
  fwaNetwork?: string;
  status: ChangeStatus;
  latestChange: string;
  cells: CellRecord[];
}

export interface ShardFile {
  shard: string;
  sites: Record<string, SiteRecord>;
}

export interface DatasetMeta {
  generatedAt: string;
  sourceUrl: string;
  sourceLastModified: string;
  sourceEtag: string;
  dataDate: string;
  shardStepDeg: number;
  availableShards: string[];
  /**
   * Totals, `outdoorSites` and `byProvince` count every site and cell. The 5G
   * counts, `byCarrier` and `byBand` describe mobile service only.
   */
  stats: {
    totalSites: number;
    totalCells: number;
    /** Sites with no mobile cells (included in `totalSites`) */
    fwaOnlySites: number;
    /** Fixed wireless and private network cells (included in `totalCells`) */
    fwaCells: number;
    outdoorSites: number;
    sitesWith5G: number;
    sitesWithMidBand5G: number;
    byCarrier: Record<string, { sites: number; cells: number }>;
    byProvince: Record<string, { sites: number; cells: number }>;
    byBand: Record<string, number>;
  };
}

export interface ChangelogEntry {
  siteId: string;
  shard: string;
  lat: number;
  lng: number;
  province: string;
  location: string;
  carriers: CarrierId[];
  changeType: 'new' | 'upgraded' | 'removed';
  summary: string;
  addedTechs: RadioTech[];
  addedBands: BandMhz[];
  date: string;
}

export interface ChangelogData {
  mode: 'snapshot_diff' | 'recent_modifications';
  currentDate: string;
  previousDate: string | null;
  windowDays: number;
  counts: {
    newSites: number;
    upgradedSites: number;
    removedSites: number;
    new5GSites: number;
    newMidBand5GSites: number;
  };
  byProvince: Record<string, { newSites: number; upgradedSites: number; removedSites: number }>;
  byCarrier: Record<string, { newSites: number; upgradedSites: number; removedSites: number }>;
  entries: ChangelogEntry[];
}
