/**
 * Display time zone for every timestamp in the UI: the browser's own zone unless the person picks
 * another (kept per browser). Timestamps always show their zone, so a mismatch is visible.
 */
const KEY = 'vks-migration-studio.timezone';
let zone = '';
try { zone = localStorage.getItem(KEY) ?? ''; } catch { /* storage unavailable: browser zone */ }
if (zone && !valid(zone)) zone = '';

function valid(z: string): boolean {
  try { new Intl.DateTimeFormat(undefined, { timeZone: z }); return true; } catch { return false; }
}

export function browserZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

export function getZone(): string { return zone; }

export function setZone(z: string): void {
  zone = z && valid(z) ? z : '';
  try { if (zone) localStorage.setItem(KEY, zone); else localStorage.removeItem(KEY); } catch { /* best effort */ }
  window.dispatchEvent(new Event('studio:timezone'));
}

/** All zone names the browser knows, with UTC first. */
export function zones(): string[] {
  const list = (Intl as unknown as { supportedValuesOf?: (k: string) => string[] }).supportedValuesOf?.('timeZone') ?? ['Asia/Singapore', 'Europe/London', 'America/Los_Angeles', 'America/New_York'];
  return ['UTC', ...list.filter(z => z !== 'UTC')];
}

/** A timestamp in the chosen zone, with the zone shown (for example "17 Dec 2026, 15:09:55 SGT"). */
export function formatTime(iso: string | null | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'medium', timeZone: zone || undefined, timeZoneName: 'short' }).format(d);
}
