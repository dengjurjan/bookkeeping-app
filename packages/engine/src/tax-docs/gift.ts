// A letter from a charity acknowledging a gift of stock (PLAN.md MI-110). A letter has no fixed layout, so only wording that says exactly what it means is
// taken, and a value that is missing or ambiguous is left out and said, never guessed. The letter's own figure is the charity's received value, which is
// NOT the fair market value the deduction rests on (the person gives that); it is read only as a figure to compare with. The organisation's name is not read
// (a letterhead cannot be told from a sentence), and neither is a cash gift: cash gifts go in as one total on the Deductions step, so a cash letter
// read here would look counted when it is not.
import type { PdfItem } from '../pdf-text.ts';
import { moneyOf, textOf, wordsOf } from './words.ts';
import { emptyB, type Reading } from './types.ts';

const flat = (pages: PdfItem[][]) => pages.map((p) => textOf(wordsOf(p))).join('\n').replace(/\s+/g, ' ');
const iso = (s: string): string | null => {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s);
  if (!m) return null;
  const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  const d = new Date(Date.UTC(y, Number(m[1]) - 1, Number(m[2])));
  return d.getUTCFullYear() === y && d.getUTCMonth() === Number(m[1]) - 1 && d.getUTCDate() === Number(m[2]) ? d.toISOString().slice(0, 10) : null;
};

/** Does this read as a charity's acknowledgment of a gift of shares? */
export function isGiftLetter(pages: PdfItem[][]): boolean {
  const t = flat(pages.slice(0, 2));
  return /\b\d[\d,]*(?:\.\d+)?\s+shares?\s+of\b/i.test(t) && /tax[- ]deductible|gift receipt|charitable|acknowledg|your gift|your donation/i.test(t);
}

export function readGiftLetter(name: string, pages: PdfItem[][], n0: number, via: 'text' | 'scan' = 'text'): Reading & { blockers: NonNullable<Reading['blockers']>; used: number } {
  const r = { ...emptyB(), used: 0 };
  const t = flat(pages);
  const how = via === 'scan' ? ' (read from a scan: check against the letter)' : '';
  const src = (what: string) => `${name} gift letter ${what}${how}`;
  const sh = [...t.matchAll(/(?<![\d,.])(\d[\d,]*(?:\.\d+)?)\s+shares?\s+of\b/gi)].map((m) => m[1].replace(/,/g, ''));
  const shares = [...new Set(sh)];
  if (shares.length !== 1) { r.warnings.push(`${name}: ${shares.length ? 'more than one number of shares is named' : 'no number of shares was found'} in the letter, so nothing was read from it.`); return r; }
  const n = n0;
  r.facts.push({ key: `donation.${n}.type`, value: 'stock', source: src('says shares were given') });
  r.facts.push({ key: `donation.${n}.shares`, value: shares[0], source: src('number of shares') });
  const tick = new Set([...t.matchAll(/\(([A-Z]{2,5})\)/g)].map((m) => m[1]).concat([...t.matchAll(/\b([A-Z]{2,5}) stock\b/g)].map((m) => m[1])));
  if (tick.size === 1) r.facts.push({ key: `donation.${n}.ticker`, value: [...tick][0], source: src('stock symbol') });
  else r.warnings.push(`${name}: the stock symbol ${tick.size ? 'is ambiguous' : 'was not found'}; enter it on the Investments & gifts step.`);
  const dates = new Set([...t.matchAll(/(?<![\d/])(\d{1,2}\/\d{1,2}\/(?:\d{4}|\d{2}))(?![\d/])/g)].map((m) => iso(m[1])).filter((d): d is string => d !== null));
  if (dates.size === 1) r.facts.push({ key: `donation.${n}.date`, value: [...dates][0], source: src('date of the gift') });
  else r.warnings.push(`${name}: the date of the gift ${dates.size ? 'is ambiguous in the letter' : 'was not found'}; enter it on the Investments & gifts step. (For stock the date counts when the gift is complete.)`);
  const vals = new Set([...t.matchAll(/\bvalue\s+of\s+\$([\d,]+\.\d\d)/gi)].map((m) => moneyOf(m[1])));
  if (vals.size === 1) {
    r.facts.push({ key: `donation.${n}.stated_value`, value: [...vals][0], source: src('value the charity states') });
    r.warnings.push(`${name}: the value in the letter is the charity's received value. It is not necessarily the fair market value the deduction rests on: that is the mean of the high and low price on the date of the gift, which only you can give on the Investments & gifts step.`);
  } else r.warnings.push(`${name}: no single value of the gift is stated in the letter; the fair market value must come from the stock's prices on the date of the gift.`);
  if (/\bno\s+goods\s+or\s+services\s+(?:were|was)\s+(?:received|provided)|did\s+not\s+(?:receive|provide)\s+any\s+goods\s+or\s+services|fair\s+market\s+value\s+is\s+zero,\s+no\s+goods/i.test(t))
    r.facts.push({ key: `donation.${n}.goods_services`, value: 'none', source: src('says no goods or services were received') });
  else r.warnings.push(`${name}: the letter does not plainly say that no goods or services were received. A written acknowledgment must say whether any were (IRC 170(f)(8)); ask the charity.`);
  r.warnings.push(`${name}: the organisation's name was not read; enter it on the Investments & gifts step. The gift is not deducted until its fair market value and your holding period are entered.`);
  r.used = 1;
  return r;
}
