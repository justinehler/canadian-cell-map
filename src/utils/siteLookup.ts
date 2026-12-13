/**
 * Find a site from its id alone (permalinks) or from a serving-sector
 * estimate (pin test), neither of which carries the shard key.
 */
import { getShardKey, loadSite, loadSitesNear } from '../data/shardStore';
import { destinationPoint, initialBearingDeg } from '../rf/antenna';
import type { SiteRecord } from '../types/tower';

/** Site ids embed the coordinate: `ON-4365012-7938044` is 43.65012, -79.38044. */
export function coordsFromSiteId(id: string): { lat: number; lng: number } | null {
  const match = /^[A-Z]{2}-(\d{6,8})-(\d{6,9})$/.exec(id);
  if (!match) return null;
  const lat = Number(match[1]) / 1e5;
  const lng = -Number(match[2]) / 1e5;
  if (lat < 40 || lat > 90 || lng < -150 || lng > -40) return null;
  return { lat, lng };
}

async function findNear(id: string, lat: number, lng: number, radiusKm: number): Promise<SiteRecord | null> {
  const direct = await loadSite(id, getShardKey(lat, lng));
  if (direct) return direct;
  const near = await loadSitesNear(lat, lng, radiusKm);
  return near.find((s) => s.id === id) ?? null;
}

export async function resolveSite(
  id: string,
  options: { shard?: string | null; hint?: { lat: number; lng: number } | null } = {},
): Promise<SiteRecord | null> {
  if (options.shard) {
    const site = await loadSite(id, options.shard);
    if (site) return site;
  }
  const fromId = coordsFromSiteId(id);
  if (fromId) {
    const site = await findNear(id, fromId.lat, fromId.lng, 0.5);
    if (site) return site;
  }
  if (options.hint) return findNear(id, options.hint.lat, options.hint.lng, 6);
  return null;
}

/**
 * Position of a transmitter given the receiver, the distance and the bearing
 * from the transmitter to the receiver. The reverse bearing differs from
 * `bearing + 180` by the convergence of meridians, so the guess is refined
 * until the forward bearing matches.
 */
export function transmitterPosition(
  rxLat: number,
  rxLng: number,
  bearingFromTxDeg: number,
  distanceKm: number,
): { lat: number; lng: number } {
  let back = bearingFromTxDeg + 180;
  let guess = destinationPoint(rxLat, rxLng, back, distanceKm);
  for (let i = 0; i < 4; i++) {
    const forward = initialBearingDeg(guess.lat, guess.lng, rxLat, rxLng);
    let error = bearingFromTxDeg - forward;
    error = ((error + 540) % 360) - 180;
    if (Math.abs(error) < 1e-7) break;
    back += error;
    guess = destinationPoint(rxLat, rxLng, back, distanceKm);
  }
  return guess;
}
