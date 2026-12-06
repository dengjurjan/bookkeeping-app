// Reading a statement (M10a): a table of cells in, dated signed lines out. No database here, so every rule can be tested alone, and the same
// reader serves a CSV file today and the PDF reader later (a PDF becomes a table of cells and goes through exactly this).
//
// Nothing here guesses silently. A date is read in the format the person chose (never worked out from the data, because 03/04 is two
// different days), a number in the style they chose, and a row that cannot be read is named with its text. What this module cannot know
// is whether the whole reading was right, and that is what the statement's totals decide in bank.ts: opening + lines = closing.
import { parseAmount, toCanonical, type BankMapping } from '../../shared/src/index.ts';

export type Issue = { path: string; message: string };
export type ReadLine = {
  seq: number;
  date: string;
  description: string;
  /** Effect on the account's debit-normal balance: a deposit into a bank account is plus, a withdrawal minus. */
  amount: bigint;
  /** Running balance after this line, in the same debit-normal terms, when the file has one. */
  balance: bigint | null;
  /** The row as it was in the file, for showing next to what was read. */
  raw: string;
};

const MAX_ISSUES = 20;
const MAX_ROWS = 20000;

// ---------------------------------------------------------------- one cell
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

/** Comma, semicolon or tab: whichever splits the first lines into the most equal, widest tables. */
export function detectDelimiter(text: string): ',' | ';' | '\t' {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim() !== '').slice(0, 15);
  let best: ',' | ';' | '\t' = ',';
  let bestScore = 0;
  for (const d of [',', ';', '\t'] as const) {
    const counts = lines.map((l) => l.replace(/"[^"]*"/g, '').split(d).length - 1);
    const typical = [...counts].sort((x, y) => x - y)[Math.floor(counts.length / 2)] ?? 0;
    if (typical === 0) continue;
    const score = typical * counts.filter((n) => n === typical).length;
    if (score > bestScore) { bestScore = score; best = d; }
  }
  return best;
}

// ---------------------------------------------------------------- the table
const clean = (s: string) => s.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();
const snippet = (cells: string[]) => cells.map((c) => c.trim()).join(' | ').slice(0, 160);

export type TableRead = { lines: ReadLine[]; ignoredRows: number; issues: Issue[] };

/**
 * Turns table rows into lines in the file's own order. A row with no date and no amount (a title, a blank, a "Closing balance" footer) is
 * ignored and counted; any other row that cannot be read is an issue naming the row and its text. Amounts are returned for a bank
 * account's point of view: money in is plus, money out minus (the same for a card: a purchase is money out).
 */
export function readTable(rows: string[][], m: BankMapping, opts: { lenient?: boolean } = {}): TableRead {
  const issues: Issue[] = [];
  const bad = (i: number, cells: string[], what: string) => {
    if (issues.length < MAX_ISSUES) issues.push({ path: `row ${i + 1}`, message: `Row ${i + 1} (${snippet(cells)}) ${what}` });
  };
  const data = rows.slice(m.skipRows);
  if (data.length > MAX_ROWS) return { lines: [], ignoredRows: 0, issues: [{ path: 'file', message: `The file has more than ${MAX_ROWS} rows. Import it in parts.` }] };
  const lines: ReadLine[] = [];
  let ignored = 0;
  const at = (cells: string[], c: number) => (cells[c] ?? '').trim();
  data.forEach((cells, k) => {
    const i = m.skipRows + k; // position in the file, from 0
    const dateRaw = at(cells, m.dateColumn);
    const amountCells = m.amount.kind === 'signed' ? [at(cells, m.amount.column)] : [at(cells, m.amount.outColumn), at(cells, m.amount.inColumn)];
    if (dateRaw === '' && amountCells.every((c) => c === '')) { ignored++; return; }
    if (opts.lenient && amountCells.every((c) => c === '')) { ignored++; return; }
    let date = '';
    // a PDF has paragraphs, addresses and footnotes among its rows: a row whose date cell is not a date is not a transaction. The add-up proof catches a real row dropped this way.
    try { date = parseDate(dateRaw, m.dateFormat); } catch (e) { if (opts.lenient) { ignored++; return; } bad(i, cells, `has a date that ${(e as Error).message}`); return; }
    let amount = 0n;
    try {
      if (m.amount.kind === 'signed') {
        const v = parseMoney(amountCells[0]!, m.numberStyle);
        amount = m.amount.positiveIs === 'in' ? v : -v;
      } else {
        const [o, n] = amountCells as [string, string];
        const out = o === '' ? 0n : parseMoney(o, m.numberStyle);
        const inn = n === '' ? 0n : parseMoney(n, m.numberStyle);
        if (out < 0n || inn < 0n) throw new Error('has a negative number in a money-out or money-in column; use one signed column for this file');
        if (out !== 0n && inn !== 0n) throw new Error('has both a money-out and a money-in amount');
        amount = inn - out;
      }
    } catch (e) { bad(i, cells, `has an amount that ${(e as Error).message.replace(/^has /, 'has ')}`); return; }
    if (amount === 0n) { ignored++; return; }
    let balance: bigint | null = null;
    if (m.balanceColumn !== null && m.balanceColumn !== undefined) {
      const br = at(cells, m.balanceColumn);
      if (br === '') { bad(i, cells, 'has no balance, but a balance column was chosen'); return; }
      try { balance = parseMoney(br, m.numberStyle); } catch (e) { bad(i, cells, `has a balance that ${(e as Error).message}`); return; }
    }
    const description = clean(m.descriptionColumns.map((c) => at(cells, c)).filter(Boolean).join(' ')).slice(0, 300) || '(no description)';
    lines.push({ seq: 0, date, description, amount, balance, raw: snippet(cells) });
  });
  return { lines, ignoredRows: ignored, issues };
}

// ---------------------------------------------------------------- order and running balance
export type BalanceCheck = {
  /** The lines in chronological order, with balances in debit-normal terms. */
  lines: ReadLine[];
  /** Rows whose balance does not follow from the one before: the first is the likeliest misread. */
  breaks: { index: number; expected: bigint; actual: bigint }[];
  note: string | null;
  /** True when the balances only follow if read with the opposite sign to what the account type suggests. */
  flipped: boolean;
};

function chain(lines: ReadLine[]) {
  const breaks: BalanceCheck['breaks'] = [];
  for (let i = 1; i < lines.length; i++) {
    const expected = lines[i - 1]!.balance! + lines[i]!.amount;
    if (lines[i]!.balance !== expected) breaks.push({ index: i, expected, actual: lines[i]!.balance! });
  }
  return breaks;
}

/**
 * Puts lines in the order the bank booked them and checks the running balance. Newest-first files are turned around. With a balance
 * column the order and the balance sign are chosen by whichever makes every row follow from the one before (a card file may print what is
 * owed as a plus or a minus); without one, the order follows the dates. `side` is +1 for an asset, -1 for a liability.
 */
export function orderAndCheck(read: ReadLine[], side: 1 | -1): BalanceCheck {
  if (!read.length) return { lines: [], breaks: [], note: null, flipped: false };
  const hasBalance = read.every((l) => l.balance !== null);
  if (!hasBalance) {
    const desc = read[0]!.date > read[read.length - 1]!.date;
    const lines = (desc ? [...read].reverse() : [...read]).map((l, i) => ({ ...l, seq: i + 1 }));
    return { lines, breaks: [], note: desc ? 'The file lists the newest first; it was turned around.' : null, flipped: false };
  }
  type Option = { lines: ReadLine[]; breaks: BalanceCheck['breaks']; reversed: boolean; flipped: boolean };
  const options: Option[] = [];
  for (const reversed of [false, true]) {
    for (const flipped of [false, true]) {
      const sign = flipped ? -side : side;
      const lines = (reversed ? [...read].reverse() : [...read]).map((l) => ({ ...l, balance: l.balance! * BigInt(sign) }));
      options.push({ lines, breaks: chain(lines), reversed, flipped });
    }
  }
  // fewest breaks wins; ties keep the file's own order and the expected sign
  options.sort((a, b) => a.breaks.length - b.breaks.length || Number(a.reversed) - Number(b.reversed) || Number(a.flipped) - Number(b.flipped));
  const best = options[0]!;
  const notes: string[] = [];
  if (best.reversed) notes.push('The file lists the newest first; it was turned around.');
  if (best.flipped) notes.push('The balances in this file run the opposite way to what the account type suggests; they were read that way because every row follows from the one before only then.');
  return { lines: best.lines.map((l, i) => ({ ...l, seq: i + 1 })), breaks: best.breaks, note: notes.join(' ') || null, flipped: best.flipped };
}

/** A canonical decimal for showing and returning amounts. */
export const show = (v: bigint) => toCanonical(v);

/** A statement's identity for duplicate detection: the same transaction on the same day for the same amount, counted in order. */
export function normalizeDescription(s: string): string {
  return s.toLowerCase().replace(/\s+/g, ' ').trim();
}
