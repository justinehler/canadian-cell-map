import { describe, expect, it } from 'vitest';
import {
  BANDS,
  BAND_LIST,
  CARRIERS,
  CARRIER_IDS,
  FWA_COLOR,
  cellColor,
  cellServesCarriers,
  contrastRatio,
  expandCarriersWithMocn,
  fwaCellHint,
  fwaOperatorLabel,
  fwaOperatorLabels,
  fwaSiteLabel,
  isMocnServed,
  isSummaryCell,
  numerologyFor,
  siteTypeLabel,
  structureTypeLabel,
} from '../../data/carriers';
import type { CarrierId } from '../../types/tower';
import {
  A_MAX_DB,
  SLA_H_AAS_DB,
  SLA_H_PASSIVE_DB,
  SLA_V_DB,
  angleDiffDeg,
  buildDowntiltFootprintFeatures,
  buildSectorLobeFeature,
  buildSiteSectorGeoJSON,
  combinedAttenuationDb,
  computeDowntiltFootprint,
  destinationPoint,
  haversineKm,
  horizontalAttenuationDb,
  initialBearingDeg,
  lobeRadiusFraction,
  radioHorizonKm,
  verticalAttenuationDb,
} from '../antenna';
import { RfCancelledError, isRfCancelled } from '../engine';
import { HEATMAP_RAMPS, computeTowerHeatmap, heatmapImageCoordinates, rampColor, suggestHeatmapRadiusKm } from '../heatmap';
import { analyzePinLocation } from '../pinAnalysis';
import {
  buildLogicalCarriers,
  cellRfParams,
  computeFresnelAndDiffraction,
  earthBulgeM,
  effectiveEirpDbm,
  effectiveTxHeightM,
  embeddedGrazingLossDb,
  empiricalPathLossDb,
  estimateSectorSignal,
  estimateSinrDb,
  estimateThroughput,
  evaluateLinkQuality,
  freeSpacePathLossDb,
  fresnelRadiusM,
  inferEnvironment,
  knifeEdgeLossDb,
  quickRsrpDbm,
} from '../propagation';
import type { RfClientMessage, RfWorkerMessage } from '../protocol';
import { RfClient, type RfWorkerLike } from '../rfClient';
import {
  TerrainStore,
  chooseTerrainZoom,
  decodeTerrariumRgba,
  encodeTerrariumRgb,
  lngLatToTile,
  lngLatToWorldPixel,
} from '../terrain';
import { createRfMessageHandler } from '../workerHandler';
import { eastKm, makeCell, makeFwaCell, makeSite, syntheticTerrain, syntheticTileLoader } from './fixtures';

const LAT0 = 51.0;
const LNG0 = -114.0;

/** Evenly sampled profile from an elevation function of distance. */
function profile(totalKm: number, samples: number, elevationAt: (dKm: number) => number) {
  const distancesKm: number[] = [];
  const elevationsM: number[] = [];
  for (let i = 0; i < samples; i++) {
    const d = (totalKm * i) / (samples - 1);
    distancesKm.push(d);
    elevationsM.push(elevationAt(d));
  }
  return { distancesKm, elevationsM, terrainAvailable: true };
}

/** Triangular ridge of `heightM` centred at `centreKm` with the given half-width. */
const ridge = (centreKm: number, heightM: number, halfWidthKm = 0.6) => (d: number) =>
  Math.max(0, heightM * (1 - Math.abs(d - centreKm) / halfWidthKm));

/* -------------------------------------------------------------------------- */

describe('geodesy', () => {
  it('measures great-circle distance', () => {
    expect(haversineKm(50, -100, 51, -100)).toBeCloseTo(111.195, 2);
    expect(haversineKm(45, -75, 45, -75)).toBe(0);
    // Toronto to Montréal.
    expect(haversineKm(43.6532, -79.3832, 45.5019, -73.5674)).toBeGreaterThan(500);
    expect(haversineKm(43.6532, -79.3832, 45.5019, -73.5674)).toBeLessThan(510);
  });

  it('computes initial bearings clockwise from north', () => {
    expect(initialBearingDeg(50, -100, 51, -100)).toBeCloseTo(0, 6);
    expect(initialBearingDeg(50, -100, 49, -100)).toBeCloseTo(180, 6);
    expect(initialBearingDeg(0, 0, 0, 1)).toBeCloseTo(90, 6);
    expect(initialBearingDeg(0, 0, 0, -1)).toBeCloseTo(270, 6);
  });

  it('round-trips destination points', () => {
    for (const bearing of [0, 37, 90, 181, 275, 359]) {
      const p = destinationPoint(LAT0, LNG0, bearing, 12.5);
      expect(haversineKm(LAT0, LNG0, p.lat, p.lng)).toBeCloseTo(12.5, 6);
      expect(angleDiffDeg(initialBearingDeg(LAT0, LNG0, p.lat, p.lng), bearing)).toBeCloseTo(0, 4);
    }
  });

  it('wraps angle differences into (-180, 180]', () => {
    expect(angleDiffDeg(10, 350)).toBe(20);
    expect(angleDiffDeg(350, 10)).toBe(-20);
    expect(angleDiffDeg(180, 0)).toBe(180);
    expect(angleDiffDeg(-180, 0)).toBe(180);
    expect(angleDiffDeg(725, 0)).toBe(5);
  });

  it('places the radio horizon at 4.12·sqrt(h) km', () => {
    expect(radioHorizonKm(30)).toBeCloseTo(4.12 * Math.sqrt(30), 1);
    expect(radioHorizonKm(0)).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */

describe('3GPP antenna pattern', () => {
  it('is symmetric about boresight and -3 dB at the half-power angle', () => {
    for (const angle of [5, 20, 32.5, 60, 120, 179]) {
      expect(horizontalAttenuationDb(angle, 65, false, 'NAC')).toBe(horizontalAttenuationDb(-angle, 65, false, 'NAC'));
    }
    expect(horizontalAttenuationDb(0, 65, false, 'NAC')).toBe(-0);
    expect(horizontalAttenuationDb(32.5, 65, false, 'NAC')).toBeCloseTo(-3, 10);
    expect(horizontalAttenuationDb(65, 65, false, 'NAC')).toBeCloseTo(-12, 10);
  });

  it('clamps the back lobe at the side-lobe limit', () => {
    expect(horizontalAttenuationDb(180, 65, false, 'NAC')).toBe(-SLA_H_PASSIVE_DB);
    expect(horizontalAttenuationDb(150, 65, false, 'NAU')).toBe(-SLA_H_PASSIVE_DB);
    expect(horizontalAttenuationDb(180, 65, false, 'AAS')).toBe(-SLA_H_AAS_DB);
    // Angles beyond a full turn wrap.
    expect(horizontalAttenuationDb(360 + 32.5, 65, false, 'NAC')).toBeCloseTo(-3, 10);
  });

  it('gives omni antennas no horizontal attenuation', () => {
    expect(horizontalAttenuationDb(137, 360, true, 'NAC')).toBe(0);
  });

  it('uses a softer steering envelope for active antennas', () => {
    const passive = horizontalAttenuationDb(50, 65, false, 'NAC');
    const active = horizontalAttenuationDb(50, 65, false, 'AAS');
    expect(active).toBeGreaterThan(passive);
    // A single 12° traffic beam is not the sector envelope.
    expect(horizontalAttenuationDb(30, 12.2, false, 'AAS')).toBeGreaterThan(-3);
    // Placeholder beamwidths on passive antennas fall back to a 65° panel.
    expect(horizontalAttenuationDb(32.5, 1, false, 'NAC')).toBeCloseTo(-3, 10);
  });

  it('is symmetric about the tilt angle vertically and clamps at SLA_V', () => {
    const tilt = -6;
    expect(verticalAttenuationDb(tilt, tilt, 8)).toBe(-0);
    expect(verticalAttenuationDb(tilt + 4, tilt, 8)).toBeCloseTo(-3, 10);
    expect(verticalAttenuationDb(tilt - 4, tilt, 8)).toBeCloseTo(-3, 10);
    expect(verticalAttenuationDb(tilt + 2.5, tilt, 8)).toBe(verticalAttenuationDb(tilt - 2.5, tilt, 8));
    expect(verticalAttenuationDb(40, tilt, 8)).toBe(-SLA_V_DB);
    expect(verticalAttenuationDb(-80, tilt, 8)).toBe(-SLA_V_DB);
  });

  it('caps the combined attenuation at A_max', () => {
    expect(combinedAttenuationDb(-3, -4)).toBe(-7);
    expect(combinedAttenuationDb(-30, -20)).toBe(-A_MAX_DB);
  });
});

/* -------------------------------------------------------------------------- */

describe('sector lobe geometry', () => {
  const cell = makeCell({ azimuthDeg: 90, horizBwDeg: 65 });
  const site = makeSite([cell]);

  it('shapes the lobe by the radiation pattern rather than a pie slice', () => {
    const feature = buildSectorLobeFeature(site, cell, 2, 72);
    const ring = feature.geometry.coordinates[0];
    expect(feature.geometry.type).toBe('Polygon');
    expect(ring).toHaveLength(73);
    expect(ring[0]).toEqual(ring[ring.length - 1]);

    const reach = ring.map(([lng, lat]) => ({
      d: haversineKm(site.lat, site.lng, lat, lng),
      off: Math.abs(angleDiffDeg(initialBearingDeg(site.lat, site.lng, lat, lng), 90)),
    }));
    const boresight = reach.reduce((a, b) => (b.d > a.d ? b : a));
    expect(boresight.d).toBeCloseTo(2, 3);
    expect(boresight.off).toBeLessThan(0.01);

    // Radius falls monotonically away from boresight down to the back-lobe floor
    // (1 m tolerance: ring coordinates are rounded for compact GeoJSON).
    const sorted = [...reach].sort((a, b) => a.off - b.off);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i].d).toBeLessThanOrEqual(sorted[i - 1].d + 1e-3);
    const back = sorted[sorted.length - 1];
    expect(back.d).toBeCloseTo(2 * lobeRadiusFraction(-SLA_H_PASSIVE_DB), 3);
    expect(back.d).toBeGreaterThan(0.1);

    // Every vertex sits where the pattern puts it, so the half-power direction
    // is already well short of a pie slice's full radius.
    for (const p of reach) {
      expect(p.d).toBeCloseTo(2 * lobeRadiusFraction(horizontalAttenuationDb(p.off, 65, false, 'NAC')), 2);
    }
    const nearHalfPower = sorted.find((p) => p.off >= 32.4)!;
    expect(nearHalfPower.off).toBeCloseTo(35, 1);
    expect(nearHalfPower.d).toBeLessThan(2 * lobeRadiusFraction(-3));
    expect(nearHalfPower.d).toBeGreaterThan(1.5);
    expect(feature.properties.cellIndexes).toEqual([0]);
  });

  it('draws omni cells as circles', () => {
    const omni = makeCell({ omni: true, azimuthDeg: null, horizBwDeg: 360 });
    const ring = buildSectorLobeFeature(makeSite([omni]), omni, 1.5, 36).geometry.coordinates[0];
    for (const [lng, lat] of ring) expect(haversineKm(LAT0, LNG0, lat, lng)).toBeCloseTo(1.5, 3);
  });

  it('groups a site by carrier and azimuth, nesting carriers at different radii', () => {
    const cells = [0, 120, 240].flatMap((az) => [
      makeCell({ carrier: 'bell', azimuthDeg: az, bandMhz: 700, txFreqMhz: 740, bwMhz: 10 }),
      makeCell({ carrier: 'bell', azimuthDeg: az + 2, bandMhz: 2100 }),
      makeCell({ carrier: 'rogers', azimuthDeg: az + 30, bandMhz: 2100 }),
      makeCell({ carrier: 'rogers', azimuthDeg: az + 30, bandMhz: 3500, txFreqMhz: 3550, tech: '5GNR', antType: 'AAS' }),
    ]);
    const multi = makeSite(cells);
    const byCarrier = buildSiteSectorGeoJSON(multi, { radiusKm: 2 });
    expect(byCarrier.type).toBe('FeatureCollection');
    expect(byCarrier.features).toHaveLength(6);
    const bell = byCarrier.features.filter((f) => f.properties.carrier === 'bell');
    const rogers = byCarrier.features.filter((f) => f.properties.carrier === 'rogers');
    expect(bell).toHaveLength(3);
    expect(bell[0].properties.cellCount).toBe(2);
    expect(bell[0].properties.bands).toBe('700,2100');
    expect(bell[0].properties.color).toBe(CARRIERS.bell.color);
    expect(rogers[0].properties.tech).toBe('5GNR');
    expect(bell[0].properties.radiusKm).toBeGreaterThan(rogers[0].properties.radiusKm);
    // Larger lobes are drawn first so smaller ones stay visible.
    const radii = byCarrier.features.map((f) => f.properties.radiusKm);
    expect(radii).toEqual([...radii].sort((a, b) => b - a));
    expect(new Set(byCarrier.features.map((f) => f.properties.key)).size).toBe(6);

    const byBand = buildSiteSectorGeoJSON(multi, { groupBy: 'band', radiusKm: 2 });
    const lowBand = byBand.features.find((f) => f.properties.bandMhz === 700)!;
    const cBand = byBand.features.find((f) => f.properties.bandMhz === 3500)!;
    expect(lowBand.properties.color).toBe(BANDS[700].color);
    expect(lowBand.properties.radiusKm).toBeGreaterThan(cBand.properties.radiusKm);

    const filtered = buildSiteSectorGeoJSON(multi, { carriers: ['rogers'], bands: [3500] });
    expect(filtered.features).toHaveLength(3);
    expect(filtered.features.every((f) => f.properties.carrier === 'rogers')).toBe(true);
  });

  it('draws lobes for mobile cells only, and fixed wireless sites in their own colour', () => {
    const whi = makeFwaCell({ carrier: 'bell', licensee: 'Bell Mobility Inc.', fwaNetwork: 'Bell Wireless Home Internet', azimuthDeg: 200 });
    const mixed = makeSite([makeCell({ azimuthDeg: 90 }), whi]);
    const lobes = buildSiteSectorGeoJSON(mixed, { radiusKm: 1 });
    expect(lobes.features).toHaveLength(1);
    expect(lobes.features[0].properties.cellIndexes).toEqual([0]);
    expect(lobes.features[0].properties.color).toBe(CARRIERS.bell.color);
    // The cell itself can still be outlined when its table row is picked.
    expect(buildSectorLobeFeature(mixed, whi, 1).properties.color).toBe(FWA_COLOR);
    expect(buildDowntiltFootprintFeatures(mixed, whi).features[0].properties.color).toBe(FWA_COLOR);

    const seaside = makeSite([makeFwaCell({ azimuthDeg: 90 }), makeFwaCell({ azimuthDeg: 270, cellId: 's2' })]);
    const fwaLobes = buildSiteSectorGeoJSON(seaside, { radiusKm: 1 });
    expect(fwaLobes.features).toHaveLength(2);
    expect(fwaLobes.features.every((f) => f.properties.color === FWA_COLOR)).toBe(true);
    expect(buildSiteSectorGeoJSON(seaside, { radiusKm: 1, groupBy: 'band' }).features[0].properties.color).toBe(BANDS[3500].color);
  });

  it('joins azimuths across the 0°/360° wrap', () => {
    const wrap = makeSite([makeCell({ azimuthDeg: 358 }), makeCell({ azimuthDeg: 2, bandMhz: 700 })]);
    const fc = buildSiteSectorGeoJSON(wrap);
    expect(fc.features).toHaveLength(1);
    expect(Math.abs(angleDiffDeg(fc.features[0].properties.azimuthDeg, 0))).toBeLessThan(0.2);
  });
});

/* -------------------------------------------------------------------------- */

describe('downtilt ground strike', () => {
  it('applies d = h / tan(depression) to the beam centre and its -3 dB edges', () => {
    const fp = computeDowntiltFootprint(30, -6, 10);
    expect(fp.isDowntilted).toBe(true);
    expect(fp.depressionDeg).toBe(6);
    expect(fp.mainStrikeKm).toBeCloseTo(30 / Math.tan((6 * Math.PI) / 180) / 1000, 6);
    expect(fp.innerEdgeKm).toBeCloseTo(30 / Math.tan((11 * Math.PI) / 180) / 1000, 6);
    expect(fp.outerEdgeKm).toBeCloseTo(30 / Math.tan((1 * Math.PI) / 180) / 1000, 6);
    expect(fp.innerEdgeKm).toBeLessThan(fp.mainStrikeKm);
    expect(fp.mainStrikeKm).toBeLessThan(fp.outerEdgeKm);
    expect(fp.outerReachesHorizon).toBe(false);
  });

  it('clamps horizon-pointing and uptilted beams to the radio horizon', () => {
    const level = computeDowntiltFootprint(30, 0, 10);
    expect(level.isDowntilted).toBe(false);
    expect(level.mainReachesHorizon).toBe(true);
    expect(level.mainStrikeKm).toBeCloseTo(radioHorizonKm(30), 6);
    expect(level.innerEdgeKm).toBeCloseTo(30 / Math.tan((5 * Math.PI) / 180) / 1000, 6);

    const up = computeDowntiltFootprint(30, 8, 10);
    expect(up.isDowntilted).toBe(false);
    expect(up.innerEdgeKm).toBe(up.horizonKm);
    expect(up.outerEdgeKm).toBe(up.horizonKm);

    const shallow = computeDowntiltFootprint(40, -2, 10);
    expect(shallow.isDowntilted).toBe(true);
    expect(shallow.outerReachesHorizon).toBe(true);
    expect(Number.isFinite(shallow.outerEdgeKm)).toBe(true);
  });

  it('scales with antenna height and survives bad input', () => {
    expect(computeDowntiltFootprint(60, -6, 10).mainStrikeKm).toBeCloseTo(2 * computeDowntiltFootprint(30, -6, 10).mainStrikeKm, 6);
    const junk = computeDowntiltFootprint(Number.NaN, Number.NaN, 0);
    expect(Number.isFinite(junk.mainStrikeKm)).toBe(true);
    expect(Number.isFinite(junk.innerEdgeKm)).toBe(true);
  });

  it('builds the strike band and arcs as GeoJSON', () => {
    const cell = makeCell({ azimuthDeg: 90, horizBwDeg: 60, tiltDeg: -6, vertBwDeg: 10, antHeightM: 30 });
    const fc = buildDowntiltFootprintFeatures(makeSite([cell]), cell);
    const kinds = fc.features.map((f) => f.properties.kind).sort();
    expect(kinds).toEqual(['inner-edge', 'main-strike', 'outer-edge', 'strike-band']);

    const band = fc.features.find((f) => f.properties.kind === 'strike-band')!;
    expect(band.geometry.type).toBe('Polygon');
    const ring = (band.geometry.coordinates as number[][][])[0];
    expect(ring[0]).toEqual(ring[ring.length - 1]);
    for (const [lng, lat] of ring) {
      const d = haversineKm(LAT0, LNG0, lat, lng);
      expect(d).toBeGreaterThan(band.properties.innerEdgeKm - 1e-3);
      expect(d).toBeLessThan(band.properties.outerEdgeKm + 1e-3);
      expect(Math.abs(angleDiffDeg(initialBearingDeg(LAT0, LNG0, lat, lng), 90))).toBeLessThan(30.5);
    }

    const main = fc.features.find((f) => f.properties.kind === 'main-strike')!;
    expect(main.geometry.type).toBe('LineString');
    for (const [lng, lat] of main.geometry.coordinates as number[][]) {
      expect(haversineKm(LAT0, LNG0, lat, lng)).toBeCloseTo(main.properties.mainStrikeKm, 3);
    }
  });
});

/* -------------------------------------------------------------------------- */

describe('path loss models', () => {
  it('matches the free-space formula', () => {
    expect(freeSpacePathLossDb(1, 1000)).toBeCloseTo(92.45, 2);
    expect(freeSpacePathLossDb(10, 1000) - freeSpacePathLossDb(1, 1000)).toBeCloseTo(20, 6);
    expect(freeSpacePathLossDb(1, 2000) - freeSpacePathLossDb(1, 1000)).toBeCloseTo(6.02, 2);
  });

  it('reproduces Okumura-Hata at 900 MHz', () => {
    // 69.55 + 26.16 log f - 13.82 log hb - a(hm) + (44.9 - 6.55 log hb) log d
    expect(empiricalPathLossDb(5, 900, 30, 1.5, 'urban')).toBeCloseTo(151.0, 0);
  });

  it('reproduces COST-231 Hata at 1900 MHz', () => {
    // 46.3 + 33.9 log f - 13.82 log hb - a(hm) + (44.9 - 6.55 log hb) log d
    const lf = Math.log10(1900);
    const a = (1.1 * lf - 0.7) * 1.5 - (1.56 * lf - 0.8);
    const expected = 46.3 + 33.9 * lf - 13.82 * Math.log10(30) - a + (44.9 - 6.55 * Math.log10(30)) * Math.log10(2);
    expect(empiricalPathLossDb(2, 1900, 30, 1.5, 'urban')).toBeCloseTo(expected, 6);
  });

  it('orders environments and responds to distance and height', () => {
    for (const f of [700, 1900, 2140, 2600, 3550]) {
      const urban = empiricalPathLossDb(3, f, 30, 1.5, 'urban');
      const suburban = empiricalPathLossDb(3, f, 30, 1.5, 'suburban');
      const rural = empiricalPathLossDb(3, f, 30, 1.5, 'rural');
      expect(urban).toBeGreaterThan(suburban);
      expect(suburban).toBeGreaterThan(rural);
      expect(rural).toBeGreaterThanOrEqual(freeSpacePathLossDb(3, f));
      expect(empiricalPathLossDb(6, f, 30, 1.5, 'suburban')).toBeGreaterThan(suburban);
      expect(empiricalPathLossDb(3, f, 60, 1.5, 'suburban')).toBeLessThan(suburban);
    }
  });

  it('never drops below free space, even at very short range', () => {
    for (const f of [700, 2140, 3550]) {
      for (const d of [0.02, 0.05, 0.1, 0.3]) {
        for (const env of ['urban', 'suburban', 'rural'] as const) {
          expect(empiricalPathLossDb(d, f, 30, 1.5, env)).toBeGreaterThanOrEqual(freeSpacePathLossDb(d, f) - 1e-9);
        }
      }
    }
  });

  it('gives sane 3GPP values at 3500 MHz', () => {
    const urban1km = empiricalPathLossDb(1, 3500, 25, 1.5, 'urban');
    expect(urban1km).toBeGreaterThan(130);
    expect(urban1km).toBeLessThan(146);
    const rural5km = empiricalPathLossDb(5, 3500, 30, 1.5, 'rural');
    expect(rural5km).toBeGreaterThan(freeSpacePathLossDb(5, 3500) + 5);
    expect(rural5km).toBeLessThan(145);
    // Higher frequency costs more at the same geometry.
    expect(empiricalPathLossDb(2, 3500, 30, 1.5, 'urban')).toBeGreaterThan(empiricalPathLossDb(2, 2140, 30, 1.5, 'urban'));
    expect(empiricalPathLossDb(2, 3800, 30, 1.5, 'urban')).toBeGreaterThan(empiricalPathLossDb(2, 3500, 30, 1.5, 'urban'));
  });

  it('hands over from Hata to the 3GPP model without a step', () => {
    for (const env of ['urban', 'suburban', 'rural'] as const) {
      for (const d of [0.5, 2, 8]) {
        expect(Math.abs(empiricalPathLossDb(d, 2100.5, 30, 1.5, env) - empiricalPathLossDb(d, 2099.5, 30, 1.5, env))).toBeLessThan(0.2);
        expect(Math.abs(empiricalPathLossDb(d, 2300.5, 30, 1.5, env) - empiricalPathLossDb(d, 2299.5, 30, 1.5, env))).toBeLessThan(0.2);
        expect(Math.abs(empiricalPathLossDb(d, 1500.5, 30, 1.5, env) - empiricalPathLossDb(d, 1499.5, 30, 1.5, env))).toBeLessThan(0.2);
        // The two families agree to within a few dB across the hand-over.
        expect(Math.abs(empiricalPathLossDb(d, 2300, 30, 1.5, env) - empiricalPathLossDb(d, 2100, 30, 1.5, env))).toBeLessThan(8);
      }
    }
  });
});

/* -------------------------------------------------------------------------- */

describe('Fresnel zone and knife-edge diffraction', () => {
  it('implements the ITU-R P.526 J(v) approximation', () => {
    expect(knifeEdgeLossDb(-1)).toBe(0);
    expect(knifeEdgeLossDb(-0.78)).toBe(0);
    expect(knifeEdgeLossDb(-0.7)).toBeGreaterThan(0);
    expect(knifeEdgeLossDb(0)).toBeCloseTo(6.03, 1);
    expect(knifeEdgeLossDb(1)).toBeCloseTo(13.93, 1);
    expect(knifeEdgeLossDb(2.4)).toBeCloseTo(20.5, 0);
  });

  it('computes the Fresnel radius and 4/3-Earth bulge', () => {
    expect(fresnelRadiusM(5, 5, 1000)).toBeCloseTo(17.32 * Math.sqrt(25 / 10), 6);
    expect(fresnelRadiusM(0, 10, 1000)).toBe(0);
    expect(earthBulgeM(5, 5)).toBeCloseTo((5000 * 5000) / (2 * (4 / 3) * 6371008.8), 6);
  });

  it('finds heavy loss and negative clearance behind a 200 m ridge', () => {
    const p = profile(10, 201, (d) => 100 + ridge(5, 200)(d));
    const result = computeFresnelAndDiffraction(p.distancesKm, p.elevationsM, 30, 1.5, 2140);
    expect(result.lineOfSightClear).toBe(false);
    expect(result.diffractionLossDb).toBeGreaterThan(25);
    expect(result.minFresnelClearancePct).toBeLessThan(0);
    expect(result.maxObstructionM).toBeGreaterThan(170);
    expect(result.maxObstructionM).toBeLessThan(200);
    expect(result.worstPointDistKm).toBeCloseTo(5, 1);
    expect(result.edges.length).toBeGreaterThanOrEqual(1);
    expect(result.edges[0].distKm).toBeCloseTo(5, 1);
    expect(result.edges[0].nu).toBeGreaterThan(5);

    // Profile points: line of sight joins the two antennas and the Fresnel zone straddles it.
    expect(result.points).toHaveLength(201);
    expect(result.points[0].losM).toBeCloseTo(130, 6);
    expect(result.points[200].losM).toBeCloseTo(101.5, 6);
    expect(result.points[0].distKm).toBe(0);
    expect(result.points[200].distKm).toBeCloseTo(10, 9);
    const mid = result.points[100];
    expect(mid.terrainM).toBe(300);
    expect(mid.fresnelLowerM).toBeLessThan(mid.losM);
    expect(mid.fresnelUpperM).toBeGreaterThan(mid.losM);
    expect(mid.fresnelUpperM - mid.losM).toBeCloseTo(fresnelRadiusM(5, 5, 2140), 6);
    // Earth curvature sags the ray below the straight chord mid-path.
    expect(mid.losM).toBeCloseTo((130 + 101.5) / 2 - earthBulgeM(5, 5), 6);
  });

  it('finds no loss across a clear valley', () => {
    const p = profile(10, 201, (d) => 100 - 80 * Math.sin((Math.PI * d) / 10));
    const result = computeFresnelAndDiffraction(p.distancesKm, p.elevationsM, 30, 1.5, 2140);
    expect(result.lineOfSightClear).toBe(true);
    expect(result.diffractionLossDb).toBeLessThan(0.5);
    expect(result.maxObstructionM).toBe(0);
    expect(result.minFresnelClearancePct).toBeGreaterThan(60);
    expect(result.edges).toHaveLength(0);
  });

  it('treats flat ground as grazing loss the empirical model already includes', () => {
    for (const f of [740, 2140, 3550]) {
      const p = profile(5, 126, () => 250);
      const flat = computeFresnelAndDiffraction(p.distancesKm, p.elevationsM, 30, 1.5, f);
      expect(flat.lineOfSightClear).toBe(true);
      expect(flat.diffractionLossDb).toBeLessThan(6.1);
      expect(Math.abs(flat.diffractionLossDb - embeddedGrazingLossDb(5, 30, 1.5, f))).toBeLessThan(1);
    }
  });

  it('adds loss for each ridge (Epstein-Peterson) and with frequency', () => {
    const one = profile(12, 241, (d) => 100 + ridge(4, 150)(d));
    const two = profile(12, 241, (d) => 100 + ridge(4, 150)(d) + ridge(8, 150)(d));
    const single = computeFresnelAndDiffraction(one.distancesKm, one.elevationsM, 30, 1.5, 2140);
    const double = computeFresnelAndDiffraction(two.distancesKm, two.elevationsM, 30, 1.5, 2140);
    expect(double.edges).toHaveLength(2);
    expect(double.diffractionLossDb).toBeGreaterThan(single.diffractionLossDb + 10);

    const low = computeFresnelAndDiffraction(one.distancesKm, one.elevationsM, 30, 1.5, 740);
    expect(single.diffractionLossDb).toBeGreaterThan(low.diffractionLossDb);
  });

  it('counts a broad rounded hill as one obstacle, not one per sample', () => {
    const p = profile(10, 401, (d) => 100 + 120 * Math.exp(-(((d - 5) / 1.2) ** 2)));
    const result = computeFresnelAndDiffraction(p.distancesKm, p.elevationsM, 30, 1.5, 2140);
    expect(result.edges.length).toBeLessThanOrEqual(3);
    expect(result.diffractionLossDb).toBeGreaterThan(20);
    expect(result.diffractionLossDb).toBeLessThan(60);
  });

  it('blocks a long path over smooth ground with the Earth bulge', () => {
    const near = profile(8, 161, () => 0);
    const far = profile(60, 241, () => 0);
    expect(computeFresnelAndDiffraction(near.distancesKm, near.elevationsM, 30, 1.5, 740).lineOfSightClear).toBe(true);
    const beyond = computeFresnelAndDiffraction(far.distancesKm, far.elevationsM, 30, 1.5, 740);
    expect(beyond.lineOfSightClear).toBe(false);
    expect(beyond.diffractionLossDb).toBeGreaterThan(10);
  });

  it('raises the effective antenna height for a hilltop site on long paths only', () => {
    const hilltop = profile(20, 201, (d) => (d < 0.5 ? 400 : 100));
    expect(effectiveTxHeightM(hilltop.distancesKm, hilltop.elevationsM, 30)).toBeCloseTo(330, 0);
    const short = profile(2, 51, (d) => (d < 0.5 ? 400 : 100));
    expect(effectiveTxHeightM(short.distancesKm, short.elevationsM, 30)).toBe(30);
    // A site looking up at rising ground keeps its physical height.
    const rising = profile(20, 201, (d) => 100 + 20 * d);
    expect(effectiveTxHeightM(rising.distancesKm, rising.elevationsM, 30)).toBe(30);
  });
});

/* -------------------------------------------------------------------------- */

describe('logical carriers', () => {
  it('merges adjacent licence blocks of one cell, preserving power density', () => {
    const blocks = [3455, 3465, 3475, 3485, 3495, 3505].map((f) =>
      makeCell({ tech: '5GNR', cellId: 'nr-1', bandMhz: 3500, txFreqMhz: f, bwMhz: 10, eirpDbm: 70, txPowerDbm: 46, antType: 'AAS', azimuthDeg: 30 }),
    );
    const other = makeCell({ tech: '5GNR', cellId: 'nr-2', bandMhz: 3500, txFreqMhz: 3455, bwMhz: 10, eirpDbm: 70, antType: 'AAS', azimuthDeg: 150 });
    const lte = makeCell({ cellId: 'lte-1' });
    const merged = buildLogicalCarriers([...blocks, other, lte]);
    expect(merged).toHaveLength(3);
    const nr = merged.find((m) => m.cell.cellId === 'nr-1')!;
    expect(nr.memberIndexes).toEqual([0, 1, 2, 3, 4, 5]);
    expect(nr.cell.bwMhz).toBe(60);
    expect(nr.cell.txFreqMhz).toBe(3480);
    expect(nr.cell.eirpDbm).toBeCloseTo(70 + 10 * Math.log10(6), 1);
    // Per-resource-element power is unchanged by the merge.
    expect(cellRfParams(nr.cell).eirpPerReDbm).toBeCloseTo(cellRfParams(blocks[0]).eirpPerReDbm, 0);
    expect(merged.find((m) => m.cell.cellId === 'lte-1')!.cell).toBe(lte);
  });

  it('takes the declared width when every record states the whole carrier', () => {
    const records = [3585, 3595, 3605].map((f) =>
      makeCell({ tech: '5GNR', cellId: 'nr-9', bandMhz: 3500, txFreqMhz: f, bwMhz: 30, eirpDbm: 73, antType: 'AAS' }),
    );
    const [carrier] = buildLogicalCarriers(records);
    expect(carrier.cell.bwMhz).toBe(30);
    expect(carrier.cell.eirpDbm).toBe(73);
    expect(carrier.cell.txFreqMhz).toBe(3595);
  });

  it('keeps separate carriers that are not contiguous or have no cell id', () => {
    const apart = [
      makeCell({ tech: '5GNR', cellId: 'x', bandMhz: 3500, txFreqMhz: 3455, bwMhz: 10 }),
      makeCell({ tech: '5GNR', cellId: 'x', bandMhz: 3500, txFreqMhz: 3625, bwMhz: 10 }),
      makeCell({ cellId: '', txFreqMhz: 2140 }),
      makeCell({ cellId: '', txFreqMhz: 2140 }),
    ];
    expect(buildLogicalCarriers(apart)).toHaveLength(4);
  });

  it('restores array gain for AAS filings that list a single element', () => {
    const element = makeCell({ antType: 'AAS', antGainDbi: 7.4, txAntCount: 64, eirpDbm: 50.4 });
    expect(effectiveEirpDbm(element)).toBeCloseTo(50.4 + 10 * Math.log10(64), 6);
    const panel = makeCell({ antType: 'AAS', antGainDbi: 24.8, txAntCount: 64, eirpDbm: 70.8 });
    expect(effectiveEirpDbm(panel)).toBe(70.8);
  });
});

/* -------------------------------------------------------------------------- */

describe('sector signal estimate', () => {
  const lte = makeCell();
  const site = makeSite([lte]);
  const at = (bearing: number, km: number) => destinationPoint(site.lat, site.lng, bearing, km);

  it('converts channel EIRP to per-resource-element power', () => {
    const params = cellRfParams(lte, site);
    expect(params.resourceBlocks).toBe(100);
    expect(params.referenceOffsetDb).toBeCloseTo(10 * Math.log10(1200), 6);
    expect(params.eirpPerReDbm).toBeCloseTo(62 - 30.79, 2);
    const nr = cellRfParams(makeCell({ tech: '5GNR', bandMhz: 3500, txFreqMhz: 3550, bwMhz: 100, dlAllocPct: 75 }));
    expect(nr.scsKhz).toBe(30);
    expect(nr.resourceBlocks).toBe(273);
    expect(nr.referenceOffsetDb).toBeCloseTo(10 * Math.log10(12 * 273), 6);
  });

  it('produces RSRP in the range a phone reports', () => {
    const levels: number[] = [];
    for (const km of [0.3, 0.6, 1, 2, 3]) {
      const p = at(90, km);
      const est = estimateSectorSignal(site, lte, p.lat, p.lng, null, { environment: 'suburban' });
      expect(est.rsrpDbm).toBeGreaterThanOrEqual(-125);
      expect(est.rsrpDbm).toBeLessThanOrEqual(-70);
      expect(est.distanceKm).toBeCloseTo(km, 2);
      expect(est.terrainAvailable).toBe(false);
      levels.push(est.rsrpDbm);
    }
    for (let i = 1; i < levels.length; i++) expect(levels[i]).toBeLessThan(levels[i - 1]);

    // Rural low-band macro reaches much further.
    const low = makeCell({ bandMhz: 700, txFreqMhz: 740, bwMhz: 10, eirpDbm: 60, antHeightM: 45, tiltDeg: -2, vertBwDeg: 12 });
    const lowSite = makeSite([low], { structType: 'T' });
    for (const km of [2, 5, 10, 15]) {
      const p = destinationPoint(lowSite.lat, lowSite.lng, 90, km);
      const est = estimateSectorSignal(lowSite, low, p.lat, p.lng, null, { environment: 'rural' });
      expect(est.rsrpDbm).toBeGreaterThanOrEqual(-125);
      expect(est.rsrpDbm).toBeLessThanOrEqual(-70);
    }
  });

  it('classifies beam alignment and penalises the back lobe', () => {
    const front = at(90, 1);
    const edge = at(90 + 50, 1);
    const back = at(270, 1);
    const main = estimateSectorSignal(site, lte, front.lat, front.lng, null, { environment: 'suburban' });
    const side = estimateSectorSignal(site, lte, edge.lat, edge.lng, null, { environment: 'suburban' });
    const rear = estimateSectorSignal(site, lte, back.lat, back.lng, null, { environment: 'suburban' });
    expect(main.beamAlignment).toBe('Main Beam');
    expect(side.beamAlignment).toBe('Beam Edge');
    expect(rear.beamAlignment).toBe('Side/Back Lobe');
    expect(Math.abs(main.offAxisDeg)).toBeLessThan(0.5);
    expect(main.bearingDeg).toBeCloseTo(90, 0);
    expect(main.rsrpDbm - rear.rsrpDbm).toBeGreaterThan(20);
    expect(main.rsrpDbm).toBeGreaterThan(side.rsrpDbm);
    expect(main.qualityScore).toBeGreaterThan(rear.qualityScore);

    const omni = makeCell({ omni: true, azimuthDeg: null, horizBwDeg: 360 });
    const omniEst = estimateSectorSignal(makeSite([omni]), omni, back.lat, back.lng, null);
    expect(omniEst.beamAlignment).toBe('Omni');
    expect(omniEst.horizontalAttenuationDb).toBe(0);
    expect(omniEst.azimuthDeg).toBeNull();
  });

  it('adds terrain excess for a ridge without double counting flat-ground diffraction', () => {
    const target = at(90, 6);
    const flat = profile(6, 151, () => 300);
    const blocked = profile(6, 151, (d) => 300 + ridge(3, 150)(d));
    const noTerrain = estimateSectorSignal(site, lte, target.lat, target.lng, null, { environment: 'rural' });
    const flatEst = estimateSectorSignal(site, lte, target.lat, target.lng, flat, { environment: 'rural' });
    const ridgeEst = estimateSectorSignal(site, lte, target.lat, target.lng, blocked, { environment: 'rural', includeProfile: true });

    // Flat terrain adds nothing beyond the empirical model.
    expect(Math.abs(flatEst.terrainExcessLossDb)).toBeLessThan(1);
    expect(flatEst.rsrpDbm).toBeCloseTo(noTerrain.rsrpDbm, 0);
    expect(flatEst.lineOfSightClear).toBe(true);
    expect(flatEst.terrainAvailable).toBe(true);

    expect(ridgeEst.lineOfSightClear).toBe(false);
    expect(ridgeEst.minFresnelClearancePct).toBeLessThan(0);
    expect(ridgeEst.terrainExcessLossDb).toBeGreaterThan(15);
    expect(flatEst.rsrpDbm - ridgeEst.rsrpDbm).toBeGreaterThan(15);
    expect(ridgeEst.totalPathLossDb).toBeCloseTo(ridgeEst.empiricalLossDb + ridgeEst.terrainExcessLossDb, 0);
    expect(ridgeEst.profile).toHaveLength(151);
    expect(flatEst.profile).toBeUndefined();
  });

  it('adds building penetration for indoor systems', () => {
    const target = at(90, 0.4);
    const outdoor = estimateSectorSignal(site, lte, target.lat, target.lng, null, { environment: 'urban' });
    const indoorSite = makeSite([lte], { siteType: 'I' });
    const indoor = estimateSectorSignal(indoorSite, lte, target.lat, target.lng, null, { environment: 'urban' });
    expect(outdoor.rsrpDbm - indoor.rsrpDbm).toBeCloseTo(18, 0);
  });

  it('agrees with the fast pre-ranking budget on smooth ground', () => {
    const target = at(90, 2);
    const full = estimateSectorSignal(site, lte, target.lat, target.lng, null, { environment: 'suburban' });
    const quick = quickRsrpDbm(cellRfParams(lte, site), 2, 90, 'suburban');
    expect(Math.abs(full.rsrpDbm - quick)).toBeLessThan(3);
  });

  it('infers the environment from site density or structure', () => {
    expect(inferEnvironment(null, 20)).toBe('urban');
    expect(inferEnvironment(null, 6)).toBe('suburban');
    expect(inferEnvironment(null, 1)).toBe('rural');
    expect(inferEnvironment(makeSite([lte], { structType: 'R' }))).toBe('urban');
    expect(inferEnvironment(makeSite([makeCell({ antHeightM: 80 })]))).toBe('rural');
  });
});

/* -------------------------------------------------------------------------- */

describe('quality score and throughput', () => {
  const nr = cellRfParams(
    makeCell({ tech: '5GNR', bandMhz: 3500, txFreqMhz: 3550, bwMhz: 100, dlAllocPct: 75, antType: 'AAS', txAntCount: 64, rxAntCount: 64, eirpDbm: 76 }),
  );
  const lte700 = cellRfParams(makeCell({ tech: 'LTE', bandMhz: 700, txFreqMhz: 740, bwMhz: 5, txAntCount: 2, rxAntCount: 2 }));

  it('rates 100 MHz 3.5 GHz 5G NR on an AAS above 5 MHz 700 MHz LTE at equal RSRP', () => {
    for (const rsrp of [-80, -95, -110]) {
      const wide = evaluateLinkQuality(nr, rsrp, { sirCeilingDb: 20 });
      const narrow = evaluateLinkQuality(lte700, rsrp, { sirCeilingDb: 20 });
      expect(wide.qualityScore).toBeGreaterThan(narrow.qualityScore);
      expect(wide.estDownlinkMbps.typical).toBeGreaterThan(narrow.estDownlinkMbps.typical * 5);
      expect(wide.estDownlinkMbps.peak).toBeGreaterThan(narrow.estDownlinkMbps.peak);
      expect(wide.mimoLayers).toBeGreaterThanOrEqual(narrow.mimoLayers);
    }
    const strong = evaluateLinkQuality(nr, -80, { sirCeilingDb: 24 });
    expect(strong.qualityTier).toBe('Excellent');
    expect(strong.mimoLayers).toBe(4);
    expect(strong.estDownlinkMbps.peak).toBeGreaterThan(500);
    expect(strong.estDownlinkMbps.peak).toBeLessThan(2500);
    // Low-band handsets receive two layers at most.
    expect(evaluateLinkQuality(lte700, -80, { sirCeilingDb: 24 }).mimoLayers).toBeLessThanOrEqual(2);
  });

  it('ranks technologies 5G NR > 5G DSS > LTE > HSPA > GSM on the same channel', () => {
    const peak = (tech: Parameters<typeof makeCell>[0] extends infer _ ? '5GNR' | '5GDSS' | 'LTE' | 'HSPA' | 'GSM' : never) =>
      estimateThroughput(cellRfParams(makeCell({ tech, bwMhz: 10, txAntCount: 4 })), 20).peak;
    expect(peak('5GNR')).toBeGreaterThan(peak('5GDSS'));
    expect(peak('5GDSS')).toBeGreaterThan(peak('LTE'));
    expect(peak('LTE')).toBeGreaterThan(peak('HSPA'));
    expect(peak('HSPA')).toBeGreaterThan(peak('GSM'));
    // LTE 20 MHz 4x4 at a strong SINR lands near real-world peak rates.
    const lte20 = estimateThroughput(cellRfParams(makeCell({ bwMhz: 20, txAntCount: 4 })), 25).peak;
    expect(lte20).toBeGreaterThan(100);
    expect(lte20).toBeLessThan(400);
  });

  it('scales with bandwidth, MIMO order, downlink share and SINR', () => {
    const base = makeCell({ tech: '5GNR', bandMhz: 3500, txFreqMhz: 3550, bwMhz: 40, dlAllocPct: 75, txAntCount: 4 });
    const tp = (o: Parameters<typeof makeCell>[0], sinr = 20) => estimateThroughput(cellRfParams({ ...base, ...o }), sinr).peak;
    expect(tp({ bwMhz: 80 })).toBeGreaterThan(tp({}) * 1.9);
    expect(tp({ txAntCount: 1 })).toBeLessThan(tp({}));
    expect(tp({ dlAllocPct: 50 })).toBeLessThan(tp({}));
    expect(tp({}, 5)).toBeLessThan(tp({}, 20));
    expect(tp({ antType: 'AAS', txAntCount: 64 })).toBeGreaterThan(tp({}));
  });

  it('reports no service below the sensitivity floor', () => {
    const dead = evaluateLinkQuality(lte700, -135);
    expect(dead.qualityTier).toBe('No Signal');
    expect(dead.qualityScore).toBe(0);
    expect(dead.estDownlinkMbps.peak).toBe(0);
    expect(dead.speedTier).toBe('None');
    const edge = evaluateLinkQuality(lte700, -122);
    expect(edge.qualityTier).toBe('Weak');
    expect(edge.qualityScore).toBeGreaterThan(0);
  });

  it('lowers SINR with co-channel interference', () => {
    const clean = estimateSinrDb(lte700, -90, { sirCeilingDb: 30 });
    const interfered = estimateSinrDb(lte700, -90, { interferenceDbm: -92, sirCeilingDb: 30 });
    expect(clean).toBeGreaterThan(25);
    // Equal-ish interferer at 50 % load: SIR = 2 + 3 dB.
    expect(interfered).toBeCloseTo(5, 0);
    // Noise-limited at the cell edge regardless of the ceiling.
    expect(estimateSinrDb(lte700, -120, { sirCeilingDb: 30 })).toBeLessThan(8);
  });
});

/* -------------------------------------------------------------------------- */

describe('carriers and bands', () => {
  it('expands Bell and Telus across the shared network', () => {
    expect(expandCarriersWithMocn(['bell'], true)).toEqual(['bell', 'telus']);
    expect(expandCarriersWithMocn(['telus'], true)).toEqual(['telus', 'bell']);
    expect(expandCarriersWithMocn(['bell', 'telus'], true)).toEqual(['bell', 'telus']);
    expect(expandCarriersWithMocn(['rogers', 'bell'], true)).toEqual(['rogers', 'bell', 'telus']);
    expect(expandCarriersWithMocn(['rogers'], true)).toEqual(['rogers']);
    expect(expandCarriersWithMocn(['bell'], false)).toEqual(['bell']);
    expect(expandCarriersWithMocn(['bell', 'bell', 'rogers'], false)).toEqual(['bell', 'rogers']);
    expect(expandCarriersWithMocn([], true)).toEqual([]);
  });

  it('answers who a cell can serve', () => {
    expect(cellServesCarriers('telus', ['bell'], true)).toBe(true);
    expect(cellServesCarriers('telus', ['bell'], false)).toBe(false);
    expect(cellServesCarriers('rogers', ['bell'], true)).toBe(false);
    expect(isMocnServed('bell', 'telus')).toBe(true);
    expect(isMocnServed('bell', 'bell')).toBe(false);
    expect(isMocnServed('rogers', 'telus')).toBe(false);
  });

  it('keeps fixed wireless apart from the carrier that owns it', () => {
    const seaside = makeFwaCell();
    const whi = makeFwaCell({ carrier: 'bell', licensee: 'Bell Mobility Inc.', fwaNetwork: 'Bell Wireless Home Internet' });
    const xplore = makeFwaCell({ carrier: 'other', licensee: 'Xplore Inc.', fwaNetwork: 'Xplore' });
    const wisp = makeFwaCell({ carrier: 'other', licensee: 'ABC Internet Inc,', fwaNetwork: 'Fixed wireless' });
    const dow = makeFwaCell({ carrier: 'other', licensee: 'Dow Chemical Canada ULC', fwaNetwork: 'Private network' });

    expect(cellColor(seaside)).toBe(FWA_COLOR);
    expect(cellColor(makeCell({ carrier: 'rogers' }))).toBe(CARRIERS.rogers.color);
    expect(Object.values(CARRIERS).every((c) => c.color !== FWA_COLOR)).toBe(true);
    expect(contrastRatio(FWA_COLOR, '#FFFFFF')).toBeGreaterThanOrEqual(4.5);

    expect(fwaOperatorLabel(seaside)).toBe('Seaside Wireless (owned by Rogers)');
    expect(fwaOperatorLabel(whi)).toBe('Bell Wireless Home Internet');
    expect(fwaOperatorLabel(xplore)).toBe('Xplore');
    expect(fwaOperatorLabel(wisp)).toBe('ABC Internet Inc');
    expect(fwaOperatorLabel(dow)).toBe('Dow Chemical Canada ULC');
    expect(fwaOperatorLabels([makeCell(), xplore, seaside, xplore])).toEqual(['Xplore', 'Seaside Wireless (owned by Rogers)']);
    for (const label of fwaOperatorLabels([seaside, whi])) expect(label).not.toMatch(/Fido|Chatr|Virgin|Lucky/);

    expect(fwaSiteLabel('Seaside Wireless')).toBe('Fixed wireless: Seaside Wireless');
    expect(fwaSiteLabel('Fixed wireless')).toBe('Fixed wireless');
    expect(fwaSiteLabel('Private network')).toBe('Private network');
    expect(fwaSiteLabel(undefined)).toBe('Fixed wireless');
    expect(fwaCellHint(whi)).toBe('Bell Wireless Home Internet: fixed wireless, not for phones');
    expect(fwaCellHint(dow)).toBe('Dow Chemical Canada ULC: private network, not for phones');

    // Summary cells: mobile ones on a mixed tower, everything on a fixed-wireless-only site.
    const mixed = makeSite([makeCell(), whi]);
    expect(mixed.cells.filter(isSummaryCell(mixed))).toEqual([mixed.cells[0]]);
    const only = makeSite([seaside, xplore]);
    expect(only.cells.filter(isSummaryCell(only))).toHaveLength(2);
  });

  it('describes every carrier with a distinct, legible colour', () => {
    const ids: CarrierId[] = ['bell', 'rogers', 'telus', 'videotron', 'sasktel', 'eastlink', 'tbaytel', 'cogeco', 'sogetel', 'other'];
    expect([...CARRIER_IDS].sort()).toEqual([...ids].sort());
    const colours = new Set<string>();
    for (const id of ids) {
      const meta = CARRIERS[id];
      expect(meta.name.length).toBeGreaterThan(0);
      expect(meta.color).toMatch(/^#[0-9A-F]{6}$/);
      expect(contrastRatio(meta.color, meta.onColor)).toBeGreaterThanOrEqual(4.5);
      // Visible against a light basemap.
      expect(contrastRatio(meta.color, '#FFFFFF')).toBeGreaterThanOrEqual(3);
      colours.add(meta.color);
    }
    expect(colours.size).toBe(ids.length);
    expect(CARRIERS.bell.flankers).toEqual(['Virgin Plus', 'Lucky Mobile']);
    expect(CARRIERS.rogers.flankers).toEqual(['Fido', 'Chatr']);
    expect(CARRIERS.telus.flankers).toEqual(['Koodo', 'Public Mobile']);
    expect(CARRIERS.videotron.flankers).toEqual(['Freedom Mobile', 'Fizz']);
    expect(CARRIERS.sasktel.flankers).toEqual(['Lüm Mobile']);
  });

  it('describes every band bucket', () => {
    expect(BAND_LIST).toEqual([600, 700, 850, 1900, 2100, 2300, 2600, 3500, 3800]);
    expect(BANDS[600].bands3gpp).toBe('n71 / B71');
    expect(BANDS[700].bands3gpp).toContain('B12/13/17');
    expect(BANDS[3500].bands3gpp).toBe('n78/n77 / B42/43');
    expect(BANDS[600].group).toBe('low');
    expect(BANDS[2100].group).toBe('mid');
    expect(BANDS[3800].group).toBe('high');
    expect(new Set(BAND_LIST.map((b) => BANDS[b].color)).size).toBe(9);
    for (const b of BAND_LIST) {
      const range = BANDS[b].typicalRangeKm;
      expect(range.rural).toBeGreaterThan(range.suburban);
      expect(range.suburban).toBeGreaterThan(range.urban);
    }
    expect(BANDS[700].typicalRangeKm.rural).toBeGreaterThan(BANDS[3500].typicalRangeKm.rural);
  });

  it('assigns 3GPP numerology', () => {
    expect(numerologyFor('LTE', 2100, 20)).toMatchObject({ scsKhz: 15, resourceBlocks: 100, occupiedBwMhz: 18 });
    expect(numerologyFor('LTE', 700, 5).resourceBlocks).toBe(25);
    expect(numerologyFor('5GNR', 3500, 100, 75)).toMatchObject({ scsKhz: 30, resourceBlocks: 273 });
    expect(numerologyFor('5GNR', 3500, 60, 75).resourceBlocks).toBe(162);
    expect(numerologyFor('5GNR', 600, 10)).toMatchObject({ scsKhz: 15, resourceBlocks: 52 });
    expect(numerologyFor('5GDSS', 2100, 20).resourceBlocks).toBe(100);
    expect(numerologyFor('HSPA', 850, 5).ofdm).toBe(false);
  });

  it('labels ISED site and structure codes', () => {
    expect(siteTypeLabel('O')).toBe('Outdoor');
    expect(siteTypeLabel('I')).toBe('Indoor');
    expect(siteTypeLabel('U')).toBe('Underground');
    expect(structureTypeLabel('T')).toBe('Tower');
    expect(structureTypeLabel('R')).toBe('Rooftop');
    expect(structureTypeLabel('P')).toBe('Utility pole');
    expect(structureTypeLabel('?')).toBe('Unknown structure');
  });
});

/* -------------------------------------------------------------------------- */

describe('terrain tiles', () => {
  it('decodes Terrarium elevations', () => {
    expect(Array.from(decodeTerrariumRgba([128, 0, 0, 255]))).toEqual([0]);
    expect(decodeTerrariumRgba([134, 45, 128, 255])[0]).toBeCloseTo(134 * 256 + 45 + 0.5 - 32768, 6);
    expect(decodeTerrariumRgba(new Uint8ClampedArray([127, 255, 0, 255]))[0]).toBe(-1);
    for (const elevation of [-420.5, 0, 12.25, 1581.5, 5959]) {
      const [r, g, b] = encodeTerrariumRgb(elevation);
      expect(decodeTerrariumRgba([r, g, b, 255])[0]).toBeCloseTo(elevation, 2);
    }
    expect(decodeTerrariumRgba(new Uint8ClampedArray(256 * 256 * 4))).toHaveLength(65536);
  });

  it('maps coordinates to Web Mercator tiles', () => {
    expect(lngLatToTile(0, 0, 0)).toEqual({ x: 0, y: 0 });
    expect(lngLatToTile(45, -90, 1)).toEqual({ x: 0, y: 0 });
    expect(lngLatToTile(-45, 90, 1)).toEqual({ x: 1, y: 1 });
    // Toronto at z12 (cross-checked against the standard slippy-map formula).
    const lat = 43.6532;
    const lng = -79.3832;
    const n = 2 ** 12;
    const x = Math.floor(((lng + 180) / 360) * n);
    const y = Math.floor(((1 - Math.asinh(Math.tan((lat * Math.PI) / 180)) / Math.PI) / 2) * n);
    expect(lngLatToTile(lat, lng, 12)).toEqual({ x, y });
    expect(lngLatToWorldPixel(0, 0, 3)).toEqual({ x: 1024, y: 1024 });
  });

  it('picks a zoom that bounds the tile count', () => {
    expect(chooseTerrainZoom(50, 5, 12, 24)).toBe(12);
    expect(chooseTerrainZoom(50, 30, 12, 24)).toBeLessThan(12);
    expect(chooseTerrainZoom(50, 30, 12, 24)).toBeGreaterThanOrEqual(9);
  });

  it('interpolates bilinearly, including across tile seams', async () => {
    // Elevation linear in world-pixel space is reproduced exactly by bilinear interpolation.
    const zoom = 12;
    const plane = (lat: number, lng: number) => {
      const p = lngLatToWorldPixel(lat, lng, zoom);
      return 500 + 0.37 * (p.x - 760000) - 0.21 * (p.y - 1390000);
    };
    const store = syntheticTerrain(plane);
    for (const [lat, lng] of [
      [51.0, -114.0],
      [51.0437, -114.0712],
      [50.9566, -113.9063], // close to a tile corner
      [51.1, -113.8],
    ]) {
      const expected = plane(lat, lng);
      expect(await store.sampleElevation(lat, lng, zoom)).toBeCloseTo(expected, 2);
    }
  });

  it('caches tiles with LRU eviction and shares in-flight requests', async () => {
    const loads: string[] = [];
    const store = new TerrainStore({
      maxTiles: 4,
      loader: syntheticTileLoader(() => 100, (z, x, y) => loads.push(`${z}/${x}/${y}`)),
    });
    const [a, b] = await Promise.all([store.getTile(10, 200, 340), store.getTile(10, 200, 340)]);
    expect(a).toBe(b);
    expect(loads).toHaveLength(1);
    await store.getTile(10, 200, 340);
    expect(loads).toHaveLength(1);

    for (let x = 201; x <= 205; x++) await store.getTile(10, x, 340);
    expect(store.cachedTileCount).toBe(4);
    expect(loads).toHaveLength(6);
    // The first tile was evicted and is fetched again on demand.
    await store.getTile(10, 200, 340);
    expect(loads).toHaveLength(7);
  });

  it('samples elevation profiles along a path', async () => {
    const store = syntheticTerrain((_lat, lng) => 1000 + 100 * eastKm(lng, LNG0, LAT0));
    const end = destinationPoint(LAT0, LNG0, 90, 8);
    const p = await store.sampleElevationProfile(LAT0, LNG0, end.lat, end.lng, 41, 12);
    expect(p.terrainAvailable).toBe(true);
    expect(p.distancesKm).toHaveLength(41);
    expect(p.elevationsM).toHaveLength(41);
    expect(p.distancesKm[0]).toBe(0);
    expect(p.distancesKm[40]).toBeCloseTo(8, 6);
    expect(p.elevationsM[0]).toBeCloseTo(1000, 0);
    expect(p.elevationsM[40]).toBeCloseTo(1800, -1);
    for (let i = 1; i < 41; i++) expect(p.elevationsM[i]).toBeGreaterThan(p.elevationsM[i - 1]);
  });

  it('falls back safely when tiles cannot be loaded', async () => {
    let attempts = 0;
    const store = new TerrainStore({
      loader: async () => {
        attempts++;
        throw new Error('offline');
      },
    });
    expect(await store.sampleElevation(LAT0, LNG0, 12)).toBeNull();
    const p = await store.sampleElevationProfile(LAT0, LNG0, LAT0 + 0.05, LNG0, 16, 12);
    expect(p.terrainAvailable).toBe(false);
    expect(p.elevationsM.every((e) => e === 0)).toBe(true);
    // Failures are remembered briefly instead of being retried on every sample.
    const before = attempts;
    await store.sampleElevation(LAT0, LNG0, 12);
    expect(attempts).toBe(before);

    // The default network loader resolves to null where PNG decoding is unavailable (as in Node).
    expect(await new TerrainStore().getTile(12, 750, 1370)).toBeNull();
  });

  it('clamps sea floor to the water surface', async () => {
    const store = syntheticTerrain(() => -35);
    expect(await store.sampleElevation(49.2, -123.4, 11)).toBe(0);
  });
});

/* -------------------------------------------------------------------------- */

describe('tower heatmap', () => {
  const sector = makeCell({ azimuthDeg: 90, eirpDbm: 62 });
  const site = makeSite([
    sector,
    makeCell({ azimuthDeg: 210 }),
    makeCell({ azimuthDeg: 330 }),
    makeCell({ carrier: 'rogers', azimuthDeg: 90, bandMhz: 700, txFreqMhz: 740, bwMhz: 10, eirpDbm: 59, vertBwDeg: 12, tiltDeg: -3 }),
  ]);
  const flat = () => syntheticTerrain(() => 1000);
  // A 250 m wall running north-south, 2 km east of the tower.
  const wall = () => syntheticTerrain((_lat, lng) => 1000 + (Math.abs(eastKm(lng, LNG0, LAT0) - 2) < 0.3 ? 250 : 0));

  const alphaAt = (result: Awaited<ReturnType<typeof computeTowerHeatmap>>, eastFrac: number, northFrac: number) => {
    const i = Math.min(result.width - 1, Math.floor(((eastFrac + 1) / 2) * result.width));
    const j = Math.min(result.height - 1, Math.floor(((1 - northFrac) / 2) * result.height));
    return result.rgba[(j * result.width + i) * 4 + 3];
  };

  it('renders an RGBA raster with geographic bounds', async () => {
    const result = await computeTowerHeatmap({ site, radiusKm: 5, gridSize: 140 }, { terrain: flat() });
    expect(result.width).toBe(140);
    expect(result.height).toBe(140);
    expect(result.rgba).toBeInstanceOf(Uint8ClampedArray);
    expect(result.rgba).toHaveLength(140 * 140 * 4);
    expect(result.maxRadiusKm).toBe(5);
    expect(result.mode).toBe('rsrp');
    expect(result.terrainAvailable).toBe(true);
    expect(result.terrainZoom).toBe(12);
    expect(result.empty).toBe(false);
    expect(result.carrierCount).toBe(4);
    expect(result.computeMs).toBeGreaterThanOrEqual(0);

    const [west, south, east, north] = result.bounds;
    expect(haversineKm(LAT0, west, LAT0, east)).toBeCloseTo(10, 2);
    expect(haversineKm(south, LNG0, north, LNG0)).toBeCloseTo(10, 4);
    expect((west + east) / 2).toBeCloseTo(LNG0, 9);
    expect(heatmapImageCoordinates(result.bounds)).toEqual([
      [west, north],
      [east, north],
      [east, south],
      [west, south],
    ]);

    // Signal near the tower, nothing outside the analysed circle.
    expect(alphaAt(result, 0.05, 0.05)).toBeGreaterThan(150);
    expect(alphaAt(result, 0.97, 0.97)).toBe(0);
    expect(alphaAt(result, -0.97, 0.97)).toBe(0);
    // Stronger in front of the 2100 MHz sector than far out.
    expect(alphaAt(result, 0.15, 0)).toBeGreaterThan(alphaAt(result, 0.9, 0));
  });

  it('shadows the ground behind a ridge', async () => {
    const request = { site, radiusKm: 5, gridSize: 120, bandFilter: [2100 as const] };
    const open = await computeTowerHeatmap(request, { terrain: flat() });
    const blocked = await computeTowerHeatmap(request, { terrain: wall() });
    // In front of the wall the two agree; behind it the signal collapses.
    expect(Math.abs(alphaAt(open, 0.2, 0) - alphaAt(blocked, 0.2, 0))).toBeLessThan(12);
    expect(alphaAt(open, 0.7, 0)).toBeGreaterThan(0);
    expect(alphaAt(blocked, 0.7, 0)).toBeLessThan(alphaAt(open, 0.7, 0));
    // West of the tower nothing changed.
    expect(Math.abs(alphaAt(open, -0.5, 0.1) - alphaAt(blocked, -0.5, 0.1))).toBeLessThan(6);
  });

  it('supports the quality ramp and carrier / band filters', async () => {
    const quality = await computeTowerHeatmap({ site, radiusKm: 4, gridSize: 96, mode: 'quality' }, { terrain: flat() });
    expect(quality.mode).toBe('quality');
    expect(alphaAt(quality, 0.1, 0)).toBeGreaterThan(100);

    const rogersOnly = await computeTowerHeatmap({ site, radiusKm: 4, gridSize: 96, carrierFilter: ['rogers'] }, { terrain: flat() });
    expect(rogersOnly.carrierCount).toBe(1);
    // Rogers has no sector facing west, so its back lobe is weaker there than Bell's 330°/210° sectors.
    const all = await computeTowerHeatmap({ site, radiusKm: 4, gridSize: 96 }, { terrain: flat() });
    expect(alphaAt(rogersOnly, -0.6, 0)).toBeLessThan(alphaAt(all, -0.6, 0));

    const none = await computeTowerHeatmap({ site, radiusKm: 4, gridSize: 64, carrierFilter: ['sasktel'] }, { terrain: flat() });
    expect(none.empty).toBe(true);
    expect(none.rgba.every((v) => v === 0)).toBe(true);
  });

  it('leaves fixed wireless cells out of a mobile tower\'s coverage', async () => {
    // Bell Wireless Home Internet panel on the same tower, stronger than any mobile sector.
    const whi = makeFwaCell({ carrier: 'bell', licensee: 'Bell Mobility Inc.', fwaNetwork: 'Bell Wireless Home Internet', azimuthDeg: 210, eirpDbm: 72, cellId: 'whi' });
    const mixed = makeSite([...site.cells, whi]);
    expect(mixed.hasMobile && mixed.hasFwa && !mixed.fwaOnly).toBe(true);
    expect(mixed.bands).toEqual(site.bands);

    const request = { radiusKm: 5, gridSize: 96 };
    const mobile = await computeTowerHeatmap({ site, ...request }, { terrain: flat() });
    const result = await computeTowerHeatmap({ site: mixed, ...request }, { terrain: flat() });
    expect(result.carrierCount).toBe(4);
    expect(result.rgba).toEqual(mobile.rgba);

    // The only 3500 MHz cell on the tower is fixed wireless, so there is no 3500 MHz mobile coverage to draw.
    const fwaBand = await computeTowerHeatmap({ site: mixed, ...request, bandFilter: [3500] }, { terrain: flat() });
    expect(fwaBand.empty).toBe(true);
  });

  it('still computes coverage for a fixed-wireless-only site', async () => {
    const seaside = makeSite(
      [
        makeFwaCell({ azimuthDeg: 90, cellId: 's1' }),
        makeFwaCell({ azimuthDeg: 270, bandMhz: 3800, txFreqMhz: 3660, rxFreqMhz: 3660, cellId: 's2' }),
      ],
      { id: 'seaside-whitehead' },
    );
    expect(seaside.fwaOnly).toBe(true);
    expect(seaside.primaryCarrier).toBe('rogers');

    const result = await computeTowerHeatmap({ site: seaside, radiusKm: 3, gridSize: 96 }, { terrain: flat() });
    expect(result.empty).toBe(false);
    expect(result.carrierCount).toBe(2);
    expect(alphaAt(result, 0.1, 0)).toBeGreaterThan(0);
    expect(alphaAt(result, -0.1, 0)).toBeGreaterThan(0);

    const east = await computeTowerHeatmap({ site: seaside, radiusKm: 3, gridSize: 96, bandFilter: [3500] }, { terrain: flat() });
    expect(east.carrierCount).toBe(1);
    expect(alphaAt(east, 0.3, 0)).toBeGreaterThan(alphaAt(east, -0.3, 0));
  });

  it('degrades to smooth ground when terrain is unavailable', async () => {
    const offline = new TerrainStore({ loader: async () => null });
    const result = await computeTowerHeatmap({ site, radiusKm: 3, gridSize: 64 }, { terrain: offline });
    expect(result.terrainAvailable).toBe(false);
    expect(result.terrainZoom).toBeNull();
    expect(alphaAt(result, 0.1, 0)).toBeGreaterThan(100);
  });

  it('stops when cancelled', async () => {
    let polls = 0;
    const pending = computeTowerHeatmap(
      { site, radiusKm: 5 },
      { terrain: flat(), isCancelled: () => ++polls > 2, yieldToEventLoop: async () => undefined },
    );
    await expect(pending).rejects.toBeInstanceOf(RfCancelledError);
    await pending.catch((e) => expect(isRfCancelled(e)).toBe(true));
  });

  it('computes a 140 px heatmap quickly once tiles are cached', async () => {
    const terrain = wall();
    const busy = makeSite(
      [0, 120, 240].flatMap((az) => [
        makeCell({ azimuthDeg: az, bandMhz: 700, txFreqMhz: 740, bwMhz: 10 }),
        makeCell({ azimuthDeg: az, bandMhz: 1900, txFreqMhz: 1960 }),
        makeCell({ azimuthDeg: az, bandMhz: 2100 }),
        makeCell({ azimuthDeg: az, bandMhz: 2600, txFreqMhz: 2650, antHeightM: 34 }),
        makeCell({ azimuthDeg: az, tech: '5GNR', bandMhz: 3500, txFreqMhz: 3550, bwMhz: 60, antType: 'AAS', txAntCount: 64, eirpDbm: 74, dlAllocPct: 75, antHeightM: 36 }),
        makeCell({ carrier: 'rogers', azimuthDeg: az + 40, bandMhz: 700, txFreqMhz: 750, bwMhz: 10, antHeightM: 26 }),
        makeCell({ carrier: 'rogers', azimuthDeg: az + 40, bandMhz: 2100, txFreqMhz: 2160, antHeightM: 26 }),
      ]),
    );
    await computeTowerHeatmap({ site: busy, radiusKm: 6 }, { terrain });
    const rsrp = await computeTowerHeatmap({ site: busy, radiusKm: 6 }, { terrain });
    const quality = await computeTowerHeatmap({ site: busy, radiusKm: 6, mode: 'quality' }, { terrain });
    expect(rsrp.carrierCount).toBe(21);
    // Generous bounds for shared CI hardware; typical is well under 100 ms.
    expect(rsrp.computeMs).toBeLessThan(1500);
    expect(quality.computeMs).toBeLessThan(2000);
  });

  it('exposes ramps for legends and suggests a radius', () => {
    for (const mode of ['rsrp', 'quality'] as const) {
      const ramp = HEATMAP_RAMPS[mode];
      const values = ramp.stops.map((s) => s.value);
      expect(values).toEqual([...values].sort((a, b) => a - b));
      expect(values[0]).toBe(ramp.min);
      expect(values[values.length - 1]).toBe(ramp.max);
      expect(rampColor(mode, ramp.min - 10)[3]).toBe(0);
      expect(rampColor(mode, ramp.max + 10)).toEqual([...ramp.stops[ramp.stops.length - 1].rgba]);
      // Opacity never decreases as the signal improves.
      const alphas = ramp.stops.map((s) => s.rgba[3]);
      expect(alphas).toEqual([...alphas].sort((a, b) => a - b));
    }
    const lowBand = makeSite([makeCell({ bandMhz: 700, txFreqMhz: 740, antHeightM: 60 })]);
    const cBand = makeSite([makeCell({ bandMhz: 3500, txFreqMhz: 3550, antHeightM: 25 })], { structType: 'R' });
    expect(suggestHeatmapRadiusKm(lowBand)).toBeGreaterThan(suggestHeatmapRadiusKm(cBand));
    expect(suggestHeatmapRadiusKm(cBand)).toBeGreaterThanOrEqual(1);
  });
});

/* -------------------------------------------------------------------------- */

describe('pin analysis', () => {
  const pin = { lat: LAT0, lng: LNG0 };
  const siteAt = (id: string, bearingFromPin: number, km: number, cells: ReturnType<typeof makeCell>[]) => {
    const p = destinationPoint(pin.lat, pin.lng, bearingFromPin, km);
    return makeSite(cells, { id, lat: p.lat, lng: p.lng });
  };
  // Azimuth that points a sector back at the pin.
  const facing = (bearingFromPin: number) => (bearingFromPin + 180) % 360;

  const bellSite = siteAt('bell-west', 270, 1.2, [
    makeCell({ carrier: 'bell', azimuthDeg: facing(270), bandMhz: 2100, cellId: 'b1' }),
    makeCell({ carrier: 'bell', azimuthDeg: facing(270), bandMhz: 700, txFreqMhz: 740, bwMhz: 10, eirpDbm: 59, cellId: 'b2' }),
    makeCell({ carrier: 'bell', azimuthDeg: facing(270) + 120, bandMhz: 2100, cellId: 'b3' }),
  ]);
  const rogersSite = siteAt('rogers-north', 0, 2.5, [
    makeCell({ carrier: 'rogers', azimuthDeg: facing(0), bandMhz: 2100, txFreqMhz: 2165, cellId: 'r1' }),
    makeCell({ carrier: 'rogers', azimuthDeg: facing(0), tech: '5GNR', bandMhz: 3500, txFreqMhz: 3550, bwMhz: 60, antType: 'AAS', txAntCount: 64, eirpDbm: 75, dlAllocPct: 75, cellId: 'r2' }),
  ]);
  const telusSite = siteAt('telus-east', 90, 4, [
    makeCell({ carrier: 'telus', azimuthDeg: facing(90), bandMhz: 1900, txFreqMhz: 1960, cellId: 't1' }),
  ]);
  const farSite = siteAt('rogers-far', 180, 60, [makeCell({ carrier: 'rogers', azimuthDeg: 0, cellId: 'far' })]);
  const sites = [bellSite, rogersSite, telusSite, farSite];
  const flat = () => syntheticTerrain(() => 900);

  it('returns the top sectors and the best sector per carrier', async () => {
    const result = await analyzePinLocation({ ...pin, sites }, { terrain: flat() });
    expect(result.sitesInRange).toBe(3);
    expect(result.candidateSites).toBe(3);
    expect(result.sectorsEvaluated).toBe(6);
    expect(result.terrainAvailable).toBe(true);
    expect(result.groundElevationM).toBeCloseTo(900, 0);
    expect(result.environment).toBe('rural');

    expect(result.best).toBe(result.sectors[0]);
    const scores = result.sectors.map((s) => s.qualityScore);
    expect(scores).toEqual([...scores].sort((a, b) => b - a));
    for (const s of result.sectors) {
      expect(s.rsrpDbm).toBeLessThanOrEqual(-40);
      expect(s.profile!.length).toBeGreaterThan(10);
      expect(s.terrainAvailable).toBe(true);
    }

    expect(Object.keys(result.bestByCarrier).sort()).toEqual(['bell', 'rogers', 'telus']);
    const bell = result.bestByCarrier.bell!;
    expect(bell.best.siteId).toBe('bell-west');
    expect(bell.best.beamAlignment).toBe('Main Beam');
    expect(bell.viaMocn).toBe(false);
    expect(bell.aggregate.carriers).toBe(2);
    expect(bell.aggregate.typicalMbps).toBeGreaterThan(bell.best.estDownlinkMbps.typical);

    // A Telus subscriber is better served by the nearer Bell site through the shared network.
    const telus = result.bestByCarrier.telus!;
    expect(telus.best.siteId).toBe('bell-west');
    expect(telus.servingCarrier).toBe('bell');
    expect(telus.viaMocn).toBe(true);

    const rogers = result.bestByCarrier.rogers!;
    expect(rogers.best.siteId).toBe('rogers-north');
    expect(rogers.servingCarrier).toBe('rogers');
  });

  it('honours the carrier filter and the MOCN switch', async () => {
    const telusOnly = await analyzePinLocation({ ...pin, sites, carriers: ['telus'], includeMocn: false }, { terrain: flat() });
    expect(Object.keys(telusOnly.bestByCarrier)).toEqual(['telus']);
    expect(telusOnly.bestByCarrier.telus!.best.siteId).toBe('telus-east');
    expect(telusOnly.sectors.every((s) => s.carrier === 'telus')).toBe(true);

    const telusShared = await analyzePinLocation({ ...pin, sites, carriers: ['telus'], includeMocn: true }, { terrain: flat() });
    expect(Object.keys(telusShared.bestByCarrier)).toEqual(['telus']);
    expect(telusShared.bestByCarrier.telus!.viaMocn).toBe(true);
    expect(telusShared.sectors.some((s) => s.carrier === 'bell')).toBe(true);
    expect(telusShared.sectors.every((s) => s.carrier !== 'rogers')).toBe(true);

    const limited = await analyzePinLocation({ ...pin, sites, maxResults: 2, bandFilter: [2100] }, { terrain: flat() });
    expect(limited.sectors).toHaveLength(2);
    expect(limited.sectors.every((s) => s.bandMhz === 2100)).toBe(true);
  });

  it('shares one terrain profile per site and weakens terrain-blocked sites', async () => {
    // A ridge between the pin and the Bell site only.
    const ridgeTerrain = syntheticTerrain((_lat, lng) => {
      const x = eastKm(lng, LNG0, LAT0);
      return 900 + (Math.abs(x + 0.6) < 0.15 ? 120 : 0);
    });
    const open = await analyzePinLocation({ ...pin, sites, carriers: ['bell'], includeMocn: false }, { terrain: flat() });
    const blocked = await analyzePinLocation({ ...pin, sites, carriers: ['bell'], includeMocn: false }, { terrain: ridgeTerrain });
    const openBest = open.bestByCarrier.bell!.best;
    const blockedBest = blocked.bestByCarrier.bell!.best;
    expect(openBest.lineOfSightClear).toBe(true);
    expect(blockedBest.lineOfSightClear).toBe(false);
    expect(openBest.rsrpDbm - blockedBest.rsrpDbm).toBeGreaterThan(10);
    expect(blockedBest.minFresnelClearancePct).toBeLessThan(0);

    let profileRequests = 0;
    const counting = {
      loadGrid: flat().loadGrid.bind(flat()),
      sampleElevationProfile: (...args: Parameters<TerrainStore['sampleElevationProfile']>) => {
        profileRequests++;
        return flat().sampleElevationProfile(...args);
      },
    };
    const counted = await analyzePinLocation({ ...pin, sites }, { terrain: counting });
    expect(counted.sectorsEvaluated).toBe(6);
    expect(profileRequests).toBe(3);
  });

  it('derives SINR from co-channel neighbours but not from the same radio filed twice', async () => {
    const serving = siteAt('serving', 270, 1.5, [makeCell({ carrier: 'rogers', azimuthDeg: facing(270), cellId: 's1' })]);
    const neighbour = siteAt('neighbour', 90, 1.5, [makeCell({ carrier: 'rogers', azimuthDeg: facing(90), cellId: 'n1' })]);
    const alone = await analyzePinLocation({ ...pin, sites: [serving] }, { terrain: flat() });
    const contested = await analyzePinLocation({ ...pin, sites: [serving, neighbour] }, { terrain: flat() });
    expect(alone.best!.interferenceDbm).toBeNull();
    expect(contested.best!.interferenceDbm).not.toBeNull();
    expect(contested.best!.sinrDb).toBeLessThan(alone.best!.sinrDb - 5);
    expect(contested.best!.sinrDb).toBeCloseTo(3, 0);
    expect(contested.best!.estDownlinkMbps.typical).toBeLessThan(alone.best!.estDownlinkMbps.typical);

    // LTE and DSS on the same channel and antenna are one radio, not mutual interference.
    const shared = siteAt('shared', 270, 1.5, [
      makeCell({ carrier: 'rogers', azimuthDeg: facing(270), cellId: 's1' }),
      makeCell({ carrier: 'rogers', azimuthDeg: facing(270), cellId: 's1-dss', tech: '5GDSS' }),
    ]);
    const dss = await analyzePinLocation({ ...pin, sites: [shared] }, { terrain: flat() });
    expect(dss.sectors).toHaveLength(2);
    expect(dss.sectors.every((s) => s.interferenceDbm === null)).toBe(true);
  });

  it('loads sites itself when none are passed', async () => {
    const calls: number[] = [];
    const result = await analyzePinLocation(
      { ...pin },
      {
        terrain: flat(),
        loadSitesNear: async (_lat, _lng, radiusKm) => {
          calls.push(radiusKm);
          return sites.filter((s) => haversineKm(s.lat, s.lng, pin.lat, pin.lng) <= radiusKm);
        },
      },
    );
    // Few sites nearby, so the search widens from 12 km to the full radius.
    expect(calls).toEqual([12, 35]);
    expect(result.sitesInRange).toBe(3);
    await expect(analyzePinLocation({ ...pin }, { terrain: flat() })).rejects.toThrow(/sites/);
  });

  it('ignores fixed wireless cells and fixed-wireless-only sites', async () => {
    // A Seaside Wireless site 400 m away, pointed straight at the pin (Whitehead, NS).
    const seaside = siteAt('seaside-whitehead', 45, 0.4, [
      makeFwaCell({ azimuthDeg: facing(45), cellId: 's1' }),
      makeFwaCell({ azimuthDeg: facing(45), bandMhz: 3800, txFreqMhz: 3660, rxFreqMhz: 3660, cellId: 's2' }),
    ]);
    expect(seaside.fwaOnly).toBe(true);
    const alone = await analyzePinLocation({ ...pin, sites: [seaside] }, { terrain: flat() });
    expect(alone.best).toBeNull();
    expect(alone.sectors).toEqual([]);
    expect(alone.bestByCarrier).toEqual({});
    expect(alone.sitesInRange).toBe(0);
    // Not even when Rogers is asked for by name.
    const rogersOnly = await analyzePinLocation({ ...pin, sites: [seaside], carriers: ['rogers'] }, { terrain: flat() });
    expect(rogersOnly.bestByCarrier).toEqual({});

    // The Bell tower again, now with a Bell Wireless Home Internet panel stronger than its mobile sectors.
    const mixed = siteAt('bell-west', 270, 1.2, [
      ...bellSite.cells,
      makeFwaCell({ carrier: 'bell', licensee: 'Bell Mobility Inc.', fwaNetwork: 'Bell Wireless Home Internet', azimuthDeg: facing(270), eirpDbm: 75, cellId: 'whi' }),
    ]);
    const baseline = await analyzePinLocation({ ...pin, sites }, { terrain: flat() });
    const result = await analyzePinLocation({ ...pin, sites: [mixed, rogersSite, telusSite, farSite, seaside] }, { terrain: flat() });
    expect(result.sitesInRange).toBe(3);
    expect(result.sectorsEvaluated).toBe(baseline.sectorsEvaluated);
    expect(result.sectors.every((s) => s.cellId !== 'whi' && s.siteId !== 'seaside-whitehead')).toBe(true);
    expect(result.sectors.every((s) => !(s.carrier === 'bell' && s.bandMhz === 3500))).toBe(true);
    // Fixed wireless neither serves nor interferes: every estimate matches the mobile-only run.
    const summary = (r: typeof result) => r.sectors.map((s) => [s.siteId, s.cellId, s.rsrpDbm, s.sinrDb, s.qualityScore]);
    expect(summary(result)).toEqual(summary(baseline));
    expect(result.bestByCarrier.rogers!.best.siteId).toBe('rogers-north');
    expect(result.bestByCarrier.bell!.aggregate).toEqual(baseline.bestByCarrier.bell!.aggregate);
  });

  it('reports an empty result where nothing is in range', async () => {
    const result = await analyzePinLocation({ ...pin, sites: [farSite] }, { terrain: flat() });
    expect(result.best).toBeNull();
    expect(result.sectors).toEqual([]);
    expect(result.bestByCarrier).toEqual({});
    expect(result.terrainAvailable).toBe(false);
  });
});

/* -------------------------------------------------------------------------- */

describe('RF client', () => {
  const site = makeSite([makeCell({ azimuthDeg: 90 }), makeCell({ azimuthDeg: 270, carrier: 'rogers' })]);
  const terrain = () => syntheticTerrain(() => 700);

  it('runs on the calling thread when workers are unavailable', async () => {
    const client = new RfClient({ useWorker: false, terrain: terrain() });
    const heatmap = await client.computeTowerHeatmap({ site, radiusKm: 3, gridSize: 48 });
    expect(heatmap.rgba).toHaveLength(48 * 48 * 4);
    expect(await client.transportKind()).toBe('inline');

    const p = destinationPoint(site.lat, site.lng, 90, 1);
    const pin = await client.analyzePinLocation({ lat: p.lat, lng: p.lng, sites: [site] });
    expect(pin.best!.carrier).toBe('bell');
    client.dispose();
  });

  it('lets the latest request win and rejects superseded ones as cancelled', async () => {
    const client = new RfClient({ useWorker: false, terrain: terrain() });
    const first = client.computeTowerHeatmap({ site, radiusKm: 3, gridSize: 64 });
    const second = client.computeTowerHeatmap({ site, radiusKm: 4, gridSize: 64 });
    const third = client.computeTowerHeatmap({ site, radiusKm: 5, gridSize: 64 });
    // A pin analysis is a different operation and is not cancelled by heatmaps.
    const pin = client.analyzePinLocation({ lat: site.lat + 0.01, lng: site.lng, sites: [site] });

    const outcomes = await Promise.allSettled([first, second, third, pin]);
    expect(outcomes[0].status).toBe('rejected');
    expect(outcomes[1].status).toBe('rejected');
    expect(isRfCancelled((outcomes[0] as PromiseRejectedResult).reason)).toBe(true);
    expect(isRfCancelled((outcomes[1] as PromiseRejectedResult).reason)).toBe(true);
    expect(outcomes[2].status).toBe('fulfilled');
    expect((outcomes[2] as PromiseFulfilledResult<{ maxRadiusKm: number }>).value.maxRadiusKm).toBe(5);
    expect(outcomes[3].status).toBe('fulfilled');
    client.dispose();
  });

  it('cancels explicitly and through an AbortSignal', async () => {
    const client = new RfClient({ useWorker: false, terrain: terrain() });
    const a = client.computeTowerHeatmap({ site, radiusKm: 3, gridSize: 64 });
    client.cancelHeatmap();
    await expect(a).rejects.toSatisfy(isRfCancelled);

    const controller = new AbortController();
    const b = client.analyzePinLocation({ lat: site.lat, lng: site.lng + 0.01, sites: [site] }, { signal: controller.signal });
    controller.abort();
    await expect(b).rejects.toSatisfy(isRfCancelled);

    const aborted = new AbortController();
    aborted.abort();
    await expect(client.computeTowerHeatmap({ site }, { signal: aborted.signal })).rejects.toSatisfy(isRfCancelled);

    // The client still works afterwards.
    const ok = await client.computeTowerHeatmap({ site, radiusKm: 2, gridSize: 32 });
    expect(ok.width).toBe(32);
    client.dispose();
    await expect(client.computeTowerHeatmap({ site })).rejects.toThrow(/disposed/);
  });

  /** A Worker stand-in that runs the real message handler asynchronously. */
  function fakeWorker(log: RfClientMessage[]): RfWorkerLike {
    const worker: RfWorkerLike = {
      onmessage: null,
      onerror: null,
      terminate: () => undefined,
      postMessage: (message) => {
        log.push(message);
        setTimeout(() => handle(structuredClone(message)), 0);
      },
    };
    const handle = createRfMessageHandler({
      terrain: terrain(),
      post: (message: RfWorkerMessage) => setTimeout(() => worker.onmessage?.({ data: message }), 0),
    });
    return worker;
  }

  it('speaks the worker protocol: configure, request, cancel, result', async () => {
    const log: RfClientMessage[] = [];
    const client = new RfClient({ createWorker: () => fakeWorker(log), dataBaseUrl: 'https://example.test/cell-map/' });
    const stale = client.computeTowerHeatmap({ site, radiusKm: 3, gridSize: 48, mode: 'quality' });
    const fresh = client.computeTowerHeatmap({ site, radiusKm: 4, gridSize: 48, mode: 'quality' });
    await expect(stale).rejects.toSatisfy(isRfCancelled);
    const result = await fresh;
    expect(result.mode).toBe('quality');
    expect(result.maxRadiusKm).toBe(4);
    expect(await client.transportKind()).toBe('worker');

    expect(log[0]).toEqual({ type: 'configure', dataBaseUrl: 'https://example.test/cell-map/' });
    const requests = log.filter((m) => m.type === 'request');
    const cancels = log.filter((m) => m.type === 'cancel');
    // The superseded request was cancelled before the transport was ready, so only the fresh one was sent.
    expect(requests).toHaveLength(1);
    expect(cancels).toHaveLength(1);
    client.dispose();
  });

  it('falls back to the calling thread if the worker fails', async () => {
    let created: RfWorkerLike | null = null;
    const client = new RfClient({
      terrain: terrain(),
      createWorker: () => {
        created = { onmessage: null, onerror: null, terminate: () => undefined, postMessage: () => undefined };
        return created;
      },
    });
    const pending = client.computeTowerHeatmap({ site, radiusKm: 2, gridSize: 32 });
    await new Promise((resolve) => setTimeout(resolve, 5));
    created!.onerror?.(new Error('worker script failed to load'));
    const result = await pending;
    expect(result.width).toBe(32);
    expect(await client.transportKind()).toBe('inline');
    client.dispose();
  });

  it('reports engine failures as ordinary errors', async () => {
    const client = new RfClient({ useWorker: false, terrain: terrain() });
    const failure = client.analyzePinLocation({ lat: 1, lng: 2 }).catch((e) => e);
    const error = await failure;
    expect(isRfCancelled(error)).toBe(false);
    expect(String(error.message)).toMatch(/fetch|meta|manifest|Network|URL|not available/i);
    client.dispose();
  });
});
