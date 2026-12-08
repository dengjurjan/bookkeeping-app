// Which automatic backups to keep (stage 8, "Automatic backups" in docs/HUB-AND-SPOKE-PLAN.md). A pure function: it is given what exists and the
// clock and answers what to keep and what may be removed, so every boundary (week, fiscal quarter, fiscal year, leap day, a clock that jumped)
// can be tested with a table of dates and nothing is ever decided anywhere else.
//
// A backup is kept if ANY tier wants it:
//   daily      the newest backup of each of the last N days
//   weekly     the newest backup of each of the last N weeks (Monday to Sunday)
//   quarterly  the newest backup of each of the last N fiscal quarters
//   annual     the newest backup of each of the last N fiscal years
// and the newest backup of all is always kept. Days, weeks and quarters are counted in this computer's local time, fiscal ones from the
// company's first fiscal month.

export type Tiers = { daily: number; weekly: number; quarterly: number; annual: number };
export const DEFAULT_TIERS: Tiers = { daily: 7, weekly: 4, quarterly: 4, annual: 7 };
/** Lowest and highest the owner may choose (decision 30): "keep nothing" and "fill the disk" cannot be typed by mistake. */
export const TIER_LIMITS: Record<keyof Tiers, [number, number]> = { daily: [1, 14], weekly: [0, 26], quarterly: [0, 12], annual: [0, 15] };

export type Made = { file: string; at: number };
export type Plan = { keep: string[]; drop: string[]; blocked: null | 'clock' };

/** The tier counts if they are whole numbers inside the limits, else null (never clamped silently). */
export function checkTiers(t: unknown): Tiers | null {
  if (!t || typeof t !== 'object') return null;
  const out = {} as Tiers;
  for (const k of Object.keys(TIER_LIMITS) as (keyof Tiers)[]) {
    const v = (t as Record<string, unknown>)[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < TIER_LIMITS[k][0] || v > TIER_LIMITS[k][1]) return null;
    out[k] = v;
  }
  return out;
}

const DAY = 86_400_000;
/** Days since 1970 of the local calendar date of a moment (so "a day" is the person's day, not a UTC day). */
const dayNo = (ms: number) => { const d = new Date(ms); return Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY); };
/** The Monday on or before a local day number, as a day number (1970-01-01 was a Thursday). */
const weekNo = (day: number) => Math.floor((day + 3) / 7);
/** Fiscal year (named by the calendar year it ENDS in, as is usual) and quarter 0-3 of a local date. */
function fiscal(ms: number, startMonth: number) {
  const d = new Date(ms);
  const m = d.getMonth(); // 0-11
  const s = startMonth - 1; // 0-11
  const into = (m - s + 12) % 12; // months into the fiscal year
  const startYear = m >= s ? d.getFullYear() : d.getFullYear() - 1;
  const year = s === 0 ? startYear : startYear + 1;
  return { year, quarter: year * 4 + Math.floor(into / 3) }; // a running number: consecutive quarters differ by one, across year ends too
}

export function planKeep(made: Made[], now: number, fiscalStartMonth: number, tiers: Tiers = DEFAULT_TIERS): Plan {
  const all = [...made].sort((a, b) => b.at - a.at || (a.file < b.file ? 1 : -1)); // newest first
  if (all.length === 0) return { keep: [], drop: [], blocked: null };
  // A clock that is behind what the files show (set back, or a file from the future) makes every "how old" answer wrong: nothing is removed.
  if (all[0]!.at > now + DAY) return { keep: all.map((m) => m.file), drop: [], blocked: 'clock' };
  const keep = new Set<string>([all[0]!.file]);
  const today = dayNo(now);
  const week = weekNo(today);
  const fy = fiscal(now, fiscalStartMonth);
  const seen = { d: new Set<number>(), w: new Set<number>(), q: new Set<number>(), y: new Set<number>() };
  for (const m of all) { // newest first, so the first one met in a period is the newest of it
    const d = dayNo(m.at);
    const f = fiscal(m.at, fiscalStartMonth);
    if (d <= today && today - d < tiers.daily && !seen.d.has(d)) { seen.d.add(d); keep.add(m.file); }
    const w = weekNo(d);
    if (d <= today && week - w < tiers.weekly && !seen.w.has(w)) { seen.w.add(w); keep.add(m.file); }
    if (f.quarter <= fy.quarter && fy.quarter - f.quarter < tiers.quarterly && !seen.q.has(f.quarter)) { seen.q.add(f.quarter); keep.add(m.file); }
    if (f.year <= fy.year && fy.year - f.year < tiers.annual && !seen.y.has(f.year)) { seen.y.add(f.year); keep.add(m.file); }
  }
  return { keep: all.filter((m) => keep.has(m.file)).map((m) => m.file), drop: all.filter((m) => !keep.has(m.file)).map((m) => m.file), blocked: null };
}
