// Turns the text pieces a PDF gives (phrases with a position, see pdf-text.ts) into what a form reader needs: single words with a box, and
// lines of text. Positions are PDF points; `top` grows downward, as on the printed page. Pure functions, no files, no decisions.
import type { PdfItem } from '../pdf-text.ts';

export type Word = { text: string; x0: number; x1: number; top: number; bottom: number };

/** Splits every piece at spaces; each word gets its share of the piece's width in proportion to its characters. */
export function wordsOf(items: PdfItem[]): Word[] {
  const out: Word[] = [];
  for (const it of items) {
    const len = it.s.length;
    if (!len) continue;
    const top = -(it.y + it.h * 0.8), bottom = top + it.h;
    if (it.word) { out.push({ text: it.s, x0: it.x, x1: it.x + it.w, top, bottom }); continue; }
    for (const m of it.s.matchAll(/\S+/g)) {
      const a = m.index ?? 0;
      out.push({ text: m[0], x0: it.x + (it.w * a) / len, x1: it.x + (it.w * (a + m[0].length)) / len, top, bottom });
    }
  }
  return out;
}

/** The page as lines: words whose tops are within a few points are one line, left to right; lines top to bottom, joined with newlines. */
export function textOf(words: Word[]): string {
  const sorted = [...words].sort((a, b) => a.top - b.top || a.x0 - b.x0);
  const lines: Word[][] = [];
  for (const w of sorted) {
    const last = lines[lines.length - 1];
    if (last && Math.abs(last[0].top - w.top) <= 2.5) last.push(w); else lines.push([w]);
  }
  return lines.map((l) => l.sort((a, b) => a.x0 - b.x0).map((w) => w.text).join(' ')).join('\n');
}

/** A money amount as printed: $1,023.25, (5,431.52) or -5,431.52. Null when the text is not one. */
export const MONEY = /^\$?\(?-?[\d,]*\d[.,]\d\d\)?$/;
export function moneyOf(s: string): string {
  let t = s.replace(/\$/g, '').replace('(', '-').replace(')', '').trim();
  const m = /[.,](\d\d)$/.exec(t);
  if (!m) return t.replace(/,/g, '');
  t = t.slice(0, m.index).replace(/[,.]/g, '') + '.' + m[1];
  return t.replace(/^(-?)0+(?=\d)/, '$1');
}
