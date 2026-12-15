// The tax category of an account and the tax-year report (PLAN.md MI-66).
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { parseCsv } from '../src/dataio.ts';
import { TAX_CATEGORIES, defaultTaxCategory, taxCategoriesFor, taxCategoryProblem } from '../../shared/src/index.ts';

const setup = (today = '2026-03-01') => {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  return { db, svc, acct };
};
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const issuePath = (fn: () => unknown) => { try { fn(); return null; } catch (e: any) { return e.issues?.[0]?.path ?? e.message; } };
const post = (svc: Service, acct: (c: string) => string, date: string, dr: string, cr: string, amt: string, memo = 't') =>
  svc.postEntry(svc.createDraft({ date, memo, lines: [{ accountId: acct(dr), debit: amt, credit: '0' }, { accountId: acct(cr), debit: '0', credit: amt }] }).id);
const byCode = (svc: Service, c: string) => svc.listAccounts().find((a) => a.code === c) as any;

test('the category list is taxapp\'s Schedule C line keys plus personal ones, each fitting only the right account types', () => {
  const keys = TAX_CATEGORIES.map((c) => c.key);
  for (const k of ['income', 'cogs', '8', '9', '10', '11', '13', '14', '15', '16b', '17', '18', '19', '20a', '20b', '21', '22', '23', '24a', '24b', '25', '26', '27a', 'exclude'])
    assert.ok(keys.includes(k), `taxapp's key ${k} is in the list`);
  assert.equal(new Set(keys).size, keys.length, 'no key twice');
  assert.equal(taxCategoryProblem('revenue', 'income'), null);
  assert.match(taxCategoryProblem('revenue', '8')!, /cannot be/);
  assert.match(taxCategoryProblem('expense', 'income')!, /cannot be/);
  assert.match(taxCategoryProblem('asset', 'exclude')!, /no place on a tax return/);
  assert.match(taxCategoryProblem('expense', 'nonsense')!, /not a tax category/);
  assert.equal(taxCategoriesFor('equity').length, 0);
  assert.ok(taxCategoriesFor('expense').every((c) => c.types.includes('expense')));
});

test('a new account gets a category only when its name says it plainly; mixed or unclear names stay unset', () => {
  const { svc } = setup();
  const want: Record<string, string | null> = {
    '4000': 'income', '4100': 'income', '4900': 'other_income', '5000': 'cogs', '6000': '20b', '6200': '25', '6300': '26', '6400': '15',
    '6500': '17', '6600': '8', '6900': '13', '6950': '16b',
    '6800': null /* Travel and Meals: two lines claim it */, '6100': null /* Office Supplies: two lines */, '6700': null, '6990': null, '6910': null,
    '1000': null, '2000': null, '3000': null,
  };
  for (const [c, k] of Object.entries(want)) assert.equal(byCode(svc, c).taxCategory, k, `${c} ${byCode(svc, c).name}`);
  assert.equal(defaultTaxCategory('revenue', 'Interest Income'), 'interest');
});

test('setting a category: the right kind is saved and audited; the wrong kind is refused naming the field; empty clears it', () => {
  const { svc } = setup();
  const sales = byCode(svc, '4000').id, rent = byCode(svc, '6000').id, cash = byCode(svc, '1000').id;
  assert.equal((svc.setTaxCategory(rent, { taxCategory: '20a' }) as any).taxCategory, '20a');
  assert.equal(issuePath(() => svc.setTaxCategory(rent, { taxCategory: 'income' })), 'taxCategory');
  assert.equal(issuePath(() => svc.setTaxCategory(sales, { taxCategory: '8' })), 'taxCategory');
  assert.equal(issuePath(() => svc.setTaxCategory(cash, { taxCategory: 'exclude' })), 'taxCategory');
  assert.equal(issuePath(() => svc.setTaxCategory(rent, { taxCategory: 'whatever' })), 'taxCategory');
  assert.equal(byCode(svc, '6000').taxCategory, '20a', 'the refused attempts changed nothing');
  assert.equal((svc.setTaxCategory(rent, { taxCategory: '' }) as any).taxCategory, null);
  assert.equal(code(() => svc.setTaxCategory('no-such-account', { taxCategory: '8' })), 'not_found');
});

test('creating an account can say its category up front, under the same rule', () => {
  const { svc } = setup();
  assert.equal((svc.createAccount({ code: '6050', name: 'Gym', type: 'expense', taxCategory: 'sa_medical' }) as any).taxCategory, 'sa_medical');
  assert.equal(issuePath(() => svc.createAccount({ code: '6051', name: 'X', type: 'expense', taxCategory: 'income' })), 'taxCategory');
  assert.equal((svc.createAccount({ code: '6052', name: 'Rent of a hall', type: 'expense' }) as any).taxCategory, '20b', 'name default still applies when it is left out');
  assert.equal((svc.createAccount({ code: '6053', name: 'Rent of a hall 2', type: 'expense', taxCategory: '' }) as any).taxCategory, null, 'an empty one means none');
});

test('the database itself refuses a category that does not fit, even around the engine', () => {
  const { db, svc } = setup();
  const id = byCode(svc, '1000').id;
  assert.throws(() => db.prepare("UPDATE accounts SET tax_category = '8' WHERE id = ?").run(id), /does not fit/);
  const rev = byCode(svc, '4000').id;
  assert.throws(() => db.prepare("UPDATE accounts SET tax_category = '8' WHERE id = ?").run(rev), /does not fit/);
  assert.throws(() => db.prepare("INSERT INTO accounts(id, code, name, type, normal_balance, created_at, tax_category) VALUES ('x','9999','x','expense','debit','now','income')").run(), /does not fit/);
  assert.doesNotThrow(() => db.prepare("UPDATE accounts SET tax_category = 'income' WHERE id = ?").run(rev));
});

function books() {
  const { svc, acct, db } = setup('2026-03-01');
  svc.setTaxCategory(byCode(svc, '6800').id, { taxCategory: '24a' });
  svc.setTaxCategory(byCode(svc, '6100').id, { taxCategory: '22' });
  post(svc, acct, '2025-01-02', '1000', '3000', '5000');
  post(svc, acct, '2025-03-10', '1000', '4000', '1000', 'client A');
  post(svc, acct, '2025-07-01', '1000', '4100', '400', 'client B');
  post(svc, acct, '2025-06-01', '6000', '1000', '300');
  post(svc, acct, '2025-09-15', '6100', '1000', '100');
  post(svc, acct, '2025-10-01', '6700', '1000', '25'); // bank fees: no category
  post(svc, acct, '2025-11-01', '6800', '1000', '60');
  post(svc, acct, '2024-12-31', '1000', '4000', '999'); // the year before: never in 2025
  post(svc, acct, '2026-01-02', '1000', '4000', '888'); // the year after
  return { svc, acct, db };
}

test('the report groups posted figures by tax category and keeps other years and uncategorised accounts out of every line', () => {
  const { svc } = books();
  const r = svc.taxYearReport({ year: 2025 });
  assert.equal(r.from, '2025-01-01'); assert.equal(r.to, '2025-12-31');
  const cat = (g: string, k: string) => r.groups.find((x) => x.group === g)!.categories.find((c) => c.key === k)!;
  assert.equal(cat('business_income', 'income').total, '1400');
  assert.deepEqual(cat('business_income', 'income').accounts.map((a) => [a.code, a.amount]), [['4000', '1000'], ['4100', '400']]);
  assert.equal(cat('business_expense', '20b').total, '300');
  assert.equal(cat('business_expense', '22').total, '100');
  assert.equal(cat('business_expense', '24a').total, '60');
  assert.deepEqual(r.uncategorised.map((u) => [u.code, u.amount]), [['6700', '25']], 'listed, with its amount, but not in any line');
  assert.equal(r.totals.businessIncome, '1400');
  assert.equal(r.totals.businessExpenses, '460');
  assert.equal(r.totals.businessNet, '940');
  assert.ok(r.warnings.some((w) => /1 account has no tax category/.test(w)));
  assert.equal(r.warnings.some((w) => /draft/.test(w)), false);
});

test('draft entries are not counted but are mentioned; the year-end closing entry does not cancel the figures', () => {
  const { svc, acct } = books();
  svc.createDraft({ date: '2025-12-01', memo: 'later', lines: [{ accountId: acct('6000'), debit: '50', credit: '0' }, { accountId: acct('1000'), debit: '0', credit: '50' }] });
  let r = svc.taxYearReport({ year: 2025 });
  assert.equal(r.totals.businessExpenses, '460');
  assert.ok(r.warnings.some((w) => /1 draft entry is dated in this year/.test(w)));
  svc.deleteDraft(svc.listEntries('draft')[0].id);
  for (const y of [2024, 2025]) { for (let m = 1; m <= 11; m++) svc.closePeriod(`${y}-${String(m).padStart(2, '0')}`); svc.closeFiscalYear(y); }
  r = svc.taxYearReport({ year: 2025 });
  assert.equal(r.totals.businessIncome, '1400', 'closing the year leaves the report as it was');
  assert.equal(r.totals.businessNet, '940');
});

test('a company whose year starts in April reports that year and says it is not a calendar year', () => {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-01', init: { name: 'April Co', currency: 'USD', fiscalYearStartMonth: 4, template: 'standard' } as any });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  post(svc, acct, '2025-04-01', '1000', '4000', '70');
  post(svc, acct, '2025-03-31', '1000', '4000', '5');
  const r = svc.taxYearReport({ year: 2025 });
  assert.equal(r.from, '2025-04-01'); assert.equal(r.to, '2026-03-31');
  assert.equal(r.groups.find((g) => g.group === 'business_income')!.total, '70', 'the 31 March sale belongs to the year before');
  assert.ok(r.warnings.some((w) => /starts in month 4/.test(w)));
});

test('a bad year is refused naming the field', () => {
  const { svc } = setup();
  for (const y of [undefined, 'abc', 1800, 2025.5]) assert.equal(issuePath(() => svc.taxYearReport({ year: y })), 'year');
});

test('drill-down: the entries behind a figure, each with its documents (on the entry and on the bill or invoice it came from)', () => {
  const { svc, acct } = books();
  const PDF = Buffer.from('%PDF-1.4\n% receipt\n%%EOF\n');
  const entry = svc.listEntries('posted').find((e) => e.memo === 'client A')!;
  svc.addAttachment({ parentKind: 'journal_entry', parentId: entry.id, filename: 'contract.pdf', contentBase64: PDF.toString('base64') });
  const d = svc.taxEntries({ year: 2025, accountId: acct('4000') });
  assert.deepEqual(d.entries.map((e) => [e.date, e.amount]), [['2025-03-10', '1000']], 'only that account, only that year');
  assert.deepEqual(d.entries[0].documents.map((x) => [x.kind, x.filename, x.from]), [['attachment', 'contract.pdf', 'the entry']]);
  const doc = svc.taxDocument({ kind: 'attachment', id: d.entries[0].documents[0].id });
  assert.deepEqual(doc.bytes, PDF);
  assert.equal(code(() => svc.taxDocument({ kind: 'attachment', id: 'nope' })), 'not_found');
  assert.equal(issuePath(() => svc.taxDocument({ kind: 'weird', id: 'x' })), 'kind');
  assert.equal(code(() => svc.taxEntries({ year: 2025, accountId: acct('1000') })), 'not_found', 'only income and expense accounts have a tax drill-down');
});

test('the export is a Profit and Loss in the layout taxapp reads, carries the tax line, and its Net Income ties to its lines', () => {
  const { svc } = books();
  const f = svc.taxReportExport({ year: 2025 });
  assert.match(f.filename, /^profit-and-loss-.*-2025\.csv$/);
  const rows = parseCsv(f.bytes.toString('utf8'));
  assert.deepEqual(rows[1], ['Profit and Loss']);
  assert.deepEqual(rows[2], ['January - December 2025']);
  assert.deepEqual(rows[3], ['', 'Total', 'Tax line']);
  const row = (n: string) => rows.find((r) => r[0] === n)!;
  assert.deepEqual(row('Sales Revenue').slice(1), ['1000', 'income']);
  assert.deepEqual(row('Rent Expense').slice(1), ['300', '20b']);
  assert.deepEqual(row('Bank Fees').slice(1), ['25', ''], 'uncategorised stays in so the totals tie, with an empty tax line');
  assert.equal(row('Total Income')[1], '1400');
  assert.equal(row('Total Expenses')[1], '485');
  assert.equal(row('Net Income')[1], '915');
  assert.match(rows[rows.length - 1][0], /^Accrual Basis/);
});

test('an account name that a spreadsheet would run as a formula is made harmless in the export', () => {
  const { svc, acct } = setup();
  svc.createAccount({ code: '4500', name: '=HYPERLINK("http://x")', type: 'revenue', taxCategory: 'income' });
  post(svc, acct, '2025-02-02', '1000', '4500', '10');
  const text = svc.taxReportExport({ year: 2025 }).bytes.toString('utf8');
  assert.ok(!/(^|\r\n)=HYPERLINK/.test(text) && text.includes(`'=HYPERLINK`));
});

// ---------------------------------------------------------------- across open companies, over HTTP
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

test('over HTTP the report reads every open company, but only as someone signed in to THAT company', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-tax-'));
  const ws = createWorkspace({ dataDir: dir });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const r = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const ct = r.headers.get('content-type') ?? '';
    return { status: r.status, json: ct.includes('json') ? ((await r.json()) as any) : null, text: ct.includes('json') ? '' : await r.text() };
  };
  // Each company: a password for its owner, automatic sign-in off, some 2025 figures.
  const setUp = async (name: string, income: string) => {
    const file = ws.create({ name }).file as string;
    const svc = ws.service!;
    const sales = svc.listAccounts().find((a) => a.code === '4000')!.id, cash = svc.listAccounts().find((a) => a.code === '1000')!.id;
    svc.as('user-owner', () => svc.postEntry(svc.createDraft({ date: '2025-05-05', memo: 'sale', lines: [{ accountId: cash, debit: income, credit: '0' }, { accountId: sales, debit: '0', credit: income }] }).id));
    const oid = (await call('GET', '/api/users')).json[0].id as string;
    await call('POST', `/api/users/${oid}/password`, { newPassword: 'purple tractor window 99' });
    await call('PUT', '/api/session/auto-sign-in', { userId: null });
    const token = (await call('POST', '/api/session/login', { username: 'owner', password: 'purple tractor window 99' })).json.token as string;
    return { file, token };
  };
  const biz = await setUp('Business Co', '1000');
  const per = await setUp('Personal Co', '250'); // the active company now
  const report = (token: string, signIns: Record<string, string>) => call('POST', '/api/tax/report', { year: 2025, signIns }, token);

  const without = (await report(per.token, {})).json.companies as any[];
  assert.deepEqual(without.map((c) => [c.name, c.status]), [['Personal Co', 'ok'], ['Business Co', 'sign_in_needed']]);
  assert.equal(without[1].report, undefined, 'nothing of a company you are not signed in to is returned');
  assert.equal(without[0].report.totals.businessIncome, '250');

  const wrong = (await report(per.token, { [biz.file]: 'not-a-real-token' })).json.companies as any[];
  assert.equal(wrong[1].status, 'sign_in_needed');
  const swapped = (await report(per.token, { [biz.file]: per.token })).json.companies as any[];
  assert.equal(swapped[1].status, 'sign_in_needed', 'a sign-in of one company does not open another');

  const both = (await report(per.token, { [biz.file]: biz.token })).json.companies as any[];
  assert.deepEqual(both.map((c) => [c.name, c.status, c.report.totals.businessIncome]), [['Personal Co', 'ok', '250'], ['Business Co', 'ok', '1000']]);

  assert.equal((await call('POST', '/api/tax/report', { year: 2025, signIns: {} })).status, 401, 'no sign-in at all, no report');
  const entries = await call('POST', '/api/tax/entries', { file: biz.file, signIns: { [biz.file]: biz.token }, year: 2025, accountId: both[1].report.groups[0].categories[0].accounts[0].accountId }, per.token);
  assert.equal(entries.json.entries[0].amount, '1000');
  assert.equal((await call('POST', '/api/tax/entries', { file: biz.file, signIns: {}, year: 2025, accountId: 'x' }, per.token)).status, 401);
  assert.equal((await call('POST', '/api/tax/entries', { file: 'nothing.books', signIns: {}, year: 2025, accountId: 'x' }, per.token)).status, 404);
  const csv = await call('POST', '/api/tax/export', { file: biz.file, signIns: { [biz.file]: biz.token }, year: 2025 }, per.token);
  assert.equal(csv.status, 200);
  assert.match(csv.text, /Business Co[\s\S]*Profit and Loss/);
  assert.equal((await call('POST', '/api/tax/export', { file: biz.file, signIns: {}, year: 2025 }, per.token)).status, 401);
});

test('SEC-6: documents, attachments and the tax export are for those who may export data; a mail document only once it is released', () => {
  const { svc, db, acct } = books();
  const PDF = Buffer.from('%PDF-1.4\n% receipt\n%%EOF\n');
  const entry = svc.listEntries('posted').find((e) => e.memo === 'client A')!;
  const att = svc.addAttachment({ parentKind: 'journal_entry', parentId: entry.id, filename: 'contract.pdf', contentBase64: PDF.toString('base64') }) as any;
  const ownerPw = 'the first passphrase of all';
  svc.setPassword('user-owner', { newPassword: ownerPw }); svc.setAutoSignIn(null);
  const vw = svc.createUser({ username: 'vic', role: 'viewer', password: 'a long enough passphrase' });
  const bk = svc.createUser({ username: 'bea', role: 'bookkeeper', password: 'a long enough passphrase' });
  const asViewer = (fn: () => unknown) => svc.as(vw.id, () => code(fn));
  assert.equal(asViewer(() => svc.taxDocument({ kind: 'attachment', id: att.id })), 'forbidden');
  assert.equal(asViewer(() => svc.taxDocument({ kind: 'mail', id: 'x' })), 'forbidden');
  assert.equal(asViewer(() => svc.readAttachment(att.id)), 'forbidden');
  assert.equal(asViewer(() => svc.taxReportExport({ year: 2025 })), 'forbidden');
  assert.equal(svc.as(bk.id, () => code(() => svc.taxDocument({ kind: 'attachment', id: att.id }))), 'no error', 'a bookkeeper may');
  // a stored mail document that no released capture points at (held, rejected or loose) is not handed over, even to the owner, from here
  const bytes = Buffer.from('%PDF-1.4\n% mail\n%%EOF\n');
  const docId = 'mail-doc-1';
  db.prepare('INSERT INTO mail_documents(id, filename, content_type, size, sha256, data, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(docId, 'invoice.pdf', 'application/pdf', bytes.length, createHash('sha256').update(bytes).digest('hex'), bytes, '2026-03-01T00:00:00.000Z');
  assert.equal(svc.as(bk.id, () => code(() => svc.taxDocument({ kind: 'mail', id: docId }))), 'not_found');
  assert.equal(code(() => svc.taxDocument({ kind: 'mail', id: docId })), 'not_found');
  void acct;
});
