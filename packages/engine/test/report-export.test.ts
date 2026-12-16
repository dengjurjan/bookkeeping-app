// Reports as PDF and Excel: laid out like the screen, the same figures as the CSV, amounts as real numbers in Excel, and only for people who may export.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { zip, parseCsv } from '../src/dataio.ts';
import { renderReportPdf, renderReportXlsx } from '../src/report-export.ts';
import { secureOwner } from './support.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const NAMES = ['trial_balance', 'income_statement', 'balance_sheet', 'cash_flow', 'sales_tax', 'ar_aging', 'ap_aging'];

function readZip(buf: Buffer) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const n = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = new Map<string, string>();
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10), size = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28), local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    out.set(name, (method === 8 ? inflateRawSync(raw) : raw).toString('utf8'));
    p += 46 + nameLen;
  }
  return out;
}

function books() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-30' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const cust = svc.createCustomer({ name: 'Cust & Co <1>' });
  const inv = svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '1234.5', revenueAccountId: acct('4000'), taxRateId: null }] });
  svc.postInvoice(inv.id);
  return { svc };
}

test('every report has a PDF and an Excel file, and the figures in them are the CSV export\'s figures', async () => {
  const { svc } = books();
  for (const name of NAMES) {
    const doc = svc.exportReportDoc(name, {});
    assert.ok(doc.title && doc.company, name);
    const csv = parseCsv(svc.exportCsv(name, {}).csv);
    // every amount cell in the doc is a cell of the CSV, in order
    const docNums = doc.rows.flatMap((r) => doc.columns.filter((c) => c.num).map((c) => r.cells[c.key] ?? '')).filter((v) => v !== '');
    const csvNums = csv.slice(1).flat().filter((v) => /^-?\d+\.?\d*$/.test(v));
    for (const v of docNums.filter((x) => /^-?\d+\.?\d*$/.test(x))) assert.ok(csvNums.includes(v), `${name}: ${v} is a figure of the CSV`);
    assert.ok(docNums.length > 0 || name !== 'trial_balance', name);
    const pdf = await renderReportPdf(doc, { compress: false });
    assert.equal(pdf.subarray(0, 5).toString(), '%PDF-', name);
    assert.ok(pdf.toString('latin1').includes(doc.title.split(' ')[0]!), `${name}: the title is on the page`);
    const x = readZip(renderReportXlsx(doc, zip));
    assert.deepEqual([...x.keys()].sort(), ['[Content_Types].xml', 'xl/_rels/workbook.xml.rels', 'xl/styles.xml', 'xl/workbook.xml', 'xl/worksheets/sheet1.xml', '_rels/.rels'].sort());
  }
});

test('the balance sheet is laid out in sections with totals; Excel holds amounts as numbers and text as safe text', async () => {
  const { svc } = books();
  const doc = svc.exportReportDoc('balance_sheet', {});
  assert.deepEqual(doc.rows.filter((r) => r.kind === 'heading').map((r) => Object.values(r.cells)[0]), ['Assets', 'Liabilities', 'Equity']);
  assert.deepEqual(doc.rows.filter((r) => r.kind === 'total').map((r) => r.cells.name), ['Total assets', 'Total liabilities', 'Total equity', 'Total liabilities and equity']);
  assert.ok(doc.notes.includes('The balance sheet balances.'));
  assert.ok(doc.subtitle.some((s) => /as of 2026-06-30/i.test(s)));
  const sheet = readZip(renderReportXlsx(doc, zip)).get('xl/worksheets/sheet1.xml')!;
  assert.match(sheet, /<c r="[A-Z]\d+" s="[23]"><v>1234\.50<\/v><\/c>/, 'an amount is a number cell with the number format');
  const doc2 = svc.exportReportDoc('ar_aging', {});
  const s2 = readZip(renderReportXlsx(doc2, zip)).get('xl/worksheets/sheet1.xml')!;
  assert.ok(s2.includes('Cust &amp; Co &lt;1&gt;'), 'text is escaped');
  assert.ok(!/<f>/.test(s2), 'no formulas are ever written, so a name starting with = cannot run');
});

test('the cash basis income statement says it is not GAAP, and the accrual one does not', () => {
  const { svc } = books();
  assert.ok(svc.exportReportDoc('income_statement', { basis: 'cash' }).notes.some((n) => /not GAAP/.test(n)));
  assert.ok(!svc.exportReportDoc('income_statement', {}).notes.some((n) => /not GAAP/.test(n)));
});

test('only people who may export get a report file; an unknown report is refused', () => {
  const { svc } = books();
  secureOwner(svc);
  const vw = svc.createUser({ username: 'vic', name: 'Vic', role: 'viewer', password: 'a long enough passphrase' });
  assert.equal(svc.as(vw.id, () => code(() => svc.exportReportDoc('balance_sheet', {}))), 'forbidden');
  assert.equal(code(() => svc.exportReportDoc('nope', {})), 'not_found');
});

test('over HTTP: the route gives a real PDF and a real Excel file with their own names, and refuses a missing or wrong format', async (t) => {
  const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
  const { createWorkspace } = await import('../src/workspace.ts'); const { createApp } = await import('../src/server.ts');
  const { createServer, fetch } = await import('./secure.ts'); const { removeDir } = await import('./remove-dir.ts');
  const dir = mkdtempSync(join(tmpdir(), 'books-rep-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Rep Co' });
  const server = createServer(createApp(ws, { withoutSecret: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as import('node:net').AddressInfo).port;
  const get = (p: string) => fetch(`https://127.0.0.1:${port}${p}`);
  const pdf = await get('/api/export/report/balance_sheet?format=pdf&asOf=2026-03-31');
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get('content-type'), 'application/pdf');
  assert.match(pdf.headers.get('content-disposition') ?? '', /balance_sheet-2026-03-31\.pdf/);
  assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString(), '%PDF-');
  const xl = await get('/api/export/report/income_statement?format=xlsx&basis=cash');
  assert.equal(xl.status, 200);
  assert.match(xl.headers.get('content-type') ?? '', /spreadsheetml\.sheet/);
  assert.equal(Buffer.from(await xl.arrayBuffer()).subarray(0, 2).toString(), 'PK');
  assert.equal((await get('/api/export/report/balance_sheet')).status, 422, 'no format');
  assert.equal((await get('/api/export/report/balance_sheet?format=doc')).status, 422);
  assert.equal((await get('/api/export/report/nope?format=pdf')).status, 404);
});

test('every cash-basis file says "not GAAP": the CSV heading, and the PDF and Excel subtitle; accrual files never do', () => {
  const { svc } = books();
  const head = (q: object) => svc.exportCsv('income_statement', q).csv.split('\n')[0]!;
  assert.match(head({ basis: 'cash' }), /not GAAP/);
  assert.doesNotMatch(head({}), /GAAP/);
  assert.ok(svc.exportReportDoc('income_statement', { basis: 'cash' }).subtitle.some((s) => /not GAAP/.test(s)));
  assert.ok(!svc.exportReportDoc('income_statement', {}).subtitle.some((s) => /GAAP/.test(s)));
});

test('cash basis on the balance sheet reaches the CSV, PDF and Excel; on a report without it, it is refused instead of answered on the accrual basis', () => {
  const { svc } = books();
  assert.match(svc.exportCsv('balance_sheet', { basis: 'cash' }).csv.split('\n')[0]!, /cash basis, not GAAP/);
  assert.ok(svc.exportReportDoc('balance_sheet', { basis: 'cash' }).notes.some((n) => /not GAAP/.test(n)));
  assert.equal(code(() => svc.exportCsv('cash_flow', { basis: 'cash' })), 'validation_failed');
  assert.equal(code(() => svc.exportReportDoc('sales_tax', { basis: 'cash' })), 'validation_failed');
  assert.equal(code(() => svc.exportCsv('ar_aging', { basis: 'cash' })), 'validation_failed');
});
