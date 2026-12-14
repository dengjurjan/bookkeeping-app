// Reading one tax document (PLAN.md MI-70): which form is it, then that form's reader. Scanned pages (no text layer) are not read yet and are
// said so plainly; nothing is guessed. The result is only a proposal: the values are stored unconfirmed and a person confirms each one.
import { createHash } from 'node:crypto';
import { extractPdfItemsAsync, PdfProblem, type PdfItem } from '../pdf-text.ts';
import { read1098 } from './f1098.ts';
import { readW2 } from './w2.ts';
import { textOf, wordsOf } from './words.ts';
import type { Proposed } from './types.ts';

export type DocKind = 'w2' | '1098';
export type DocumentReading = { kind: DocKind | null; facts: Proposed[]; warnings: string[]; sha256: string };

/** The form a set of pages is, from the words printed on it; null when none is recognised. */
export function classify(pages: PdfItem[][]): DocKind | null {
  const t = pages.slice(0, 3).map((p) => textOf(wordsOf(p))).join('\n');
  if (/Wage and Tax Statement/i.test(t)) return 'w2';
  // the form's title is set in separate pieces in some PDFs, so the form number and box 1's caption decide
  if (/\b1098\b/.test(t) && /M\s*ortgage interest received/i.test(t.replace(/\s+/g, ' '))) return '1098';
  return null;
}

export async function readTaxDocument(filename: string, bytes: Buffer): Promise<DocumentReading> {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let pages: PdfItem[][];
  try { pages = await extractPdfItemsAsync(bytes); }
  catch (e) {
    if (e instanceof PdfProblem && e.code === 'no_text') return { kind: null, facts: [], sha256, warnings: [`${filename}: this is a scan or a photo with no text in it. Reading scanned pages is not available yet; nothing from this file was read.`] };
    throw e;
  }
  const kind = classify(pages);
  if (kind === 'w2') { const r = readW2(filename, pages); return { kind, ...r, sha256 }; }
  if (kind === '1098') { const r = read1098(filename, pages, 0); return { kind, facts: r.facts, warnings: r.warnings, sha256 }; }
  return { kind: null, facts: [], sha256, warnings: [`${filename}: this form is not one of the kinds that can be read yet (readers exist for: W-2, 1098). Nothing from this file was read.`] };
}
