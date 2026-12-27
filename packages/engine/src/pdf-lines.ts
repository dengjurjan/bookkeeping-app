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
  /** Card statements: what the statement's own section totals (Payments, Credits, New Charges, Fees, Interest, the account summary) say, against the lines read. */
  proofs?: SectionProof[];
  /** Card statements: the closing date the statement prints (the end of its billing cycle; a charge can be dated before the cycle started). */
  closingDate?: string | null;
};
/** One extra proof: the figure the statement prints and the figure the lines read give; `printed` and `read` are signed as printed, in plain decimals. */
export type SectionProof = { what: string; source: string; printed: string; read: string; count: number };
export type LinesRead = {
  /** Rows as [ISO date, description, amount signed for the account (money in is plus)]. */
  rows: string[][];
  hints: StatementHints;
  notes: string[];
  /** Lines that look like transactions but could not be placed (no section yet, a date outside the period). */
  unplaced: string[];
};

const AMT = String.raw`\(?[-+]?\$?(?:\d{1,3}(?:,\d{3})+|\d*)\.\d{2}\)?-?(?:\s?CR)?`; // \"12.34\", \"1,234.56\" and \".32\" (some banks leave the 0 off)
const MD = String.raw`\d{1,2}[/.-]\d{1,2}(?:[/.-]\d{2,4})?`;
const TAIL_DATE_AMT = new RegExp(String.raw`^(?<desc>.+?)\s+(?<date>${MD})\s+(?<amt>${AMT})$`);
const HEAD2_DATE_AMT = new RegExp(String.raw`^(?<d1>${MD})\*?\s+(?<d2>${MD})\*?\s+(?<desc>.+?)\s+(?<amt>${AMT})$`); // transaction date, posting date, description, amount
const HEAD_DATE_AMT = new RegExp(String.raw`^(?<date>${MD})\*?\s+(?<desc>.+?)\s+(?<amt>${AMT})$`);
const SECTION_IN = /\b(credits?|deposits?|additions?|money in|payments? (?:and|&) credits|payments received)\b/i;
const SECTION_OUT = /\b(debits?|withdrawals?|checks?|purchases?|subtractions?|money out|fees?|charges?|payments? (?:made|sent))\b/i;

/** Headings that end a credits/debits section: what follows (interest notes, daily balances) is not transactions. */
const SECTION_END = /^(interest\b|daily (ledger )?balances?|balance (summary|by date|history)|account summary|important|notice|how to balance)/i;
const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
const plain = (a: string) => a.replace(/cr$/i, '').replace(/[,$()\s+]/g, '').replace(/^-/, '').replace(/-$/, '').replace(/^\./, '0.');
const isNeg = (a: string) => /^\(.*\)$/.test(a) || a.startsWith('-') || a.endsWith('-') || /\dcr$/i.test(a.replace(/\s/g, ''));
const signedPlain = (a: string) => (isNeg(a) ? '-' : '') + plain(a);

/** Plain-text lines of the whole document, top to bottom. */
/** A page code some statements print down the side of a page ("00000000 - 040859 - 0002 - 0005 - 2"): on the same row as a transaction it would sit after the amount. */
const PAGE_CODE = /\s+\d{6,}(?:\s+-\s+\d+){2,}\s*$/;
export function textLines(lines: string[][]): string[] { return lines.map((l) => clean(l.join(' ')).replace(PAGE_CODE, '')).filter(Boolean); }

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
  const cr = find(new RegExp(String.raw`(?:(?<![\d/])(\d+)\s+)?(?:other\s+)?(?:total\s+)?(?:credits|deposits(?: and other credits)?)\s+(${AMT})`, 'i'));
  const dr = find(new RegExp(String.raw`(?:(?<![\d/])(\d+)\s+)?(?:other\s+)?(?:total\s+)?(?:debits|withdrawals(?: and other debits)?)\s+(${AMT})`, 'i'));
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


// ---------------------------------------------------------------- credit card statements (American Express and Chase styles)
// Printed signs decide direction here, not the heading: a charge is a plain amount, a payment or credit is "-$x" (or "x CR"). Entries start
// with a date (a trailing "*" marks a posting date) and may run over several lines, the amount sitting on the first line or a later one. Sections
// (Payments, Credits, New Charges, Fees, Interest Charged) are told apart by their headings, and each one's printed total must be reproduced.
const cents = (plainAmount: string): bigint => { const neg = plainAmount.startsWith('-'); const v = BigInt(plainAmount.replace(/^-/, '').replace('.', '')); return neg ? -v : v; };
const money = (c: bigint) => `${c < 0n ? '-' : ''}${(c < 0n ? -c : c) / 100n}.${String((c < 0n ? -c : c) % 100n).padStart(2, '0')}`;
type CardSection = 'payments' | 'credits' | 'charges' | 'cash' | 'fees' | 'interest';
const COMBINED_HEAD = /^payments?(?:,? credits?,? (?:and|&) adjustments| (?:and|&) other credits)$/i; // one section holding both payments and credits
const CARD_HEADINGS: [RegExp, CardSection][] = [
  [/^payments?(?: amount| details)?$/i, 'payments'], [/^credits?(?: amount| details)?$/i, 'credits'], [/^new charges(?: amount| details)?$/i, 'charges'],
  [/^fees(?: amount| details| charged)?$/i, 'fees'], [COMBINED_HEAD, 'payments'], [/^cash\s*\/?\s*atm transactions$|^cash advances$/i, 'cash'], [/^(?:purchases?|transactions)$/i, 'charges'], [/^interest charged(?: amount| details)?$/i, 'interest'],
];
const CARD_END = /^(about trailing interest|interest charge calculation|important notices?|\d{4} fees and interest totals|year-to-date fees|rewards summary|miles|how we calculate)/i;
const SECTION_NAME: Record<CardSection, string> = { payments: 'Payments', credits: 'Credits', charges: 'New Charges', cash: 'Cash Advances', fees: 'Fees', interest: 'Interest Charged' };

/** True for a card statement: it prints a previous balance and a new balance, and says something is due. */
function looksLikeCard(h: StatementHints, lines: string[]): boolean {
  return !!h.opening && !!h.closing && /previous\s+balance/i.test(h.opening.source) && /(?:new|statement)\s+balance/i.test(h.closing.source) && lines.some((l) => /\b(minimum payment|payment due)\b/i.test(l));
}

function readCardLines(lines: string[], h: StatementHints): LinesRead | null {
  const rows: string[][] = [];
  const bySection: Record<CardSection, { sum: bigint; n: number }> = { payments: { sum: 0n, n: 0 }, credits: { sum: 0n, n: 0 }, charges: { sum: 0n, n: 0 }, cash: { sum: 0n, n: 0 }, fees: { sum: 0n, n: 0 }, interest: { sum: 0n, n: 0 } };
  const unplaced: string[] = [];
  const totals: Partial<Record<CardSection, { sum: bigint; source: string }>> = {};
  const addTotal = (k: CardSection, amt: string, source: string) => { totals[k] = { sum: (totals[k]?.sum ?? 0n) + cents(signedPlain(amt)), source: totals[k] ? `${totals[k]!.source}; ${source}` : source }; };
  const A = `(${AMT})`;
  const per = period(lines);
  // a statement that lists payments and credits together (one section, one total) has its summary's Payments and Credits lines add up into one printed total
  const combined = lines.some((l) => COMBINED_HEAD.test(l));
  let section: CardSection | null = null;
  let detailSeen = false;
  let pending: { date: string; desc: string; from: string; left: number } | null = null;
  const summary: Partial<Record<'payCredits' | 'charges' | 'fees' | 'interest', { v: bigint; source: string }>> = {};
  const take = (k: keyof typeof summary, rx: RegExp, line: string) => { if (summary[k]) return; const m = rx.exec(line); if (m) summary[k] = { v: cents(signedPlain(m[1]!)), source: clean(m[0]) }; };
  const flush = () => { if (pending) unplaced.push(`${pending.date} ${pending.desc}`); pending = null; };
  const place = (iso: string, desc: string, amt: string) => {
    const printed = signedPlain(amt); // as printed: a payment or credit is negative
    const c = cents(printed);
    // cash/ATM lines hold both the advance taken (plus) and what repaid it (minus): the repayment is a credit, like the summary's "Credits"
    const into: CardSection | null = section === 'cash' && c < 0n ? 'payments' : section;
    if (into) { bySection[into].sum += c; bySection[into].n++; }
    rows.push([iso, clean(desc), c < 0n ? plain(amt) : `-${plain(amt)}`]); // ledger side: a charge is minus, a payment or credit plus
  };
  for (const line of lines) {
    const head = CARD_HEADINGS.find(([rx]) => rx.test(line));
    if (head) { flush(); section = head[1]; detailSeen = true; continue; }
    if (CARD_END.test(line) || SECTION_END.test(line)) { flush(); section = null; }
    // printed totals
    let m0: RegExpExecArray | null;
    if (!detailSeen) {
      take('payCredits', new RegExp(String.raw`\bpayments\/credits\s+${A}`, 'i'), line);
      take('charges', new RegExp(String.raw`\b(?:new charges|purchases)\s+${A}`, 'i'), line);
      m0 = new RegExp(String.raw`\bcash advances\s+${A}$`, 'i').exec(line); if (m0) addTotal('cash', m0[1]!, clean(m0[0]));
      take('fees', new RegExp(String.raw`\bfees(?: charged)?\s+${A}$`, 'i'), line);
      take('interest', new RegExp(String.raw`\binterest(?: charged)?\s+${A}$`, 'i'), line);
      let m = new RegExp(String.raw`^payments\s+${A}$`, 'i').exec(line); if (m) addTotal('payments', m[1]!, clean(m[0]));
      // (the box beside the summary can put its words in front of the line, so "credits" need not be the first word)
      m = new RegExp(combined ? String.raw`(?:^|\s)credits\s+${A}$` : String.raw`^credits\s+(?:[^$]*?\s)?${A}$`, 'i').exec(line); if (m) addTotal(combined ? 'payments' : 'credits', m[1]!, clean(m[0]));
    }
    let m = new RegExp(String.raw`^total new charges\s+${A}$`, 'i').exec(line); if (m && !totals.charges) totals.charges = { sum: cents(signedPlain(m[1]!)), source: clean(m[0]) };
    m = new RegExp(String.raw`\btotal transactions\s+${A}$`, 'i').exec(line); if (m) addTotal('charges', m[1]!, clean(m[0])); // one per card holder
    m = new RegExp(String.raw`^total fees for this period\s+${A}$`, 'i').exec(line); if (m && !totals.fees) totals.fees = { sum: cents(signedPlain(m[1]!)), source: clean(m[0]) };
    m = new RegExp(String.raw`^total interest charged for this period\s+${A}$`, 'i').exec(line); if (m && !totals.interest) totals.interest = { sum: cents(signedPlain(m[1]!)), source: clean(m[0]) };
    if (!section) continue;
    // two dates (transaction, then posting): the posting date is the one inside the billing cycle, and the one the bank's own records use
    const e = HEAD2_DATE_AMT.exec(line) ?? HEAD_DATE_AMT.exec(line);
    if (e?.groups) {
      flush();
      const { desc, amt } = e.groups as { desc: string; amt: string };
      const date = e.groups.d2 ?? e.groups.date!;
      const iso = placeYear(date, per);
      if (!/[A-Za-z]{3}/.test(desc) || /^(?:total|balance)\b/i.test(desc)) continue;
      if (!iso) { unplaced.push(line); continue; }
      place(iso, desc, amt);
      continue;
    }
    const start = new RegExp(String.raw`^(?<date>${MD})\*?\s+(?:(?<d2>${MD})\*?\s+)?(?<desc>.*[A-Za-z]{3}.*)$`).exec(line);
    if (start?.groups) { flush(); pending = { date: start.groups.d2 ?? start.groups.date!, desc: start.groups.desc!, from: line, left: 8 }; continue; }
    if (pending) {
      const tail = new RegExp(String.raw`(?:^|\s)${A}$`).exec(line);
      if (tail && !/^(?:total|balance|continued)\b/i.test(line)) {
        const iso = placeYear(pending.date, per);
        if (iso) place(iso, pending.desc, tail[1]!); else unplaced.push(pending.from);
        pending = null;
      } else if (--pending.left <= 0) flush();
    }
  }
  flush();
  if (!rows.length) return null;
  const proofs: SectionProof[] = [];
  (Object.keys(totals) as CardSection[]).forEach((k) => {
    proofs.push({ what: SECTION_NAME[k], source: totals[k]!.source, printed: money(totals[k]!.sum), read: money(bySection[k].sum), count: bySection[k].n });
  });
  // the account summary printed on the first page must itself add up to the new balance
  const op = h.opening && cents(signedPlain(h.opening.amount)), cl = h.closing && cents(signedPlain(h.closing.amount));
  const { charges, fees, interest } = summary;
  // payments and credits printed as one figure, or as two lines ("Payments", "Credits") that add up
  const payCredits = summary.payCredits ?? (totals.payments ? { v: totals.payments.sum + (totals.credits?.sum ?? 0n), source: [totals.payments.source, totals.credits?.source].filter(Boolean).join('; ') } : undefined);
  if (op !== null && cl !== null && op !== null && payCredits && charges && fees && interest) {
    const pc = payCredits.v < 0n ? -payCredits.v : payCredits.v; // printed with a minus or with "Less"
    proofs.push({ what: 'Account summary', source: `${h.opening!.source}; ${payCredits.source}; ${charges.source}; ${fees.source}; ${interest.source}; ${h.closing!.source}`, printed: money(cl!), read: money(op! - pc + charges.v + (totals.cash?.sum ?? 0n) + fees.v + interest.v), count: 0 });
  }
  let closingDate: string | null = null;
  for (const l of lines) { const m = new RegExp(String.raw`\bclosing date\s+(${MD})(?:\s*-\s*(${MD}))?`, 'i').exec(l); if (m) { closingDate = placeYear(m[2] ?? m[1]!, null); /* \"Opening/Closing Date a - b\": the second */ if (closingDate) break; } }
  const notes = unplaced.length ? [`${unplaced.length} entr${unplaced.length === 1 ? 'y' : 'ies'} looked like transactions but could not be read (no amount found), so they are not included.`] : [];
  return { rows, hints: { ...h, credits: null, debits: null, proofs, closingDate }, notes, unplaced };
}

// ---------------------------------------------------------------- statements with a running balance after each date
// "DESCRIPTION  AMOUNT  MM/DD/YY  BALANCE", under a "DEBITS CREDITS DATE BALANCE" heading. Which column the amount sat in is lost in a
// line of text, so the balance says it: a line is money in or out only when the balance moved by exactly its amount.
const BALANCE_HEAD = /\bdebits?\s+credits?\s+date\s+balance$/i;
const BALANCE_LINE = new RegExp(String.raw`^(?<desc>.+?)\s+(?<amt>${AMT})\s+(?<date>${MD})\s+(?<bal>${AMT})$`);

function readBalanceLines(lines: string[], h: StatementHints): LinesRead | null {
  if (!h.opening || !lines.some((l) => BALANCE_HEAD.test(l))) return null;
  const per = period(lines);
  const rows: string[][] = [];
  const unplaced: string[] = [];
  let balance = cents(signedPlain(h.opening.amount));
  let inTable = false;
  for (const line of lines) {
    if (BALANCE_HEAD.test(line)) { inTable = true; continue; }
    if (/^balance this statement\b/i.test(line)) { inTable = false; continue; }
    const m = inTable ? BALANCE_LINE.exec(line) : null;
    if (!m?.groups) continue;
    const { desc, amt, date, bal } = m.groups as { desc: string; amt: string; date: string; bal: string };
    const amount = cents(plain(amt)), after = cents(signedPlain(bal));
    const moved = after - balance;
    balance = after;
    const iso = placeYear(date, per);
    if (!iso || (moved !== amount && moved !== -amount)) { unplaced.push(line); continue; }
    rows.push([iso, clean(desc), money(moved)]);
  }
  if (!rows.length) return null;
  const notes = unplaced.length ? [`${unplaced.length} line${unplaced.length === 1 ? '' : 's'} did not agree with the running balance, so ${unplaced.length === 1 ? 'it is' : 'they are'} not included.`] : [];
  return { rows, hints: h, notes, unplaced };
}

/** Reads transaction lines. A line is a transaction when it ends in a date and an amount (or starts with a date and ends in an amount). */
export function readStatementLines(lineTexts: string[]): LinesRead {
  const per = period(lineTexts);
  const h = hints(lineTexts);
  if (looksLikeCard(h, lineTexts)) { const c = readCardLines(lineTexts, h); if (c) return c; }
  const b = readBalanceLines(lineTexts, h);
  if (b) return b;
  const rows: string[][] = [];
  const unplaced: string[] = [];
  const notes: string[] = [];
  let section: 1 | -1 | null = null;
  let plainLabel = 'Debit'; // what an entry with no description is called, from the heading above it
  for (const line of lineTexts) {
    // A table of "number date amount" entries, up to three to a line, the number sometimes missing (CHECKS, DEPOSITS): nothing but those, under a heading that says the direction
    if (section !== null && !/[A-Za-z]/.test(line)) {
      const re = new RegExp(String.raw`(?:(?<no>\d{1,8})\*?\s+)?(?<date>${MD})\s+(?<amt>${AMT})(?=\s|$)`, 'g');
      const found = [...line.matchAll(re)];
      if (found.length && line.replace(re, '').trim() === '') {
        for (const f of found) {
          const iso = placeYear(f.groups!.date!, per);
          if (!iso) { unplaced.push(line); continue; }
          rows.push([iso, f.groups!.no ? `${plainLabel} ${f.groups!.no}` : plainLabel, `${section < 0 ? '-' : ''}${plain(f.groups!.amt!)}`]);
        }
        continue;
      }
    }
    const m = TAIL_DATE_AMT.exec(line) ?? HEAD_DATE_AMT.exec(line);
    if (!m?.groups) {
      // a heading changes the direction; a line with an amount but no date (a total, a balance) is not a transaction
      if (!new RegExp(AMT).test(line)) {
        if (/\b(description|date|amount)\b/i.test(line)) continue; // a column header, not a heading
        // a line that ends in a date and something number-like is a transaction whose amount could not be read: it must not be taken for a heading ("CREDIT CRD AUTOPAY" is not a credits heading)
        if (new RegExp(String.raw`\s${MD}\s+\S*\d\S*$`).test(line)) { unplaced.push(line); continue; }
        if (SECTION_END.test(line)) { section = null; continue; }
        plainLabel = /^checks?\b/i.test(line) ? 'Check' : /^deposits?\b/i.test(line) ? 'Deposit' : /^withdrawals?\b/i.test(line) ? 'Withdrawal' : /^(?:other )?credits?\b/i.test(line) ? 'Credit' : 'Debit';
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
  // the statement prints how many credits and debits it holds and what they add up to: if the lines read do not agree, something was missed or misread
  const cents = (s: string) => Math.round(Number(s) * 100);
  const money = (c: number) => (c / 100).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  for (const [word, printed, pick] of [['credit', h.credits, (c: number) => c > 0], ['debit', h.debits, (c: number) => c < 0]] as const) {
    if (!printed) continue;
    const mine = rows.map((r) => cents(r[2]!)).filter(pick);
    const total = mine.reduce((a, c) => a + Math.abs(c), 0);
    const countOff = printed.count !== null && printed.count !== mine.length;
    if (countOff || total !== cents(printed.total))
      notes.push(`The statement says ${printed.count !== null ? `${printed.count} ` : ''}${word}s totalling ${money(cents(printed.total))}, but ${mine.length} totalling ${money(total)} were read. Check the lines against the statement before importing.`);
  }
  if (unplaced.length) notes.push(`${unplaced.length} line${unplaced.length === 1 ? '' : 's'} looked like transactions but could not be placed (no credit/debit heading above, or a date outside the statement period), so they are not included.`);
  return { rows, hints: h, notes, unplaced };
}
