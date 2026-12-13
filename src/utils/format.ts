/** Display formatting shared by the UI components. */

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** `2026-11-30` → `Nov 30, 2026`. Parsed by hand so the date never shifts with the viewer's time zone. */
export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!match) return iso;
  const month = MONTHS[Number(match[2]) - 1];
  if (!month) return iso;
  return `${month} ${Number(match[3])}, ${match[1]}`;
}

export function formatCoord(value: number, digits = 6): string {
  return value.toFixed(digits);
}

export function formatLatLng(lat: number, lng: number, digits = 6): string {
  return `${formatCoord(lat, digits)}, ${formatCoord(lng, digits)}`;
}

export function formatDistance(km: number): string {
  if (!Number.isFinite(km)) return '';
  if (km < 1) return `${Math.round(km * 1000)} m`;
  return `${km.toFixed(km < 10 ? 2 : 1)} km`;
}

export function formatInt(value: number): string {
  return Math.round(value).toLocaleString('en-CA');
}

/** One decimal, dropping a trailing `.0`. */
export function formatNumber(value: number, digits = 1): string {
  if (!Number.isFinite(value)) return '';
  const fixed = value.toFixed(digits);
  return digits > 0 ? fixed.replace(/\.0+$/, '') : fixed;
}

export function formatMbps(value: number): string {
  if (!Number.isFinite(value)) return '0';
  if (value >= 100) return String(Math.round(value / 5) * 5);
  if (value >= 10) return String(Math.round(value));
  return formatNumber(value, 1);
}

const KEEP_UPPER = new Set(['NE', 'NW', 'SE', 'SW', 'RR', 'PO', 'RM', 'TCH', 'CN', 'CP', 'CBC', 'TV', 'QEW']);

/**
 * ISED location strings are upper-case free text, sometimes prefixed with a
 * coordinate pair. Drop the coordinates and soften the casing for display.
 */
export function formatLocation(raw: string | null | undefined): string {
  const text = (raw ?? '').replace(/^\s*-?\d{1,3}\.\d+\s+-?\d{1,3}\.\d+\s+/, '').trim();
  if (!text) return 'Unnamed site';
  return text
    .split(/\s+/)
    .map((word) => {
      if (/\d/.test(word) || KEEP_UPPER.has(word)) return word;
      if (word !== word.toUpperCase()) return word;
      return word.charAt(0) + word.slice(1).toLowerCase();
    })
    .join(' ');
}

/** Downtilt-negative tilt as words: `-4` → `4° down`. */
export function formatTilt(tiltDeg: number): string {
  if (!Number.isFinite(tiltDeg) || Math.abs(tiltDeg) < 0.05) return '0°';
  return `${formatNumber(Math.abs(tiltDeg))}° ${tiltDeg < 0 ? 'down' : 'up'}`;
}

export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall through to the selection-based copy.
  }
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    area.remove();
    return ok;
  } catch {
    return false;
  }
}
