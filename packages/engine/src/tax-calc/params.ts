// Tax parameter packs and whether they are verified (ported from taxapp's params.py).
import { PACKS, type Pack } from './packs.ts';

export const REQUIRED = ['brackets', 'standard_deduction', 'ltcg', 'high_income', 'retirement', 'credits', 'sch1a'] as const;
const META = new Set(['year', 'status', 'sources', 'verified', 'provisional', 'not_modeled']);

export class MissingParams extends Error {}

export const years = (): number[] => Object.keys(PACKS).map(Number).sort((a, b) => a - b);

export function load(year: number, packs: Record<number, Pack> = PACKS): Pack {
  const P = packs[year];
  if (!P) {
    const have = Object.keys(packs).map(Number).sort((a, b) => a - b).join(', ') || 'none';
    throw new MissingParams(`No tax parameters for ${year} (available: ${have}). Add params/${year}.json: copy the nearest year, change every value from the IRS source, and list each section under "verified" only once checked.`);
  }
  const miss = REQUIRED.filter((s) => !(s in P));
  if (miss.length) throw new MissingParams(`params/${year}.json is missing section(s): ${miss.join(', ')}`);
  return P;
}

export const sections = (P: Pack): string[] => Object.keys(P).filter((k) => !META.has(k));

export function sectionSource(P: Pack, s: string): string {
  const v = P[s];
  const inner = v && typeof v === 'object' ? v._sources : undefined;
  const src = (P.sources ?? {}) as Record<string, string>;
  return inner || src[s] || src[['brackets', 'standard_deduction', 'ltcg'].includes(s) ? 'brackets_std_ltcg' : ''] || '';
}

export type ParamStatus = { ok: boolean; verified: boolean; provisional: string | null; unverified: string[]; text: string };

export function status(year: number, packs: Record<number, Pack> = PACKS): ParamStatus {
  let P: Pack;
  try { P = load(year, packs); } catch (e) {
    if (e instanceof MissingParams) return { ok: false, verified: false, provisional: null, unverified: [], text: e.message };
    throw e;
  }
  const done = P.verified ?? {};
  const todo = sections(P).filter((s) => !(s in done));
  const provisional = typeof P.provisional === 'string' ? P.provisional : null;
  return { ok: true, verified: todo.length === 0 && !provisional, provisional, unverified: todo, text: `${year} tax parameters: ` + (provisional ? 'PROVISIONAL (the IRS 2026 forms are not out). ' : '') + (todo.length === 0 ? 'all sections verified.' : `${todo.length} of ${sections(P).length} sections unverified.`) };
}

/** Leaf values of a section as [dotted path, value], skipping _source notes. */
export function* flatten(v: unknown, path = ''): Generator<[string, unknown]> {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, x] of Object.entries(v)) if (!k.startsWith('_')) yield* flatten(x, path ? `${path}.${k}` : k);
  } else yield [path, v];
}
