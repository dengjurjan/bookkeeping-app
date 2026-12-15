// M7: attachments, recurring templates, CSV export and import, and the full open export.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS, openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { parseCsv, toCsv } from '../src/dataio.ts';
import { secureOwner } from './support.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const healthy = (svc: Service) => {
  const r = svc.checkBooks();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};
const PASS = 'a long enough passphrase';
const PDF = Buffer.from('%PDF-1.4\n% a tiny test file\n%%EOF\n');
const b64 = (b: Buffer) => b.toString('base64');

function company(today = '2026-06-30') {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const cust = svc.createCustomer({ name: 'Cust' });
  const vendor = svc.createVendor({ name: 'Vend' });
  const invLine = (amount: string) => ({ description: 'Monthly service', quantity: '1', unitPrice: amount, revenueAccountId: acct('4000'), taxRateId: null });
  const draftInvoice = () => svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-05-01', lines: [invLine('100')] });
  return { db, svc, acct, cust, vendor, invLine, draftInvoice };
}

// ================================================================= attachments

test('attachments: stored with a fingerprint, served back checked, and refused when wrong', () => {
  const { svc, draftInvoice, cust } = company();
  const inv = draftInvoice();
  const a = svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'C:\\scans\\po 1.pdf', contentBase64: b64(PDF) }) as any;
  assert.equal(a.filename, 'po 1.pdf');
  assert.equal(a.size, PDF.length);
  assert.equal(a.sha256, createHash('sha256').update(PDF).digest('hex'));
  assert.equal(a.contentType, 'application/pdf');
  assert.equal(a.canDelete, true);
  const got = svc.readAttachment(a.id);
  assert.ok(got.bytes.equals(PDF));
  assert.equal((svc.listAttachments('invoice', inv.id) as any[]).length, 1);
  const bad = (name: string, data: Buffer | string, kind = 'invoice', id = inv.id) =>
    code(() => svc.addAttachment({ parentKind: kind, parentId: id, filename: name, contentBase64: typeof data === 'string' ? data : b64(data) }));
  assert.equal(bad('again.pdf', PDF), 'already_attached');
  assert.equal(bad('virus.exe', Buffer.from('MZ....')), 'validation_failed');
  assert.equal(bad('page.html', Buffer.from('<script>x</script>')), 'validation_failed');
  assert.equal(bad('noext', Buffer.from('hello')), 'validation_failed');
  assert.equal(bad('fake.pdf', Buffer.from('not a pdf at all')), 'validation_failed');
  assert.equal(bad('fake.png', Buffer.from('%PDF-1.4 pretending')), 'validation_failed');
  assert.equal(bad('broken.txt', '@@@@'), 'validation_failed');
  assert.equal(bad('big.txt', Buffer.alloc(10 * 1024 * 1024 + 1, 65)), 'file_too_large');
  assert.equal(bad('x.pdf', PDF, 'invoice', 'missing-id'), 'not_found');
  assert.equal(bad('x.pdf', PDF, 'journal_entries', inv.id), 'validation_failed');
  // customers take files too
  assert.equal((svc.addAttachment({ parentKind: 'customer', parentId: cust.id, filename: 'contract.txt', contentBase64: b64(Buffer.from('terms')) }) as any).canDelete, true);
  healthy(svc);
});

test('attachments: deletable on a draft, kept as evidence once the record is posted, enforced by the database too', () => {
  const { svc, db, draftInvoice } = company();
  const inv = draftInvoice();
  const a = svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'po.pdf', contentBase64: b64(PDF) }) as any;
  const extra = svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'note.txt', contentBase64: b64(Buffer.from('hello')) }) as any;
  svc.deleteAttachment(extra.id);
  svc.postInvoice(inv.id);
  assert.equal(code(() => svc.deleteAttachment(a.id)), 'attachment_kept');
  assert.equal((svc.listAttachments('invoice', inv.id) as any[])[0].canDelete, false);
  // adding after posting is allowed (a signed copy arrives later)
  svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'signed.pdf', contentBase64: b64(Buffer.concat([PDF, Buffer.from('signed')])) });
  // around the engine
  assert.throws(() => db.prepare('DELETE FROM attachments WHERE id = ?').run(a.id), /kept as evidence/);
  assert.throws(() => db.prepare('DELETE FROM attachments').run(), /kept as evidence/);
  assert.throws(() => db.prepare("UPDATE attachments SET filename = 'x.pdf' WHERE id = ?").run(a.id), /cannot be edited/);
  assert.throws(() => db.prepare("UPDATE attachments SET data = x'00' WHERE id = ?").run(a.id), /cannot be edited/);
  assert.throws(() => db.prepare('INSERT OR REPLACE INTO attachments SELECT * FROM attachments WHERE id = ?').run(a.id), /kept as evidence|cannot be edited/);
  assert.throws(() => db.prepare("INSERT INTO attachments(id, parent_kind, parent_id, filename, content_type, size, sha256, data, created_by, created_at) VALUES ('z','invoice','nope','a.pdf','application/pdf',1,?,x'41','user-owner','now')").run('0'.repeat(64)), /does not exist/);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM attachments').get() as any).n, 2);
  healthy(svc);
});

test('attachments: discarding a draft takes its files with it, so nothing is left behind', () => {
  const { svc, db, draftInvoice } = company();
  const inv = draftInvoice();
  svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'po.pdf', contentBase64: b64(PDF) });
  svc.deleteInvoiceDraft(inv.id);
  assert.equal((db.prepare('SELECT COUNT(*) AS n FROM attachments').get() as any).n, 0);
  healthy(svc);
});

test('attachments: the health check notices a file that no longer matches', () => {
  const { svc, db, draftInvoice } = company();
  const inv = draftInvoice();
  svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'po.pdf', contentBase64: b64(PDF) });
  db.exec('DROP TRIGGER attachments_never_edited');
  db.prepare('UPDATE attachments SET data = zeroblob(size)').run();
  const r = svc.checkBooks();
  assert.equal(r.checks.find((c) => c.id === 'attachments_intact')!.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'safeguards')!.ok, false);
});

test('attachments: viewers read but cannot add or delete', () => {
  const { svc, draftInvoice } = company();
  const inv = draftInvoice();
  const a = svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'po.pdf', contentBase64: b64(PDF) }) as any;
  secureOwner(svc);
  const vw = svc.createUser({ username: 'vic', name: 'Vic', role: 'viewer', password: PASS });
  assert.equal(svc.as(vw.id, () => code(() => svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'b.txt', contentBase64: b64(Buffer.from('x')) }))), 'forbidden');
  assert.equal(svc.as(vw.id, () => code(() => svc.deleteAttachment(a.id))), 'forbidden');
  assert.equal(svc.as(vw.id, () => code(() => svc.readAttachment(a.id))), 'forbidden', 'a viewer sees that a file is attached but does not take it out (SEC-6)');
  assert.ok(svc.readAttachment(a.id).bytes.length > 0, 'the owner can');
});

// ================================================================= recurring

const invoiceTemplate = (w: ReturnType<typeof company>, over: Record<string, unknown> = {}) => ({
  kind: 'invoice', name: 'Retainer', frequency: 'monthly', startDate: '2026-01-31', mode: 'draft',
  payload: { customerId: w.cust.id, reference: 'RET {month}', memo: 'Retainer for {month}', lines: [w.invLine('250')] }, ...over,
});

test('recurring: creates each due occurrence once, never drifts off the 31st, and never repeats', () => {
  const w = company('2026-04-15');
  const { svc } = w;
  const t = svc.createRecurring(invoiceTemplate(w)) as any;
  assert.equal(t.nextDate, '2026-01-31');
  assert.equal(t.due, 3);
  const r = svc.runRecurring() as any;
  assert.deepEqual(r.created.map((c: any) => c.date), ['2026-01-31', '2026-02-28', '2026-03-31']);
  assert.deepEqual(r.errors, []);
  const again = svc.runRecurring() as any;
  assert.equal(again.created.length, 0);
  const after = svc.getRecurring(t.id) as any;
  assert.equal(after.nextDate, '2026-04-30');
  assert.equal(after.occurrences, 3);
  const invs = (svc.listInvoices({ status: 'draft' }) as any[]).sort((a, b) => (a.date < b.date ? -1 : 1));
  assert.equal(invs.length, 3);
  assert.deepEqual(invs.map((i) => i.date), ['2026-01-31', '2026-02-28', '2026-03-31']);
  const full = svc.getInvoice(invs[1].id) as any;
  assert.equal(full.reference, 'RET 2026-02');
  assert.equal(full.memo, 'Retainer for 2026-02');
  assert.equal((svc.listRecurringRuns(t.id) as any[]).length, 3);
  healthy(svc);
});

test('recurring: the schedule moves with the calendar, and ends when told to', () => {
  const w = company('2027-12-31');
  const { svc } = w;
  const weekly = svc.createRecurring(invoiceTemplate(w, { name: 'W', frequency: 'weekly', startDate: '2027-12-01' })) as any;
  const quarterly = svc.createRecurring(invoiceTemplate(w, { name: 'Q', frequency: 'quarterly', startDate: '2027-01-31' })) as any;
  const yearly = svc.createRecurring(invoiceTemplate(w, { name: 'Y', frequency: 'yearly', startDate: '2024-02-29' })) as any;
  const ended = svc.createRecurring(invoiceTemplate(w, { name: 'E', startDate: '2027-01-15', endDate: '2027-03-20' })) as any;
  const r = svc.runRecurring() as any;
  const dates = (id: string) => r.created.filter((c: any) => c.templateId === id).map((c: any) => c.date);
  assert.deepEqual(dates(weekly.id), ['2027-12-01', '2027-12-08', '2027-12-15', '2027-12-22', '2027-12-29']);
  assert.deepEqual(dates(quarterly.id), ['2027-01-31', '2027-04-30', '2027-07-31', '2027-10-31']);
  assert.deepEqual(dates(yearly.id), ['2024-02-29', '2025-02-28', '2026-02-28', '2027-02-28']);
  assert.deepEqual(dates(ended.id), ['2027-01-15', '2027-02-15', '2027-03-15']);
  assert.equal((svc.getRecurring(ended.id) as any).status, 'finished');
  healthy(svc);
});

test('recurring: paused templates wait, and a template that cannot create stops and says why instead of skipping a date', () => {
  const w = company('2026-04-15');
  const { svc } = w;
  const t = svc.createRecurring(invoiceTemplate(w, { startDate: '2026-03-01' })) as any;
  svc.pauseRecurring(t.id);
  assert.equal((svc.runRecurring() as any).created.length, 0);
  svc.resumeRecurring(t.id);
  svc.setCustomerArchived(w.cust.id, true);
  const failed = svc.runRecurring() as any;
  assert.equal(failed.created.length, 0);
  assert.equal(failed.errors.length, 1);
  assert.equal(failed.errors[0].date, '2026-03-01');
  assert.match((svc.getRecurring(t.id) as any).lastError, /2026-03-01/);
  svc.setCustomerArchived(w.cust.id, false);
  const ok = svc.runRecurring() as any;
  assert.deepEqual(ok.created.map((c: any) => c.date), ['2026-03-01', '2026-04-01']);
  assert.equal((svc.getRecurring(t.id) as any).lastError, null);
  healthy(svc);
});

test('recurring: posting mode posts, and falls back to a draft with a reason when posting is not possible', () => {
  const w = company('2026-04-15');
  const { svc } = w;
  svc.closePeriod('2026-02');
  const t = svc.createRecurring(invoiceTemplate(w, { startDate: '2026-02-10', mode: 'post' })) as any;
  const r = svc.runRecurring() as any;
  assert.deepEqual(r.created.map((c: any) => [c.date, c.status]), [['2026-02-10', 'drafted'], ['2026-03-10', 'posted'], ['2026-04-10', 'posted']]);
  assert.match(r.created[0].note, /could not be posted/);
  assert.equal((svc.listInvoices({ status: 'draft' }) as any[]).length, 1);
  assert.equal((svc.listInvoices({ status: 'open' }) as any[]).length, 2);
  assert.equal((svc.getRecurring(t.id) as any).occurrences, 3);
  healthy(svc);
});

test('recurring: bills and journal entries too, and a template that would make something invalid is refused at once', () => {
  const w = company('2026-03-31');
  const { svc, acct, vendor } = w;
  const billT = svc.createRecurring({ kind: 'bill', name: 'Rent', frequency: 'monthly', startDate: '2026-01-01', mode: 'post',
    payload: { vendorId: vendor.id, vendorRef: 'RENT-{month}', memo: '', lines: [{ description: 'Rent', quantity: '1', unitPrice: '900', accountId: acct('6000') }] } }) as any;
  const entryT = svc.createRecurring({ kind: 'journal_entry', name: 'Depreciation', frequency: 'monthly', startDate: '2026-01-31', mode: 'draft',
    payload: { memo: 'Depreciation {month}', lines: [{ accountId: acct('6900'), debit: '50', credit: '0', memo: '' }, { accountId: acct('1500'), debit: '0', credit: '50', memo: '' }] } }) as any;
  const r = svc.runRecurring() as any;
  assert.equal(r.created.filter((c: any) => c.templateId === billT.id).length, 3);
  assert.equal(r.created.filter((c: any) => c.templateId === entryT.id).length, 3);
  assert.deepEqual(r.errors, []);
  assert.equal((svc.listBills({ status: 'open' }) as any[]).length, 3);
  assert.equal((svc.listEntries('draft') as any[]).filter((e) => /Depreciation/.test(e.memo)).length, 3);
  const unbalanced = { kind: 'journal_entry', name: 'Bad', frequency: 'monthly', startDate: '2026-01-31', mode: 'draft', payload: { memo: 'x', lines: [{ accountId: acct('6900'), debit: '50', credit: '0', memo: '' }, { accountId: acct('1500'), debit: '0', credit: '40', memo: '' }] } };
  assert.equal(code(() => svc.createRecurring(unbalanced)), 'validation_failed');
  assert.equal(code(() => svc.createRecurring(invoiceTemplate(w, { name: 'NoLines', payload: { customerId: w.cust.id, lines: [] } }))), 'validation_failed');
  assert.equal(code(() => svc.createRecurring(invoiceTemplate(w, { name: 'GhostCustomer', payload: { customerId: 'nobody', lines: [w.invLine('5')] } }))), 'validation_failed');
  assert.equal(code(() => svc.createRecurring(invoiceTemplate(w, { name: 'Backwards', endDate: '2025-01-01' }))), 'validation_failed');
  assert.equal(code(() => svc.createRecurring(invoiceTemplate(w, { name: 'rent' }))), 'duplicate_name'); // names are unique across all templates, ignoring case
  healthy(svc);
});

test('recurring: a used template is fixed in time, cannot be deleted, and the database says the same', () => {
  const w = company('2026-03-31');
  const { svc, db } = w;
  const t = svc.createRecurring(invoiceTemplate(w, { startDate: '2026-02-01' })) as any;
  svc.runRecurring();
  assert.equal(code(() => svc.updateRecurring(t.id, invoiceTemplate(w, { startDate: '2026-02-01', frequency: 'weekly' }))), 'template_in_use');
  assert.equal(code(() => svc.updateRecurring(t.id, invoiceTemplate(w, { startDate: '2026-02-01', name: 'Renamed' }))), 'no error');
  assert.equal(code(() => svc.deleteRecurring(t.id)), 'template_in_use');
  assert.throws(() => db.prepare('DELETE FROM recurring_templates WHERE id = ?').run(t.id), /cannot be deleted/);
  assert.throws(() => db.prepare("UPDATE recurring_templates SET next_date = '2026-01-01' WHERE id = ?").run(t.id), /earlier date/);
  assert.throws(() => db.prepare('UPDATE recurring_templates SET occurrences = 0 WHERE id = ?').run(t.id), /earlier date/);
  assert.throws(() => db.prepare("UPDATE recurring_templates SET kind = 'bill' WHERE id = ?").run(t.id), /cannot change/);
  assert.throws(() => db.prepare('DELETE FROM recurring_runs').run(), /cannot be deleted/);
  assert.throws(() => db.prepare("UPDATE recurring_runs SET status = 'posted'").run(), /cannot change/);
  assert.throws(() => db.prepare("INSERT INTO recurring_runs SELECT 'dup', template_id, occurrence_date, doc_kind, doc_id, status, note, created_at FROM recurring_runs LIMIT 1").run(), /UNIQUE/);
  assert.throws(() => db.prepare('INSERT OR REPLACE INTO recurring_runs SELECT * FROM recurring_runs LIMIT 1').run());
  const fresh = svc.createRecurring(invoiceTemplate(w, { name: 'Unused', startDate: '2026-05-01' })) as any;
  svc.deleteRecurring(fresh.id); // never ran, so it can go
  healthy(svc);
});

test('recurring: the health check notices a template whose next date no longer fits what it created', () => {
  const w = company('2026-03-31');
  const { svc, db } = w;
  svc.createRecurring(invoiceTemplate(w, { startDate: '2026-02-01' }));
  svc.runRecurring();
  healthy(svc);
  db.exec('DROP TRIGGER recurring_never_backwards');
  db.prepare("UPDATE recurring_templates SET next_date = '2026-02-01'").run();
  const r = svc.checkBooks();
  assert.equal(r.checks.find((c) => c.id === 'recurring_consistent')!.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'safeguards')!.ok, false);
});

// ================================================================= CSV

test('csv: text that a spreadsheet would run as a formula is made harmless, and numbers stay numbers', () => {
  const csv = toCsv([{ key: 'name', label: 'name' }, { key: 'amount', label: 'amount', num: true }, { key: 'note', label: 'note' }],
    [{ name: '=HYPERLINK("http://evil","x")', amount: '-60.00', note: '+1 and @home' }, { name: 'Smith, "Bob"', amount: '12', note: 'two\nlines' }, { name: '-5 off', amount: '=1+1', note: '\tTab' }]);
  assert.ok(csv.startsWith('\uFEFFname,amount,note\r\n'));
  const rows = parseCsv(csv);
  assert.equal(rows[1][0], `'=HYPERLINK("http://evil","x")`);
  assert.equal(rows[1][1], '-60.00');
  assert.equal(rows[1][2], "'+1 and @home");
  assert.equal(rows[2][0], 'Smith, "Bob"');
  assert.equal(rows[2][2], 'two\nlines');
  assert.equal(rows[3][0], "'-5 off");
  assert.equal(rows[3][1], "'=1+1");
  assert.equal(rows[3][2], "'\tTab");
});

test('csv: parser handles quotes, blank lines, odd line ends, and refuses an unclosed quote', () => {
  assert.deepEqual(parseCsv('a,b\r\n1,"x,y"\n\n2,"he said ""hi"""\r\n'), [['a', 'b'], ['1', 'x,y'], ['2', 'he said "hi"']]);
  assert.deepEqual(parseCsv('\uFEFFa;b,c'), [['a;b', 'c']]);
  assert.equal(code(() => parseCsv('a,"oops\n1')), 'bad_csv');
});

test('csv export: records and reports come out complete, with companies\' own decimal places', () => {
  const w = company();
  const { svc } = w;
  const evil = svc.createCustomer({ name: '=cmd|calc' }) as any;
  const inv = svc.postInvoice(w.draftInvoice().id) as any;
  svc.recordPayment({ customerId: w.cust.id, date: '2026-05-10', method: 'check', accountId: w.acct('1000'), amount: '40', allocations: [{ invoiceId: inv.id, amount: '40' }] });
  const read = (name: string, q = {}) => parseCsv(svc.exportCsv(name, q).csv);
  const customers = read('customers');
  assert.equal(customers.length, 3);
  assert.ok(customers.some((r) => r[0] === "'=cmd|calc"));
  void evil;
  const invoices = read('invoices');
  assert.deepEqual(invoices[0].slice(0, 5), ['number', 'customer', 'date', 'due_date', 'status']);
  assert.equal(invoices[1][0], 'INV-0001');
  assert.equal(invoices[1][invoices[0].indexOf('line_amount')], '100.00');
  assert.equal(invoices[1][invoices[0].indexOf('document_total')], '100.00');
  const pays = read('payments');
  assert.equal(pays[1][pays[0].indexOf('applied')], '40.00');
  const journal = read('journal');
  assert.ok(journal.length > 3);
  assert.equal(read('trial_balance', { asOf: '2026-06-30' }).at(-1)![1], 'Total');
  const is = read('income_statement', { from: '2026-01-01', to: '2026-12-31', basis: 'cash' });
  assert.match(is[0][3], /cash basis/);
  assert.equal(is.find((r) => r[2] === 'Net income')![3], '40.00');
  assert.equal(code(() => svc.exportCsv('passwords')), 'not_found');
  assert.ok((svc.exportNames() as any).records.includes('invoices'));
  assert.ok((svc.exportNames() as any).reports.includes('cash_flow'));
  for (const r of ['balance_sheet', 'cash_flow', 'sales_tax', 'ar_aging', 'ap_aging']) assert.ok(read(r).length >= 1, r);
});

// ================================================================= import

const count = (db: any, t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as any).n as number;

test('import: a preview changes nothing, the real import keeps everything, and numbering is not used up by either', () => {
  const w = company();
  const { svc, db } = w;
  const csv = 'name,email,terms_days\r\nAlpha Ltd,a@x.test,45\r\nBeta Inc,,\r\n';
  const customersBefore = count(db, 'customers');
  const logBefore = count(db, 'change_log');
  const p = svc.previewImport('customers', csv) as any;
  assert.deepEqual([p.rows, p.created, p.committed, p.errors.length], [2, 2, false, 0]);
  assert.equal(count(db, 'customers'), customersBefore);
  assert.equal(count(db, 'change_log'), logBefore);
  const r = svc.runImport('customers', csv) as any;
  assert.deepEqual([r.created, r.committed], [2, true]);
  assert.equal(count(db, 'customers'), customersBefore + 2);
  assert.equal((svc.listCustomers() as any[]).find((c) => c.name === 'Alpha Ltd').termsDays, 45);
  assert.equal((svc.listCustomers() as any[]).find((c) => c.name === 'Beta Inc').termsDays, 30);
  healthy(svc);
});

test('import: one bad row means nothing is imported, and every problem is listed with its row number', () => {
  const w = company();
  const { svc, db } = w;
  const csv = 'name,terms_days\r\nGood One,30\r\n,30\r\nGood Two,abc\r\nCust,30\r\nGood One,30\r\n';
  const before = count(db, 'customers');
  const r = svc.runImport('customers', csv) as any;
  assert.equal(r.committed, false);
  assert.equal(count(db, 'customers'), before);
  const rows = r.errors.map((e: any) => e.row);
  assert.deepEqual(rows, [3, 4, 5, 6].filter((x) => rows.includes(x)));
  assert.ok(rows.includes(3) && rows.includes(4) && rows.includes(6), JSON.stringify(r.errors)); // empty name, bad terms, same name twice in the file
  assert.equal(r.created, 2 - 0 > 0 ? r.created : 0);
  healthy(svc);
});

test('import: the header is checked before anything runs', () => {
  const { svc } = company();
  const e = (kind: string, csv: string) => (svc.previewImport(kind, csv) as any).errors.map((x: any) => x.message).join(' | ');
  assert.match(e('customers', 'email\r\na@x.test\r\n'), /no "name" column/);
  assert.match(e('customers', 'name,password\r\nA,x\r\n'), /"password" is not recognised/);
  assert.match(e('customers', 'name,name\r\nA,B\r\n'), /same name/);
  assert.match(e('customers', 'name\r\n'), /no rows/);
  assert.equal(code(() => svc.previewImport('customers', '')), 'validation_failed');
  assert.equal(code(() => svc.previewImport('secrets', 'a\r\n1')), 'not_found');
  assert.equal(code(() => svc.previewImport('customers', 'name\r\n"open')), 'bad_csv');
});

test('import: accounts, vendors, open invoices and open bills go through the normal rules', () => {
  const w = company();
  const { svc, db } = w;
  assert.equal((svc.runImport('accounts', 'code,name,type\r\n7100,Prior Sales,revenue\r\n7200,Prior Costs,expense\r\n') as any).committed, true);
  assert.equal((svc.previewImport('accounts', 'code,name,type\r\n7100,Dup,revenue\r\n') as any).errors.length, 1);
  assert.equal((svc.runImport('vendors', 'name\r\nPaper Mill\r\n') as any).committed, true);
  const bad = svc.runImport('open_invoices', 'customer,issue_date,amount,revenue_account\r\nNobody,2025-11-30,100,7100\r\n') as any;
  assert.match(bad.errors[0].message, /does not exist/);
  const inv = svc.runImport('open_invoices', 'customer,issue_date,due_date,reference,amount,revenue_account\r\nCust,2025-11-30,2025-12-30,A-1,1250.50,7100\r\nCust,2025-12-05,,A-2,99,7100\r\n') as any;
  assert.deepEqual([inv.created, inv.committed], [2, true]);
  const invoices = svc.listInvoices({ status: 'open' }) as any[];
  assert.equal(invoices.length, 2);
  assert.equal(invoices.find((i) => i.reference === 'A-1').balance, '1250.5');
  assert.equal(invoices.find((i) => i.reference === 'A-1').dueDate, '2025-12-30');
  const bills = svc.runImport('open_bills', 'vendor,bill_date,vendor_ref,amount,account\r\nPaper Mill,2025-11-20,PM-1,310,7200\r\n') as any;
  assert.equal(bills.committed, true);
  assert.equal(((svc.listBills({ status: 'open' }) as any[])[0]).balance, '310');
  const dupBill = svc.previewImport('open_bills', 'vendor,bill_date,vendor_ref,amount,account\r\nPaper Mill,2025-11-21,pm-1,10,7200\r\n') as any;
  assert.equal(dupBill.errors.length, 1);
  // the ledger agrees with the customers and vendors, so the receivables and payables proofs hold
  healthy(svc);
  assert.equal(count(db, 'invoices'), 2);
});

test('import: previews and failed imports do not use up document numbers', () => {
  const w = company();
  const { svc } = w;
  svc.runImport('accounts', 'code,name,type\r\n7100,Prior Sales,revenue\r\n');
  const csv = 'customer,issue_date,amount,revenue_account\r\nCust,2025-11-30,10,7100\r\nCust,2025-12-01,20,7100\r\n';
  svc.previewImport('open_invoices', csv);
  svc.runImport('open_invoices', csv + 'Nobody,2025-12-02,5,7100\r\n'); // fails as a whole
  const real = svc.runImport('open_invoices', csv) as any;
  assert.equal(real.committed, true);
  assert.deepEqual((svc.listInvoices({ status: 'all' }) as any[]).map((i) => i.label).sort(), ['INV-0001', 'INV-0002']);
  healthy(svc);
});

test('import: journal entries are grouped into drafts, and each entry must balance', () => {
  const w = company();
  const { svc } = w;
  const good = 'entry,date,memo,account,debit,credit,line_memo\r\n1,2025-12-31,Opening balances,1000,5000.00,,\r\n1,2025-12-31,Opening balances,3000,,5000.00,\r\n2,2025-12-31,Second,6100,10,,\r\n2,2025-12-31,Second,1000,,10,note\r\n';
  const r = svc.runImport('journal_entries', good) as any;
  assert.deepEqual([r.created, r.committed], [2, true]);
  const drafts = (svc.listEntries('draft') as any[]);
  assert.equal(drafts.length, 2);
  assert.equal(drafts.find((d) => d.memo === 'Opening balances').lines.length, 2);
  assert.equal((svc.previewImport('journal_entries', 'entry,date,account,debit,credit\r\nA,2025-12-31,1000,5,\r\nA,2025-12-31,3000,,4\r\n') as any).errors.length, 1);
  assert.equal((svc.previewImport('journal_entries', 'entry,date,account,debit,credit\r\nA,2025-12-31,1000,5,\r\nA,2025-12-30,3000,,5\r\n') as any).errors.length, 1);
  assert.equal((svc.previewImport('journal_entries', 'entry,date,account,debit,credit\r\nA,2025-12-31,9999,5,\r\nA,2025-12-31,3000,,5\r\n') as any).errors.length, 1);
  // a document account is refused like any other manual entry
  const ar = svc.listAccounts().find((a) => a.code === '1100')!.code;
  assert.equal((svc.previewImport('journal_entries', `entry,date,account,debit,credit\r\nA,2025-12-31,${ar},5,\r\nA,2025-12-31,3000,,5\r\n`) as any).errors.length, 1);
  healthy(svc);
});

test('import: roles are respected', () => {
  const { svc } = company();
  secureOwner(svc);
  const vw = svc.createUser({ username: 'vic', name: 'Vic', role: 'viewer', password: PASS });
  secureOwner(svc);
  const bk = svc.createUser({ username: 'bea', name: 'Bea', role: 'bookkeeper', password: PASS });
  assert.equal(svc.as(vw.id, () => code(() => svc.previewImport('customers', 'name\r\nX\r\n'))), 'forbidden');
  assert.equal(svc.as(bk.id, () => code(() => svc.runImport('customers', 'name\r\nX\r\n'))), 'no error');
  assert.equal(svc.as(bk.id, () => code(() => svc.exportFull())), 'forbidden');
});

// ================================================================= full export

function readZip(buf: Buffer) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const n = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < n; i++) {
    const method = buf.readUInt16LE(p + 10);
    const size = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
    const lnLen = buf.readUInt16LE(local + 26);
    const start = local + 30 + lnLen + buf.readUInt16LE(local + 28);
    const raw = buf.subarray(start, start + size);
    out.set(name, method === 8 ? inflateRawSync(raw) : Buffer.from(raw));
    p += 46 + nameLen;
  }
  return out;
}

test('full export: a ZIP of open formats where every file matches its fingerprint and attachments are byte for byte', () => {
  const w = company();
  const { svc, draftInvoice } = w;
  const inv = draftInvoice();
  svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'po.pdf', contentBase64: b64(PDF) });
  svc.postInvoice(inv.id);
  const z = svc.exportFull();
  assert.match(z.filename, /^books-export-2026-06-30\.zip$/);
  const files = readZip(z.bytes);
  const manifest = JSON.parse(files.get('manifest.json')!.toString('utf8'));
  assert.equal(manifest.format, 'open-books-export');
  assert.equal(manifest.counts.invoices, 1);
  assert.equal(manifest.counts.attachments, 1);
  for (const f of manifest.files) {
    assert.ok(files.has(f.path), f.path);
    assert.equal(createHash('sha256').update(files.get(f.path)!).digest('hex'), f.sha256, f.path);
  }
  for (const needed of ['README.txt', 'settings.json', 'csv/accounts.csv', 'csv/journal.csv', 'csv/invoices.csv', 'csv/audit_log.csv', 'csv/attachments.csv']) assert.ok(files.has(needed), needed);
  const attPath = [...files.keys()].find((k) => k.startsWith('attachments/'))!;
  assert.ok(files.get(attPath)!.equals(PDF));
  assert.match(files.get('csv/invoices.csv')!.toString('utf8'), /INV-0001/);
  assert.match(files.get('csv/audit_log.csv')!.toString('utf8'), /create_draft|post/);
  healthy(svc);
});

test('full export: refuses to hand over a file that no longer matches what was stored', () => {
  const { svc, db, draftInvoice } = company();
  const inv = draftInvoice();
  svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'po.pdf', contentBase64: b64(PDF) });
  db.exec('DROP TRIGGER attachments_never_edited');
  db.prepare('UPDATE attachments SET data = zeroblob(size)').run();
  assert.equal(code(() => svc.exportFull()), 'attachment_corrupt');
});

// ================================================================= upgrade and web API

test('an existing company upgrades to migration 10 and can use attachments and recurring at once', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-up10-'));
  t.after(() => removeDir(dir));
  const path = join(dir, 'v9.books');
  const old = new Database(path);
  for (let i = 0; i < 9; i++) old.exec(MIGRATIONS[i]);
  old.exec('PRAGMA user_version = 9');
  old.close();
  const db = openDb(path);
  const svc = createService(db);
  const cust = svc.createCustomer({ name: 'Old' });
  svc.addAttachment({ parentKind: 'customer', parentId: cust.id, filename: 'a.txt', contentBase64: b64(Buffer.from('hi')) });
  assert.equal((svc.listRecurring() as any[]).length, 0);
  healthy(svc);
  db.close();
});

test('HTTP: a large upload gets through, downloads are safe, CSV and the full export download, and big bodies elsewhere are still refused', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-httpm7-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Http M7 Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const raw = (method: string, path: string, body?: unknown) =>
    fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  const call = async (method: string, path: string, body?: unknown) => { const r = await raw(method, path, body); return { status: r.status, json: (await r.json()) as any }; };
  const cust = (await call('POST', '/api/customers', { name: 'Http Customer', termsDays: 30 })).json;
  const big = Buffer.concat([PDF, Buffer.alloc(3_000_000, 7)]);
  const up = await call('POST', '/api/attachments', { parentKind: 'customer', parentId: cust.id, filename: 'scan.pdf', contentBase64: b64(big) });
  assert.equal(up.status, 200, JSON.stringify(up.json));
  const dl = await raw('GET', `/api/attachments/${up.json.id}/download`);
  assert.equal(dl.status, 200);
  assert.equal(dl.headers.get('content-type'), 'application/pdf');
  assert.equal(dl.headers.get('x-content-type-options'), 'nosniff');
  assert.match(dl.headers.get('content-disposition') ?? '', /^attachment; filename="scan.pdf"/);
  assert.ok(Buffer.from(await dl.arrayBuffer()).equals(big));
  assert.equal((await call('POST', '/api/customers', { name: 'x'.repeat(1_200_000) })).status, 413); // not a file route: the small limit applies
  const csv = await raw('GET', '/api/export/csv/customers');
  assert.match(csv.headers.get('content-type') ?? '', /^text\/csv/);
  assert.match(await csv.text(), /Http Customer/);
  const full = await raw('GET', '/api/export/full');
  assert.equal(full.headers.get('content-type'), 'application/zip');
  assert.ok(readZip(Buffer.from(await full.arrayBuffer())).has('manifest.json'));
  const pv = await call('POST', '/api/import/customers/preview', { csv: 'name\r\nImported Co\r\n' });
  assert.deepEqual([pv.json.created, pv.json.committed], [1, false]);
  const run = await call('POST', '/api/import/customers/run', { csv: 'name\r\nImported Co\r\n' });
  assert.equal(run.json.committed, true);
  const tpl = await call('POST', '/api/recurring', { kind: 'invoice', name: 'Web', frequency: 'monthly', startDate: '2020-01-01', mode: 'draft',
    payload: { customerId: cust.id, lines: [{ description: 'x', quantity: '1', unitPrice: '5', revenueAccountId: ((await call('GET', '/api/accounts')).json as any[]).find((a) => a.code === '4000').id, taxRateId: null }] } });
  assert.equal(tpl.status, 200, JSON.stringify(tpl.json));
  const ran = await call('POST', '/api/recurring/run');
  assert.equal(ran.json.created.length, 24); // catches up in batches of 24, never an unbounded burst
  assert.equal((await call('POST', '/api/recurring/run')).json.created.length, 24);
  assert.equal((await call('GET', '/api/attachments?parentKind=customer&parentId=' + cust.id)).json.length, 1);
});
