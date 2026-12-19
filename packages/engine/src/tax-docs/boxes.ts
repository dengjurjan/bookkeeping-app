// Reading the numbered boxes of an information return (1099-INT, 1099-DIV, ...) by where words sit on the page. The same reader serves a form that has a
// text layer and a scan read by text recognition, because both come down to words with a position. A box is a label ("1a Total ordinary dividends") and the
// amount printed under it; an amount belongs to the closest label above it in its own column. Nothing here decides what an amount means for the return: it
// only says which amounts sit under which labels, and which amounts it could not place, so nothing is silently left out.
import { MONEY, moneyOf, textOf, type Word } from './words.ts';

export type BoxSpec = { box: string; label: RegExp };
export type Found = { box: string; value: string; word: Word };
export type Placed = { found: Found[]; /** Amounts that sit under no known box (so a person must look), as printed. */ stray: Word[]; /** Boxes with more than one amount under them. */ crowded: string[] };

/** Text recognition often reads a dollar sign as a letter stuck to the amount ("0.00S"); only such a stuck-on symbol is dropped, never a digit. */
export function moneyWord(w: Word): string | null {
  const t = w.text.replace(/^[$S]+(?=[\d(-])/, '').replace(/(?<=\d)[$S]+$/, '');
  return MONEY.test(t) ? moneyOf(t) : null;
}

type Label = { spec: BoxSpec | null; word: Word };
const COLUMN = 100; // points: how far right of its label a value may sit and still be that label's
const SAME_ROW = 260; // points: a value printed on its label's own row may sit this far to the right
const REACH = 70; // points: how far below its label a value may sit

/** Rows of words, left to right, top to bottom. */
function rows(words: Word[]): Word[][] {
  const sorted = [...words].sort((a, b) => a.top - b.top || a.x0 - b.x0);
  const out: Word[][] = [];
  for (const w of sorted) { const last = out[out.length - 1]; if (last && Math.abs(last[0].top - w.top) <= 2.5) last.push(w); else out.push([w]); }
  return out.map((r) => r.sort((a, b) => a.x0 - b.x0));
}

/**
 * Finds each wanted box and its amount. A label starts at a box number ("1a") or, when text recognition lost the number, at the label's own first words;
 * any other "number then a letter word" is still a label (of a box nobody asked for), so an amount under it is not stolen by a wanted box.
 */
export function placeBoxes(words: Word[], specs: BoxSpec[]): Placed {
  const labels: Label[] = [];
  for (const row of rows(words)) {
    for (let i = 0; i < row.length; i++) {
      const w = row[i];
      const ahead = row.slice(i, i + 7).map((x) => x.text).join(' ');
      const spec = specs.find((s) => s.label.test(ahead)) ?? null;
      const numbered = /^\d{1,2}[a-z]?$/.test(w.text) && row[i + 1] !== undefined && /^[A-Za-z]/.test(row[i + 1].text) && row[i + 1].x0 - w.x1 < 14;
      if (spec) { if (!labels.some((l) => l.spec === spec && Math.abs(l.word.top - w.top) < 14 && Math.abs(l.word.x0 - w.x0) < 30)) labels.push({ spec, word: w }); }
      else if (numbered) labels.push({ spec: null, word: w });
    }
  }
  // a box can be named twice on a form (its numbered label and a heading): the numbered one is the box
  const labelsClean = labels.filter((l) => {
    if (!l.spec) return true;
    const same = labels.filter((m) => m.spec === l.spec);
    const pick = same.find((m) => /^\d/.test(m.word.text)) ?? same[0];
    return l === pick;
  });
  const best = new Map<Label, { word: Word; score: number }[]>();
  const stray: Word[] = [];
  for (const w of words) {
    const money = moneyWord(w);
    if (money === null) continue;
    let pick: { l: Label; score: number } | null = null;
    for (const l of labelsClean) {
      const dy = w.top - l.word.top, dx = w.x0 - l.word.x0;
      if (dy < -1 || dy > REACH || dx < -12 || dx > (dy <= 3 ? SAME_ROW : COLUMN + 50)) continue;
      const score = dy + 3 * Math.abs(dx);
      if (!pick || score < pick.score) pick = { l, score };
    }
    if (!pick) { stray.push(w); continue; }
    if (pick.l.spec) { const a = best.get(pick.l) ?? []; a.push({ word: w, score: pick.score }); best.set(pick.l, a); }
    else stray.push(w); // under a label of a box that was not asked for: counted with the strays
  }
  const found: Found[] = []; const crowded: string[] = [];
  for (const [l, xs] of best) {
    xs.sort((a, b) => a.score - b.score);
    found.push({ box: l.spec!.box, value: moneyWord(xs[0].word)!, word: xs[0].word });
    if (xs.length > 1) crowded.push(l.spec!.box);
  }
  return { found, stray, crowded };
}

/** Strays that are not simply another printing of an amount already placed (statements repeat the interest), as a list of printed amounts. */
export function unplaced(p: Placed): string[] {
  const seen = new Set(p.found.map((f) => Number(f.value)));
  return p.stray.map((w) => moneyWord(w)!).filter((v) => Number(v) !== 0 && !seen.has(Number(v)));
}

export const lineText = (words: Word[]) => textOf(words);
