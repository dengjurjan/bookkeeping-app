// Reading a scanned PDF (M10b): pages with no text layer are read by Apple's on-device text recognition (Vision) through a small helper
// program, books-ocr (native/books-ocr.swift). Everything stays on the computer. The helper gets the PDF on standard input, prints where each
// word sits, runs with no shell, a time limit and a scrubbed environment, and decides nothing. Recognition can misread a digit, so what it
// produces goes through exactly the same readers and the same add-up proof as text from any other PDF.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PdfProblem, type PdfItem } from './pdf-text.ts';
import { helperEnv, inSlot, runHelper } from './helpers.ts';

const TIME_LIMIT_MS = 240_000;
const MAX_OUTPUT = 60_000_000;
const here = dirname(fileURLToPath(import.meta.url));
const WINDOWS = process.platform === 'win32';
/** Recognition exists on macOS (Apple's Vision) and Windows (the text recognition built into Windows). Anywhere else a scan cannot be read. */
const SUPPORTED = process.platform === 'darwin' || WINDOWS;
const BIN_NAME = WINDOWS ? 'books-ocr.exe' : 'books-ocr';
const SOURCE = join(here, '..', 'native', 'books-ocr.swift');
const WIN_PROJECT = join(here, '..', 'native', 'windows', 'books-ocr', 'books-ocr.csproj');
const DEV_BUILD = join(here, '..', '..', '..', '.build', WINDOWS ? join('win-ocr', BIN_NAME) : 'books-ocr');

/** Where the helper is: next to the program when installed (outside the archive), else built on first use from source in a development checkout. */
function helperPath(): string | null {
  if (process.env.BOOKS_OCR_BIN && existsSync(process.env.BOOKS_OCR_BIN)) return process.env.BOOKS_OCR_BIN;
  const installed = join(here, BIN_NAME).replace('app.asar', 'app.asar.unpacked');
  if (existsSync(installed)) return installed;
  const source = WINDOWS ? WIN_PROJECT : SOURCE;
  if (existsSync(source)) {
    const newest = WINDOWS ? Math.max(statSync(source).mtimeMs, statSync(join(dirname(source), 'Program.cs')).mtimeMs) : statSync(source).mtimeMs;
    const stale = !existsSync(DEV_BUILD) || statSync(DEV_BUILD).mtimeMs < newest;
    if (stale) {
      mkdirSync(dirname(DEV_BUILD), { recursive: true });
      const r = WINDOWS
        ? spawnSync('dotnet', ['publish', source, '-c', 'Release', '-r', process.arch === 'arm64' ? 'win-arm64' : 'win-x64', '-o', dirname(DEV_BUILD)], { shell: false, timeout: 600_000, stdio: 'ignore' })
        : spawnSync('swiftc', ['-O', SOURCE, '-o', DEV_BUILD], { shell: false, timeout: 300_000, stdio: 'ignore' });
      if (r.status !== 0) return null;
    }
    return DEV_BUILD;
  }
  return null;
}

export function ocrAvailable(): boolean { return SUPPORTED && helperPath() !== null; }

let checked: { at: number; value: { available: boolean; reason: string | null } } | null = null;
/** Whether scans can be read on this computer right now and, if not, why in words for the person. The check is cached for a minute. */
export function ocrStatus(): { available: boolean; reason: string | null } {
  if (checked && Date.now() - checked.at < 60_000) return checked.value;
  let value: { available: boolean; reason: string | null };
  if (!SUPPORTED) value = { available: false, reason: 'Reading scans needs macOS or Windows.' };
  else {
    const bin = helperPath();
    if (!bin) value = { available: false, reason: 'The text recognition helper is not part of this build.' };
    else {
      const r = spawnSync(bin, ['--check'], { shell: false, timeout: 20_000, env: helperEnv(), encoding: 'utf8' });
      const said = (r.stdout ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, 200);
      value = r.status === 0 ? { available: true, reason: null } : { available: false, reason: said && said !== 'OK' ? said : 'Text recognition is not available on this computer.' };
    }
  }
  checked = { at: Date.now(), value };
  return value;
}

const NO_TEXT = 'This PDF has no text in it, which usually means it is a scan or a photo.';

/** The same recognition without holding the engine still: the helper runs asynchronously, in one of the few reading slots, under its time limit. */
export async function extractOcrItemsAsync(bytes: Buffer): Promise<PdfItem[][]> {
  if (!SUPPORTED) throw new PdfProblem('no_text', `${NO_TEXT} Reading scans needs macOS or Windows. Download the statement as a PDF or CSV from your bank’s website instead.`);
  const bin = helperPath();
  if (!bin) throw new PdfProblem('no_text', `${NO_TEXT} The text recognition helper is not available on this computer. Download the statement as a PDF or CSV from your bank’s website instead.`);
  const r = await inSlot(() => runHelper(bin, [], { input: bytes, timeoutMs: TIME_LIMIT_MS, maxBuffer: MAX_OUTPUT, env: helperEnv() }));
  if (r.timedOut) throw new PdfProblem('unreadable', 'Reading this scan took too long and was stopped.');
  if (r.status !== 0) throw new PdfProblem('unreadable', 'This scan could not be read.');
  return ocrPages(r.stdout);
}

function ocrPages(stdout: Buffer): PdfItem[][] {
  let o: { pages?: PdfItem[][]; error?: string };
  try { o = JSON.parse(stdout.toString('utf8')); } catch { throw new PdfProblem('unreadable', 'This scan could not be read.'); }
  if (o.error === 'encrypted') throw new PdfProblem('encrypted', 'This PDF is password protected. Save an unprotected copy from your bank and import that.');
  if (o.error === 'no_language') throw new PdfProblem('no_text', 'Windows has no text recognition language installed. In Windows Settings, Time & language, Language & region, add English and try again.');
  if (o.error === 'too_many_pages') throw new PdfProblem('too_big', 'This scan has more than 20 pages. Import a shorter period.');
  if (o.error || !o.pages) throw new PdfProblem('unreadable', 'This scan could not be read.');
  if (!o.pages.some((p) => p.length > 0)) throw new PdfProblem('no_text', 'No text could be recognised in this scan. It may be blank or too faint. Download the statement from your bank’s website instead.');
  return o.pages.map((p) => p.map((i) => ({ ...i, word: true })));
}

export function extractOcrItems(bytes: Buffer): PdfItem[][] {
  if (!SUPPORTED) throw new PdfProblem('no_text', `${NO_TEXT} Reading scans needs macOS or Windows. Download the statement as a PDF or CSV from your bank’s website instead.`);
  const bin = helperPath();
  if (!bin) throw new PdfProblem('no_text', `${NO_TEXT} The text recognition helper is not available on this computer. Download the statement as a PDF or CSV from your bank’s website instead.`);
  const r = spawnSync(bin, [], { input: bytes, timeout: TIME_LIMIT_MS, maxBuffer: MAX_OUTPUT, shell: false, env: helperEnv() });
  if (r.error || r.status !== 0) throw new PdfProblem('unreadable', (r.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT'
    ? 'Reading this scan took too long and was stopped.' : 'This scan could not be read.');
  return ocrPages(r.stdout);
}
