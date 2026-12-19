// Form 1099-R, distributions from pensions, annuities, retirement plans and IRAs, read by the position of its numbered boxes (boxes.ts).
// Stored as proposals: box 1 gross distribution, box 2a taxable amount, box 4 federal tax withheld, box 7 distribution code and, when the statement prints a
// payment-detail line, the date of payment. The check boxes (taxable amount not determined, total distribution, IRA/SEP/SIMPLE) cannot be told from
// their printed labels in a text layer, so they are NOT read: the person answers them. A form can come in several copies and several to a page:
// one form is taken once (by its document number when it prints one, otherwise by its amounts).
//
// What is not applied is blocked, never guessed: a distribution code other than 1 (early), 2 (early, exception), 7 (normal) and G (direct rollover);
// an amount in boxes 3, 5, 6, 8, 9a, 9b or 10; a blank box 2a (the payer did not work out the taxable amount: the person must).
import type { PdfItem } from '../pdf-text.ts';
import { placeBoxes, unplaced, type BoxSpec } from './boxes.ts';
import { moneyOf, textOf, wordsOf, type Word } from './words.ts';
import { emptyB, type Reading } from './types.ts';

const spec = (box: string, re: string): BoxSpec => ({ box, label: new RegExp(`^(?:${box}\\s+)?${re}`, 'i') });
const BOXES: BoxSpec[] = [
  spec('1', 'gross\\s+distribution'), spec('2a', 'taxable\\s+amount'), spec('3', 'capital\\s+gain'), spec('4', 'federal\\s+income\\s+tax'),
  spec('5', 'employee\\s+contributions'), spec('6', 'net\\s+unrealized'), spec('8', 'other(?!\\s+amount\\s+percentage)'), spec('9b', 'total\\s+employee\\s+contributions'),
  spec('10', 'amount\\s+allocable'),
];
const MEANING: Record<string, string> = { '3': 'capital gain', '5': 'employee contributions or designated Roth contributions', '6': 'net unrealized appreciation in employer securities', '8': 'other', '9b': 'total employee contributions', '10': 'amount allocable to an IRR within 5 years' };
const OK_CODES = new Set(['1', '2', '7', 'G']);
export const isForm1099R = (text: string) => /Distributions\s+From\s+Pensions/i.test(text) && /Gross\s+distribution/i.test(text);

export function read1099R(name: string, pages: PdfItem[][], n0: number, via: 'text' | 'scan' = 'text'): Reading & { blockers: NonNullable<Reading['blockers']>; used: number } {
  const r = { ...emptyB(), used: 0 };
  const seen = new Map<string, string>();
  const detail: { date: string; amount: number }[] = [];
  const allText = pages.map((p) => textOf(wordsOf(p)));
  for (const t of allText) for (const m of t.matchAll(/^(\d\d)\/(\d\d)\/(\d{4})\s+([\d,]+\.\d\d)\b/gm)) detail.push({ date: `${m[3]}-${m[1]}-${m[2]}`, amount: Number(moneyOf(m[4])) });
  let n = n0;
  pages.forEach((items, i) => {
    const pno = i + 1;
    const all = wordsOf(items);
    if (!isForm1099R(textOf(all))) return;
    // one band of the page per printed form (a page can hold two copies)
    const tops = all.filter((w, k) => /^Distributions$/i.test(w.text) && /^From$/i.test(all[k + 1]?.text ?? '') && all[k + 1].top === w.top && /^Pensions/i.test(all[k + 2]?.text ?? '')).map((w) => w.top).sort((a, b) => a - b);
    const bands: Word[][] = tops.length > 1 ? tops.map((t0, k) => all.filter((w) => w.top >= t0 - 12 && w.top < (tops[k + 1] ?? Infinity) - 12)) : [all];
    bands.forEach((words, bi) => {
      const text = textOf(words);
      if (!/Gross\s+distribution/i.test(text)) return;
      const how = via === 'scan' ? ' (read from a scan: check every digit against the page)' : '';
      const label = `${name} p${pno}`;
      const placed = placeBoxes(words, BOXES);
      const val = (b: string) => placed.found.find((x) => x.box === b)?.value;
      const gross = val('1');
      if (gross === undefined) { r.warnings.push(`${label}: Form 1099-R box 1 (gross distribution) was not found, so nothing was read from this form.`); return; }
      const code = /Distribution\s+code\(?s?\)?\s*([0-9A-Z]{1,2})\b/i.exec(text)?.[1] ?? null;
      const doc = /Document\s+ID:\s*([A-Z0-9 ]+?)(?:\s{2,}|\n|This|Account|$)/.exec(text)?.[1]?.trim();
      const sig = doc ? `doc:${doc}` : `${[...placed.found].map((x) => `${x.box}=${Number(x.value)}`).sort().join(',')};${code}`;
      if (seen.has(sig)) { r.warnings.push(`${label}: a second copy of the Form 1099-R already read on ${seen.get(sig)} was SKIPPED.`); return; }
      seen.set(sig, `page ${pno}`);
      r.facts.push({ key: `r.${n}.box1`, value: gross, source: `${label} Form 1099-R box 1${how}` });
      const taxable = val('2a');
      if (taxable !== undefined) r.facts.push({ key: `r.${n}.box2a`, value: taxable, source: `${label} Form 1099-R box 2a${how}` });
      else r.blockers.push({ kind: 'amount', form: 'Form 1099-R box 2a', detail: `Box 2a (taxable amount) is blank or could not be read, so the taxable part of the ${gross} distribution is not known. The person must work it out (for example from Form 8606) and give it as the taxable amount.`, source: `${label}${how}` });
      r.facts.push({ key: `r.${n}.box4`, value: val('4') ?? '0.00', source: `${label} Form 1099-R box 4${val('4') === undefined ? ' (blank on the form)' : ''}${how}` });
      if (code) {
        r.facts.push({ key: `r.${n}.code`, value: code, source: `${label} Form 1099-R box 7${how}` });
        if (!OK_CODES.has(code)) r.blockers.push({ kind: 'amount', form: 'Form 1099-R box 7', detail: `Distribution code ${code}. This program applies only codes 1 (early distribution), 2 (early distribution, exception applies), 7 (normal distribution) and G (direct rollover). Other codes change how the amount is taxed and are not computed.`, source: `${label}${how}` });
      } else r.blockers.push({ kind: 'amount', form: 'Form 1099-R box 7', detail: 'The distribution code in box 7 was not found. The code decides how the amount is taxed.', source: `${label}${how}` });
      for (const x of placed.found) if (MEANING[x.box] && Number(x.value) !== 0)
        r.blockers.push({ kind: 'amount', form: `Form 1099-R box ${x.box}`, detail: `Box ${x.box} (${MEANING[x.box]}) shows ${x.value}. This program does not apply it to the return, so the return cannot be called complete until a person sets this aside with a reason.`, source: `${label}${how}` });
      const d = detail.filter((x) => x.amount === Number(gross));
      if (d.length === 1) r.facts.push({ key: `r.${n}.date`, value: d[0].date, source: `${name} payment detail (date of payment)` });
      const strays = unplaced(placed).filter((v) => !(taxable !== undefined && v === taxable));
      for (const v of strays) r.warnings.push(`${label}: an amount of ${v} on the form was not matched to a box. Check the page.`);
      if (code === '2') r.warnings.push(`${label}: code 2 (early distribution, exception applies). No 10% additional tax is computed; the exception must be identified and documented (Form 5329).`);
      if (code === '1') r.warnings.push(`${label}: code 1 (early distribution, no known exception). The 10% additional tax is computed unless an exception is entered.`);
      r.warnings.push(`${label}: the check boxes of Form 1099-R (taxable amount not determined, total distribution, IRA/SEP/SIMPLE) are not read from a document. If any is checked, say so on the review step.`);
      void bi; n++; r.used++;
    });
  });
  return r;
}
