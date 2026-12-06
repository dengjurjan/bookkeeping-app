// Reading a scanned PDF (M10b): pages with no text layer are read by Apple's on-device text recognition (Vision) through a small helper
// program, books-ocr (native/books-ocr.swift). Everything stays on the computer. The helper gets the PDF on standard input, prints where each
// word sits, runs with no shell, a time limit and a scrubbed environment, and decides nothing. Recognition can misread a digit, so what it
// produces goes through exactly the same readers and the same add-up proof as text from any other PDF.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PdfProblem, type PdfItem } from './pdf-text.ts';
import { inSlot, runHelper } from './helpers.ts';

const TIME_LIMIT_MS = 240_000;
const MAX_OUTPUT = 60_000_000;
const here = dirname(fileURLToPath(import.meta.url));
const SOURCE = join(here, '..', 'native', 'books-ocr.swift');
const DEV_BUILD = join(here, '..', '..', '..', '.build', 'books-ocr');

/** Where the helper is: next to the program when installed (outside the archive), else built on first use from source in a development checkout. */
function helperPath(): string | null {
  if (process.env.BOOKS_OCR_BIN && existsSync(process.env.BOOKS_OCR_BIN)) return process.env.BOOKS_OCR_BIN;
  const installed = join(here, 'books-ocr').replace('app.asar', 'app.asar.unpacked');
  if (existsSync(installed)) return installed;
  if (existsSync(SOURCE)) {
    const stale = !existsSync(DEV_BUILD) || statSync(DEV_BUILD).mtimeMs < statSync(SOURCE).mtimeMs;
    if (stale) {
      mkdirSync(dirname(DEV_BUILD), { recursive: true });
      const r = spawnSync('swiftc', ['-O', SOURCE, '-o', DEV_BUILD], { shell: false, timeout: 300_000, stdio: 'ignore' });
      if (r.status !== 0) return null;
    }
    return DEV_BUILD;
  }
  return null;
}

export function ocrAvailable(): boolean { return process.platform === 'darwin' && helperPath() !== null; }

const NO_TEXT = 'This PDF has no text in it, which usually means it is a scan or a photo.';

/** The same recognition without holding the engine still: the helper runs asynchronously, in one of the few reading slots, under its time limit. */
export async function extractOcrItemsAsync(bytes: Buffer): Promise<PdfItem[][]> {
  if (process.platform !== 'darwin') throw new PdfProblem('no_text', `${NO_TEXT} Reading scans needs a Mac. Download the statement as a PDF or CSV from your bank’s website instead.`);
  const bin = helperPath();
  if (!bin) throw new PdfProblem('no_text', `${NO_TEXT} The text recognition helper is not available on this computer. Download the statement as a PDF or CSV from your bank’s website instead.`);
  const r = await inSlot(() => runHelper(bin, [], { input: bytes, timeoutMs: TIME_LIMIT_MS, maxBuffer: MAX_OUTPUT, env: { PATH: process.env.PATH ?? '' } }));
  if (r.timedOut) throw new PdfProblem('unreadable', 'Reading this scan took too long and was stopped.');
  if (r.status !== 0) throw new PdfProblem('unreadable', 'This scan could not be read.');
  return ocrPages(r.stdout);
}

function ocrPages(stdout: Buffer): PdfItem[][] {
  let o: { pages?: PdfItem[][]; error?: string };
  try { o = JSON.parse(stdout.toString('utf8')); } catch { throw new PdfProblem('unreadable', 'This scan could not be read.'); }
  if (o.error === 'encrypted') throw new PdfProblem('encrypted', 'This PDF is password protected. Save an unprotected copy from your bank and import that.');
  if (o.error === 'too_many_pages') throw new PdfProblem('too_big', 'This scan has more than 20 pages. Import a shorter period.');
  if (o.error || !o.pages) throw new PdfProblem('unreadable', 'This scan could not be read.');
  if (!o.pages.some((p) => p.length > 0)) throw new PdfProblem('no_text', 'No text could be recognised in this scan. It may be blank or too faint. Download the statement from your bank’s website instead.');
  return o.pages.map((p) => p.map((i) => ({ ...i, word: true })));
}

export function extractOcrItems(bytes: Buffer): PdfItem[][] {
  if (process.platform !== 'darwin') throw new PdfProblem('no_text', `${NO_TEXT} Reading scans needs a Mac. Download the statement as a PDF or CSV from your bank’s website instead.`);
  const bin = helperPath();
  if (!bin) throw new PdfProblem('no_text', `${NO_TEXT} The text recognition helper is not available on this computer. Download the statement as a PDF or CSV from your bank’s website instead.`);
  const r = spawnSync(bin, [], { input: bytes, timeout: TIME_LIMIT_MS, maxBuffer: MAX_OUTPUT, shell: false, env: { PATH: process.env.PATH ?? '' } });
  if (r.error || r.status !== 0) throw new PdfProblem('unreadable', (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
    ? 'Reading this scan took too long and was stopped.' : 'This scan could not be read.');
  return ocrPages(r.stdout);
}
