// The return taken out of the app (PLAN.md MI-110; port of taxapp's report.py): one snapshot of everything the working return rests on and says. It always says what
// it is not, lists every blocker (open ones, and the ones a person set aside with their reason), every unconfirmed fact and every rule not applied, and never hides them.
// Pure: no files, no clock (the time is given). Text cells that a spreadsheet would run as a formula are made harmless.
import type { BlockerInfo, Calculation } from './assemble.ts';

type FactRow = { key: string; value: string; origin: string; confirmed: boolean; source: string };

export function returnSnapshot(i: { taxYear: number; filingStatus: string | null; filers: { role: string; name: string }[]; calculation: Calculation; facts: FactRow[]; blockers: BlockerInfo[]; unconfirmed: number; generated: string }) {
  const c = i.calculation;
  return {
    taxYear: i.taxYear,
    filingStatus: i.filingStatus,
    generated: i.generated,
    status: 'WORKING FIGURES, NOT A FILING-READY RETURN. This program does not file anything and is not tax advice. Every rule it does not apply, every open blocker and every fact nobody confirmed is listed here.',
    nothingKnownBlocks: c.nothingBlocks,
    parameters: c.params,
    error: c.error,
    openBlockers: i.blockers.filter((b) => b.open).map((b) => ({ form: b.form, detail: b.detail, source: b.source })),
    setAsideBlockers: i.blockers.filter((b) => !b.open).map((b) => ({ form: b.form, detail: b.detail, source: b.source, how: b.closedHow, reason: b.closedReason, by: b.closedBy, at: b.closedAt })),
    notRead: c.incomplete,
    notUsed: c.notUsed,
    notModeled: c.notModeled,
    unconfirmedFacts: i.unconfirmed,
    failedChecks: c.warnings.filter((w) => /CHECK FAILED/.test(w)).length,
    lines: c.lines.map((l) => ({ line: l.key, value: l.value, derivation: l.how })),
    warnings: c.warnings,
    facts: [...i.facts].sort((a, b) => a.key.localeCompare(b.key)).map((f) => ({ key: f.key, value: f.value, source: f.source, confirmed: f.confirmed, typedByPerson: f.origin === 'user' })),
  };
}
export type ReturnSnapshot = ReturnType<typeof returnSnapshot>;
export const reportJson = (s: ReturnSnapshot) => JSON.stringify(s, null, 2) + '\n';

/** A text cell starting with = + - @ or a control character would run as a formula in a spreadsheet: prefix it. A plain number is data and stays as it is. */
export function safeCell(cell: string): string {
  if (/^[=+\-@\t\r]/.test(cell) && !/^-?\d+(\.\d+)?$/.test(cell)) return "'" + cell;
  return cell;
}
const csvCell = (c: string) => { const t = safeCell(c); return /[",\n\r]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
const csv = (head: string[], rows: string[][]) => [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
export const linesCsv = (s: ReturnSnapshot) => csv(['line', 'value', 'derivation'], s.lines.map((l) => [l.line, l.value, l.derivation]));
export const factsCsv = (s: ReturnSnapshot) => csv(['key', 'value', 'source', 'confirmed', 'typed_by_person'], s.facts.map((f) => [f.key, f.value, f.source, f.confirmed ? 'yes' : 'no', f.typedByPerson ? 'yes' : 'no']));
