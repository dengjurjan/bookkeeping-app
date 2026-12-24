/** Accounts in a chart of 8-digit codes come in groups of a thousand: 6000-0000 is the group's header ("Shopping") and 6000-0001 … 6000-0999 are its items ("Shopping - Ulta"). */
export const isHeaderCode = (code: string) => /^\d{8,}$/.test(code) && code.endsWith('000');
export const groupKey = (code: string) => (/^\d{8,}$/.test(code) ? code.slice(0, -3) : null);

/** The rows to show: a group with items under its header is collapsed to the header unless it is in `open` (or `all`, while searching or filtering). `items` says how many items each header holds.
 *  Items whose header is not in the list (filtered out, or never made) stay as plain rows. Rows must already be in code order. */
export function groupRows<T extends { code: string }>(rows: T[], open: ReadonlySet<string>, all: boolean): { rows: T[]; items: Map<string, number> } {
  const headers = new Set(rows.filter((r) => isHeaderCode(r.code)).map((r) => r.code.slice(0, -3)));
  const items = new Map<string, number>();
  for (const r of rows) { const g = groupKey(r.code); if (g && headers.has(g) && !isHeaderCode(r.code)) items.set(g, (items.get(g) ?? 0) + 1); }
  const shown = rows.filter((r) => { const g = groupKey(r.code); return !g || !items.has(g) || isHeaderCode(r.code) || all || open.has(g); });
  return { rows: shown, items };
}
