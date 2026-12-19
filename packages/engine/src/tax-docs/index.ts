// Reading one tax document (PLAN.md MI-70, MI-110): which form is it, then that form's reader. A page with no text layer is read by the text recognition
// helper when this computer has one (macOS, Windows), and every value read that way says so in its source. The result is only a proposal: the values are
// stored unconfirmed and a person confirms each one. A form this program recognises but cannot compute becomes a blocker; a document it does not recognise at all
// is said to be unread.
import { createHash } from 'node:crypto';
import { extractPdfItemsAsync, PdfProblem, type PdfItem } from '../pdf-text.ts';
import { extractOcrItemsAsync, ocrStatus } from '../ocr.ts';
import { compositeBroker, readSchwab, readUbs } from './composite.ts';
import { read1098 } from './f1098.ts';
import { isForm1099, read1099 } from './f1099.ts';
import { isForm1099R, read1099R } from './f1099r.ts';
import { isGiftLetter, readGiftLetter } from './gift.ts';
import { readW2 } from './w2.ts';
import { unsupportedBlockers, unsupportedForms } from './unsupported.ts';
import { textOf, wordsOf } from './words.ts';
import type { Blocker, Proposed } from './types.ts';

export type DocKind = 'w2' | '1098' | '1099-int' | '1099-div' | '1099-r' | 'composite' | 'donation' | 'unsupported';
export type DocumentReading = { kind: DocKind | null; facts: Proposed[]; warnings: string[]; blockers: Blocker[]; sha256: string; readBy: 'text' | 'scan' };

const texts = (pages: PdfItem[][]) => pages.map((p) => textOf(wordsOf(p)));

/** The form a set of pages is, from the words printed on it; null when none is recognised. */
export function classify(pages: PdfItem[][]): DocKind | null {
  const all = texts(pages);
  const t = all.slice(0, 3).join('\n');
  if (/Wage and Tax Statement/i.test(t)) return 'w2';
  if (compositeBroker(all)) return 'composite';
  // the form's title is set in separate pieces in some PDFs, so the form number and box 1's caption decide
  if (/\b1098\b/.test(t) && /M\s*ortgage interest received/i.test(t.replace(/\s+/g, ' '))) return '1098';
  const has = { int: all.some((x) => isForm1099(x, 'INT')), div: all.some((x) => isForm1099(x, 'DIV')), r: all.some(isForm1099R) };
  const count = Number(has.int) + Number(has.div) + Number(has.r);
  if (count > 1) return 'composite';
  if (has.int) return '1099-int';
  if (has.div) return '1099-div';
  if (has.r) return '1099-r';
  if (isGiftLetter(pages)) return 'donation';
  return null;
}

export async function readTaxDocument(filename: string, bytes: Buffer): Promise<DocumentReading> {
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let pages: PdfItem[][];
  let readBy: 'text' | 'scan' = 'text';
  try { pages = await extractPdfItemsAsync(bytes); }
  catch (e) {
    if (!(e instanceof PdfProblem) || e.code !== 'no_text') throw e;
    const st = ocrStatus();
    if (!st.available) return { kind: null, facts: [], blockers: [], sha256, readBy, warnings: [`${filename}: this is a scan or a photo with no text in it, and it cannot be read on this computer (${st.reason ?? 'text recognition is not available'}). Nothing from this file was read.`] };
    pages = await extractOcrItemsAsync(bytes); // a PdfProblem here (too long, unreadable, blank) is shown to the person as it is
    readBy = 'scan';
  }
  const done = (kind: DocKind | null, facts: Proposed[], warnings: string[], blockers: Blocker[] = []): DocumentReading => ({ kind, facts, warnings, blockers, sha256, readBy });
  const kind = classify(pages);
  if (kind === 'w2') { const r = readW2(filename, pages); return done(kind, r.facts, r.warnings); }
  if (kind === '1098') { const r = read1098(filename, pages, 0); return done(kind, r.facts, r.warnings); }
  if (kind === '1099-int') { const r = read1099('INT', filename, pages, 0, readBy); return done(kind, r.facts, r.warnings, r.blockers); }
  if (kind === '1099-div') { const r = read1099('DIV', filename, pages, 0, readBy); return done(kind, r.facts, r.warnings, r.blockers); }
  if (kind === '1099-r') { const r = read1099R(filename, pages, 0, readBy); return done(kind, r.facts, r.warnings, r.blockers); }
  if (kind === 'donation') { const r = readGiftLetter(filename, pages, 0, readBy); return done(kind, r.facts, r.warnings, r.blockers); }
  if (kind === 'composite') {
    const broker = compositeBroker(texts(pages));
    const parts = [] as { facts: Proposed[]; warnings: string[]; blockers: Blocker[] }[];
    if (broker === 'schwab') parts.push(readSchwab(filename, pages, 0));
    else if (broker === 'ubs') parts.push(readUbs(filename, pages, 0));
    else {
      if (texts(pages).some((x) => isForm1099(x, 'INT'))) parts.push(read1099('INT', filename, pages, 0, readBy));
      if (texts(pages).some((x) => isForm1099(x, 'DIV'))) parts.push(read1099('DIV', filename, pages, 0, readBy));
    }
    if (texts(pages).some(isForm1099R)) parts.push(read1099R(filename, pages, 0, readBy));
    return done(kind, parts.flatMap((p) => p.facts), parts.flatMap((p) => p.warnings), parts.flatMap((p) => p.blockers));
  }
  const forms = unsupportedForms(pages);
  if (forms.length) return done('unsupported', [], [`${filename}: ${forms.join(', ')} found. This program cannot compute it; it is recorded as something the return is blocked on.`], unsupportedBlockers(filename, forms));
  return done(null, [], [`${filename}: this form is not one of the kinds that can be read yet (readers exist for: W-2, 1098, 1099-INT, 1099-DIV, 1099-R, broker composite 1099 from Schwab and UBS, gift letters for stock). Nothing from this file was read.`]);
}
