// The measuring harness for reading documents (PLAN.md 15.7). Made-up documents only: the owner's real ones live outside the repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import PDFDocument from 'pdfkit';
import { evaluateFolder, formatReport, insideRepository, parseAnswerSheet, parseCsv, scoreFacts, summarise, writeBlankSheet, type Expected } from '../src/extract-eval.ts';
import type { Facts } from '../src/bill-scan.ts';

const here = dirname(fileURLToPath(import.meta.url));
function pdf(lines: string[]): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c)); d.on('end', () => resolve(Buffer.concat(chunks)));
    let y = 60; for (const l of lines) { d.text(l, 40, y, { lineBreak: false }); y += 18; }
    d.end();
  });
}
const BILL = [
  'Hartwell Office Supply Co.', '412 Mill Street, Columbus OH 43215', 'INVOICE', 'Invoice No: HW-20931    Invoice Date: March 4, 2026',
  'Bill To: Test Company    Due Date: April 3, 2026', 'Copy paper, case    4    38.50    154.00', 'Toner cartridge    2    89.99    179.98',
  'Shipping    1    12.00    12.00', 'Subtotal    345.98', 'Sales tax (7.5%)    25.95', 'Total Due    371.93',
];
const facts = (o: Partial<Facts> = {}): Facts => ({ vendor: 'Hartwell Office Supply Co.', number: 'HW-20931', date: '2026-03-04', due: null, total: 371930000n, lines: [], by: 'rules', ...o });
const want = (o: Partial<Expected> = {}): Expected => ({ file: 'a.pdf', kind: 'invoice', vendor: 'Hartwell Office Supply Co.', date: '2026-03-04', number: 'HW-20931', total: '371.93', currency: 'USD', notes: '', ...o });
const outside = () => mkdtempSync(join(tmpdir(), 'extract-eval-'));

test('the answer sheet reads quoted fields and refuses what would make the scores meaningless', () => {
  assert.deepEqual(parseCsv('a,"b, c","say ""hi"""\n1,2,3\n'), [['a', 'b, c', 'say "hi"'], ['1', '2', '3']]);
  const rows = parseAnswerSheet('file,kind,vendor,date,number,total,currency,notes\n"a.pdf",Invoice,"Smith, Jones & Co.",2026-03-04,INV-1,"1,234.50",usd,\n');
  assert.deepEqual(rows[0], { file: 'a.pdf', kind: 'invoice', vendor: 'Smith, Jones & Co.', date: '2026-03-04', number: 'INV-1', total: '1,234.50', currency: 'USD', notes: '' });
  assert.throws(() => parseAnswerSheet(''), /empty/);
  assert.throws(() => parseAnswerSheet('name,total\nx,1\n'), /"file" column/);
  assert.throws(() => parseAnswerSheet('file,date\na.pdf,03/04/2026\n'), /YYYY-MM-DD/);
  assert.throws(() => parseAnswerSheet('file,total\na.pdf,twelve\n'), /not an amount/);
  assert.throws(() => parseAnswerSheet('file\na.pdf\na.pdf\n'), /twice/);
});

test('each field is scored right, close, wrong or missing, and a reader that finds nothing is never called wrong', () => {
  assert.deepEqual(scoreFacts(want(), facts()), { vendor: 'right', date: 'right', number: 'right', total: 'right' });
  assert.equal(scoreFacts(want(), facts({ vendor: 'Hartwell Office Supply' })).vendor, 'right', 'a company suffix does not matter');
  assert.equal(scoreFacts(want(), facts({ vendor: 'Hartwell' })).vendor, 'close');
  assert.equal(scoreFacts(want(), facts({ vendor: 'Acme Paper' })).vendor, 'wrong');
  assert.equal(scoreFacts(want(), facts({ vendor: '' })).vendor, 'missing');
  assert.equal(scoreFacts(want(), facts({ date: '2026-04-03' })).date, 'wrong');
  assert.equal(scoreFacts(want(), facts({ date: null })).date, 'missing');
  assert.equal(scoreFacts(want(), facts({ number: 'hw 20931' })).number, 'right', 'case and punctuation do not matter');
  assert.equal(scoreFacts(want(), facts({ number: 'HW-20932' })).number, 'wrong');
  assert.equal(scoreFacts(want(), facts({ total: 345980000n })).total, 'wrong');
  assert.equal(scoreFacts(want(), facts({ total: null })).total, 'missing');
  assert.equal(scoreFacts(want({ total: '1,234.50' }), facts({ total: 1234500000n })).total, 'right', 'thousands separators are fine');
  assert.equal(scoreFacts(want({ total: '-50.00', kind: 'invoice' }), facts({ total: 50000000n })).total, 'right', 'the sign of a credit note is not compared');
  assert.equal(scoreFacts(want({ number: '' }), facts({ number: '' })).number, 'skipped', 'an empty answer is not asked');
  assert.equal(scoreFacts(want(), null).vendor, 'missing');
  assert.deepEqual(scoreFacts(want({ kind: 'trap' }), facts()), { vendor: 'skipped', date: 'skipped', number: 'skipped', total: 'skipped' });
});

test('the totals count right and close together, and a document is right only when every asked field is', () => {
  const doc = (marks: Partial<Record<'vendor' | 'date' | 'number' | 'total', any>>) => ({ file: 'f', status: 'read' as const, how: 'text' as const, by: 'rules' as const, ms: 1, marks: { vendor: 'right', date: 'right', number: 'right', total: 'right', ...marks }, got: null });
  const r = summarise([doc({}), doc({ vendor: 'close' }), doc({ total: 'wrong' }), doc({ date: 'missing', number: 'skipped' })]);
  assert.deepEqual(r.fields.vendor, { right: 3, close: 1, wrong: 0, missing: 0, asked: 4 });
  assert.deepEqual(r.fields.total, { right: 3, close: 0, wrong: 1, missing: 0, asked: 4 });
  assert.deepEqual(r.fields.number, { right: 3, close: 0, wrong: 0, missing: 0, asked: 3 });
  assert.deepEqual(r.allRight, { right: 2, of: 4 });
});

test('a folder is read end to end the way the bill reader reads it, and the report names what to look at', async () => {
  const dir = outside();
  writeFileSync(join(dir, 'hartwell.pdf'), await pdf(BILL));
  writeFileSync(join(dir, 'other.pdf'), await pdf(['Zed Trading', 'INVOICE', 'Invoice No: Z-77   Invoice Date: January 9, 2026', 'Total Due    50.00']));
  writeFileSync(join(dir, 'photo.heic'), Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x68, 0x65, 0x69, 0x63]));
  writeFileSync(join(dir, 'spam.pdf'), await pdf(['Win a prize', 'This is not an invoice']));
  writeFileSync(join(dir, 'stray.pdf'), await pdf(['not in the sheet']));
  writeFileSync(join(dir, 'answers.csv'), [
    'file,kind,vendor,date,number,total,currency,notes',
    'hartwell.pdf,invoice,Hartwell Office Supply Co.,2026-03-04,HW-20931,371.93,USD,',
    'other.pdf,invoice,Zed Trading,2026-01-09,Z-77,99.99,USD,deliberately wrong total',
    'photo.heic,receipt,Corner Cafe,2026-02-01,,12.50,USD,',
    'spam.pdf,trap,,,,,,marketing',
    'gone.pdf,invoice,Nobody,2026-01-01,,1.00,USD,',
  ].join('\n') + '\n');
  const r = await evaluateFolder(dir);
  const by = Object.fromEntries(r.documents.map((d) => [d.file, d]));
  assert.deepEqual(by['hartwell.pdf']!.marks, { vendor: 'right', date: 'right', number: 'right', total: 'right' });
  assert.equal(by['hartwell.pdf']!.how, 'text');
  assert.equal(by['hartwell.pdf']!.by, 'rules');
  assert.equal(by['other.pdf']!.marks.total, 'wrong');
  assert.equal(by['other.pdf']!.marks.date, 'right');
  assert.equal(by['photo.heic']!.status, 'unreadable');
  assert.equal(by['spam.pdf']!.status, 'not_scored');
  assert.equal(by['gone.pdf']!.status, 'not_in_folder');
  assert.deepEqual(r.notInSheet, ['stray.pdf']);
  assert.equal(r.unreadable, 1);
  assert.equal(r.notScored, 1);
  assert.equal(r.fields.total.asked, 3, 'the unreadable receipt still counts as asked and missed');
  const text = formatReport(r);
  assert.match(text, /Documents to look at/);
  assert.match(text, /other\.pdf: total wrong/);
  assert.match(text, /photo\.heic: The reader takes PDF, PNG and JPEG only/);
  assert.match(text, /In the folder but not in the sheet: stray\.pdf/);
});

test('a model that invents a value the document does not hold is not believed by the harness either', async () => {
  const dir = outside();
  writeFileSync(join(dir, 'a.pdf'), await pdf(BILL));
  writeFileSync(join(dir, 'answers.csv'), 'file,kind,vendor,date,number,total\na.pdf,invoice,Hartwell Office Supply Co.,2026-03-04,HW-20931,371.93\n');
  const r = await evaluateFolder(dir, { model: async () => ({ vendor: 'Totally Different Ltd', number: 'FAKE-1', date: '2020-01-01', total: '9999.99' }) });
  assert.equal(r.documents[0]!.by, 'apple');
  assert.deepEqual(r.documents[0]!.marks, { vendor: 'right', date: 'right', number: 'right', total: 'right' }, 'invented values fall back to the plain rules');
});

test('real documents cannot be scored from inside a repository, and a blank sheet is made once and never overwritten', async () => {
  const repo = join(here, '..', '..', '..');
  assert.equal(insideRepository(repo), true);
  await assert.rejects(() => evaluateFolder(join(repo, 'packages')), /inside a repository/);
  assert.throws(() => writeBlankSheet(join(repo, 'packages')), /inside a repository/);
  const dir = outside();
  writeFileSync(join(dir, 'b.pdf'), Buffer.from('%PDF-1.4'));
  writeFileSync(join(dir, 'a "quoted".pdf'), Buffer.from('%PDF-1.4'));
  mkdirSync(join(dir, 'sub'));
  const made = writeBlankSheet(dir);
  assert.equal(made.files, 2);
  const sheet = readFileSync(made.path, 'utf8');
  assert.match(sheet, /^file,kind,vendor,date,number,total,currency,notes\n/);
  assert.deepEqual(parseAnswerSheet(sheet).map((e) => e.file), ['a "quoted".pdf', 'b.pdf'], 'the sheet reads back what was written');
  assert.throws(() => writeBlankSheet(dir), /not overwritten/);
  await assert.rejects(() => evaluateFolder(join(dir, 'nope')), /does not exist/);
  await assert.rejects(() => evaluateFolder(outside()), /no answers\.csv/);
});
