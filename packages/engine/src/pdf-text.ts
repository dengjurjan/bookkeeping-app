// Reading a statement PDF (M10b). Two parts, kept apart on purpose:
//  1. extractPdfItems: a short-lived worker thread (pdf-worker.mjs) reads the PDF and reports where each piece of text sits, under a time
//     limit and a memory limit, so a hostile PDF can only make it fail.
//  2. layoutTable (pure, tested alone): turns those pieces into a table of cells. Rows are lines of text; columns are the vertical gaps no
//     text crosses on any page, so an empty cell in one row does not shift the others.
// What comes out is the same kind of table a CSV gives, and goes through the same mapping and the same add-up proof. Nothing here is trusted
// to be right; the statement's totals decide that.
import { MessageChannel, receiveMessageOnPort, Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import type { BankMapping } from '../../shared/src/index.ts';
import { extractOcrItems } from './ocr.ts';
import { inSlot, watchMemory } from './helpers.ts';
import { extractOcrItemsAsync } from './ocr.ts';

/** A piece of text and where it sits (PDF points, origin bottom-left). `word` marks recognition output, where every item is one whole word. */
export type PdfItem = { s: string; x: number; y: number; w: number; h: number; word?: boolean };
export class PdfProblem extends Error { code: string; constructor(code: string, message: string) { super(message); this.code = code; } }

const TIME_LIMIT_MS = 30_000;
/** How much the program's memory may grow while one PDF is being read before the reading is stopped (a decompression bomb is outside the worker's heap limit). */
export const READ_MEMORY_LIMIT = 1_500_000_000;
// installed, the worker (and its library) sit outside the app archive, where a worker thread can load them
const WORKER = fileURLToPath(new URL('./pdf-worker.mjs', import.meta.url)).replace('app.asar', 'app.asar.unpacked');

/**
 * Reads the PDF in a worker thread and waits for it here (the engine's functions are synchronous). The wait has a time limit and the
 * worker a memory limit; past either, the worker is stopped and the file is refused. The worker's answer is only data.
 */
export function extractPdfItems(bytes: Buffer): PdfItem[][] {
  if (bytes.subarray(0, 1024).indexOf('%PDF-') < 0) throw new PdfProblem('not_pdf', 'This is not a PDF file.');
  const signal = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const copy = new Uint8Array(bytes); // the worker gets its own copy
  const worker = new Worker(WORKER, {
    workerData: { bytes: copy, signal, port: port2 }, transferList: [port2, copy.buffer],
    resourceLimits: { maxOldGenerationSizeMb: 768, maxYoungGenerationSizeMb: 64 }, env: {}, stdout: false, stderr: false,
  });
  let failed = false;
  worker.on('error', () => { failed = true; Atomics.store(signal, 0, 2); Atomics.notify(signal, 0); });
  worker.on('exit', () => { if (Atomics.load(signal, 0) === 0) { failed = true; Atomics.store(signal, 0, 2); Atomics.notify(signal, 0); } });
  // the worker's events can only be delivered when this thread is free, so a failure shows up as the wait timing out
  const waited = Atomics.wait(signal, 0, 0, TIME_LIMIT_MS);
  const msg = receiveMessageOnPort(port1)?.message as { pages?: PdfItem[][]; error?: string } | undefined;
  void worker.terminate();
  port1.close();
  if (waited === 'timed-out' && !msg) throw new PdfProblem('unreadable', 'Reading this PDF took too long and was stopped. It may be damaged or unusually complex.');
  if (!msg) throw new PdfProblem('unreadable', failed ? 'This PDF could not be read. It may be damaged.' : 'This PDF could not be read. It may be damaged.');
  return pagesFrom(msg);
}

/** What the worker said, as pages, or the plain-worded reason the file is refused. */
function pagesFrom(o: { pages?: PdfItem[][]; error?: string }): PdfItem[][] {
  if (o.error === 'encrypted') throw new PdfProblem('encrypted', 'This PDF is password protected. Save an unprotected copy from your bank and import that.');
  if (o.error === 'too_many_pages') throw new PdfProblem('too_big', 'This PDF has more than 60 pages. Download a shorter period.');
  if (o.error === 'too_much_text') throw new PdfProblem('too_big', 'This PDF has too much text to read safely. Download a shorter period.');
  if (o.error || !o.pages) throw new PdfProblem('unreadable', 'This PDF could not be read. It may be damaged.');
  if (!o.pages.some((p) => p.length > 0)) throw new PdfProblem('no_text', 'This PDF has no text in it, which usually means it is a scan or a photo. Download the statement as a PDF or CSV from your bank’s website instead.');
  return o.pages;
}

/**
 * The same reading, without holding the engine still: the worker is awaited instead of waited for, so other requests keep being answered
 * meanwhile. Same time limit, same memory limit, and it takes one of the few reading slots (see helpers.ts).
 */
export function extractPdfItemsAsync(bytes: Buffer, owner?: string | null, memory: { limit?: number; read?: () => number; every?: number } = {}): Promise<PdfItem[][]> {
  if (bytes.subarray(0, 1024).indexOf('%PDF-') < 0) return Promise.reject(new PdfProblem('not_pdf', 'This is not a PDF file.'));
  return inSlot(() => new Promise<PdfItem[][]>((resolve, reject) => {
    const signal = new Int32Array(new SharedArrayBuffer(4));
    const { port1, port2 } = new MessageChannel();
    const copy = new Uint8Array(bytes);
    const worker = new Worker(WORKER, {
      workerData: { bytes: copy, signal, port: port2 }, transferList: [port2, copy.buffer],
      resourceLimits: { maxOldGenerationSizeMb: 768, maxYoungGenerationSizeMb: 64 }, env: {}, stdout: false, stderr: false,
    });
    let settled = false;
    const done = (f: () => void) => { if (settled) return; settled = true; clearTimeout(timer); stopWatch(); void worker.terminate(); port1.close(); f(); };
    const stopWatch = watchMemory(memory.limit ?? READ_MEMORY_LIMIT, () => done(() => reject(new PdfProblem('too_big', 'Reading this PDF used far more memory than a statement should need and was stopped. It may be damaged or hostile.'))), { read: memory.read, every: memory.every });
    const damaged = () => new PdfProblem('unreadable', 'This PDF could not be read. It may be damaged.');
    const timer = setTimeout(() => done(() => reject(new PdfProblem('unreadable', 'Reading this PDF took too long and was stopped. It may be damaged or unusually complex.'))), TIME_LIMIT_MS);
    port1.on('message', (m: { pages?: PdfItem[][]; error?: string }) => done(() => { try { resolve(pagesFrom(m)); } catch (e) { reject(e); } }));
    worker.on('error', () => done(() => reject(damaged())));
    worker.on('exit', () => setTimeout(() => done(() => reject(damaged())), 50)); // a message already on its way is delivered first
  }), owner);
}

/** The table a PDF makes, read without holding the engine still, with the scan fallback also awaited. The same result as extractPdfTable. */
export async function extractPdfTableAsync(bytes: Buffer, owner?: string | null): Promise<PdfTable> {
  let ocr = false;
  let pages: PdfItem[][];
  try { pages = await extractPdfItemsAsync(bytes, owner); } catch (e) {
    if (!(e instanceof PdfProblem) || e.code !== 'no_text') throw e;
    pages = await extractOcrItemsAsync(bytes, owner); // a scan: no text layer, so the pages are read by on-device text recognition
    ocr = true;
  }
  return tableFromPages(pages, ocr);
}

// ---------------------------------------------------------------- layout (pure)
type Cell = { s: string; x0: number; x1: number };
const clean = (s: string) => s.replace(/[\u0000-\u001F\u007F]/g, ' ').replace(/\s+/g, ' ').trim();

/** Text on one line, left to right, joined into cells: pieces closer than 0.8 of the text height are one cell (a space between words). */
function lineCells(items: PdfItem[]): Cell[] {
  const sorted = [...items].sort((a, b) => a.x - b.x);
  const cells: Cell[] = [];
  for (const it of sorted) {
    const last = cells[cells.length - 1];
    const gapLimit = 0.8 * it.h;
    if (last && it.x - last.x1 <= gapLimit) {
      last.s += (it.word || it.x - last.x1 > 0.15 * it.h ? ' ' : '') + it.s;
      last.x1 = Math.max(last.x1, it.x + it.w);
    } else cells.push({ s: it.s, x0: it.x, x1: it.x + it.w });
  }
  return cells.map((c) => ({ ...c, s: clean(c.s) })).filter((c) => c.s !== '');
}

/** Groups the text of a page into lines by height (top of the page first); pieces within a third of a line's height share it. */
function pageLines(items: PdfItem[]): Cell[][] {
  const byY = [...items].sort((a, b) => b.y - a.y);
  const groups: PdfItem[][] = [];
  for (const it of byY) {
    const g = groups[groups.length - 1];
    if (g && Math.abs(g[0]!.y - it.y) <= 0.33 * Math.max(it.h, g[0]!.h)) g.push(it); else groups.push([it]);
  }
  return groups.map(lineCells).filter((l) => l.length > 0);
}

export const MAX_PDF_COLUMNS = 14;

/**
 * A table of cells for all pages. Column boundaries are the gaps in the horizontal text coverage of every line that has two or more cells
 * (a table row), so a title line or a one-cell paragraph cannot glue columns together. A cell goes into the column it overlaps most.
 */
export function layoutTable(pages: PdfItem[][]): string[][] {
  const lines = pages.flatMap(pageLines);
  const tabular = lines.filter((l) => l.length >= 2);
  if (!tabular.length) return lines.map((l) => [l.map((c) => c.s).join(' ')]);
  const lo = Math.min(...tabular.flatMap((l) => l.map((c) => c.x0)));
  const hi = Math.max(...tabular.flatMap((l) => l.map((c) => c.x1)));
  // coverage in 1-point steps
  const width = Math.ceil(hi - lo) + 2;
  const cover = new Uint16Array(width);
  for (const l of tabular) for (const c of l) for (let i = Math.floor(c.x0 - lo); i <= Math.min(width - 1, Math.ceil(c.x1 - lo)); i++) cover[i]!++;
  // a column is a stretch of covered points; stretches closer than 3 points merge (slightly ragged edges)
  const cols: { a: number; b: number }[] = [];
  for (let i = 0; i < width; i++) {
    if (cover[i]! === 0) continue;
    const last = cols[cols.length - 1];
    if (last && i - last.b <= 3) last.b = i; else cols.push({ a: i, b: i });
  }
  const colOf = (c: Cell) => {
    const a = c.x0 - lo, b = c.x1 - lo;
    let best = 0, bestOverlap = -1;
    cols.forEach((k, idx) => { const o = Math.min(b, k.b) - Math.max(a, k.a); if (o > bestOverlap) { bestOverlap = o; best = idx; } });
    return best;
  };
  const n = Math.min(cols.length, MAX_PDF_COLUMNS);
  return lines.map((l) => {
    if (l.length < 2) return [l[0]!.s];
    const row: string[] = Array(n).fill('');
    for (const c of l) { const k = Math.min(colOf(c), n - 1); row[k] = row[k] ? `${row[k]} ${c.s}` : c.s; }
    return row;
  });
}

import { readStatementLines, textLines, type StatementHints } from './pdf-lines.ts';

export type PdfTable = {
  rows: string[][];
  /** 'columns': a table with a header, mapped by the person. 'lines': transaction lines read whole (credit/debit headings, dates without a year). */
  mode: 'columns' | 'lines';
  /** Set for 'lines': the fixed mapping of the rows it makes. */
  mapping: BankMapping | null;
  hints: StatementHints | null;
  notes: string[];
  /** True when the pages had no text and were read by text recognition. */
  ocr: boolean;
};
const LINE_MAPPING: BankMapping = { skipRows: 0, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: null, numberStyle: 'plain' };
const FULL_DATE = /^\d{1,4}[-/.]\d{1,2}[-/.]\d{1,4}$/;

/**
 * Reads the PDF both ways and uses the one that finds more transactions: as a table (rows that start with a full date in their own
 * cell, which the person then maps), or as lines of text (see pdf-lines.ts). A tie goes to the table, which shows the person more.
 */
export function extractPdfTable(bytes: Buffer): PdfTable {
  let ocr = false;
  let pages: PdfItem[][];
  try { pages = extractPdfItems(bytes); } catch (e) {
    if (!(e instanceof PdfProblem) || e.code !== 'no_text') throw e;
    pages = extractOcrItems(bytes); // a scan: no text layer, so the pages are read by on-device text recognition
    ocr = true;
  }
  return tableFromPages(pages, ocr);
}

function tableFromPages(pages: PdfItem[][], ocr: boolean): PdfTable {
  const table = layoutTable(pages);
  const scanNote = ocr ? ['This PDF is a scan, read with on-device text recognition (nothing leaves this computer). Recognition can misread a digit, so check the figures; the statement still has to add up before anything is saved.'] : [];
  const dateLed = table.filter((r) => r.length >= 3 && FULL_DATE.test((r.find((c) => c !== '') ?? '').trim())).length;
  const lines = readStatementLines(textLines(table.map((r) => r.filter((c) => c !== ''))));
  // credits and debits are printed in separate sections; the books want them in the order they happened (stable within a day)
  const chronological = lines.rows.map((r, i) => ({ r, i })).sort((a, b) => (a.r[0]! < b.r[0]! ? -1 : a.r[0]! > b.r[0]! ? 1 : a.i - b.i)).map((x) => x.r);
  if (lines.rows.length > dateLed) return { rows: chronological, mode: 'lines', mapping: LINE_MAPPING, hints: lines.hints, notes: [...scanNote, ...lines.notes], ocr };
  return { rows: table, mode: 'columns', mapping: null, hints: lines.hints, notes: scanNote, ocr };
}
