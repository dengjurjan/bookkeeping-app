// Form W-2, read from the text layer by where the words sit (port of taxapp's extract_w2). Boxes 1 to 6, box 12 codes and the state/local boxes;
// the printed earnings summary on the same page is an independent check of boxes 1 to 6. The employee's name, SSN and the employer's EIN are
// never read.
import type { PdfItem } from '../pdf-text.ts';
import { MONEY, moneyOf, textOf, wordsOf, type Word } from './words.ts';
import { empty, type Reading } from './types.ts';

export function readW2(name: string, pages: PdfItem[][], n = 0): Reading {
  const r = empty();
  const page = pages[0];
  if (!page) return r;
  const words = wordsOf(page);
  const text = textOf(words);
  if (!text.includes('Wage and Tax Statement')) return r;
  const left = words.filter((w) => w.text === 'Wages,' && w.x0 < 80).sort((a, b) => a.top - b.top);
  if (!left.length) { r.warnings.push(`${name}: W-2 layout not recognised (no box-1 label)`); return r; }
  const y0 = left[0].top - 25;
  const y1 = left.length > 1 ? left[1].top - 30 : 10_000; // stop before the next copy
  const region = words.filter((w) => w.top >= y0 && w.top < y1 && w.x0 < 300);
  const nums = region.filter((w) => MONEY.test(w.text));
  const src = (b: string | number) => `${name} p1 box ${b} (text-layer geometry)`;
  const lab = (t: string, col: (w: Word) => boolean, order: number): Word | undefined => region.filter((w) => w.text === t && col(w)).sort((a, b) => a.top - b.top)[order];
  const L = (w: Word) => w.x0 < 80, R = (w: Word) => w.x0 > 100 && w.x0 < 160;
  const cells: Record<number, Word | undefined> = { 1: lab('Wages,', L, 0), 3: lab('Social', L, 0), 5: lab('Medicare', L, 0), 2: lab('Federal', R, 0), 4: lab('Social', R, 0), 6: lab('Medicare', R, 0) };
  const rightX = cells[2] ? cells[2]!.x0 : 123;
  for (const box of [1, 2, 3, 4, 5, 6]) {
    const lw = cells[box];
    if (!lw) { r.warnings.push(`${name}: W-2 box ${box} label not found`); continue; }
    const [lo, hi] = box % 2 ? [lw.x0 - 5, rightX - 8] : [lw.x0 - 5, lw.x0 + 120];
    const c = nums.filter((x) => x.x0 >= lo && x.x0 < hi && x.top >= lw.top - 16 && x.top <= lw.top - 3).sort((a, b) => a.top - b.top || a.x0 - b.x0);
    if (c.length) r.facts.push({ key: `w2.${n}.box${box}`, value: moneyOf(c[0].text), source: src(box) });
  }
  // box 12 a-d: the label, then a code (one or two capital letters) and the amount on the same line
  for (const w of region) {
    if (/^12[abcd]$/.test(w.text)) {
      const line = region.filter((x) => Math.abs(x.top - w.top) <= 4 && x.x0 > w.x0);
      const code = line.find((x) => /^[A-Z]{1,2}$/.test(x.text));
      const amt = line.find((x) => MONEY.test(x.text));
      if (code && amt) r.facts.push({ key: `w2.${n}.box12.${code.text.toLowerCase()}`, value: moneyOf(amt.text), source: src(w.text) });
    }
  }
  // state and local rows: the value sits just below its label
  for (const [box, tag] of [[16, '16State'], [17, '17State'], [18, '18Local'], [19, '19Local']] as const) {
    // the box number and its caption are one word in some PDFs ("16State") and two in others ("16", "State")
    const num = String(box);
    const lw = region.find((w) => w.text === tag) ?? region.find((w) => w.text === num && region.some((x) => x !== w && x.text.startsWith(tag.slice(num.length)) && Math.abs(x.top - w.top) <= 3 && x.x0 > w.x1 - 1 && x.x0 < w.x1 + 12));
    if (lw) {
      const c = nums.filter((x) => x.x0 >= lw.x0 - 3 && x.x0 <= lw.x0 + 45 && x.top >= lw.top + 3 && x.top <= lw.top + 16);
      if (c.length) r.facts.push({ key: `w2.${n}.box${box}`, value: moneyOf(c[0].text), source: src(box) });
    }
  }
  // cross-check against the printed earnings summary (independent text on the same page)
  const got = new Map(r.facts.map((f) => [f.key, f.value]));
  const flat = text.replace(/\n/g, ' ');
  const m = /Total Reported Wages\s+\$([\d,.]+)\s+\$([\d,.]+)\s+\$([\d,.]+)/.exec(flat);
  const t = /Tax Withheld\s+\$([\d,.]+)\s+\$([\d,.]+)\s+\$([\d,.]+)/.exec(flat);
  const pairs: [string, string][] = [];
  if (m) pairs.push([`w2.${n}.box1`, m[1]], [`w2.${n}.box3`, m[2]], [`w2.${n}.box5`, m[3]]);
  if (t) pairs.push([`w2.${n}.box2`, t[1]], [`w2.${n}.box4`, t[2]], [`w2.${n}.box6`, t[3]]);
  for (const [k, s] of pairs) if (got.has(k) && Number(got.get(k)) !== Number(moneyOf(s))) r.warnings.push(`${name}: CHECK FAILED ${k}: boxes say ${got.get(k)}, summary says ${moneyOf(s)}`);
  if (!pairs.length) r.warnings.push(`${name}: no earnings summary found; W-2 values not cross-checked`);
  return r;
}
