// Measuring how well documents are read (PLAN.md 15.7, MI-43). A folder of real documents plus an answer sheet is run through the SAME reading steps the
// bill reader uses (the file's own text or text recognition, then the plain rules, or the on-device model checked against the text), and every field is
// scored against the answer the owner wrote. The result is numbers, so a change to a reader can be judged by what it does to them, not by eye.
//
// The documents are the owner's own. They live on this computer outside the repository, and this program refuses to look at a folder inside one, so a
// real invoice can never be committed by accident. Nothing here writes into the folder except a blank answer sheet the owner asks for.
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { askAboutBill, checkModelFacts, fileKind, readByRules, readFileTextAsync, type Facts } from './bill-scan.ts';
import { parseAmount, toCanonical } from '../../shared/src/index.ts';

/** One row of the answer sheet: the correct answer for one document. Empty means "this document has no such thing", not "unknown". */
export type Expected = { file: string; kind: string; vendor: string; date: string; number: string; total: string; currency: string; notes: string };
export const SHEET_COLUMNS = ['file', 'kind', 'vendor', 'date', 'number', 'total', 'currency', 'notes'] as const;
/** The fields the readers produce today. kind and currency are in the sheet for later, and are reported as not scored. */
export const SCORED = ['vendor', 'date', 'number', 'total'] as const;
export type Scored = typeof SCORED[number];
export type Mark = 'right' | 'close' | 'wrong' | 'missing' | 'skipped';

/** A document the readers are not meant to turn into a bill: it is in the sheet to be kept honest, and it is not scored. */
const NOT_A_BILL = new Set(['trap', 'other', 'marketing', 'newsletter', 'phishing']);

// ------------------------------------------------------------------ the answer sheet
/** Reads comma-separated text with quoted fields (a vendor can contain a comma). */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = []; let row: string[] = []; let cell = ''; let quoted = false;
  const src = text.replace(/^﻿/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; } else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') { if (c === '\r' && src[i + 1] === '\n') i++; row.push(cell); cell = ''; if (row.some((x) => x.trim() !== '')) rows.push(row); row = []; }
    else cell += c;
  }
  row.push(cell); if (row.some((x) => x.trim() !== '')) rows.push(row);
  return rows;
}

export function parseAnswerSheet(csv: string): Expected[] {
  const rows = parseCsv(csv);
  if (rows.length === 0) throw new Error('The answer sheet is empty.');
  const head = rows[0]!.map((h) => h.trim().toLowerCase());
  const at = (name: string) => head.indexOf(name);
  if (at('file') < 0) throw new Error('The answer sheet needs a "file" column.');
  const out: Expected[] = [];
  const seen = new Set<string>();
  for (const r of rows.slice(1)) {
    const get = (name: string) => (at(name) >= 0 ? (r[at(name)] ?? '').trim() : '');
    const file = get('file'); if (!file) continue;
    if (seen.has(file)) throw new Error(`The answer sheet lists ${file} twice.`);
    seen.add(file);
    const e: Expected = { file, kind: get('kind').toLowerCase(), vendor: get('vendor'), date: get('date'), number: get('number'), total: get('total'), currency: get('currency').toUpperCase(), notes: get('notes') };
    if (e.date && !/^\d{4}-\d{2}-\d{2}$/.test(e.date)) throw new Error(`${file}: the date must be written YYYY-MM-DD, not "${e.date}".`);
    if (e.total) { try { parseAmount(e.total.replace(/^-/, '').replace(/,/g, '')); } catch { throw new Error(`${file}: "${e.total}" is not an amount.`); } }
    out.push(e);
  }
  return out;
}

// ------------------------------------------------------------------ scoring
const SUFFIX = /\b(inc|incorporated|llc|ltd|limited|co|company|corp|corporation|the|gmbh|plc)\b/g;
const vendorKey = (s: string) => s.toLowerCase().replace(/&/g, ' and ').replace(SUFFIX, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
const numberKey = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');

/** Scores what a reader found against the answer. A reader that found nothing for a field that has an answer is "missing", never "wrong". */
export function scoreFacts(expected: Expected, got: Facts | null): Record<Scored, Mark> {
  const skip = (): Record<Scored, Mark> => ({ vendor: 'skipped', date: 'skipped', number: 'skipped', total: 'skipped' });
  if (NOT_A_BILL.has(expected.kind)) return skip();
  const m: Record<Scored, Mark> = { vendor: 'skipped', date: 'skipped', number: 'skipped', total: 'skipped' };
  if (expected.vendor) {
    const a = vendorKey(expected.vendor), b = vendorKey(got?.vendor ?? '');
    m.vendor = !b ? 'missing' : a === b ? 'right' : a.includes(b) || b.includes(a) ? 'close' : 'wrong';
  }
  if (expected.date) m.date = !got?.date ? 'missing' : got.date === expected.date ? 'right' : 'wrong';
  if (expected.number) m.number = !got?.number ? 'missing' : numberKey(got.number) === numberKey(expected.number) ? 'right' : 'wrong';
  if (expected.total) {
    // A credit note is written with a minus sign on the sheet; the readers read the amount, so the sign is not compared.
    const want = parseAmount(expected.total.replace(/^-/, '').replace(/,/g, ''));
    m.total = got?.total == null ? 'missing' : got.total === want ? 'right' : 'wrong';
  }
  return m;
}

export type DocResult = {
  file: string; status: 'read' | 'unreadable' | 'not_in_folder' | 'not_scored';
  how: 'text' | 'recognition' | null; by: 'apple' | 'rules' | null; ms: number;
  marks: Record<Scored, Mark>; got: { vendor: string; date: string | null; number: string; total: string | null } | null; reason?: string;
};
export type Report = {
  documents: DocResult[];
  fields: Record<Scored, { right: number; close: number; wrong: number; missing: number; asked: number }>;
  /** Documents with every asked field right (a close vendor counts as right) among those that were scored. */
  allRight: { right: number; of: number };
  unreadable: number; notScored: number; notInSheet: string[];
};

export function summarise(documents: DocResult[], notInSheet: string[] = []): Report {
  const fields = Object.fromEntries(SCORED.map((f) => [f, { right: 0, close: 0, wrong: 0, missing: 0, asked: 0 }])) as Report['fields'];
  let of = 0, right = 0;
  for (const d of documents) {
    if (d.status === 'not_scored') continue;
    let asked = 0, good = 0;
    for (const f of SCORED) {
      const mk = d.marks[f]; if (mk === 'skipped') continue;
      asked++; fields[f].asked++;
      if (mk === 'right') { fields[f].right++; good++; } else if (mk === 'close') { fields[f].close++; good++; } else if (mk === 'wrong') fields[f].wrong++; else fields[f].missing++;
    }
    if (asked > 0) { of++; if (good === asked) right++; }
  }
  return { documents, fields, allRight: { right, of }, unreadable: documents.filter((d) => d.status === 'unreadable').length, notScored: documents.filter((d) => d.status === 'not_scored').length, notInSheet };
}

// ------------------------------------------------------------------ running a folder
/** True when the folder is inside a git work tree (the repository): real documents must never be there. */
export function insideRepository(dir: string): boolean {
  let d = resolve(dir);
  for (;;) { if (existsSync(join(d, '.git'))) return true; const up = dirname(d); if (up === d) return false; d = up; }
}

export type EvalOptions = {
  /** Ask the on-device model (a Mac with the helper). Off: the plain rules alone. */
  useModel?: boolean;
  /** For tests: a stand-in for the model. */
  model?: (text: string) => Promise<object | null>;
};

export async function evaluateFolder(dir: string, opts: EvalOptions = {}): Promise<Report> {
  const folder = resolve(dir);
  if (!existsSync(folder) || !statSync(folder).isDirectory()) throw new Error('That folder does not exist.');
  if (insideRepository(folder)) throw new Error('That folder is inside a repository. Keep real documents outside it (for example ~/Claude/bookkeeping-test-docs).');
  const sheetPath = join(folder, 'answers.csv');
  if (!existsSync(sheetPath)) throw new Error('There is no answers.csv in that folder. Run with --init to make a blank one.');
  const expected = parseAnswerSheet(readFileSync(sheetPath, 'utf8'));
  const onDisk = readdirSync(folder).filter((f) => !f.startsWith('.') && f !== 'answers.csv' && statSync(join(folder, f)).isFile());
  const notInSheet = onDisk.filter((f) => !expected.some((e) => e.file === f));
  const results: DocResult[] = [];
  for (const e of expected) {
    const blank = { vendor: 'skipped', date: 'skipped', number: 'skipped', total: 'skipped' } as Record<Scored, Mark>;
    const base = { file: e.file, how: null, by: null, ms: 0, marks: blank, got: null } as const;
    const path = join(folder, e.file);
    if (!onDisk.includes(e.file)) { results.push({ ...base, status: 'not_in_folder', reason: 'The sheet lists a file that is not in the folder.' }); continue; }
    if (NOT_A_BILL.has(e.kind)) { results.push({ ...base, status: 'not_scored', reason: `kind "${e.kind}" is not read into a bill` }); continue; }
    const bytes = readFileSync(path);
    const kind = fileKind(bytes);
    if (!kind) { results.push({ ...base, status: 'unreadable', marks: scoreFacts(e, null), reason: 'The reader takes PDF, PNG, JPEG and HEIC photos only (a CSV is a statement and is imported on the Bank screen).' }); continue; }
    const t0 = Date.now();
    try {
      const read = await readFileTextAsync(bytes, kind);
      const model = opts.model ? await opts.model(read.text) : opts.useModel ? await askAboutBill(true, read.text) : null;
      const facts = model ? checkModelFacts(read.text, model as never) : readByRules(read.text);
      results.push({ file: e.file, status: 'read', how: read.how, by: facts.by, ms: Date.now() - t0, marks: scoreFacts(e, facts),
        got: { vendor: facts.vendor, date: facts.date, number: facts.number, total: facts.total === null ? null : toCanonical(facts.total) } });
    } catch (err) {
      results.push({ ...base, status: 'unreadable', ms: Date.now() - t0, marks: scoreFacts(e, null), reason: err instanceof Error ? err.message.slice(0, 120) : 'The file could not be read.' });
    }
  }
  return summarise(results, notInSheet);
}

/** A blank answer sheet with one row per document in the folder, for the owner to fill in. Never overwrites one. */
export function writeBlankSheet(dir: string): { path: string; files: number } {
  const folder = resolve(dir);
  if (insideRepository(folder)) throw new Error('That folder is inside a repository. Keep real documents outside it.');
  const path = join(folder, 'answers.csv');
  if (existsSync(path)) throw new Error('answers.csv already exists. It is not overwritten.');
  const files = readdirSync(folder).filter((f) => !f.startsWith('.') && f !== 'answers.csv' && statSync(join(folder, f)).isFile()).sort();
  writeFileSync(path, [SHEET_COLUMNS.join(','), ...files.map((f) => `"${f.replace(/"/g, '""')}"${','.repeat(SHEET_COLUMNS.length - 1)}`)].join('\n') + '\n');
  return { path, files: files.length };
}

// ------------------------------------------------------------------ the printed report
const pct = (n: number, d: number) => (d === 0 ? '  n/a' : `${String(Math.round((n / d) * 100)).padStart(3)}%`);
export function formatReport(r: Report): string {
  const out: string[] = [];
  out.push('Field accuracy (a close vendor name counts as right)');
  for (const f of SCORED) { const x = r.fields[f]; out.push(`  ${f.padEnd(7)} ${pct(x.right + x.close, x.asked)}  right ${x.right} + close ${x.close} of ${x.asked}   wrong ${x.wrong}, missing ${x.missing}`); }
  out.push(`Every asked field right: ${r.allRight.right} of ${r.allRight.of} documents (${pct(r.allRight.right, r.allRight.of).trim()})`);
  out.push(`Not read by today's reader: ${r.unreadable}.  Not scored (traps and the like): ${r.notScored}.  kind and currency are not read yet, so they are not scored.`);
  if (r.notInSheet.length) out.push(`In the folder but not in the sheet: ${r.notInSheet.join(', ')}`);
  const bad = r.documents.filter((d) => d.status === 'unreadable' || d.status === 'not_in_folder' || SCORED.some((f) => d.marks[f] === 'wrong' || d.marks[f] === 'missing'));
  if (bad.length) {
    out.push('', 'Documents to look at');
    for (const d of bad) out.push(`  ${d.file}: ${d.status === 'read' ? SCORED.filter((f) => d.marks[f] === 'wrong' || d.marks[f] === 'missing').map((f) => `${f} ${d.marks[f]}${d.got ? ` (read "${(d.got as Record<string, unknown>)[f] ?? ''}")` : ''}`).join('; ') : d.reason ?? d.status}`);
  }
  const ms = r.documents.filter((d) => d.status === 'read').map((d) => d.ms);
  if (ms.length) out.push('', `Read ${ms.length} documents in ${ms.reduce((a, b) => a + b, 0)} ms (${r.documents.filter((d) => d.by === 'apple').length} with the model, the rest by the plain rules).`);
  return out.join('\n');
}
