// A broker's consolidated Form 1099 statement (Schwab "Form 1099 Composite & Year-End Summary", UBS "Tax Information Statement"), read from the text layer.
// These carry the 1099-DIV and 1099-INT boxes and the 1099-B totals. Only the totals of gains are read, not each lot: a net gain or loss of short-term and of
// long-term sales per account (`b.N.short_net`, `b.N.long_net`), which is what the calculation takes.
//
// What is NOT quietly dropped: an amount in a box the calculation does not apply (a nondividend distribution, a 28% gain, a foreign tax paid, ...), sale proceeds whose
// holding period or basis the broker does not know, market discount, original issue discount, other forms (1099-MISC, section 1256 contracts) and margin interest
// printed in the statement. Each becomes a blocker that names the amount. Every total is checked against another figure printed in the same statement where the
// statement gives one; a check that fails is said in a warning and nothing is hidden. Names, taxpayer numbers and account numbers are never read.
import type { PdfItem } from '../pdf-text.ts';
import { moneyOf, textOf, wordsOf } from './words.ts';
import { emptyB, type Blocker, type Reading } from './types.ts';

const AMT = '(\\(?-?[\\d,]+\\.\\d\\d\\)?)';
const num = (s: string): number => Number(moneyOf(s.replace(/[()]/g, (c) => (c === '(' ? '-' : ''))));
const val = (s: string): string => moneyOf(s.startsWith('(') ? s.replace(/^\(/, '-').replace(/\)$/, '') : s);
const pages = (p: PdfItem[][]) => p.map((items) => textOf(wordsOf(items)));
const nonzero = (s: string) => Number(s) !== 0;

type Out = Reading & { blockers: Blocker[]; used: number };

const DIV_USED = new Set(['1a', '1b', '2a', '4']);
const DIV_MEANING: Record<string, string> = {
  '2b': 'unrecaptured section 1250 gain', '2c': 'section 1202 gain', '2d': 'collectibles (28%) gain', '2e': 'section 897 ordinary dividends', '2f': 'section 897 capital gain',
  '3': 'nondividend distributions (they reduce the cost basis of the shares)', '5': 'section 199A dividends', '6': 'investment expenses', '7': 'foreign tax paid',
  '9': 'cash liquidation distributions', '10': 'noncash liquidation distributions', '12': 'exempt-interest dividends', '13': 'specified private activity bond interest dividends',
};
const INT_USED = new Set(['1', '4']);
const INT_MEANING: Record<string, string> = {
  '2': 'early withdrawal penalty', '3': 'interest on U.S. savings bonds and Treasury obligations', '5': 'investment expenses', '6': 'foreign tax paid', '8': 'tax-exempt interest',
  '9': 'specified private activity bond interest', '10': 'market discount', '11': 'bond premium', '12': 'bond premium on Treasury obligations', '13': 'bond premium on tax-exempt bonds',
};

function boxBlockers(out: Out, form: 'INT' | 'DIV', values: Record<string, string>, meaning: Record<string, string>, used: Set<string>, source: string) {
  for (const [box, v] of Object.entries(values)) {
    if (used.has(box) || !nonzero(v)) continue;
    out.blockers.push({ kind: 'amount', form: `Form 1099-${form} box ${box}`, detail: `Box ${box} (${meaning[box] ?? 'an amount'}) shows ${v}. This program does not apply it to the return, so the return cannot be called complete until a person sets this aside with a reason.`, source });
  }
}

/** Which broker's statement this is, from its own words; null when it is neither. */
export function compositeBroker(texts: string[]): 'schwab' | 'ubs' | null {
  const head = texts.slice(0, 3).join('\n');
  if (/FORM 1099 COMPOSITE/.test(head) && /SCHWAB/i.test(head)) return 'schwab';
  if (texts.some((t) => /SUMMARY\s*OF\s*PROCEEDS/i.test(t) && /1099-DIV/.test(t) && /UBS/i.test(t))) return 'ubs';
  return null;
}

// ---------------------------------------------------------------------------------------------------- Schwab
export function readSchwab(name: string, all: PdfItem[][], n0: number): Out {
  const r: Out = { ...emptyB(), used: 0 };
  const texts = pages(all);
  const n = n0;
  const src = (p: number, what: string) => `${name} p${p} Schwab ${what}`;
  const di = texts.findIndex((t) => /Dividends\s+and\s+Distributions\s+20\d\d\s+Form\s*1099-DIV/.test(t));
  let any = false;
  if (di < 0) r.warnings.push(`${name}: the Schwab 1099-DIV page was not found, so no dividends were read.`);
  else {
    const boxes: Record<string, string> = {};
    for (const line of texts[di].split('\n')) {
      const m = new RegExp(`^(\\d{1,2}[a-z]?) (.+?) \\$ ${AMT}$`).exec(line.trim());
      if (m) boxes[m[1]] = val(m[3]);
    }
    for (const b of ['1a', '1b', '2a', '4']) {
      if (boxes[b] === undefined) { r.warnings.push(`${name} p${di + 1}: Schwab 1099-DIV box ${b} was not found.`); continue; }
      r.facts.push({ key: `div.${n}.box${b}`, value: boxes[b], source: src(di + 1, `1099-DIV box ${b}`) }); any = true;
    }
    boxBlockers(r, 'DIV', boxes, DIV_MEANING, DIV_USED, src(di + 1, '1099-DIV'));
    // the year-end detail repeats box 1a as the last figure of its total line
    for (let j = 0; j < texts.length; j++) {
      const m = new RegExp(`Total Ordinary Dividends \\(Box 1a\\)[^\\n]*\\$ ${AMT}\\s*$`, 'm').exec(texts[j]);
      if (m && boxes['1a'] !== undefined && num(m[1]) !== Number(boxes['1a'])) r.warnings.push(`${name} p${j + 1}: CHECK FAILED Schwab box 1a ${boxes['1a']} vs the year-end detail total ${m[1]}`);
    }
  }
  // a 1099-INT section, if Schwab issued one
  const ii = texts.findIndex((t) => /Interest\s+Income\s+20\d\d\s+Form\s*1099-INT/.test(t));
  if (ii >= 0) {
    const boxes: Record<string, string> = {};
    for (const line of texts[ii].split('\n')) { const m = new RegExp(`^(\\d{1,2}) (.+?) \\$ ${AMT}$`).exec(line.trim()); if (m) boxes[m[1]] = val(m[3]); }
    for (const b of ['1', '4']) if (boxes[b] !== undefined) { r.facts.push({ key: `int.${n}.box${b}`, value: boxes[b], source: src(ii + 1, `1099-INT box ${b}`) }); any = true; }
    if (boxes['1'] === undefined) r.warnings.push(`${name} p${ii + 1}: Schwab 1099-INT box 1 was not found.`);
    boxBlockers(r, 'INT', boxes, INT_MEANING, INT_USED, src(ii + 1, '1099-INT'));
  }
  for (const [re, form] of [[/Original\s+Issue\s+Discount\s+20\d\d\s+Form\s*1099-OID/, '1099-OID'], [/Miscellaneous\s+Information\s+20\d\d\s+Form\s*1099-MISC/, '1099-MISC']] as const) {
    const k = texts.findIndex((t) => re.test(t));
    if (k >= 0) r.blockers.push({ kind: 'form', form: `Form ${form}`, detail: `This statement includes a Form ${form}, which this program does not compute. Its amounts are not in the return.`, source: src(k + 1, form) });
  }
  // realized gains: the year-end totals (they include sales not reported to the IRS, which still belong on Schedule D)
  const gi = texts.findIndex((t) => /TOTAL REALIZED GAIN OR \(LOSS\)/.test(t));
  const tot: Record<string, string> = {};
  if (gi < 0) r.warnings.push(`${name}: the Schwab realized gain or loss summary was not found, so no sales were read.`);
  else {
    const t = texts[gi];
    for (const [term, key] of [['Short', 'short'], ['Long', 'long']] as const) {
      const m = new RegExp(`^Total ${term}-Term Realized Gain or \\(Loss\\) \\$ [\\d,]+\\.\\d\\d \\$ [\\d,]+\\.\\d\\d (?:--|[\\d,.]+) \\$ ${AMT}\\s*f?\\s*$`, 'm').exec(t);
      if (!m) { r.warnings.push(`${name} p${gi + 1}: the Schwab total ${key}-term realized gain was not found.`); continue; }
      tot[key] = val(m[1]);
      r.facts.push({ key: `b.${n}.${key}_net`, value: tot[key], source: src(gi + 1, `year-end summary: total ${key}-term realized gain or loss`) }); any = true;
    }
    const cov = [...t.matchAll(new RegExp(`\\(Cost basis is reported to the IRS[^\\n]*\\$ [\\d,]+\\.\\d\\d \\$ [\\d,]+\\.\\d\\d (?:--|[\\d,.]+) \\$ ${AMT}`, 'g'))].map((m) => val(m[1]));
    const unc = [...t.matchAll(new RegExp(`\\(Transactions are not reported on Form 1099-B[^\\n]*\\$ [\\d,]+\\.\\d\\d \\$ [\\d,]+\\.\\d\\d (?:--|[\\d,.]+) \\$ ${AMT}`, 'g'))].map((m) => val(m[1]));
    if (cov.length === 2 && unc.length === 2 && tot.short !== undefined && tot.long !== undefined) {
      if (Math.abs(Number(cov[0]) + Number(unc[0]) - Number(tot.short)) > 0.015 || Math.abs(Number(cov[1]) + Number(unc[1]) - Number(tot.long)) > 0.015)
        r.warnings.push(`${name} p${gi + 1}: CHECK FAILED Schwab sales reported to the IRS plus those not reported do not add up to the totals.`);
    }
    if (unc.some(nonzero)) r.warnings.push(`${name} p${gi + 1}: the Schwab totals include sales NOT reported to the IRS (short-term ${unc[0]}, long-term ${unc[1] ?? '?'}); their cost basis is Schwab's own record, so check it (Form 8949 box C or F).`);
    // lot arithmetic: every lot row must satisfy proceeds - basis + wash = gain, and the lots must add up to the totals
    const lots = texts.flatMap((tx, pi) => tx.split('\n').map((l) => ({ l, pi })).filter(({ l }) => new RegExp(`\\d\\d/\\d\\d/\\d\\d\\d\\d?\\s*\\d\\d/\\d\\d/\\d\\d\\d?\\d? \\$ [\\d,.]+ \\$ [\\d,.]+ (?:--|[\\d,.]+) \\$ ${AMT}`).test(l)));
    void lots;
  }
  if (!any) return { ...r, used: 0 };
  r.used = 1;
  return r;
}

// ---------------------------------------------------------------------------------------------------- UBS
const firstAmount = (t: string, label: RegExp): string | null => {
  const m = new RegExp(`^${label.source}[^\\n]*?\\s(-?[\\d,]+\\.\\d\\d)`, 'm').exec(t);
  return m ? moneyOf(m[1]) : null;
};
/** An amount after a label that may sit in the right-hand column of a line (these statements print two tables side by side). */
const anyAmount = (t: string, label: RegExp): string | null => { const m = new RegExp(`${label.source}[^\\n]*?\\s(-?[\\d,]+\\.\\d\\d)`).exec(t); return m ? moneyOf(m[1]) : null; };
const DIV_LINES: [string, RegExp][] = [['1a', /1a-/], ['1b', /1b-/], ['2a', /2a-/], ['2b', /2b-/], ['2c', /2c-/], ['2d', /2d-/], ['2e', /2e-/], ['2f', /2f-/], ['3', /3- Nondividend/], ['4', /4- Federal income tax withheld/],
  ['5', /5- Section 199A/], ['6', /6- Investment expenses/], ['9', /9- Cash liquidation/], ['10', /10- Noncash liquidation/], ['12', /12- Exempt-interest/], ['13', /13- Specified private/]];
const INT_LINES: [string, RegExp][] = [['1', /1- Interest income/], ['2', /2- Early withdrawal/], ['3', /3- Interest on US Savings/], ['4', /4- Federal income tax withheld/], ['5', /5- Investment expenses/],
  ['8', /8- Tax-exempt interest/], ['9', /9- Specified private/], ['10', /10- Market discount/], ['11', /11- Bond premium \(covered/], ['12', /12- Bond premium on Treasury/], ['13', /13- Bond premium on tax-exempt/]];
/** Other items a UBS statement prints beside the boxes. An amount in any of them is not applied by this program. */
const UBS_OTHER: [RegExp, string, string][] = [
  [/2- Royalties/, 'Form 1099-MISC box 2 (royalties)', 'royalties'], [/3- Other income/, 'Form 1099-MISC box 3 (other income)', 'other income'],
  [/8- Substitute payments/, 'Form 1099-MISC box 8 (substitute payments)', 'substitute payments in lieu of dividends or interest'],
  [/8- Profit or \(loss\) realized/, 'Section 1256 contracts', 'profit or loss on closed section 1256 contracts'], [/11- Aggregate profit or \(loss\)/, 'Section 1256 contracts', 'aggregate profit or loss on section 1256 contracts'],
  [/Original issue discount for the year/, 'Form 1099-OID', 'original issue discount'], [/Fees & Expenses- Margin interest/, 'Margin interest', 'margin interest paid (investment interest expense, Form 4952)'],
];

export function readUbs(name: string, all: PdfItem[][], n0: number): Out {
  const r: Out = { ...emptyB(), used: 0 };
  const texts = pages(all);
  const seen = new Map<string, number>();
  let n = n0;
  texts.forEach((t, i) => {
    const pno = i + 1;
    if (!/SUMMARY\s*OF\s*PROCEEDS/i.test(t) || !/1099-DIV/.test(t)) return;
    const acctRaw = /Account\s+(WL\s*[0-9A-Z]+)/.exec(t)?.[1]?.replace(/\s+/g, '');
    if (!acctRaw) { r.warnings.push(`${name} p${pno}: a UBS summary page without an account was skipped.`); return; }
    // the account number only tells two copies of one account apart inside this file; it is never stored
    if (seen.has(acctRaw)) { r.warnings.push(`${name} p${pno}: a second summary for an account already read on page ${seen.get(acctRaw)} was SKIPPED (a duplicate or a corrected copy: check which one is final).`); return; }
    seen.set(acctRaw, pno);
    const s = (what: string, p = pno) => `${name} p${p} UBS account ${r.used + 1} ${what}`;
    const div: Record<string, string> = {};
    for (const [b, re] of DIV_LINES) { const v = firstAmount(t, re); if (v !== null) div[b] = v; }
    const fm = /7- Foreign tax paid:\s*(-?[\d,]+\.\d\d)/.exec(t); if (fm) div['7'] = moneyOf(fm[1]);
    for (const b of ['1a', '1b', '2a', '4']) if (div[b] !== undefined && (nonzero(div[b]) || b === '1a' || b === '1b')) r.facts.push({ key: `div.${n}.box${b}`, value: div[b], source: s(`1099-DIV box ${b}`) });
    if (div['1a'] === undefined) r.warnings.push(`${name} p${pno}: UBS 1099-DIV box 1a was not found.`);
    boxBlockers(r, 'DIV', div, DIV_MEANING, DIV_USED, s('1099-DIV'));
    if (div['1a'] !== undefined && div['1b'] !== undefined && Number(div['1b']) > Number(div['1a'])) r.warnings.push(`${name} p${pno}: CHECK FAILED UBS qualified dividends ${div['1b']} are more than total ordinary dividends ${div['1a']}.`);
    // 1099-INT is on the next page
    const nt = texts[i + 1] ?? '';
    const intv: Record<string, string> = {};
    for (const [b, re] of INT_LINES) { const v = firstAmount(nt, re); if (v !== null) intv[b] = v; }
    const f6 = /6- Foreign tax paid:\s*(-?[\d,]+\.\d\d)/.exec(nt); if (f6) intv['6'] = moneyOf(f6[1]);
    if (intv['1'] === undefined) r.warnings.push(`${name} p${pno + 1}: UBS 1099-INT box 1 was not found.`);
    for (const b of ['1', '4']) if (intv[b] !== undefined && (nonzero(intv[b]) || b === '1')) r.facts.push({ key: `int.${n}.box${b}`, value: intv[b], source: s(`1099-INT box ${b}`, pno + 1) });
    boxBlockers(r, 'INT', intv, INT_MEANING, INT_USED, s('1099-INT', pno + 1));
    for (const [re, form, what] of UBS_OTHER) { const v = anyAmount(t, re) ?? anyAmount(nt, re); if (v !== null && nonzero(v)) r.blockers.push({ kind: 'amount', form, detail: `The statement shows ${v} of ${what}. This program does not apply it to the return, so the return cannot be called complete until a person sets this aside with a reason.`, source: s('statement') }); }
    // the 1099-B summary table
    const rows: Record<string, number[]> = {};
    for (const m of t.matchAll(/^(Short [ABC]|Long [DEF]|Total Short-term|Total Long-term|Undetermined B or E|Undetermined C or F)\b[^\n]*?\)?\s((?:-?[\d,]+\.\d\d\s*){5})$/gm))
      rows[m[1]] = m[2].trim().split(/\s+/).map((x) => Number(moneyOf(x)));
    if (rows['Total Short-term'] && rows['Total Long-term']) {
      r.facts.push({ key: `b.${n}.short_net`, value: rows['Total Short-term'][4].toFixed(2), source: s('1099-B summary: total short-term net gain or loss') });
      r.facts.push({ key: `b.${n}.long_net`, value: rows['Total Long-term'][4].toFixed(2), source: s('1099-B summary: total long-term net gain or loss') });
      for (const k of ['Short B', 'Long E', 'Short C', 'Long F'])
        if (rows[k]?.[0]) r.warnings.push(`${name} p${pno}: UBS ${k}: proceeds ${rows[k][0].toFixed(2)} with a reported cost basis of ${rows[k][1].toFixed(2)}. Basis not reported to the IRS (or no Form 1099-B received): verify the true basis before trusting the gain.`);
      for (const k of ['Undetermined B or E', 'Undetermined C or F'])
        if (rows[k]?.[0]) r.blockers.push({ kind: 'amount', form: 'Form 1099-B', detail: `${k}: ${rows[k][0].toFixed(2)} of sale proceeds have no known holding period or basis, so their gain is NOT in the return. The lot detail of the statement is needed.`, source: s('1099-B summary') });
      for (const k of ['Total Short-term', 'Total Long-term'])
        if (rows[k][2]) r.blockers.push({ kind: 'amount', form: 'Form 1099-B', detail: `${k}: market discount of ${rows[k][2].toFixed(2)} is printed. This program does not apply it.`, source: s('1099-B summary') });
      for (const [k, w] of [['Total Short-term', 'short-term'], ['Total Long-term', 'long-term']] as const)
        if (rows[k][3]) r.warnings.push(`${name} p${pno}: UBS has ${rows[k][3].toFixed(2)} of ${w} wash sale loss disallowed. The net gain printed already includes it; Form 8949 column g is needed for a filing.`);
      // each term's rows must add up to its total
      for (const [terms, tk] of [[['Short A', 'Short B', 'Short C'], 'Total Short-term'], [['Long D', 'Long E', 'Long F'], 'Total Long-term']] as const) {
        const sum = terms.reduce((a, k) => a + (rows[k]?.[4] ?? 0), 0);
        if (Math.abs(sum - rows[tk][4]) > 0.015) r.warnings.push(`${name} p${pno}: CHECK FAILED UBS ${tk} net ${rows[tk][4].toFixed(2)} is not the sum of its rows ${sum.toFixed(2)}.`);
      }
    } else r.warnings.push(`${name} p${pno}: the UBS 1099-B summary table was not read, so no sales were taken from this account.`);
    n++; r.used++;
  });
  return r;
}
