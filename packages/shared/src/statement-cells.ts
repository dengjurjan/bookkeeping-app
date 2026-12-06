// Reading one cell of a bank statement: an amount in the style the person chose, a date in the order they chose. These live in the shared
// package so the import screen can tell someone a cell is wrong with exactly the rules the engine will apply, not a copy of them.
import { parseAmount } from './money.ts';

/** Reads a money amount written in the chosen style. Brackets and a trailing minus mean negative. Throws a plain message when it is not an amount. */
export function parseMoney(rawIn: string, style: 'us' | 'eu' | 'plain'): bigint {
  let s = rawIn.replace(/[\s\u00a0\u202f']/g, '');
  if (s === '') throw new Error('is empty');
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1); }
  s = s.replace(/^[$€£¥]|[$€£¥]$/g, '');
  if (s.startsWith('-')) { neg = !neg; s = s.slice(1); } else if (s.startsWith('+')) s = s.slice(1);
  if (s.endsWith('-')) { neg = !neg; s = s.slice(0, -1); }
  s = s.replace(/^[$€£¥]/, '');
  if (style === 'us') s = s.replace(/,/g, '');
  else if (style === 'eu') s = s.replace(/\./g, '').replace(',', '.');
  else if (s.includes(',')) throw new Error(`has a comma, which is not allowed in the plain style: ${JSON.stringify(rawIn)}`);
  if (s.startsWith('.')) s = `0${s}`;
  if (!/^\d{1,15}(\.\d{1,6})?$/.test(s)) throw new Error(`is not an amount: ${JSON.stringify(rawIn)}`);
  const v = parseAmount(s);
  return neg ? -v : v;
}

/** Reads a date written in the chosen order. Day, month and year may be split by - / . or spaces; a two-digit year means 20xx. */
export function parseDate(rawIn: string, fmt: 'ymd' | 'dmy' | 'mdy'): string {
  const t = rawIn.trim().replace(/[T ]\d{1,2}:\d{2}(:\d{2})?.*$/, ''); // a time of day after the date is ignored
  const parts = t.split(/[-/.\s]+/).filter(Boolean);
  if (parts.length !== 3 || parts.some((p) => !/^\d{1,4}$/.test(p))) throw new Error(`is not a date: ${JSON.stringify(rawIn)}`);
  let [a, b, c] = parts as [string, string, string];
  let y: string, m: string, d: string;
  if (fmt === 'ymd') [y, m, d] = [a, b, c]; else if (fmt === 'dmy') [d, m, y] = [a, b, c]; else [m, d, y] = [a, b, c];
  if (y.length === 2) y = `20${y}`;
  if (y.length !== 4) throw new Error(`has a year that is not four digits: ${JSON.stringify(rawIn)}`);
  const iso = `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  const dt = new Date(`${iso}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(dt.getTime()) || dt.toISOString().slice(0, 10) !== iso)
    throw new Error(`is not a real date in the ${fmt === 'ymd' ? 'year-month-day' : fmt === 'dmy' ? 'day-month-year' : 'month-day-year'} order: ${JSON.stringify(rawIn)}`);
  return iso;
}

// ---------------------------------------------------------------- the import screen's first step
export type SetupMapping = {
  skipRows: number; dateColumn: number; dateFormat: 'ymd' | 'dmy' | 'mdy'; descriptionColumns: number[];
  amount: { kind: 'signed'; column: number } | { kind: 'split'; outColumn: number; inColumn: number };
  balanceColumn: number | null; numberStyle: 'us' | 'eu' | 'plain';
};
export type SetupInput = {
  accountId: string;
  hasFile: boolean;
  /** The first rows of the file as cells, as shown on screen. */
  rows: string[][];
  /** Null for a PDF the engine already read as lines: there is nothing to choose, so nothing to check. */
  mapping: SetupMapping | null;
  opening: string;
  closing: string;
  /** Both balances must be typed when the file has no running balance to work them out from. */
  balancesRequired: boolean;
};

/**
 * Everything that is wrong with the first step's fields, by field name, in words. Empty means every field is fine and the file may be
 * previewed. The engine still checks the whole statement; this stops an obviously incomplete or unreadable setup before it is sent, and
 * says which box to fix. Keys: account, file, skipRows, dateColumn, dateFormat, descriptionColumn, amount, outColumn, inColumn,
 * balanceColumn, numberStyle, opening, closing.
 */
export function checkStatementSetup(i: SetupInput): Record<string, string> {
  const bad: Record<string, string> = {};
  if (!i.accountId) bad.account = 'Choose the account this statement belongs to.';
  if (!i.hasFile) bad.file = 'Choose a CSV or PDF file.';
  const m = i.mapping;
  if (m && i.hasFile) {
    const width = Math.max(0, ...i.rows.map((r) => r.length));
    if (!Number.isInteger(m.skipRows) || m.skipRows < 0 || m.skipRows > 200) bad.skipRows = 'Use a whole number from 0 to 200.';
    else if (i.rows.length > 0 && m.skipRows >= i.rows.length) bad.skipRows = `That skips every row shown (${i.rows.length}). Leave at least one row of transactions.`;
    const inFile = (c: number | null) => c === null || (Number.isInteger(c) && c >= 0 && c < width);
    const used: [string, string, number | null][] = [['dateColumn', 'Date', m.dateColumn], ['descriptionColumn', 'Description', m.descriptionColumns[0] ?? 0]];
    if (m.amount.kind === 'signed') used.push(['amount', 'Amount', m.amount.column]);
    else used.push(['outColumn', 'Money out', m.amount.outColumn], ['inColumn', 'Money in', m.amount.inColumn]);
    used.push(['balanceColumn', 'Running balance', m.balanceColumn]);
    for (const [key, label, c] of used) if (c !== null && !inFile(c)) bad[key] = `${label} points at a column the file does not have.`;
    for (let a = 0; a < used.length; a++) for (let b = a + 1; b < used.length; b++) {
      const [, la, ca] = used[a]!, [kb, lb, cb] = used[b]!;
      if (ca !== null && ca === cb && !bad[kb]) bad[kb] = `${lb} is the same column as ${la.toLowerCase()}. Choose a different one.`;
    }
    // what the first row of transactions holds must be readable the way the person said it is written
    const first = i.rows[m.skipRows];
    if (first && !bad.skipRows) {
      const cell = (c: number | null) => (c === null ? '' : (first[c] ?? '').trim());
      if (!bad.dateColumn) try { parseDate(cell(m.dateColumn), m.dateFormat); } catch (e) { bad.dateFormat = `The first transaction’s date ${(e as Error).message}`; }
      const money = (key: string, c: number, optional: boolean) => {
        if (bad[key]) return;
        const t = cell(c);
        if (optional && t === '') return;
        try { parseMoney(t, m.numberStyle); } catch (e) { bad[key] = `The first transaction’s ${key === 'balanceColumn' ? 'balance' : 'amount'} ${(e as Error).message}. Check the column and “Numbers written like”.`; }
      };
      if (m.amount.kind === 'signed') money('amount', m.amount.column, false);
      else {
        if (cell(m.amount.outColumn) === '' && cell(m.amount.inColumn) === '') bad.outColumn = 'The first transaction has neither money out nor money in in these columns.';
        else { money('outColumn', m.amount.outColumn, true); money('inColumn', m.amount.inColumn, true); }
      }
      if (m.balanceColumn !== null) money('balanceColumn', m.balanceColumn, true);
    }
  }
  const style = m?.numberStyle ?? 'us';
  for (const [key, label, text] of [['opening', 'opening', i.opening], ['closing', 'closing', i.closing]] as const) {
    if (text.trim() === '') { if (i.balancesRequired) bad[key] = `Type the ${label} balance as printed on the statement. This file has no running balance to work it out from.`; continue; }
    try { parseMoney(text, style); } catch (e) { bad[key] = `The ${label} balance ${(e as Error).message}.`; }
  }
  return bad;
}

// ---------------------------------------------------------------- the company's date format, on screen
export type CompanyDateFormat = 'YYYY-MM-DD' | 'MM/DD/YYYY' | 'DD/MM/YYYY';

/** An ISO date (2026-05-09) as the company likes to read it. Anything that is not an ISO date is returned as it came. */
export function showDate(iso: string | null | undefined, fmt: string): string {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  return fmt === 'MM/DD/YYYY' ? `${m[2]}/${m[3]}/${m[1]}` : fmt === 'DD/MM/YYYY' ? `${m[3]}/${m[2]}/${m[1]}` : iso;
}

/** What someone typed as a date, read in the company's format, as an ISO date; null when it is not a real date. Separators - / . and spaces all work. */
export function readTypedDate(text: string, fmt: string): string | null {
  const t = text.trim();
  if (t === '') return null;
  try { return parseDate(t, fmt === 'MM/DD/YYYY' ? 'mdy' : fmt === 'DD/MM/YYYY' ? 'dmy' : 'ymd'); } catch { return null; }
}
