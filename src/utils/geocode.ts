/**
 * Place search. Coordinates typed directly are parsed locally; anything else
 * goes to OpenStreetMap's Nominatim, restricted to Canada. Nominatim's usage
 * policy rules out search-as-you-type, so callers query on submit only.
 */

export interface PlaceResult {
  label: string;
  lat: number;
  lng: number;
  /** [west, south, east, north] when the place has an extent. */
  bounds: [number, number, number, number] | null;
}

const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';

/** Parse `43.65, -79.38`, `43.65 -79.38` or `43.65N 79.38W`. Null when the text is not a coordinate pair. */
export function parseCoordinates(text: string): { lat: number; lng: number } | null {
  const match = /^\s*(-?\d{1,3}(?:\.\d+)?)\s*°?\s*([NS])?\s*[,;\s]\s*(-?\d{1,3}(?:\.\d+)?)\s*°?\s*([EW])?\s*$/i.exec(text);
  if (!match) return null;
  let lat = Number(match[1]);
  let lng = Number(match[3]);
  if (match[2]?.toUpperCase() === 'S') lat = -Math.abs(lat);
  if (match[4]?.toUpperCase() === 'W') lng = -Math.abs(lng);
  // Accept "lng, lat" when the first number cannot be a latitude.
  if (Math.abs(lat) > 90 && Math.abs(lng) <= 90) [lat, lng] = [lng, lat];
  if (Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  // Canada is entirely west of Greenwich; a bare positive longitude is almost always a dropped sign.
  if (!match[4] && lng > 0 && lat > 40) lng = -lng;
  return { lat, lng };
}

interface NominatimRow {
  display_name?: string;
  lat?: string;
  lon?: string;
  boundingbox?: string[];
}

export async function searchPlaces(query: string, signal?: AbortSignal): Promise<PlaceResult[]> {
  const q = query.trim();
  if (!q) return [];
  const url = `${NOMINATIM_URL}?format=jsonv2&countrycodes=ca&limit=5&q=${encodeURIComponent(q)}`;
  const res = await fetch(url, { signal, headers: { Accept: 'application/json' } });
  if (!res.ok) throw new Error(`Search failed (${res.status})`);
  const rows = (await res.json()) as NominatimRow[];
  const out: PlaceResult[] = [];
  for (const row of rows) {
    const lat = Number(row.lat);
    const lng = Number(row.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    let bounds: PlaceResult['bounds'] = null;
    if (row.boundingbox?.length === 4) {
      const [south, north, west, east] = row.boundingbox.map(Number);
      if ([south, north, west, east].every(Number.isFinite)) bounds = [west, south, east, north];
    }
    out.push({ label: (row.display_name ?? '').replace(/, Canada$/, ''), lat, lng, bounds });
  }
  return out;
}

export function locateUser(): Promise<{ lat: number; lng: number }> {
  return new Promise((resolve, reject) => {
    if (!('geolocation' in navigator)) {
      reject(new Error('Location is not available in this browser'));
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude }),
      (err) => reject(new Error(err.code === err.PERMISSION_DENIED ? 'Location permission was denied' : 'Could not get your location')),
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 60000 },
    );
  });
}
