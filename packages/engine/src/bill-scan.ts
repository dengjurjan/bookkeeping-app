// Dropping a vendor's bill (PDF or photo) on the Bills page: the engine reads it, works out who it is from and what it says, creates the
// vendor if there is none, makes a DRAFT bill (never posted) and attaches the original file to it. Everything is read on this computer:
// text from the PDF itself or from Apple's on-device text recognition, and the meaning from Apple's on-device language model.
//
// Nothing the model or the recognition says is trusted. A value is used only if it can be found in the bill's own text, every amount is
// checked, the lines must add up to the total (or the difference is shown as its own line, with a warning), and the vendor, draft and
// attachment are made together or not at all. The person reviews the draft before anything is posted.
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { extractPdfItems, extractPdfItemsAsync, PdfProblem, type PdfItem } from './pdf-text.ts';
import { extractOcrItems, extractOcrItemsAsync } from './ocr.ts';
import { helperReady, inSlot, runHelper } from './helpers.ts';
import { askModelLive } from './ai-suggest.ts';
import type { AcctRef } from './bank-suggest.ts';
import { parseAmount, toCanonical } from '../../shared/src/index.ts';

type Row = Record<string, any>;
const MAX_BYTES = 10 * 1024 * 1024;
const MODEL_TIME_MS = 90_000;
const MAX_MODEL_TEXT = 30_000;
const here = dirname(fileURLToPath(import.meta.url));
const SOURCE = join(here, '..', 'native', 'books-bill.swift');
const DEV_BUILD = join(here, '..', '..', '..', '.build', 'books-bill');

// ------------------------------------------------------------------ the text of a file
export type FileKind = 'pdf' | 'png' | 'jpg' | 'heic';
/** The file extension that goes with each kind, for keeping a captured file under a name the books will accept. */
export const EXTENSION: Record<FileKind, string> = { pdf: 'pdf', png: 'png', jpg: 'jpg', heic: 'heic' };
/** The name with the extension its real kind needs (an emailed file may arrive with none, or a wrong one). */
export function nameForKind(filename: string, kind: FileKind): string {
  const ok = kind === 'jpg' ? /\.jpe?g$/i : new RegExp(`\\.${kind}$`, 'i');
  return ok.test(filename) ? filename : `${filename.replace(/\.[A-Za-z0-9]{1,5}$/, '')}.${EXTENSION[kind]}`.slice(-200);
}
/** What a file really is, by its first bytes and not by its name. */
export function fileKind(b: Buffer): FileKind | null {
  if (b.length > 5 && b.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (b.length > 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  // a photo from an iPhone: read by the same on-device text recognition (it opens the format on a Mac)
  if (b.length >= 12 && b.subarray(4, 8).toString('latin1') === 'ftyp' && ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(b.subarray(8, 12).toString('latin1'))) return 'heic';
  return null;
}

/** Lays recognised pieces of text out as lines, left to right and top to bottom, with a wide gap between columns. */
export function layoutText(pages: PdfItem[][]): string {
  const out: string[] = [];
  for (const page of pages) {
    const items = page.filter((i) => i.s.trim()).sort((a, b) => b.y - a.y || a.x - b.x);
    let row: PdfItem[] = [];
    const flush = () => {
      if (!row.length) return;
      row.sort((a, b) => a.x - b.x);
      let line = '';
      let prevEnd = 0;
      for (const it of row) {
        if (line) line += it.x - prevEnd > Math.max(it.h, 6) * 1.6 ? '   ' : ' ';
        line += it.s;
        prevEnd = it.x + it.w;
      }
      out.push(line.trim());
      row = [];
    };
    let rowY = 0;
    for (const it of items) {
      if (row.length && Math.abs(it.y - rowY) > Math.max(it.h, 4) * 0.55) flush();
      if (!row.length) rowY = it.y;
      row.push(it);
    }
    flush();
  }
  return out.join('\n');
}

export type Read = { text: string; how: 'text' | 'recognition' };
/** The text of a bill: its own text layer if it has one, else Apple's text recognition (a Mac is needed for scans and photos). */
export function readFileText(bytes: Buffer, kind: FileKind): Read {
  if (kind === 'pdf') {
    let pages: PdfItem[][] = [];
    try { pages = extractPdfItems(bytes); } catch (e) { if (!(e instanceof PdfProblem) || e.code === 'encrypted') throw e; }
    const text = layoutText(pages);
    if (text.replace(/\s/g, '').length >= 40) return { text, how: 'text' };
  }
  const pages = extractOcrItems(bytes);
  return { text: layoutText(pages), how: 'recognition' };
}

/** The same, without holding the engine still while the file is read (the worker and the helper are awaited, in the few reading slots). */
export async function readFileTextAsync(bytes: Buffer, kind: FileKind, owner?: string | null): Promise<Read> {
  if (kind === 'pdf') {
    let pages: PdfItem[][] = [];
    try { pages = await extractPdfItemsAsync(bytes, owner); } catch (e) { if (!(e instanceof PdfProblem) || e.code === 'encrypted') throw e; }
    const text = layoutText(pages);
    if (text.replace(/\s/g, '').length >= 40) return { text, how: 'text' };
  }
  const pages = await extractOcrItemsAsync(bytes, owner);
  return { text: layoutText(pages), how: 'recognition' };
}

// ------------------------------------------------------------------ finding things in text
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const pad = (n: number) => String(n).padStart(2, '0');
function validIso(y: number, m: number, d: number): string | null {
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? `${y}-${pad(m)}-${pad(d)}` : null;
}
const year4 = (y: number) => (y < 100 ? 2000 + y : y);

/** Every date the text writes, as YYYY-MM-DD, with the position it was found at. A slash date that could be read two ways yields both. */
export function datesIn(text: string): { iso: string; at: number }[] {
  const found: { iso: string; at: number }[] = [];
  const add = (iso: string | null, at: number) => { if (iso) found.push({ iso, at }); };
  for (const m of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) add(validIso(+m[1]!, +m[2]!, +m[3]!), m.index!);
  for (const m of text.matchAll(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})\b/g)) {
    const y = year4(+m[3]!);
    add(validIso(y, +m[1]!, +m[2]!), m.index!);
    if (+m[1]! !== +m[2]!) add(validIso(y, +m[2]!, +m[1]!), m.index!);
  }
  const mon = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
  for (const m of text.matchAll(new RegExp(`\\b${mon}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})\\b`, 'gi'))) add(validIso(+m[3]!, MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase()) + 1, +m[2]!), m.index!);
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+${mon}\\.?,?\\s+(\\d{4})\\b`, 'gi'))) add(validIso(+m[3]!, MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase()) + 1, +m[1]!), m.index!);
  return found.sort((a, b) => a.at - b.at);
}

/** Every amount the text writes (1,234.50 or 12.5), in millionths. Whole numbers count too: a line can say 12 for 12.00. */
export function numbersIn(text: string): Set<bigint> {
  const s = new Set<bigint>();
  for (const m of text.matchAll(/(?<![\w.,])(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,6})?(?![\w])/g)) {
    try { s.add(parseAmount(m[1]!.replace(/,/g, '') + (m[2] ?? ''))); } catch { /* not an amount */ }
  }
  return s;
}
const amountsOnLine = (line: string): bigint[] => [...numbersIn(line)];
const lastAmountOn = (line: string): bigint | null => {
  const all = [...line.matchAll(/(?<![\w.,])(\d{1,3}(?:,\d{3})+|\d+)(\.\d{1,6})?(?![\w%])/g)];
  const last = all[all.length - 1];
  if (!last) return null;
  try { return parseAmount(last[1]!.replace(/,/g, '') + (last[2] ?? '')); } catch { return null; }
};
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export type Facts = {
  vendor: string; number: string; date: string | null; due: string | null; total: bigint | null; lines: { d: string; qty: bigint; price: bigint }[]; by: 'apple' | 'rules';
  /** the total came from a line labelled as the amount due, not from the largest number on the page */
  totalLabelled?: boolean;
  /** things the person should be told about how the facts were settled */
  notes?: string[];
};

/** The plain-rules reading: used on its own when the model is not available, and to fill whatever the model could not support. */
export function readByRules(text: string): Facts {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  // total: an "amount due" line first, then a "total" line that is not a subtotal, else the largest amount
  const pick = (re: RegExp, skip?: RegExp) => { for (let i = lines.length - 1; i >= 0; i--) if (re.test(lines[i]!) && !(skip && skip.test(lines[i]!))) { const a = lastAmountOn(lines[i]!); if (a !== null && a > 0n) return a; } return null; };
  const labelled = pick(/\b(amount due|balance due|total due|grand total|pay this amount)\b/i) ?? pick(/\btotal\b/i, /sub\s*-?total|total (tax|before)/i);
  const total = labelled ?? (() => { const all = amountsOnLine(text); return all.length ? all.reduce((a, b) => (b > a ? b : a)) : null; })();
  const dates = datesIn(text);
  const lineOf = (at: number) => text.slice(text.lastIndexOf('\n', at) + 1, text.indexOf('\n', at) < 0 ? undefined : text.indexOf('\n', at));
  const due = dates.find((d) => /due|pay by|payable by/i.test(lineOf(d.at)))?.iso ?? null;
  const date = dates.find((d) => /invoice date|bill date|date issued|issued|date/i.test(lineOf(d.at)) && !/due/i.test(lineOf(d.at)))?.iso ?? dates.find((d) => d.iso !== due)?.iso ?? null;
  const number = [...text.matchAll(/(?:invoice|inv\.?|bill)[ \t]*(?:no\.?|number|num|#)?[ \t]*[:#]?[ \t]*([A-Z0-9][A-Z0-9\-/]{2,24})/gi)].map((m) => m[1]!).find((c) => /\d/.test(c)) ?? '';
  const vendor = lines.find((l) => /[A-Za-z]{3}/.test(l) && !/^(invoice|bill|statement|receipt|tax invoice|page|date|total)\b/i.test(l) && l.length <= 80 && !/^\d/.test(l))?.replace(/\s{2,}.*$/, '') ?? '';
  return { vendor, number, date, due, total, lines: [], by: 'rules', totalLabelled: labelled !== null };
}

const lineAround = (text: string, at: number) => text.slice(text.lastIndexOf('\n', at) + 1, text.indexOf('\n', at) < 0 ? undefined : text.indexOf('\n', at));
export type ModelBill = { vendor?: unknown; number?: unknown; date?: unknown; due?: unknown; total?: unknown; lines?: unknown };
const asText = (v: unknown, max: number) => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) : '');
const amountOf = (v: unknown): bigint | null => { const t = asText(v, 30).replace(/[$,\s]/g, ''); if (!/^\d+(\.\d{1,6})?$/.test(t)) return null; try { return parseAmount(t); } catch { return null; } };

/** Keeps from the model's answer only what the bill's own text supports; the plain rules fill the rest. */
export function checkModelFacts(text: string, m: ModelBill | null): Facts {
  const rules = readByRules(text);
  if (!m) return rules;
  const nums = numbersIn(text);
  const dates = new Set(datesIn(text).map((d) => d.iso));
  const vendor = asText(m.vendor, 120);
  const number = asText(m.number, 60);
  const iso = (v: unknown) => { const t = asText(v, 12); return /^\d{4}-\d{2}-\d{2}$/.test(t) && dates.has(t) ? t : null; };
  const total = amountOf(m.total);
  const lines: Facts['lines'] = [];
  const textLines = text.split('\n').map((l) => numbersIn(l));
  if (Array.isArray(m.lines)) for (const l of m.lines.slice(0, 12)) {
    const o = (l ?? {}) as Record<string, unknown>;
    const d = asText(o.d, 200), askedQty = amountOf(o.qty) ?? 1000000n, price = amountOf(o.price);
    if (!d || price === null || askedQty <= 0n) continue;
    // the unit price and what it comes to must be printed on the same line of the bill; the quantity is whatever makes them agree
    // (the model often reads "40 gal @ 3.899  155.96" as a quantity of 1)
    let qty: bigint | null = null;
    for (const nl of textLines) {
      if (!nl.has(price)) continue;
      const fits = [askedQty, ...nl].filter((q) => q > 0n && ((q * price) / 1000000n) !== price && nl.has((q * price) / 1000000n));
      const pick = fits.includes(askedQty) ? askedQty : fits.sort((a, b) => (a > b ? -1 : 1))[0];
      if (pick !== undefined) { qty = pick; break; }
      if (askedQty === 1000000n) qty = 1000000n; // a single item: the amount is the price itself
    }
    if (qty !== null) lines.push({ d, qty, price });
  }
  // The model may only choose a total that is printed on the bill, but a bill can print anything, including a sentence written to steer the
  // reader. When the plain rules found a line labelled as the amount due and the model names another number, the labelled line wins.
  const modelTotal = total !== null && total > 0n && nums.has(total) ? total : null;
  const notes: string[] = [];
  let finalTotal = modelTotal ?? rules.total;
  if (modelTotal !== null && rules.totalLabelled && rules.total !== null && modelTotal !== rules.total) {
    finalTotal = rules.total;
    notes.push(`The model read a total of ${toCanonical(modelTotal)} but the line labelled as the amount due says ${toCanonical(rules.total)}, so that one was used. Check it.`);
  }
  return {
    notes,
    vendor: vendor && squash(text).includes(squash(vendor)) ? vendor : rules.vendor,
    number: number && text.toLowerCase().includes(number.toLowerCase()) ? number : rules.number,
    date: iso(m.date) ?? rules.date,
    due: (() => { const t = iso(m.due); return t && datesIn(text).some((x) => x.iso === t && /due|pay by|payable|terms|net\s*\d/i.test(lineAround(text, x.at))) ? t : rules.due; })(),
    total: finalTotal,
    lines, by: 'apple',
  };
}

/** The lines of the draft: the bill's own lines if they add up to its total, with any difference (tax, shipping, rounding) as a line of its own. */
export function buildLines(f: Facts, vendor: string): { lines: { d: string; qty: bigint; price: bigint }[]; warnings: string[] } {
  const total = f.total!;
  const warnings: string[] = [];
  const sum = f.lines.reduce((a, l) => a + (l.qty * l.price) / 1000000n, 0n);
  if (f.lines.length && sum === total) return { lines: f.lines, warnings };
  if (f.lines.length && sum < total) {
    warnings.push(`The lines on the bill come to ${toCanonical(sum)} but its total is ${toCanonical(total)}, so ${toCanonical(total - sum)} was added as “Other charges” (tax, shipping or rounding). Check it.`);
    return { lines: [...f.lines, { d: 'Other charges (tax, shipping or rounding)', qty: 1000000n, price: total - sum }], warnings };
  }
  if (f.lines.length) warnings.push(`The lines on the bill come to ${toCanonical(sum)}, more than its total of ${toCanonical(total)}, so one line for the total is used instead. Check it.`);
  else warnings.push('The individual lines could not be read, so the bill has one line for its total. Split it if you need to.');
  return { lines: [{ d: vendor ? `Bill from ${vendor}` : 'Bill', qty: 1000000n, price: total }], warnings };
}

// ------------------------------------------------------------------ vendor matching
const norm = (s: string) => s.toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9 ]/g, ' ').replace(/\b(inc|incorporated|llc|ltd|limited|co|company|corp|corporation|the)\b/g, ' ').replace(/\s+/g, ' ').trim();
/** The existing vendor this name most likely is: the same name once company suffixes are ignored, or one name inside the other. */
export function matchVendor(name: string, vendors: { id: string; name: string }[]): { id: string; name: string } | null {
  const n = norm(name);
  if (!n) return null;
  const exact = vendors.find((v) => norm(v.name) === n);
  if (exact) return exact;
  const inside = vendors.filter((v) => { const o = norm(v.name); return Math.min(o.length, n.length) >= 4 && (` ${o} `.includes(` ${n} `) || ` ${n} `.includes(` ${o} `)); });
  return inside.sort((a, b) => norm(b.name).length - norm(a.name).length)[0] ?? null;
}

// ------------------------------------------------------------------ asking the model
function helperPath(): string | null {
  if (process.env.BOOKS_BILL_BIN && existsSync(process.env.BOOKS_BILL_BIN)) return process.env.BOOKS_BILL_BIN;
  const installed = join(here, 'books-bill').replace('app.asar', 'app.asar.unpacked');
  if (existsSync(installed)) return installed;
  if (existsSync(SOURCE)) {
    const stale = !existsSync(DEV_BUILD) || statSync(DEV_BUILD).mtimeMs < statSync(SOURCE).mtimeMs;
    if (stale) {
      mkdirSync(dirname(DEV_BUILD), { recursive: true });
      if (spawnSync('swiftc', ['-O', SOURCE, '-o', DEV_BUILD], { shell: false, timeout: 300_000, stdio: 'ignore' }).status !== 0) return null;
    }
    return DEV_BUILD;
  }
  return null;
}
const env = () => ({ PATH: process.env.PATH ?? '' });

/** The model's reading of the bill, or null when it is off, unavailable, or says nothing usable. */
export function askAboutBill(allowed: boolean, text: string): Promise<ModelBill | null> { return askModel<ModelBill>(allowed, { text }); }

/** The model's reading of a bank or card statement: which kind, which institution, which digits. Untrusted; the caller checks it against the text. */
export type ModelStatement = { kind?: string; institution?: string; last4?: string };
export function askAboutStatement(allowed: boolean, text: string): Promise<ModelStatement | null> { return askModel<ModelStatement>(allowed, { task: 'statement', text }); }

/** `allowed` is the company's Apple Intelligence setting, read by the caller at the moment of asking; the environment switch is a second, hard off. */
async function askModel<T>(allowed: boolean, request: { task?: string; text: string }): Promise<T | null> {
  if (!allowed || process.env.BOOKS_NO_AI === '1' || (process.platform !== 'darwin' && !process.env.BOOKS_BILL_BIN)) return null;
  const bin = helperPath();
  if (!bin || !(await helperReady(bin, env()))) return null;
  // a bill never needs more than this; a huge file must not become a huge question
  const r = await inSlot(() => runHelper(bin, [], { input: JSON.stringify({ ...request, text: request.text.slice(0, MAX_MODEL_TEXT) }), timeoutMs: MODEL_TIME_MS, maxBuffer: 200_000, env: env() }));
  const out = r.stdout.toString('utf8');
  const s = out.indexOf('{'), e = out.lastIndexOf('}');
  try { return s >= 0 && e > s ? (JSON.parse(out.slice(s, e + 1)) as T) : null; } catch { return null; }
}

// ------------------------------------------------------------------ the whole drop
export type DropResult = {
  filename: string;
  status: 'created' | 'duplicate' | 'failed';
  billId: string | null;
  billLabel: string | null;
  vendorName: string | null;
  vendorCreated: boolean;
  /** an "Uncategorized expense" account had to be made for lines nothing else fitted */
  accountCreated: boolean;
  total: string | null;
  warnings: string[];
  message: string | null;
};
export type DropProgress = { stage: string; done: boolean; result: DropResult | null };

/** What a caller learns inside the same transaction that made the draft: if it throws, nothing is made (the bill, the vendor and the file go together or not at all). */
export type AfterDraft = (made: { billId: string; vendorId: string; vendorName: string; vendorCreated: boolean; text: string }) => void;

export type BillScanCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  requirePerm: (p: 'sales.write') => void;
  getSettings: () => Row;
  /** Whether Apple's on-device model may read bills. Read at the moment of asking. */
  appleAllowed: () => boolean;
  today: () => string;
  /** Who is acting now, and a way to act as someone else for a while: a job that outlives its request commits as the person who started it. */
  actor: () => string;
  as: <T>(userId: string, fn: () => T) => T;
  ops: () => {
    createVendor: (i: unknown) => { id: string; name: string };
    createBillDraft: (i: unknown) => { id: string; label: string };
    addAttachment: (i: unknown) => unknown;
    createAccount: (i: unknown) => { id: string };
    listAccounts: () => { id: string; code: string; name: string; type: string; archived: boolean }[];
  };
};

export function createBillScan(ctx: BillScanCtx) {
  const { db, tx, requirePerm } = ctx;
  const jobs = new Map<string, { stage: string; result: DropResult | null; at: number; user: string }>();
  const KEEP_MS = 10 * 60_000;
  const MAX_JOBS = 20; // bills being read at once; the reading itself takes a few slots at a time (helpers.ts)
  const fail = (filename: string, message: string): DropResult => ({ filename, status: 'failed', billId: null, billLabel: null, vendorName: null, vendorCreated: false, accountCreated: false, total: null, warnings: [], message });

  async function handle(filename: string, bytes: Buffer, set: (stage: string) => void, starter: string, after?: AfterDraft, ask?: (text: string) => Promise<ModelBill | null>): Promise<DropResult> {
    const kind = fileKind(bytes);
    if (!kind) return fail(filename, 'This is not a PDF, PNG or JPEG file.');
    const sha = createHash('sha256').update(bytes).digest('hex');
    const dupe = db.prepare("SELECT b.id, b.number FROM attachments a JOIN bills b ON b.id = a.parent_id WHERE a.parent_kind = 'bill' AND a.sha256 = ?").get(sha) as Row | undefined;
    if (dupe) return { ...fail(filename, 'This exact file is already attached to a bill.'), status: 'duplicate', billId: dupe.id };

    set('Reading the file');
    let read: Read;
    try { read = await readFileTextAsync(bytes, kind, starter); } catch (e) {
      if (e instanceof PdfProblem || e instanceof ApiError) return fail(filename, e.message);
      return fail(filename, 'The file could not be read.');
    }
    if (read.text.replace(/\s/g, '').length < 20) return fail(filename, 'No text could be found in this file. It may be blank, too faint, or not a bill.');

    set('Understanding the bill');
    const useModel = ctx.appleAllowed();
    const facts = checkModelFacts(read.text, ask ? await ask(read.text) : await askAboutBill(useModel, read.text));
    if (facts.total === null || facts.total <= 0n) return fail(filename, 'Could not find the total amount on this bill, so no draft was made. Enter it by hand.');
    if (!facts.vendor) return fail(filename, 'Could not tell who this bill is from, so no draft was made. Enter it by hand.');
    const warnings: string[] = [...(facts.notes ?? [])];
    if (facts.by === 'rules') warnings.push(useModel ? 'Apple’s on-device model was not available, so the bill was read with plain rules. Check everything.' : 'Apple Intelligence is not the chosen AI in Settings, so the bill was read with plain rules. Check everything.');

    // vendor: an existing one, or a new one
    const vendors = db.prepare('SELECT id, name FROM vendors WHERE archived = 0').all() as { id: string; name: string }[];
    const existing = matchVendor(facts.vendor, vendors);
    if (existing && norm(existing.name) !== norm(facts.vendor)) warnings.push(`The bill says “${facts.vendor}” and was put under your vendor “${existing.name}”, which looked like the same one. Check that it is.`);
    if (!existing) {
      const archived = db.prepare('SELECT 1 FROM vendors WHERE lower(name) = lower(?)').get(facts.vendor);
      if (archived) return fail(filename, `The vendor “${facts.vendor}” is archived. Restore it, then drop the bill again.`);
    }
    // the same vendor's number twice is the same bill
    if (existing && facts.number) {
      const twin = db.prepare("SELECT id FROM bills WHERE vendor_id = ? AND lower(vendor_ref) = lower(?) AND status <> 'voided'").get(existing.id, facts.number) as Row | undefined;
      if (twin) return { ...fail(filename, `${existing.name}’s bill ${facts.number} is already in your books.`), status: 'duplicate', billId: twin.id, vendorName: existing.name };
    }

    // accounts: what this vendor was charged to before, else the model's pick, else an uncategorized account
    set('Choosing accounts');
    const accts = ctx.ops().listAccounts();
    const st = ctx.getSettings();
    const charge: AcctRef[] = accts.filter((a) => !a.archived && (a.type === 'expense' || a.type === 'asset') && ![st.receivablesAccountId, st.depositsAccountId, st.payablesAccountId, st.prepaymentsAccountId].includes(a.id))
      .map((a) => ({ id: a.id, code: a.code, name: a.name, type: a.type, archived: false, control: false }));
    const { lines, warnings: lineWarnings } = buildLines(facts, facts.vendor);
    warnings.push(...lineWarnings);
    const history = new Map<string, number>();
    if (existing) for (const r of db.prepare('SELECT l.account_id AS a, COUNT(*) AS n FROM bill_lines l JOIN bills b ON b.id = l.bill_id WHERE b.vendor_id = ? GROUP BY l.account_id').all(existing.id) as Row[]) history.set(r.a, Number(r.n));
    const usual = [...history.entries()].filter(([id]) => charge.some((a) => a.id === id)).sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    const picks = new Map<string, string>();
    // only expense accounts are offered to the model: a bill's lines are costs, and a person can still choose an asset by hand
    const expenses = charge.filter((a) => a.type === 'expense');
    if (!usual && expenses.length) {
      const asked = lines.map((l, i) => ({ id: String(i), date: '', description: l.d, amount: -1n, accountId: '' }));
      const out = await inSlot(() => askModelLive(asked, expenses, ctx.appleAllowed() ? ({ kind: 'apple' } as const) : ({ kind: 'off' } as const), () => {}));
      for (const [id, p] of out.picks) picks.set(id, p.accountId);
    }

    // The reading above took time and ran after the request ended: the draft is made as the person who dropped the file, and only if they
    // may still do it (a role changed or an account switched off in the meantime stops it here).
    return ctx.as(starter, () => { requirePerm('sales.write'); return tx(() => {
      // Another drop of the same file or the same bill may have finished while this one was being read: look again, right where it counts.
      const sameFile = db.prepare("SELECT b.id FROM attachments a JOIN bills b ON b.id = a.parent_id WHERE a.parent_kind = 'bill' AND a.sha256 = ?").get(sha) as Row | undefined;
      if (sameFile) return { ...fail(filename, 'This exact file is already attached to a bill.'), status: 'duplicate' as const, billId: sameFile.id };
      let vendor = existing ?? matchVendor(facts.vendor, db.prepare('SELECT id, name FROM vendors WHERE archived = 0').all() as { id: string; name: string }[]); // it may have been made a moment ago by the other drop
      if (vendor && facts.number) {
        const twin = db.prepare("SELECT id FROM bills WHERE vendor_id = ? AND lower(vendor_ref) = lower(?) AND status <> 'voided'").get(vendor.id, facts.number) as Row | undefined;
        if (twin) return { ...fail(filename, `${vendor.name}’s bill ${facts.number} is already in your books.`), status: 'duplicate' as const, billId: twin.id, vendorName: vendor.name };
      }
      let created = false;
      if (!vendor) {
        const v = ctx.ops().createVendor({ name: facts.vendor, termsDays: Number(st.defaultTermsDays ?? 30) });
        vendor = { id: v.id, name: v.name }; created = true;
      }
      let fallback = '';
      let accountCreated = false;
      const accountFor = (i: number) => {
        const id = usual ?? picks.get(String(i));
        if (id) return id;
        if (!fallback) {
          const have = charge.find((a) => a.type === 'expense' && /uncategori[sz]ed|suspense/i.test(a.name))?.id;
          if (have) fallback = have;
          else { fallback = ctx.ops().createAccount({ code: nextExpenseCode(accts.map((a) => a.code)), name: 'Uncategorized expense', type: 'expense' }).id; accountCreated = true; }
        }
        return fallback;
      };
      const body = (ls: typeof lines) => ({
        vendorId: vendor!.id, billDate: facts.date ?? ctx.today(), dueDate: facts.due ?? undefined, vendorRef: facts.number, memo: `Read from ${filename}`.slice(0, 500),
        lines: ls.map((l, i) => ({ description: l.d, quantity: toCanonical(l.qty), unitPrice: toCanonical(l.price), accountId: accountFor(i) })),
      });
      if (!facts.date) warnings.push('No bill date was found, so today’s date was used.');
      let bill: { id: string; label: string };
      try { bill = ctx.ops().createBillDraft(body(lines)); }
      catch (e) {
        // the lines carried more decimals than the books keep: one line for the total always works
        if (!(e instanceof ApiError) || lines.length === 1) throw e;
        warnings.push('The lines could not be entered exactly as printed, so the bill has one line for its total. Check it.');
        bill = ctx.ops().createBillDraft(body([{ d: `Bill from ${facts.vendor}`, qty: 1000000n, price: facts.total! }]));
      }
      ctx.ops().addAttachment({ parentKind: 'bill', parentId: bill.id, filename, contentBase64: bytes.toString('base64') });
      after?.({ billId: bill.id, vendorId: vendor.id, vendorName: vendor.name, vendorCreated: created, text: read.text });
      if (usual) warnings.push(`Lines were charged to the account ${vendor.name}’s bills were charged to before. Check them.`);
      else if (picks.size) warnings.push('Apple’s on-device model chose the accounts. Check them.');
      return { filename, status: 'created' as const, billId: bill.id, billLabel: bill.label, vendorName: vendor.name, vendorCreated: created, accountCreated: fallback !== '' && accountCreated, total: toCanonical(facts.total!), warnings, message: null };
    }); });
  }
  const nextExpenseCode = (used: string[]) => { for (let n = 6000; n <= 6989; n += 10) if (!used.includes(String(n))) return String(n); return `6990.${used.length}`; };

  /** Starts reading one dropped file in the background. The screen watches it with progress(). */
  function start(input: unknown) {
    requirePerm('sales.write');
    const o = (input ?? {}) as { filename?: unknown; fileBase64?: unknown };
    if (typeof o.filename !== 'string' || !o.filename.trim() || o.filename.length > 200) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'filename', message: 'A file name is needed' }]);
    if (typeof o.fileBase64 !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(o.fileBase64) || o.fileBase64.length % 4 !== 0)
      throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'fileBase64', message: 'The file data is not valid' }]);
    const bytes = Buffer.from(o.fileBase64, 'base64');
    if (bytes.length === 0 || bytes.length > MAX_BYTES) throw new ApiError(422, 'file_too_large', 'A bill file must be between 1 byte and 10 MB.');
    return launch(o.filename.replace(/[\\/]/g, '_').trim(), bytes);
  }

  /** Starts reading bytes that are already here (a file captured from mail), as the person asking. `after` runs inside the transaction that makes the draft. */
  function startBytes(input: { filename: string; bytes: Buffer; after?: AfterDraft; ask?: (text: string) => Promise<ModelBill | null> }) {
    requirePerm('sales.write');
    if (input.bytes.length === 0 || input.bytes.length > MAX_BYTES) throw new ApiError(422, 'file_too_large', 'A bill file must be between 1 byte and 10 MB.');
    return launch(input.filename.replace(/[\\/]/g, '_').trim() || 'file', input.bytes, input.after, input.ask);
  }

  function launch(filename: string, bytes: Buffer, after?: AfterDraft, ask?: (text: string) => Promise<ModelBill | null>) {
    for (const [k, j] of jobs) if (Date.now() - j.at > KEEP_MS) jobs.delete(k);
    if ([...jobs.values()].filter((j) => !j.result).length >= MAX_JOBS) throw new ApiError(429, 'busy', 'Too many bills are being read at once. Wait for some to finish, then drop the rest.');
    const id = randomUUID();
    const starter = ctx.actor();
    const job = { stage: 'Starting', result: null as DropResult | null, at: Date.now(), user: starter };
    jobs.set(id, job);
    handle(filename, bytes, (s) => { job.stage = s; }, starter, after, ask)
      .then((r) => { job.result = r; }).catch((e) => { job.result = fail(filename, e instanceof ApiError ? e.message : 'The bill could not be read.'); });
    return { jobId: id };
  }

  function progress(id: string): DropProgress {
    requirePerm('sales.write');
    const j = jobs.get(id);
    if (!j || j.user !== ctx.actor()) throw new ApiError(404, 'not_found', 'That bill is no longer being read. Drop it again.'); // a job belongs to whoever dropped the file
    if (j.result) { jobs.delete(id); return { stage: 'Done', done: true, result: j.result }; }
    return { stage: j.stage, done: false, result: null };
  }
  return { start, startBytes, progress };
}
