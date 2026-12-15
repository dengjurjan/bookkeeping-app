// Tax return files (PLAN.md MI-68): a company-format file that holds one return instead of books.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { removeDir } from './remove-dir.ts';
import { secureOwner } from './support.ts';
import { createServer, fetch } from './secure.ts';
import { it as pdfIt, pdfOf, w2Page } from './tax-docs-fixtures.ts';

const returnSvc = (extra: Record<string, unknown> = {}) =>
  createService(openDb(':memory:'), { today: () => '2026-03-01', init: { name: 'Doe household 2025', kind: 'return', taxYear: 2025, filerName: 'Pat Doe', ...extra } as any });
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };

test('a return file has a return and its taxpayer and no books at all', () => {
  const s = returnSvc();
  const r = s.taxReturn() as any;
  assert.deepEqual([r.isReturn, r.taxYear, r.filingStatus, r.filers.map((f: any) => [f.role, f.name]), r.links, r.facts], [true, 2025, null, [['taxpayer', 'Pat Doe']], [], 0]);
  assert.equal(s.getSettings().kind, 'return');
  assert.equal(s.listAccounts().length, 0, 'no chart of accounts, and none of the special accounts books need');
  const health = s.as('user-owner', () => s.checkBooks());
  assert.equal(health.ok, true, JSON.stringify(health.checks.filter((c) => !c.ok)));
  assert.ok(health.checks.some((c) => c.id === 'tax_return'));
});

test('a books file is not a return, and says so for every return action', () => {
  const books = createService(openDb(':memory:'), { today: () => '2026-03-01' });
  assert.deepEqual(books.taxReturn(), { isReturn: false });
  assert.equal(books.getSettings().kind, 'books');
  for (const fn of [() => books.setFilingStatus({ filingStatus: 'single' }), () => books.setFiler({ role: 'taxpayer', name: 'X' }), () => books.removeSpouse(), () => books.linkCompany({ file: 'a.books', role: 'taxpayer' }),
    () => books.unlinkCompany({ file: 'a.books' }), () => books.listTaxFacts(), () => books.setTaxFact({ key: 'a.b', value: '1' }), () => books.removeTaxFact({ key: 'a.b' })])
    assert.equal(code(fn), 'not_a_return');
});

test('the database itself keeps return tables out of books, fixes the kind and the year, and keeps a spouse to married returns', () => {
  const books = openDb(':memory:');
  createService(books, {});
  assert.throws(() => books.prepare("INSERT INTO tax_returns(id, tax_year, created_at) VALUES (1, 2025, 'x')").run(), /only a tax return file/);
  assert.throws(() => books.prepare("INSERT INTO tax_facts(key, value, origin, confirmed, source, set_by, set_at) VALUES ('a.b','1','user',1,'s','user-owner','x')").run(), /only a tax return file/);
  assert.throws(() => books.prepare("UPDATE company_settings SET kind = 'return'").run(), /never changes between/);
  const db = openDb(':memory:');
  const s = createService(db, { init: { name: 'R', kind: 'return', taxYear: 2025, filerName: 'Pat' } as any });
  assert.throws(() => db.prepare('UPDATE tax_returns SET tax_year = 2024').run(), /never changes/);
  assert.throws(() => db.prepare('DELETE FROM tax_returns').run(), /cannot be deleted/);
  assert.throws(() => db.prepare("INSERT INTO tax_filers(id, role, name, created_at) VALUES ('s','spouse','Sam','x')").run(), /married return/);
  assert.throws(() => db.prepare("DELETE FROM tax_filers WHERE role = 'taxpayer'").run(), /always has its taxpayer/);
  assert.throws(() => db.prepare("INSERT INTO tax_facts(key, value, origin, confirmed, source, set_by, set_at) VALUES ('a.b','1','user',0,'s','user-owner','x')").run(), /CHECK/);
  assert.throws(() => db.prepare("INSERT INTO tax_facts(key, value, origin, confirmed, source, set_by, set_at) VALUES ('Bad Key','1','extracted',0,'s','user-owner','x')").run(), /CHECK/);
  s.setFilingStatus({ filingStatus: 'mfj' }); s.setFiler({ role: 'spouse', name: 'Sam Doe' });
  assert.throws(() => db.prepare("UPDATE tax_returns SET filing_status = 'single'").run(), /remove the spouse/);
  assert.throws(() => db.prepare("INSERT INTO tax_links(company_file, filer_id, linked_at, linked_by) VALUES ('../x.books', (SELECT id FROM tax_filers LIMIT 1), 'x', 'user-owner')").run(), /CHECK/);
});

test('filing status, spouse and linked companies follow the rules', () => {
  const s = returnSvc();
  s.as('user-owner', () => {
  assert.equal(code(() => s.setFiler({ role: 'spouse', name: 'Sam' })), 'no_spouse_on_this_status');
  s.setFilingStatus({ filingStatus: 'mfj' });
  assert.equal((s.setFiler({ role: 'spouse', name: 'Sam Doe' }) as any).filers.length, 2);
  assert.equal(code(() => s.setFilingStatus({ filingStatus: 'single' })), 'spouse_named', 'refused in plain words before the database has to');
  assert.equal(code(() => s.setFilingStatus({ filingStatus: 'bogus' })), 'validation_failed');
  s.linkCompany({ file: 'business.books', role: 'spouse' });
  s.linkCompany({ file: 'personal.books', role: 'taxpayer' });
  assert.equal(code(() => s.linkCompany({ file: 'business.books', role: 'taxpayer' })), 'already_linked');
  assert.equal(code(() => s.linkCompany({ file: '../evil.books', role: 'taxpayer' })), 'validation_failed');
  assert.equal(code(() => s.removeSpouse()), 'filer_has_companies');
  s.unlinkCompany({ file: 'business.books' });
  assert.equal(code(() => s.unlinkCompany({ file: 'business.books' })), 'not_linked');
  assert.equal((s.removeSpouse() as any).filers.length, 1);
  assert.equal((s.setFilingStatus({ filingStatus: 'single' }) as any).filingStatus, 'single');
  });
});

test('facts: a typed value is confirmed with its source, a bad key is refused naming the field, and removing one is possible', () => {
  const s = returnSvc();
  s.as('user-owner', () => {
  const f = s.setTaxFact({ key: 'taxpayer.dob', value: '1980-05-17', note: 'from the passport' }) as any[];
  assert.deepEqual(f.map((x) => [x.key, x.value, x.origin, x.confirmed, x.source, x.note]), [['taxpayer.dob', '1980-05-17', 'user', true, 'typed in by a person', 'from the passport']]);
  assert.equal((s.setTaxFact({ key: 'taxpayer.dob', value: '1980-05-18' }) as any[])[0].value, '1980-05-18');
  const bad = (() => { try { s.setTaxFact({ key: 'Bad Key!', value: '1' }); return null; } catch (e: any) { return e.issues?.[0]?.path; } })();
  assert.equal(bad, 'key');
  assert.equal(code(() => s.removeTaxFact({ key: 'nope.x' })), 'not_found');
  assert.deepEqual(s.removeTaxFact({ key: 'taxpayer.dob' }), []);
  });
});

test('facts are checked for the kind of value the calculation reads', () => {
  const s = returnSvc();
  s.as('user-owner', () => {
    const bad = (key: string, value: string) => { try { s.setTaxFact({ key, value }); return null; } catch (e: any) { return e.issues?.[0]?.message ?? e.message; } };
    assert.match(bad('w2.0.box1', '1,200.00')!, /amount in digits/);
    assert.match(bad('w2.0.box1', '$5')!, /amount in digits/);
    assert.match(bad('dependents.children_under_17', '2.5')!, /whole number/);
    assert.match(bad('r_override.0.exception', 'maybe')!, /yes or no/);
    assert.match(bad('hsa.coverage', 'couple')!, /self, family/);
    assert.match(bad('mortgage.0.origination_date', '5/1/2020')!, /YYYY-MM-DD/);
    assert.match(bad('taxpayer.filing_status', 'single')!, /set on the return itself/);
    assert.equal(bad('w2.0.box1', '85000.50'), null);
    assert.equal(bad('r_override.0.exception', 'yes'), null);
    assert.equal(bad('taxpayer.dob', '1980-05-17'), null, 'a key the calculation does not use is kept, and reported as unused when calculating');
  });
});

test('only someone who may manage settings changes a return; a viewer can read it', () => {
  const s = returnSvc();
  secureOwner(s);
  const viewer = s.createUser({ username: 'vic', role: 'viewer', password: 'a fine long passphrase' }) as any;
  s.as(viewer.id, () => {
    assert.equal((s.taxReturn() as any).isReturn, true);
    for (const fn of [() => s.setFilingStatus({ filingStatus: 'single' }), () => s.linkCompany({ file: 'a.books', role: 'taxpayer' }), () => s.setTaxFact({ key: 'a.b', value: '1' })])
      assert.equal(code(fn), 'forbidden');
  });
});

test('the workspace makes return files: the year and taxpayer are required, the list says which are returns, the kind survives closing and reopening', () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-ret-'));
  const ws = createWorkspace({ dataDir: dir });
  try {
    const path = (e: any) => e.issues?.[0]?.path;
    const err = (fn: () => unknown) => { try { fn(); return null; } catch (e: any) { return e; } };
    assert.equal(path(err(() => ws.create({ name: 'R', kind: 'return', filerName: 'Pat' }))), 'taxYear');
    assert.equal(path(err(() => ws.create({ name: 'R', kind: 'return', taxYear: 2025 }))), 'filerName');
    const books = ws.create({ name: 'Business Co' }).file as string;
    const ret = ws.create({ name: 'Doe 2025', kind: 'return', taxYear: 2025, filerName: 'Pat Doe' }).file as string;
    assert.deepEqual(ws.listFiles().map((f) => [f.file, f.kind]).sort(), [[books, 'books'], [ret, 'return']].sort());
    assert.equal((ws.info() as any).kind, 'return');
    ws.closeBackground({ file: books });
    ws.open({ file: books });
    ws.open({ file: ret });
    assert.equal((ws.service!.as('user-owner', () => ws.service!.taxReturn()) as any).taxYear, 2025);
    ws.closeBackground({ file: books });
    assert.equal(ws.listFiles().find((f) => f.file === books)!.kind, 'books', 'read from the closed file');
  } finally { ws.close(); removeDir(dir); }
});

test('over HTTP the return reads its linked companies, each as someone signed in to THAT company', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-ret-http-'));
  const ws = createWorkspace({ dataDir: dir });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const r = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json().catch(() => null)) as any };
  };
  const secure = async () => {
    const oid = (await call('GET', '/api/users')).json[0].id as string;
    await call('POST', `/api/users/${oid}/password`, { newPassword: 'purple tractor window 99' });
    await call('PUT', '/api/session/auto-sign-in', { userId: null });
    return (await call('POST', '/api/session/login', { username: 'owner', password: 'purple tractor window 99' })).json.token as string;
  };
  const sale = (amount: string) => { const svc = ws.service!; const sales = svc.listAccounts().find((a) => a.code === '4000')!.id, cash = svc.listAccounts().find((a) => a.code === '1000')!.id;
    svc.as('user-owner', () => svc.postEntry(svc.createDraft({ date: '2025-05-05', memo: 'sale', lines: [{ accountId: cash, debit: amount, credit: '0' }, { accountId: sales, debit: '0', credit: amount }] }).id)); };
  const biz = ws.create({ name: 'Spouse Business' }).file as string; sale('700'); const bizTok = await secure();
  const per = ws.create({ name: 'Personal' }).file as string; sale('300'); const perTok = await secure();
  const ret = ws.create({ name: 'Doe 2025', kind: 'return', taxYear: 2025, filerName: 'Pat Doe' }).file as string; const retTok = await secure();
  assert.equal((await call('GET', '/api/tax-return', undefined, retTok)).json.taxYear, 2025);
  assert.equal((await call('PUT', '/api/tax-return/filing-status', { filingStatus: 'mfj' }, retTok)).status, 200);
  assert.equal((await call('PUT', '/api/tax-return/filer', { role: 'spouse', name: 'Sam Doe' }, retTok)).status, 200);
  assert.equal((await call('POST', '/api/tax-return/links', { file: per, role: 'taxpayer' }, retTok)).status, 200);
  assert.equal((await call('POST', '/api/tax-return/links', { file: biz, role: 'spouse' }, retTok)).status, 200);
  const rr = (signIns: Record<string, string>) => call('POST', '/api/tax/return-report', { signIns }, retTok);
  const none = (await rr({})).json;
  assert.deepEqual(none.links.map((l: any) => [l.name, l.filerRole, l.status]), [['Personal', 'taxpayer', 'sign_in_needed'], ['Spouse Business', 'spouse', 'sign_in_needed']]);
  assert.equal(none.links[0].report, undefined, 'nothing of a company the person is not signed in to');
  const both = (await rr({ [biz]: bizTok, [per]: perTok })).json;
  assert.deepEqual(both.links.map((l: any) => [l.filerName, l.status, l.report.totals.businessIncome]), [['Pat Doe', 'ok', '300'], ['Sam Doe', 'ok', '700']]);
  assert.equal(both.taxYear, 2025); assert.equal(both.filingStatus, 'mfj');
  // the calculation: nothing until a filing status; then Schedule C from the books of both companies, owner by owner
  const calcOf = async (signIns: Record<string, string>) => (await rr(signIns)).json.calculation;
  assert.equal(both.calculation.error, null);
  const lineOf = (c: any, k: string) => c.lines.find((l: any) => l.key === k)?.value;
  const c2 = await calcOf({ [biz]: bizTok, [per]: perTok });
  assert.equal(lineOf(c2, 'C'), '300', "the taxpayer's company (Personal) gives the taxpayer's Schedule C");
  assert.equal(lineOf(c2, 'C (spouse)'), '700', "the spouse's company gives the spouse's own Schedule C");
  assert.deepEqual(c2.incomplete, []);
  assert.equal(c2.params.verified, true, 'the figures say whether the parameters were checked (the 2025 pack was)');
  assert.ok(c2.notModeled.length > 5, 'and what the calculation leaves out');
  const c1 = await calcOf({ [per]: perTok });
  assert.equal(c1.incomplete.length, 1, 'a company that could not be read is named as missing from the figures');
  assert.match(c1.incomplete[0], /Spouse Business.*not in these figures/);
  assert.equal(lineOf(c1, 'C (spouse)'), undefined);
  ws.closeBackground({ file: biz });
  assert.equal((await rr({ [per]: perTok })).json.links.find((l: any) => l.file === biz).status, 'not_open', 'a linked company that is not open is said to be so');
  void ret;
});

test('documents: read values are stored unconfirmed, numbering continues, the same file is refused, and a person confirms each value', () => {
  const s = returnSvc();
  const doc = (sha: string, over: Record<string, string> = {}) => ({
    filename: `made-up-${sha[0]}.pdf`, sha256: sha.repeat(64).slice(0, 64), kind: 'w2' as const, warnings: [],
    facts: [{ key: 'w2.0.box1', value: over.box1 ?? '52000.00', source: 'made-up p1 box 1' }, { key: 'w2.0.box2', value: '6100.50', source: 'made-up p1 box 2' }],
  });
  const a = s.as('user-owner', () => s.recordTaxDocument(doc('a')));
  assert.deepEqual(a.stored, ['w2.0.box1', 'w2.0.box2']);
  const b = s.as('user-owner', () => s.recordTaxDocument(doc('b', { box1: '40000.00' })));
  assert.deepEqual(b.stored, ['w2.1.box1', 'w2.1.box2'], 'a second W-2 becomes w2.1');
  assert.equal(code(() => s.as('user-owner', () => s.recordTaxDocument(doc('a')))), 'already_read');
  const facts = s.as('user-owner', () => s.listTaxFacts());
  assert.ok(facts.every((f: any) => f.origin === 'extracted' && f.confirmed === false));
  assert.deepEqual(s.as('user-owner', () => s.listTaxDocuments()).map((d: any) => [d.filename, d.kind, d.facts]), [['made-up-a.pdf', 'w2', 2], ['made-up-b.pdf', 'w2', 2]]);
  const after = s.as('user-owner', () => s.confirmTaxFacts({ keys: ['w2.0.box1'] })) as any[];
  assert.deepEqual(after.filter((f) => f.confirmed).map((f) => f.key), ['w2.0.box1']);
  assert.equal(code(() => s.as('user-owner', () => s.confirmTaxFacts({ keys: ['w2.9.box1'] }))), 'not_found');
  // a value the return already holds is never silently replaced
  const c = s.as('user-owner', () => s.recordTaxDocument({ ...doc('c'), facts: [{ key: 'salt.real_estate', value: '3000.00', source: 'x' }] }));
  const d = s.as('user-owner', () => s.recordTaxDocument({ ...doc('d'), facts: [{ key: 'salt.real_estate', value: '3100.00', source: 'x' }] }));
  assert.deepEqual([c.stored, d.stored], [['salt.real_estate'], []]);
  assert.match(d.warnings.join(' '), /already holds 3000\.00.*3100\.00.*not stored/);
});

test('documents: a books file refuses them, and a return accepts a document that held nothing', () => {
  const books = createService(openDb(':memory:'), { today: () => '2026-03-01' });
  assert.equal(code(() => books.recordTaxDocument({ filename: 'a', sha256: 'a'.repeat(64), kind: 'w2', facts: [], warnings: [] })), 'not_a_return');
  const s = returnSvc();
  s.as('user-owner', () => s.recordTaxDocument({ filename: 'a.pdf', sha256: 'a'.repeat(64), kind: 'w2', facts: [], warnings: [] }));
});

test('over HTTP a W-2 picked from the computer is read, waits for confirmation, and only then counts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-ret-doc-'));
  const ws = createWorkspace({ dataDir: dir });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const r = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    return { status: r.status, json: (await r.json().catch(() => null)) as any };
  };
  ws.create({ name: 'Doe 2025', kind: 'return', taxYear: 2025, filerName: 'Pat Doe' });
  const oid = (await call('GET', '/api/users')).json[0].id as string;
  await call('POST', `/api/users/${oid}/password`, { newPassword: 'purple tractor window 99' });
  await call('PUT', '/api/session/auto-sign-in', { userId: null });
  const tok = (await call('POST', '/api/session/login', { username: 'owner', password: 'purple tractor window 99' })).json.token as string;
  await call('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' }, tok);
  const send = async (name: string, bytes: Buffer) => call('POST', '/api/tax-return/documents', { filename: name, contentBase64: bytes.toString('base64') }, tok);
  const wages = async () => ((await call('POST', '/api/tax/return-report', { signIns: {} }, tok)).json);
  const w2 = await pdfOf(w2Page());
  const r1 = await send('made-up W-2.pdf', w2);
  assert.equal(r1.status, 200, JSON.stringify(r1.json));
  assert.equal(r1.json.read, true); assert.equal(r1.json.kind, 'w2');
  assert.ok(r1.json.stored.includes('w2.0.box1') && r1.json.stored.includes('w2.0.box12.d'), r1.json.stored.join());
  assert.deepEqual(r1.json.warnings, []);
  const facts = (await call('GET', '/api/tax-return/facts', undefined, tok)).json as any[];
  assert.ok(facts.every((f) => !f.confirmed && f.origin === 'extracted'));
  assert.equal(facts.find((f) => f.key === 'w2.0.box1').value, '52000.00');
  const before = await wages();
  assert.equal(before.unconfirmed, r1.json.stored.length, 'the unconfirmed values are counted');
  assert.equal(before.calculation.lines.find((l: any) => l.key === '1a')?.value, '0', 'and left out of the calculation until confirmed');
  assert.equal((await send('again.pdf', w2)).status, 409, 'the same file is refused, whatever it is called');
  assert.equal((await call('POST', '/api/tax-return/facts/confirm', { keys: facts.map((f) => f.key) }, tok)).status, 200);
  const after = await wages();
  assert.equal(after.unconfirmed, 0);
  assert.equal(after.calculation.lines.find((l: any) => l.key === '1a')?.value, '52000.00', 'confirmed, the wages count');
  assert.equal((await call('GET', '/api/tax-return/documents', undefined, tok)).json[0].filename, 'made-up W-2.pdf');
  // a page with no recognisable form, and a file that is not a PDF, store nothing
  const other = await send('other.pdf', await pdfOf([pdfIt('A letter about something else', 40, 700)]));
  assert.deepEqual([other.status, other.json.read, other.json.stored], [200, false, []]);
  assert.match(other.json.warnings.join(' '), /not one of the kinds that can be read/);
  const notPdf = await send('x.pdf', Buffer.from('hello'));
  assert.equal(notPdf.status, 422);
  assert.equal(((await call('GET', '/api/tax-return/documents', undefined, tok)).json as any[]).length, 1);
});
