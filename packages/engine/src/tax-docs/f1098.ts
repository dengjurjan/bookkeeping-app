// Form 1098 mortgage interest statement, read from the text layer (port of taxapp's extract_1098). Box 1 interest, box 2 outstanding principal
// and box 3 origination date, plus the lender's own remaining balance and escrow property taxes when the statement prints them. The same 1098
// often turns up twice (alone and inside a broker package): a copy of an account already read is skipped so the interest is not deducted twice.
import type { PdfItem } from '../pdf-text.ts';
import { moneyOf, textOf, wordsOf } from './words.ts';
import { empty, type Reading } from './types.ts';

export function read1098(name: string, pages: PdfItem[][], n: number, seen: Map<string, string> = new Map()): Reading & { used: number } {
  const r = { ...empty(), used: 0 };
  let k = n;
  pages.forEach((items, i) => {
    const pno = i + 1;
    const t = textOf(wordsOf(items));
    const m1 = /M\s*ortgage interest received[^\n]*\n\$\s*([\d,]+\.\d\d)/.exec(t);
    if (!m1 || !t.includes('1098')) return;
    const acct = /Account number \(see instructions\)\s*\n?\s*([0-9A-Z-]{5,})/.exec(t)?.[1];
    if (acct && seen.has(acct)) { r.warnings.push(`${name} p${pno}: 1098 for an account already read from ${seen.get(acct)} was SKIPPED (duplicate copy)`); return; }
    if (acct) seen.set(acct, name);
    const src = (b: string) => `${name} p${pno} ${b}`;
    r.facts.push({ key: `1098.${k}.box1`, value: moneyOf(m1[1]), source: src('1098 box 1') });
    const m2 = /Outstanding mortgage principal[^\n]*\n(?:[^\n]*\n){0,2}?\$\s*([\d,]+\.\d\d)\s+(\d\d\/\d\d\/\d\d)/.exec(t);
    if (m2) {
      r.facts.push({ key: `1098.${k}.box2`, value: moneyOf(m2[1]), source: src('1098 box 2') });
      r.facts.push({ key: `mortgage.${k}.origination_date`, value: m2[2], source: src('1098 box 3') });
    } else r.warnings.push(`${name} p${pno}: 1098 box 2/3 not found`);
    const flat = t.replace(/\n/g, ' ');
    const bal = /Remaining ?Balance\s+([\d,]+\.\d\d)/.exec(flat);
    if (bal) r.facts.push({ key: `mortgage.${k}.end_balance`, value: moneyOf(bal[1]), source: src('lender statement: remaining balance') });
    const tax = /Property ?Taxes\s+([\d,]+\.\d\d)/.exec(flat);
    if (tax) r.facts.push({ key: 'salt.real_estate', value: moneyOf(tax[1]), source: src('lender escrow: property taxes disbursed') });
    const chk = /Total ?interest ?applied ?in ?20\d\d\s+([\d,]+\.\d\d)/.exec(flat);
    if (chk && Number(moneyOf(chk[1])) !== Number(moneyOf(m1[1]))) r.warnings.push(`${name} p${pno}: CHECK FAILED 1098 box 1 ${m1[1]} vs statement ${chk[1]}`);
    const m45 = /4 Refund of overpaid interest 5 Mortgage insurance premiums[^\n]*\n[^\n]*\$ ([\d,]+\.\d\d) \$ ([\d,]+\.\d\d)/.exec(t);
    if (m45 && (Number(moneyOf(m45[1])) || Number(moneyOf(m45[2])))) r.warnings.push(`${name} p${pno}: 1098 box 4/5 are not zero (${m45[1]}, ${m45[2]}); refunds of interest and mortgage insurance premiums are not handled`);
    k++; r.used++;
  });
  return r;
}
