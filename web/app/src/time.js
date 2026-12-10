/**
 * time.js — the ONE way the hub shows a date or time.
 *
 * Every time the server sends is UTC (ISO 8601). This turns it into a real timestamp in the
 * display time zone: the `web.displayTimeZone` setting when one is set, otherwise the time zone of
 * the browser doing the viewing. Relative wording ("3d ago") is deliberately not offered here; a
 * reader comparing two rows needs the actual times.
 *
 * Format: `2026-10-30 17:24 CDT` (24-hour, zone abbreviation last), the same in every locale, so a
 * screenshot or a copied cell means the same thing to everyone who reads it.
 */
import { useEffect, useState } from 'react';

const EVENT = 'metaskills:timezone';
let configured = '';

/** The browser's own IANA zone, e.g. America/Chicago. */
export function browserTimeZone() {
  try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; }
}

/** The zone times are shown in right now. */
export function displayTimeZone() {
  return configured || browserTimeZone();
}

/** Set (or clear, with '') the configured zone, and re-render everything showing a time. */
export function setDisplayTimeZone(zone) {
  const next = zone || '';
  if (next === configured) return;
  configured = next;
  window.dispatchEvent(new Event(EVENT));
}

/** Re-render the calling component when the display zone changes. Returns the current zone. */
export function useDisplayTimeZone() {
  const [zone, setZone] = useState(displayTimeZone());
  useEffect(() => {
    const on = () => setZone(displayTimeZone());
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  return zone;
}

/** Every IANA zone this browser knows, for the Settings picker. */
export function timeZoneOptions() {
  try { return Intl.supportedValuesOf('timeZone'); } catch { return [browserTimeZone(), 'UTC']; }
}

function parts(iso, zone, withTime) {
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    ...(withTime ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZoneName: 'short' } : {}),
  });
  return Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
}

/** `2026-10-30 17:24 CDT`, or `fallback` for a missing or unreadable time. */
export function formatTimestamp(iso, { fallback = '' , zone = displayTimeZone() } = {}) {
  if (!iso) return fallback;
  const p = parts(iso, zone, true);
  if (!p) return fallback;
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute} ${p.timeZoneName}`;
}

/** `2026-10-30`, the calendar date in the display zone (for day-level facts such as an expiry). */
export function formatDate(iso, { fallback = '', zone = displayTimeZone() } = {}) {
  if (!iso) return fallback;
  const p = parts(iso, zone, false);
  return p ? `${p.year}-${p.month}-${p.day}` : fallback;
}

/** Full UTC, for a tooltip under a local timestamp: the stored value, unambiguous. */
export function formatUtc(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : `${d.toISOString().replace('T', ' ').slice(0, 19)} UTC`;
}
