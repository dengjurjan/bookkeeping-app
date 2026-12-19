// Forms 1099-INT and 1099-DIV, read by the position of their numbered boxes (boxes.ts), from a text layer or from a scan read by text recognition.
// The boxes the calculation applies are stored as proposals (INT 1 and 4; DIV 1a, 1b, 2a and 4). An amount in any other box would change the return in a
// way this program does not compute (a foreign tax credit, a 28% rate, an alternative-minimum-tax item, a basis reduction, ...), so it is never dropped:
// it becomes a blocker that names the box and the amount. Names, taxpayer numbers and account numbers are never read.
import type { PdfItem } from '../pdf-text.ts';
import { placeBoxes, unplaced, type BoxSpec } from './boxes.ts';
import { textOf, wordsOf, type Word } from './words.ts';
import { emptyB, type Reading } from './types.ts';

const spec = (box: string, re: string): BoxSpec => ({ box, label: new RegExp(`^(?:${box}\\s+)?${re}`, 'i') });

const INT_BOXES: BoxSpec[] = [
  spec('1', 'interest\\s+income'), spec('2', 'early\\s+withdrawal'), spec('3', 'interest\\s+on\\s+u\\.?s'), spec('4', 'federal\\s+income\\s+tax'),
  spec('5', 'investment\\s+expenses'), spec('6', 'foreign\\s+tax\\s+paid'), spec('8', 'tax-?exempt\\s+interest'), spec('9', 'specified\\s+private'),
];
const INT_USED = new Set(['1', '4']);
const INT_MEANING: Record<string, string> = {
  '2': 'early withdrawal penalty', '3': 'interest on U.S. savings bonds and Treasury obligations', '5': 'investment expenses', '6': 'foreign tax paid',
  '8': 'tax-exempt interest', '9': 'specified private activity bond interest',
};
const DIV_BOXES: BoxSpec[] = [
  spec('1a', 'total\\s+ordinary'), spec('1b', 'qualified\\s+div'), spec('2a', 'total\\s+capital\\s+gain'), spec('2b', 'unrecap'), spec('2c', 'section\\s+1202'),
  spec('2d', 'collectibles'), spec('2e', 'section\\s+897\\s+ordinary'), spec('2f', 'section\\s+897\\s+capital'), spec('3', 'nondividend'), spec('4', 'federal\\s+income\\s+tax'),
  spec('5', 'section\\s+199a'), spec('6', 'investment\\s+expenses'), spec('7', 'foreign\\s+tax\\s+paid'), spec('9', 'cash\\s+liquidation'), spec('10', 'noncash\\s+liquidation'),
  spec('12', 'exempt-?interest'), spec('13', 'specified\\s+private'),
];
const DIV_USED = new Set(['1a', '1b', '2a', '4']);
const DIV_MEANING: Record<string, string> = {
  '2b': 'unrecaptured section 1250 gain', '2c': 'section 1202 gain', '2d': 'collectibles (28%) gain', '2e': 'section 897 ordinary dividends', '2f': 'section 897 capital gain',
  '3': 'nondividend distributions (they reduce the cost basis of the shares)', '5': 'section 199A dividends', '6': 'investment expenses', '7': 'foreign tax paid',
  '9': 'cash liquidation distributions', '10': 'noncash liquidation distributions', '12': 'exempt-interest dividends', '13': 'specified private activity bond interest dividends',
};

type Form = { id: 'INT' | 'DIV'; title: RegExp; specs: BoxSpec[]; used: Set<string>; meaning: Record<string, string>; primary: string; prefix: 'int' | 'div' };
const FORMS: Form[] = [
  { id: 'INT', title: /Form\s*1099-?INT/i, specs: INT_BOXES, used: INT_USED, meaning: INT_MEANING, primary: '1', prefix: 'int' },
  { id: 'DIV', title: /Form\s*1099-?DIV/i, specs: DIV_BOXES, used: DIV_USED, meaning: DIV_MEANING, primary: '1a', prefix: 'div' },
];

export const isForm1099 = (text: string, id: 'INT' | 'DIV') => FORMS.find((f) => f.id === id)!.title.test(text);

/** Reads every page of the given kind. `via` says whether the words came from a text layer or from recognition of a scan (said in each source). */
export function read1099(kind: 'INT' | 'DIV', name: string, pages: PdfItem[][], n0: number, via: 'text' | 'scan' = 'text'): Reading & { blockers: NonNullable<Reading['blockers']>; used: number } {
  const f = FORMS.find((x) => x.id === kind)!;
  const r = { ...emptyB(), used: 0 };
  const seen = new Map<string, number>();
  let n = n0;
  pages.forEach((items, i) => {
    const pno = i + 1;
    const words: Word[] = wordsOf(items);
    const text = textOf(words);
    if (!f.title.test(text)) return;
    const how = via === 'scan' ? ' (read from a scan: check every digit against the page)' : '';
    const label = `${name} p${pno}`;
    const placed = placeBoxes(words, f.specs);
    const val = (b: string) => placed.found.find((x) => x.box === b)?.value;
    if (val(f.primary) === undefined) { r.warnings.push(`${label}: Form 1099-${kind} box ${f.primary} was not found, so nothing was read from this page.`); return; }
    // the same form printed twice (a copy for the recipient and a copy for the files, or a scan twice in one file) must not count twice
    const sig = placed.found.map((x) => `${x.box}=${Number(x.value)}`).sort().join(',');
    if (seen.has(sig)) { r.warnings.push(`${label}: this page shows the same amounts as page ${seen.get(sig)} and was SKIPPED (a second copy of the same form).`); return; }
    seen.set(sig, pno);
    for (const x of placed.found.filter((y) => f.used.has(y.box)).sort((a, b) => a.box.localeCompare(b.box, 'en', { numeric: true })))
      r.facts.push({ key: `${f.prefix}.${n}.box${x.box}`, value: x.value, source: `${label} Form 1099-${kind} box ${x.box}${how}` });
    for (const x of placed.found) {
      if (f.used.has(x.box) || Number(x.value) === 0) continue;
      r.blockers.push({ kind: 'amount', form: `Form 1099-${kind} box ${x.box}`, detail: `Box ${x.box} (${f.meaning[x.box] ?? 'an amount'}) shows ${x.value}. This program does not apply it to the return, so the return cannot be called complete until a person sets this aside with a reason.`, source: `${label}${how}` });
    }
    for (const v of unplaced(placed)) r.blockers.push({ kind: 'amount', form: `Form 1099-${kind}`, detail: `An amount of ${v} was found on the page that could not be matched to a box. It may be a box this program does not apply. Look at the page and set this aside only if it is not income.`, source: `${label}${how}` });
    for (const b of placed.crowded) r.warnings.push(`${label}: more than one amount sits under box ${b}; the nearest was taken. Check it against the page.`);
    const gotPrimary = Number(val(f.primary));
    if (kind === 'DIV') {
      const qual = val('1b');
      if (qual !== undefined && Number(qual) > gotPrimary) r.warnings.push(`${label}: CHECK FAILED box 1b (qualified dividends ${qual}) is more than box 1a (${val('1a')}). One of them was misread.`);
    } else {
      // a bank's own interest statement printed on the same page repeats the interest: it must agree
      const m = /INTEREST\s+EARNED[\s\S]*?\n[^\n]*?([\d,]+\.\d\d)\s*$/i.exec(text);
      if (m) { const stated = Number(m[1].replace(/,/g, '')); if (stated !== gotPrimary) r.warnings.push(`${label}: CHECK FAILED box 1 ${val('1')} vs the interest statement on the page ${m[1]}`); }
    }
    n++; r.used++;
  });
  return r;
}
