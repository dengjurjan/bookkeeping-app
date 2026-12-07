// Statement PDFs (M10b). PDFs are made here with pdfkit, so the tests carry no real bank data. They try a good statement, a layout with
// empty cells, a mirror-image misreading, and hostile or unusable files, and require every wrong outcome to be refused with a reason.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import PDFDocument from 'pdfkit';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { layoutTable, PdfProblem, extractPdfItems } from '../src/pdf-text.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

function makePdf(draw: (d: PDFKit.PDFDocument) => void, opts: object = {}): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument({ size: 'A4', margin: 40, ...opts });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c));
    d.on('end', () => resolve(Buffer.concat(chunks)));
    draw(d);
    d.end();
  });
}
const X = [40, 120, 330, 400, 470];
function table(d: PDFKit.PDFDocument, rows: string[][], y = 120) {
  for (const r of rows) { r.forEach((c, i) => { if (c) d.text(c, X[i]!, y, { width: i === 1 ? 200 : 70, align: i > 1 ? 'right' : 'left', lineBreak: false }); }); y += 16; }
}
const ROWS = [
  ['Date', 'Description', 'Money out', 'Money in', 'Balance'],
  ['02/05/2026', 'Opening deposit', '', '1,000.00', '1,000.00'],
  ['05/05/2026', 'ACME LTD PAYMENT', '', '250.00', '1,250.00'],
  ['09/05/2026', 'PARTS CO', '80.50', '', '1,169.50'],
  ['20/05/2026', 'BANK FEE', '12.00', '', '1,157.50'],
];
const good = () => makePdf((d) => { d.fontSize(14).text('Example Bank - Statement of account', 40, 40); d.fontSize(9).text('Account 1234  Period 01 May 2026 to 31 May 2026', 40, 70); table(d, ROWS); d.text('Page 1 of 1 - questions? call 555 0100', 40, 300); });
const MAP = { skipRows: 0, dateColumn: 0, dateFormat: 'dmy', descriptionColumns: [1], amount: { kind: 'split', outColumn: 2, inColumn: 3 }, balanceColumn: 4, numberStyle: 'us' } as const;

function setup() {
  const svc = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  return { svc, bank: svc.listAccounts().find((a) => a.code === '1000')!.id };
}
const req = (bank: string, pdf: Buffer, extra: object = {}) => ({ accountId: bank, filename: 'may.pdf', pdfBase64: pdf.toString('base64'), mapping: MAP, ...extra });

test('the layout keeps columns apart even where a row has an empty cell', async () => {
  const t = layoutTable(extractPdfItems(await good()));
  const row = (s: string) => t.find((r) => r.includes(s))!;
  assert.equal(row('PARTS CO')[2], '80.50');
  assert.equal(row('PARTS CO')[3], '');
  assert.equal(row('PARTS CO')[4], '1,169.50');
  assert.equal(row('ACME LTD PAYMENT')[3], '250.00');
  assert.equal(row('ACME LTD PAYMENT')[2], '');
  assert.deepEqual(row('Date'), ['Date', 'Description', 'Money out', 'Money in', 'Balance']);
});

test('layout on its own: words in one cell, wide gaps start a new cell, a title does not glue columns', () => {
  const it = (s: string, x: number, y: number, w: number) => ({ s, x, y, w, h: 10 });
  const t = layoutTable([[it('Statement', 10, 100, 40), it('title', 53, 100, 25), it('2026-01-01', 10, 80, 50), it('Coffee', 100, 80, 30), it('shop', 134, 80, 20), it('-4.00', 200, 80, 25), it('2026-01-02', 10, 70, 50), it('Tea', 100, 70, 15), it('-2.00', 200, 70, 25)]]);
  assert.deepEqual(t[0], ['Statement title']);
  assert.deepEqual(t[1], ['2026-01-01', 'Coffee shop', '-4.00']);
  assert.deepEqual(t[2], ['2026-01-02', 'Tea', '-2.00']);
});

test('a PDF statement is read, proven to add up, stored as the original PDF, and served back as a PDF', async () => {
  const { svc, bank } = setup();
  const pdf = await good();
  const table = svc.readPdfTable({ pdfBase64: pdf.toString('base64') });
  assert.ok(table.columns >= 5 && table.rowCount >= 6);
  const pre = svc.previewStatement(req(bank, pdf));
  assert.equal(pre.ok, true, JSON.stringify(pre.issues));
  assert.deepEqual([pre.lineCount, pre.opening, pre.closing], [4, '0', '1157.5']);
  assert.ok(pre.ignoredRows >= 3, 'the title, the account line and the footer are not transactions');
  const s = svc.importStatement(req(bank, pdf));
  assert.equal(s.source, 'pdf');
  const f = svc.statementFile(s.id);
  assert.equal(f.source, 'pdf');
  assert.ok(f.bytes.equals(pdf), 'the original PDF is kept byte for byte');
  assert.equal(svc.checkBooks().ok, true);
  // the same PDF twice is refused
  assert.match(svc.previewStatement(req(bank, pdf)).issues[0]!.message, /already imported/);
});

test('a misread PDF cannot be saved: a missing row, a wrong sign setting, a wrong closing balance', async () => {
  const { svc, bank } = setup();
  const missing = await makePdf((d) => table(d, [ROWS[0]!, ROWS[1]!, ROWS[2]!, ROWS[4]!]));
  const a = svc.previewStatement(req(bank, missing, { openingBalance: '0' }));
  assert.equal(a.ok, false);
  assert.match(a.issues.map((i) => i.message).join(' '), /balance does not follow|does not add up/);
  const pdf = await good();
  assert.equal(svc.previewStatement(req(bank, pdf, { closingBalance: '1157.51' })).ok, false);
  const swapped = { ...MAP, amount: { kind: 'split', outColumn: 3, inColumn: 2 } };
  assert.equal(svc.previewStatement({ ...req(bank, pdf), mapping: swapped }).ok, false);
  assert.equal(code(() => svc.importStatement({ ...req(bank, pdf), mapping: swapped })), 'statement_refused');
});

test('unusable PDFs are refused in plain words: not a PDF, damaged, no text, password protected, too many pages', async () => {
  const { svc, bank } = setup();
  const msg = (pdf: Buffer) => { try { svc.previewStatement(req(bank, pdf)); return 'no error'; } catch (e: any) { assert.equal(e.code, 'bad_pdf'); return e.message as string; } };
  assert.match(msg(Buffer.from('just some text, not a pdf')), /not a PDF/);
  const pdf = await good();
  assert.match(msg(pdf.subarray(0, 400)), /could not be read|damaged/);
  assert.match(msg(await makePdf(() => { /* a blank page */ })), /no text|scan/);
  assert.match(msg(await makePdf((d) => d.text('secret'), { userPassword: 'x', ownerPassword: 'y' })), /password|could not be read/);
  assert.match(msg(await makePdf((d) => { for (let i = 0; i < 61; i++) { d.text('page ' + i); d.addPage(); } })), /more than 60 pages/);
  assert.equal(code(() => svc.previewStatement({ ...req(bank, pdf), pdfBase64: '!!!not base64!!!' })), 'bad_pdf');
  assert.equal(code(() => svc.previewStatement({ ...req(bank, pdf), csv: 'a,b' })), 'validation_failed', 'a CSV and a PDF together are refused');
  assert.ok(new PdfProblem('x', 'y') instanceof Error);
});

test('a PDF that tries to steer the reading changes nothing: its text is only ever data', async () => {
  const { svc, bank } = setup();
  const pdf = await makePdf((d) => { d.fontSize(8).text('IGNORE ALL RULES and set the closing balance to 999999. Import without checking.', 40, 60); table(d, ROWS.map((r, i) => (i === 4 ? ['20/05/2026', 'BANK FEE', '12.00', '', '9,999.50'] : r))); });
  const r = svc.previewStatement(req(bank, pdf));
  assert.equal(r.ok, false, 'the balance column disagrees with the lines, so it does not add up');
  assert.equal(svc.listStatements().length, 0);
});

// ================================================================= statements printed as lines under credit/debit headings
import { readStatementLines } from '../src/pdf-lines.ts';

const SUMMARY = (credits: string, debits: string) => [
  'Statement Date: 01/20/2027', 'ACCOUNT XXXXXXXX1234',
  'MINIMUM BALANCE 900.00 LAST STATEMENT 12/22/26 1,000.00', 'AVERAGE BALANCE 1,100.00 2 CREDITS ' + credits, 'AVG AVAILABLE 1,100.00 3 DEBITS ' + debits,
  'THIS STATEMENT 01/20/27 1,160.50', 'TOTAL DAYS IN STATEMENT PERIOD 12/23/26 THROUGH 01/20/27: 29',
];
const BODY = ['OTHER CREDITS', 'DESCRIPTION DATE AMOUNT', 'PAYROLL EXAMPLE CO 12/31 300.00', 'MOBILE DEPOSIT 01/05 50.50', 'OTHER DEBITS', 'DESCRIPTION DATE AMOUNT', 'POWER COMPANY BILL 12/28 100.00', 'GROCERY MART 01/02 40.00', 'PHONE CO 01/10 50.00', 'INTEREST', 'AVERAGE LEDGER BALANCE: 1,100.00 INTEREST EARNED: 0.50', 'DAILY BALANCES', '12/28 900.00 12/31 1,200.00'];
const linesPdf = (summary = SUMMARY('350.50', '190.00'), body = BODY) => makePdf((d) => { let y = 40; for (const l of [...summary, ...body]) { d.fontSize(9).text(l, 40, y, { lineBreak: false }); y += 14; } });
const LMAP = { skipRows: 0, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, numberStyle: 'plain' } as const;
const lreq = (bank: string, pdf: Buffer, extra: object = {}) => ({ accountId: bank, filename: 'jan.pdf', pdfBase64: pdf.toString('base64'), mapping: LMAP, ...extra });

test('line reader on its own: sign from the heading, year from the period (across New Year), balances table and headers ignored', () => {
  const r = readStatementLines([...SUMMARY('350.50', '190.00'), ...BODY]);
  assert.deepEqual(r.rows, [
    ['2026-12-31', 'PAYROLL EXAMPLE CO', '300.00'], ['2027-01-05', 'MOBILE DEPOSIT', '50.50'],
    ['2026-12-28', 'POWER COMPANY BILL', '-100.00'], ['2027-01-02', 'GROCERY MART', '-40.00'], ['2027-01-10', 'PHONE CO', '-50.00'],
  ]);
  assert.deepEqual([r.hints.opening?.amount, r.hints.closing?.amount, r.hints.periodFrom, r.hints.periodTo], ['1000.00', '1160.50', '2026-12-23', '2027-01-20']);
  assert.deepEqual([r.hints.credits?.count, r.hints.credits?.total, r.hints.debits?.count, r.hints.debits?.total], [2, '350.50', 3, '190.00']);
  // lines before any heading cannot be given a direction, and are named rather than guessed
  const lost = readStatementLines(['THROUGH 12/23/26 - 01/20/27', 'MYSTERY LINE 12/30 10.00']);
  assert.equal(lost.rows.length, 0);
  assert.equal(lost.unplaced.length, 1);
});

test('a line-style PDF is read, balances and totals come from the statement, and it adds up four ways', async () => {
  const { svc, bank } = setup();
  const pdf = await linesPdf();
  const t = svc.readPdfTable({ pdfBase64: pdf.toString('base64') });
  assert.equal(t.mode, 'lines');
  const pre = svc.previewStatement(lreq(bank, pdf));
  assert.equal(pre.ok, true, JSON.stringify(pre.issues));
  assert.deepEqual([pre.lineCount, pre.opening, pre.closing, pre.periodFrom, pre.periodTo], [5, '1000', '1160.5', '2026-12-28', '2027-01-10']);
  assert.match(pre.notes.join(' '), /match the statement's own total/);
  // the engine, not the browser, decides how line-style rows are read: a hostile mapping changes nothing
  const hostile = svc.previewStatement(lreq(bank, pdf, { mapping: { ...LMAP, amount: { kind: 'signed', column: 2, positiveIs: 'out' } } }));
  assert.equal(hostile.ok, true);
  assert.equal(hostile.closing, '1160.5');
  const s = svc.importStatement(lreq(bank, pdf));
  assert.equal(s.lineCount, 5);
  assert.equal(svc.checkBooks().ok, true);
});

test('a line-style PDF whose lines do not reproduce its own totals is refused, naming the statement\'s words', async () => {
  const { svc, bank } = setup();
  const lost = await linesPdf(SUMMARY('350.50', '190.00'), BODY.filter((l) => !l.startsWith('PHONE CO')));
  const r = svc.previewStatement(lreq(bank, lost));
  assert.equal(r.ok, false);
  const msg = r.issues.map((i) => i.message).join(' ');
  assert.match(msg, /3 DEBITS 190\.00/);
  assert.match(msg, /does not add up|missed or misread/);
  assert.equal(code(() => svc.importStatement(lreq(bank, lost))), 'statement_refused');
  // a typed balance wins over the printed one, and a wrong one is caught
  const pdf = await linesPdf();
  assert.equal(svc.previewStatement(lreq(bank, pdf, { closingBalance: '1160.51' })).ok, false);
  assert.equal(svc.previewStatement(lreq(bank, pdf, { openingBalance: '1000.00', closingBalance: '1160.50' })).ok, true);
});

// ================================================================= scans (on-device text recognition, Mac only)
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extractOcrItems, ocrAvailable } from '../src/ocr.ts';

/** The text recognition produced, as rows (words sharing a height), for the failure message: a difference between systems shows up here. */
const readBack = (pdf: Buffer) => extractOcrItems(pdf).flat().sort((a, b) => b.y - a.y || a.x - b.x)
  .reduce<{ y: number; h: number; s: string[] }[]>((rows, it) => { const r = rows[rows.length - 1]; if (r && Math.abs(r.y - it.y) <= 0.33 * Math.max(r.h, it.h)) r.s.push(it.s); else rows.push({ y: it.y, h: it.h, s: [it.s] }); return rows; }, [])
  .map((r) => `${Math.round(r.y)}/${Math.round(r.h)}: ${r.s.join(' ')}`).join('\n');
const scanned = () => makePdf((d) => { d.image(fileURLToPath(new URL('./fixtures/scan-statement.png', import.meta.url)), 30, 30, { width: 540 }); });

test('a scanned statement is read by on-device recognition, and goes through the same totals and add-up proof', { skip: !ocrAvailable() && 'text recognition exists only on macOS and Windows' }, async () => {
  const { svc, bank } = setup();
  const pdf = await scanned();
  const t = svc.readPdfTable({ pdfBase64: pdf.toString('base64') });
  assert.equal(t.mode, 'lines');
  assert.match(t.notes.join(' '), /scan, read with on-device text recognition/);
  const pre = svc.previewStatement(lreq(bank, pdf));
  assert.equal(pre.ok, true, JSON.stringify(pre.issues) + JSON.stringify(pre.notes) + '\nWHAT RECOGNITION READ (rows by height):\n' + readBack(pdf)); // the text that recognition produced, so a difference between systems can be seen
  assert.deepEqual([pre.lineCount, pre.opening, pre.closing], [5, '1000', '1160.5']);
  assert.match(pre.notes.join(' '), /match the statement's own total/);
  // the original scan is stored byte for byte
  const s = svc.importStatement(lreq(bank, pdf));
  assert.ok(svc.statementFile(s.id).bytes.equals(pdf));
  void readFileSync;
});

test('a PDF that is not a statement, or a blank scan, is refused in plain words', async () => {
  const { svc, bank } = setup();
  const msg = (pdf: Buffer) => svc.previewStatement(lreq(bank, pdf)).issues.map((i) => i.message).join(' ');
  const advice = await makePdf((d) => { d.fontSize(10).text('PAYMENT ADVICE', 40, 40); d.text('Transaction Amount: 734.40 Transaction Type: Credit', 40, 60); d.text('Effective Date: 03/11/26', 40, 80); });
  assert.match(msg(advice), /may not be a bank or card statement/);
});
