// Statements that are lines of text, not columns (M10b, second reader). Many banks print each transaction as one line,
//     DESCRIPTION  MM/DD  AMOUNT       or       MM/DD  DESCRIPTION  AMOUNT
// under a heading that says which way the money went (OTHER CREDITS, OTHER DEBITS), with no year on the dates. A column layout cannot
// represent that, so this reader works on whole lines: the sign comes from the heading above, the year from the statement period.
//
// It also reads what the statement says about itself (the balance it started and ended with, how many credits and debits it holds and
// their totals). Those figures are hints, shown to the person and used as extra proof: the lines found must reproduce the statement's own
// totals, independently of the balances. Nothing here decides; the add-up rule in bank.ts does.
import { parseDate } from './bank-read.ts';

export type StatementHints = {
  opening: { amount: string; source: string } | null;
  closing: { amount: string; source: string } | null;
  credits: { count: number | null; total: string; source: string } | null;
  debits: { count: number | null; total: string; source: string } | null;
  periodFrom: string | null;
  periodTo: string | null;
};
export type LinesRead = {
  /** Rows as [ISO date, description, amount signed for the account (money in is plus)]. */
  rows: string[][];
  hints: StatementHints;
  notes: string[];
  /** Lines that look like transactions but could not be placed (no section yet, a date outside the period). */
  unplaced: string[];
};

const AMT = String.raw`\(?-?\$?\d{1,3}(?:,\d{3})*\.\d{2}\)?-?`;
const MD = String.raw`\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?`;
const TAIL_DATE_AMT = new RegExp(String.raw`^(?<desc>.+?)\s+(?<date>${MD})\s+(?<amt>${AMT})$`);
const HEAD_DATE_AMT = new RegExp(String.raw`^(?<date>${MD})\s+(?<desc>.+?)\s+(?<amt>${AMT})$`);
const SECTION_IN = /\b(credits?|deposits?|additions?|money in|payments? (?:and|&) credits|payments received)\b/i;
const SECTION_OUT = /\b(debits?|withdrawals?|checks?|purchases?|subtractions?|money out|fees?|charges?|payments? (?:made|sent))\b/i;

/** Headings that end a credits/debits section: what follows (interest notes, daily balances) is not transactions. */
const SECTION_END = /^(interest\b|daily (ledger )?balances?|balance (summary|by date|history)|account summary|important|notice|how to balance)/i;
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const plain = (a: string) => a.replace(/[,$()\s]/g, '').replace(/^-/, '').replace(/-$/, '');
const isNeg = (a: string) => /^\(.*\)$/.test(a) || a.startsWith('-') || a.endsWith('-');
const signedPlain = (a: string) => (isNeg(a) ? '-' : '') + plain(a);

/** Plain-text lines of the whole document, top to bottom. */
export function textLines(lines: string[][]): string[] { return lines.map((l) => clean(l.join(' '))).filter(Boolean); }

function period(lines: string[]): { from: string; to: string } | null {
  const D = String.raw`(\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4})`;
  const rx = new RegExp(String.raw`${D}\s*(?:through|thru|to|-|–)\s*${D}`, 'i');
  for (const l of lines) {
    const m = rx.exec(l);
    if (!m) continue;
    try {
      const a = parseDate(m[1]!, 'mdy'), b = parseDate(m[2]!, 'mdy');
      if (a <= b && (Date.parse(b) - Date.parse(a)) / 86400000 <= 370) return { from: a, to: b };
    } catch { /* not a date range */ }
  }
  return null;
}

function hints(lines: string[]): StatementHints {
  const find = (rx: RegExp) => { for (const l of lines) { const m = rx.exec(l); if (m) return { m, source: clean(m[0]) }; } return null; };
  const open = find(new RegExp(String.raw`(?:last statement|previous (?:statement )?balance|beginning balance|opening balance|balance forward)\s+(?:${MD}\s+)?(${AMT})`, 'i'));
  const close = find(new RegExp(String.raw`(?:this statement|ending balance|closing balance|new balance|statement balance)\s+(?:${MD}\s+)?(${AMT})`, 'i'));
  const cr = find(new RegExp(String.raw`(?:(\d+)\s+)?(?:other\s+)?(?:total\s+)?(?:credits|deposits(?: and other credits)?)\s+(${AMT})`, 'i'));
  const dr = find(new RegExp(String.raw`(?:(\d+)\s+)?(?:other\s+)?(?:total\s+)?(?:debits|withdrawals(?: and other debits)?)\s+(${AMT})`, 'i'));
  const per = period(lines);
  return {
    opening: open ? { amount: signedPlain(open.m[1]!), source: open.source } : null,
    closing: close ? { amount: signedPlain(close.m[1]!), source: close.source } : null,
    credits: cr ? { count: cr.m[1] ? Number(cr.m[1]) : null, total: plain(cr.m[2]!), source: cr.source } : null,
    debits: dr ? { count: dr.m[1] ? Number(dr.m[1]) : null, total: plain(dr.m[2]!), source: dr.source } : null,
    periodFrom: per?.from ?? null, periodTo: per?.to ?? null,
  };
}

/** The year for a date printed without one: the one that puts it inside the statement period (the period may span New Year). */
function placeYear(md: string, per: { from: string; to: string } | null): string | null {
  const m = /^(\d{1,2})[/.-](\d{1,2})(?:[/.-](\d{2,4}))?$/.exec(md);
  if (!m) return null;
  if (m[3]) { try { return parseDate(md, 'mdy'); } catch { return null; } }
  if (!per) return null;
  for (const y of new Set([per.from.slice(0, 4), per.to.slice(0, 4)])) {
    try { const d = parseDate(`${m[1]}/${m[2]}/${y}`, 'mdy'); if (d >= per.from && d <= per.to) return d; } catch { /* not that year */ }
  }
  return null;
}

/** Reads transaction lines. A line is a transaction when it ends in a date and an amount (or starts with a date and ends in an amount). */
export function readStatementLines(lineTexts: string[]): LinesRead {
  const per = period(lineTexts);
  const h = hints(lineTexts);
  const rows: string[][] = [];
  const unplaced: string[] = [];
  const notes: string[] = [];
  let section: 1 | -1 | null = null;
  for (const line of lineTexts) {
    const m = TAIL_DATE_AMT.exec(line) ?? HEAD_DATE_AMT.exec(line);
    if (!m?.groups) {
      // a heading changes the direction; a line with an amount but no date (a total, a balance) is not a transaction
      if (!new RegExp(AMT).test(line)) {
        if (/\b(description|date|amount)\b/i.test(line)) continue; // a column header, not a heading
        if (SECTION_END.test(line)) { section = null; continue; }
        const inn = SECTION_IN.test(line), out = SECTION_OUT.test(line);
        if (inn && !out) section = 1; else if (out && !inn) section = -1;
        else if (inn && out) { /\bdebits?|withdrawals?|checks?\b/i.test(line) && /\bcredits?|deposits?\b/i.test(line) ? (section = null) : void 0; }
      }
      continue;
    }
    const { date, desc, amt } = m.groups as { date: string; desc: string; amt: string };
    // "11/23/26 13,873.17" style lines inside the summary are balances, not transactions: they have no description of their own
    if (/^(?:this statement|last statement|balance|total|minimum|average)/i.test(desc)) continue;
    // a description has words in it: "14,418.79 11/13" between two dates is a table of daily balances
    if (!/[A-Za-z]{3}/.test(desc)) continue;
    const iso = placeYear(date, per);
    const explicit = isNeg(amt) ? -1 : null;
    const sign = section !== null ? (explicit ? (section * -1 as 1 | -1) : section) : explicit;
    if (!iso || sign === null) { unplaced.push(line); continue; }
    rows.push([iso, clean(desc), `${sign < 0 ? '-' : ''}${plain(amt)}`]);
  }
  if (unplaced.length) notes.push(`${unplaced.length} line${unplaced.length === 1 ? '' : 's'} looked like transactions but could not be placed (no credit/debit heading above, or a date outside the statement period), so they are not included.`);
  return { rows, hints: h, notes, unplaced };
}
