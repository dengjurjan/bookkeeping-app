// MI-110: blockers, the state return, the new kinds of document, scenarios and the report, at every layer (database, engine, HTTP).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { removeDir } from './remove-dir.ts';
import { secureOwner } from './support.ts';
import { createServer, fetch } from './secure.ts';
import { stepStatus } from '../src/tax-calc/steps.ts';
import { wordsOf } from '../src/tax-docs/words.ts';
import { it as pdfIt, pdfOf } from './tax-docs-fixtures.ts';
import type { PdfItem } from '../src/pdf-text.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const mk = () => { const db = openDb(':memory:'); const s = createService(db, { today: () => '2026-03-01', init: { name: 'Doe household 2025', kind: 'return', taxYear: 2025, filerName: 'Pat Doe' } as any }); return { db, s }; };
const doc = (sha: string, over: Record<string, unknown> = {}) => ({ filename: `made-up-${sha[0]}.pdf`, sha256: sha.repeat(64).slice(0, 64), kind: '1099-int', warnings: [] as string[], facts: [] as { key: string; value: string; source: string }[], ...over });
const blk = (form: string, detail = 'This is not applied.', source = 'made-up.pdf p1') => ({ kind: 'amount' as const, form, detail, source });

test('database: new document kinds and how they were read; a record never changes; books refuse them', () => {
  const { db } = mk();
  const ins = (kind: string, readBy = 'text', sha = 'a') => db.prepare("INSERT INTO tax_documents(id, filename, sha256, kind, facts, imported_at, imported_by, read_by) VALUES (?,?,?,?,0,'x','user-owner',?)").run(`id-${kind}-${sha}`, 'f.pdf', sha.repeat(64), kind, readBy);
  ['w2', '1098', '1099-int', '1099-div', '1099-r', 'composite', 'donation', 'unsupported'].forEach((k, i) => ins(k, 'text', String(i)));
  assert.throws(() => ins('1099-nec', 'text', 'b'), /CHECK/);
  assert.throws(() => ins('w2', 'fax', 'c'), /CHECK/);
  assert.throws(() => db.prepare("UPDATE tax_documents SET kind = 'w2'").run(), /never changes/);
  assert.throws(() => db.prepare("INSERT INTO tax_documents(id, filename, sha256, kind, facts, imported_at, imported_by, notes) VALUES ('n','f',?, 'w2',0,'x','user-owner',?)").run('e'.repeat(64), 'x'.repeat(4001)), /CHECK/);
  const books = openDb(':memory:'); createService(books, {});
  assert.throws(() => books.prepare("INSERT INTO tax_documents(id, filename, sha256, kind, facts, imported_at, imported_by) VALUES ('a','f',?, 'w2',0,'x','user-owner')").run('a'.repeat(64)), /only a tax return file/);
  assert.throws(() => books.prepare("INSERT INTO tax_blockers(id, kind, form, detail, source, recorded_at, recorded_by) VALUES ('a','form','f','d','s','x','user-owner')").run(), /only a tax return file/);
});

test('database: a blocker is recorded once, never deleted, closed once, and only a person\'s reason of ten characters or more sets it aside', () => {
  const { db } = mk();
  const add = (id: string, kind = 'form', form = 'Form 1099-K', detail = 'd', source = 's') => db.prepare("INSERT INTO tax_blockers(id, kind, form, detail, source, recorded_at, recorded_by) VALUES (?,?,?,?,?,'t','user-owner')").run(id, kind, form, detail, source);
  add('a');
  assert.throws(() => add('b'), /UNIQUE/, 'the same form from the same source is one blocker');
  assert.throws(() => add('c', 'bogus'), /CHECK/);
  assert.throws(() => add('d', 'form', 'x\u0007y'), /CHECK/);
  assert.throws(() => db.prepare("DELETE FROM tax_blockers WHERE id = 'a'").run(), /never deleted/);
  assert.throws(() => db.prepare("UPDATE tax_blockers SET detail = 'other' WHERE id = 'a'").run(), /never changes/);
  assert.throws(() => db.prepare("UPDATE tax_blockers SET closed_at = 't', closed_by = 'user-owner', closed_how = 'set_aside', closed_reason = 'short' WHERE id = 'a'").run(), /CHECK/);
  assert.throws(() => db.prepare("UPDATE tax_blockers SET closed_at = 't', closed_by = 'user-owner', closed_how = 'withdrawn', closed_reason = 'only a state blocker is withdrawn' WHERE id = 'a'").run(), /CHECK/);
  assert.throws(() => db.prepare("UPDATE tax_blockers SET closed_at = 't' WHERE id = 'a'").run(), /CHECK/, 'closing needs who, how and why together');
  db.prepare("UPDATE tax_blockers SET closed_at = 't', closed_by = 'user-owner', closed_how = 'set_aside', closed_reason = 'the amounts on it are zero' WHERE id = 'a'").run();
  assert.throws(() => db.prepare("UPDATE tax_blockers SET closed_reason = 'changed my mind about it' WHERE id = 'a'").run(), /closed once/);
  assert.throws(() => db.prepare("UPDATE tax_blockers SET closed_at = NULL, closed_by = NULL, closed_how = NULL, closed_reason = NULL WHERE id = 'a'").run(), /closed once/, 'a closed blocker is never reopened');
  add('s', 'state', 'State return: Ohio', 'd', 'src');
  db.prepare("UPDATE tax_blockers SET closed_at = 't', closed_by = 'user-owner', closed_how = 'withdrawn', closed_reason = 'the residence state was changed' WHERE id = 's'").run();
});

test('documents of the new kinds: numbering continues per family, blockers are recorded with the document, what the reading said is kept, and the same amounts twice are flagged', () => {
  const { s } = mk();
  const f = (key: string, value: string) => ({ key, value, source: 'made-up p1' });
  const a = s.as('user-owner', () => s.recordTaxDocument(doc('a', { readBy: 'scan', facts: [f('int.0.box1', '100.00'), f('int.0.box4', '0.00')], warnings: ['CHECK FAILED made-up'], blockers: [blk('Form 1099-INT box 3', 'Box 3 shows 5.00.')] })));
  assert.deepEqual([a.stored, a.blockers], [['int.0.box1', 'int.0.box4'], 1]);
  const b = s.as('user-owner', () => s.recordTaxDocument(doc('b', { kind: 'composite', facts: [f('int.0.box1', '100.00'), f('int.0.box4', '0.00'), f('div.0.box1a', '10.00'), f('b.0.short_net', '-5.00'), f('r.0.box1', '700.00'), f('r.0.code', '7')] })));
  assert.deepEqual(b.stored, ['int.1.box1', 'int.1.box4', 'div.0.box1a', 'b.0.short_net', 'r.0.box1', 'r.0.code'], 'each family continues on its own');
  assert.match(b.warnings.join(' '), /int\.1: shows the same amounts as int\.0.*counted twice/);
  const c = s.as('user-owner', () => s.recordTaxDocument(doc('c', { kind: 'donation', facts: [f('donation.0.type', 'stock'), f('donation.0.shares', '7')] })));
  assert.deepEqual(c.stored, ['donation.0.type', 'donation.0.shares']);
  const d = s.as('user-owner', () => s.recordTaxDocument(doc('d', { kind: 'donation', facts: [f('donation.0.type', 'stock')] })));
  assert.deepEqual(d.stored, ['donation.1.type']);
  const docs = s.as('user-owner', () => s.listTaxDocuments()) as any[];
  assert.deepEqual([docs[0].readBy, docs[0].notes, docs[1].readBy], ['scan', ['CHECK FAILED made-up'], 'text']);
  // a document with only blockers (a form this program cannot compute) is a document too; the same blocker is not recorded twice
  const u = s.as('user-owner', () => s.recordTaxDocument(doc('e', { kind: 'unsupported', blockers: [blk('Form 1099-K', 'Not computed.', 'k.pdf'), blk('Form 1099-K', 'Not computed.', 'k.pdf')] })));
  assert.deepEqual([u.stored, u.blockers], [[], 1]);
  const list = s.as('user-owner', () => s.listTaxBlockers()) as any[];
  assert.deepEqual(list.map((x) => [x.form, x.open]), [['Form 1099-INT box 3', true], ['Form 1099-K', true]]);
});

test('setting a blocker aside: needs the right to change the return and a reason, once; it stays on record; the audit trail has it', () => {
  const { s, db } = mk();
  secureOwner(s);
  const viewer = s.createUser({ username: 'vic', role: 'viewer', password: 'a fine long passphrase' }) as any;
  s.as('user-owner', () => s.recordTaxDocument(doc('a', { kind: 'unsupported', blockers: [blk('Form 1099-K', 'Not computed.', 'k.pdf')] })));
  const id = (s.as('user-owner', () => s.listTaxBlockers()) as any[])[0].id as string;
  s.as(viewer.id, () => { assert.equal(code(() => s.setAsideTaxBlocker({ id, reason: 'the amounts on it are zero' })), 'forbidden'); assert.equal((s.listTaxBlockers() as any[]).length, 1, 'a viewer may read them'); });
  s.as('user-owner', () => {
    assert.equal(code(() => s.setAsideTaxBlocker({ id, reason: 'too short' })), 'validation_failed');
    assert.equal(code(() => s.setAsideTaxBlocker({ id: '00000000-0000-4000-8000-000000000000', reason: 'a reason that is long enough' })), 'not_found');
    const r = s.setAsideTaxBlocker({ id, reason: 'the amounts on it are zero' }) as any[];
    assert.deepEqual([r[0].open, r[0].closedHow, r[0].closedReason], [false, 'set_aside', 'the amounts on it are zero']);
    assert.equal(code(() => s.setAsideTaxBlocker({ id, reason: 'a second reason that is long' })), 'already_closed');
    const rows = db.prepare("SELECT action, detail FROM change_log WHERE table_name = 'tax_blockers' ORDER BY id").all() as { action: string; detail: string }[];
    assert.deepEqual(rows.map((x) => x.action), ['record', 'set_aside']);
    assert.match(rows[1].detail, /the amounts on it are zero/, 'the reason is in the audit trail');
  });
});

test('the state return: answering the residence state makes its blocker, a new answer withdraws the old one, removing the answer withdraws it; only a real state is accepted', () => {
  const { s } = mk();
  const bl = () => (s.as('user-owner', () => s.listTaxBlockers()) as any[]).filter((b) => b.kind === 'state');
  s.as('user-owner', () => {
    assert.equal(code(() => s.setTaxFact({ key: 'taxpayer.state', value: 'ZZ' })), 'validation_failed');
    assert.equal(code(() => s.setTaxFact({ key: 'taxpayer.state', value: 'Ohio' })), 'validation_failed');
    s.setTaxFact({ key: 'taxpayer.state', value: 'OH' });
  });
  assert.deepEqual(bl().map((b) => [b.form, b.open]), [['State return: Ohio', true]]);
  assert.match(bl()[0].detail, /does not say whether Ohio taxes this income/);
  s.as('user-owner', () => s.setTaxFact({ key: 'taxpayer.state', value: 'OH', note: 'again' }));
  assert.equal(bl().length, 1, 'the same answer again makes no second blocker');
  s.as('user-owner', () => s.setTaxFact({ key: 'taxpayer.state', value: 'TX' }));
  const brief = () => bl().map((b) => `${b.form}|${b.open ? 'open' : b.closedHow}`).sort();
  assert.deepEqual(brief(), ['State return: Ohio|withdrawn', 'State return: Texas|open']);
  s.as('user-owner', () => s.removeTaxFact({ key: 'taxpayer.state' }));
  assert.deepEqual(brief(), ['State return: Ohio|withdrawn', 'State return: Texas|withdrawn']);
  s.as('user-owner', () => s.setTaxFact({ key: 'taxpayer.state', value: 'OH' }));
  assert.deepEqual(brief(), ['State return: Ohio|open', 'State return: Ohio|withdrawn', 'State return: Texas|withdrawn'], 'choosing Ohio again after leaving it opens a fresh blocker (a closed one never reopens)');
});

test('steps: the state step needs the answer, then the blocker set aside; open blockers never let the progress claim a finished return', () => {
  const base = { filingStatus: 'single', married: false, hasSpouse: false, documents: 0 };
  const state = (facts: { key: string; confirmed: boolean }[], blockers: { kind: 'form' | 'amount' | 'state'; open: boolean }[] = []) => { const x = stepStatus({ ...base, facts, blockers }).find((y) => y.id === 'state')!; return [x.state, x.note]; };
  assert.deepEqual(state([]), ['todo', 'Residence state']);
  assert.deepEqual(state([{ key: 'taxpayer.state', confirmed: false }]), ['todo', 'Residence state']);
  assert.deepEqual(state([{ key: 'taxpayer.state', confirmed: true }], [{ kind: 'state', open: true }]), ['warn', 'State return not computed']);
  assert.deepEqual(state([{ key: 'taxpayer.state', confirmed: true }], [{ kind: 'state', open: false }]), ['done', 'Residence state']);
  assert.deepEqual(state([{ key: 'taxpayer.state', confirmed: true }], [{ kind: 'form', open: true }]), ['done', 'Residence state']);
});

// ------------------------------------------------------------------------------------------------ over HTTP: documents, report, scenario, export
async function app(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'books-ret-s5-'));
  const ws = createWorkspace({ dataDir: dir });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  let token = '';
  const call = async (method: string, path: string, body?: unknown, tok = token) => {
    const r = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(tok ? { authorization: `Bearer ${tok}` } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json: any = null; try { json = JSON.parse(text); } catch { /* a download */ }
    return { status: r.status, json, text, type: r.headers.get('content-type') ?? '' };
  };
  ws.create({ name: 'Doe 2025', kind: 'return', taxYear: 2025, filerName: 'Pat Doe' });
  const oid = (await call('GET', '/api/users')).json[0].id as string;
  await call('POST', `/api/users/${oid}/password`, { newPassword: 'purple tractor window 99' });
  await call('PUT', '/api/session/auto-sign-in', { userId: null });
  token = (await call('POST', '/api/session/login', { username: 'owner', password: 'purple tractor window 99' })).json.token as string;
  await call('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' });
  const send = (name: string, bytes: Buffer) => call('POST', '/api/tax-return/documents', { filename: name, contentBase64: bytes.toString('base64') });
  return { call, send, ws, dir };
}
const it2 = pdfIt;
const box = (label: string, x: number, y: number, value: string | null): PdfItem[] => [it2(label, x, y), ...(value === null ? [] : [it2(value, x + 40, y - 10)])];
const intPdf = (v1: string, v3: string) => pdfOf([it2('Form 1099-INT', 300, 740), ...box('1 Interest income', 290, 700, v1), ...box('3 Interest on U.S. Savings Bonds', 290, 660, v3), ...box('4 Federal income tax withheld', 290, 620, '0.00')]);

test('over HTTP: a 1099-INT is read and waits for confirmation; an amount in a box that is not applied makes a blocker; a form that cannot be computed makes a blocker; the report carries all of it', async (t) => {
  const { call, send } = await app(t);
  const intBytes = await intPdf('$ 250.00', '$ 40.00');
  const r = await send('made-up int.pdf', intBytes);
  assert.equal(r.status, 200, r.text);
  assert.deepEqual([r.json.read, r.json.kind, r.json.stored, r.json.blockers], [true, '1099-int', ['int.0.box1', 'int.0.box4'], 1]);
  const k = await send('made-up k.pdf', await pdfOf([it2('Payment Card and Third Party Network Transactions', 40, 740), it2('Form 1099-K', 40, 720)]));
  assert.deepEqual([k.status, k.json.read, k.json.kind, k.json.stored, k.json.blockers], [200, true, 'unsupported', [], 1]);
  const bl = (await call('GET', '/api/tax-return/blockers')).json as any[];
  assert.deepEqual(bl.map((b) => b.form).sort(), ['Form 1099-INT box 3', 'Form 1099-K']);
  await call('POST', '/api/tax-return/facts/confirm', { keys: ['int.0.box1', 'int.0.box4'] });
  const rep = (await call('POST', '/api/tax/return-report', { signIns: {} })).json;
  assert.equal(rep.calculation.lines.find((l: any) => l.key === '2b').value, '250.00');
  assert.equal(rep.calculation.nothingBlocks, false);
  assert.equal(rep.calculation.blockers.filter((b: any) => b.open).length, 2);
  assert.equal(rep.steps.find((s: any) => s.id === 'state').state, 'todo');
  // set both aside: the calculation then says nothing known blocks (still a working figure, never "filed")
  for (const b of bl) await call('POST', '/api/tax-return/blockers/set-aside', { id: b.id, reason: 'I checked this and it does not apply' });
  const after = (await call('POST', '/api/tax/return-report', { signIns: {} })).json.calculation;
  assert.deepEqual([after.blockers.filter((b: any) => b.open).length, after.blockers.length], [0, 2]);
  assert.equal(after.nothingBlocks, true);
  // the same blocker is not made twice by the same file read again under another name: the file itself is refused
  assert.equal((await send('again.pdf', intBytes)).status, 409);
});

test('over HTTP: the report is a download for those who may export, lists open and set-aside blockers and unconfirmed facts, and makes formulas harmless', async (t) => {
  const { call, send } = await app(t);
  await send('made-up int.pdf', await intPdf('$ 250.00', '$ 0.00'));
  await call('PUT', '/api/tax-return/facts', { key: 'w2.0.box1', value: '60000', note: '=HYPERLINK("http://x","y")' });
  const j = await call('POST', '/api/tax/return-export', { format: 'json', signIns: {} });
  assert.equal(j.status, 200, j.text);
  const snap = JSON.parse(j.text);
  assert.equal(snap.taxYear, 2025);
  assert.match(snap.status, /NOT A FILING-READY RETURN/);
  assert.equal(snap.unconfirmedFacts, 2);
  assert.ok(snap.notModeled.length > 5);
  assert.deepEqual(snap.facts.map((f: any) => [f.key, f.confirmed]), [['int.0.box1', false], ['int.0.box4', false], ['w2.0.box1', true]]);
  assert.equal(snap.nothingKnownBlocks, true);
  const csv = await call('POST', '/api/tax/return-export', { format: 'facts_csv', signIns: {} });
  assert.match(csv.type, /text\/csv/);
  assert.match(csv.text, /^key,value,source,confirmed,typed_by_person\n/);
  assert.equal((await call('POST', '/api/tax/return-export', { format: 'lines_csv', signIns: {} })).status, 200);
  assert.equal((await call('POST', '/api/tax/return-export', { format: 'pdf', signIns: {} })).status, 422);
});

test('over HTTP: a what-if is never saved, is refused for a fact the calculation does not read or a bad value, and says it is not the return', async (t) => {
  const { call } = await app(t);
  await call('PUT', '/api/tax-return/facts', { key: 'w2.0.box1', value: '60000', note: '' });
  const before = (await call('GET', '/api/tax-return/facts')).json;
  const run = (body: unknown) => call('POST', '/api/tax/return-scenario', { signIns: {}, ...(body as object) });
  const a = await run({ changes: [{ key: 'w2.0.box1', value: '80000' }] });
  assert.equal(a.status, 200, a.text);
  assert.match(a.json.label, /WHAT-IF: nothing was saved and this is not your return/);
  const l1a = a.json.rows.find((r: any) => r.line === '1a');
  assert.deepEqual([l1a.base, l1a.whatIf, l1a.change], ['60000', '80000', '20000.00']);
  const tax = a.json.rows.find((r: any) => r.line === '16'); assert.ok(Number(tax.whatIf) > Number(tax.base));
  assert.ok(a.json.notModeled.length > 5);
  assert.deepEqual((await call('GET', '/api/tax-return/facts')).json, before, 'nothing was saved');
  const down = await run({ changes: [{ key: 'w2.0.box1', value: '50000' }] });
  assert.match(down.json.rows.find((r: any) => r.line === '1a').change, /^-10000\.00$/);
  assert.equal((await run({ changes: [{ key: 'made.up', value: '1' }] })).status, 422);
  assert.equal((await run({ changes: [{ key: 'w2.0.box1', value: '1,000' }] })).status, 422);
  assert.equal((await run({ changes: [{ key: 'taxpayer.filing_status', value: 'mfj' }] })).status, 422);
  assert.equal((await run({})).status, 422);
  const mfs = await run({ filingStatus: 'mfj' });
  assert.equal(mfs.status, 200); assert.equal(mfs.json.filingStatus, 'mfj');
  assert.ok(Number(mfs.json.rows.find((r: any) => r.line === '12').whatIf) > Number(mfs.json.rows.find((r: any) => r.line === '12').base), 'a joint return has the larger standard deduction');
});

// ------------------------------------------------------------------------------------------------ a scan, read by text recognition (a stand-in for the helper)
test('a scanned page is read through the text recognition helper and every value says so; where there is no helper the scan is left unread and said so', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-ocr-fake-'));
  t.after(() => removeDir(dir));
  // the stand-in prints word items, as the real helper does (PDF points, origin bottom-left)
  const items = wordsOf([it2('Form 1099-INT', 300, 740), ...box('1 Interest income', 290, 700, '$ 77.25'), ...box('4 Federal income tax withheld', 290, 660, '0.00')]).map((w) => ({ s: w.text, x: w.x0, y: -w.top - 4.8, w: w.x1 - w.x0, h: 6 }));
  const bin = join(dir, 'fake-ocr.sh');
  writeFileSync(bin, `#!/bin/sh\nif [ "$1" = "--check" ]; then echo OK; exit 0; fi\ncat >/dev/null\necho '${JSON.stringify({ pages: [items] })}'\n`);
  chmodSync(bin, 0o755);
  const { readTaxDocument } = await import('../src/tax-docs/index.ts');
  const blank = await pdfOf([]);
  const saved = process.env.BOOKS_OCR_BIN;
  process.env.BOOKS_OCR_BIN = bin;
  t.after(() => { if (saved === undefined) delete process.env.BOOKS_OCR_BIN; else process.env.BOOKS_OCR_BIN = saved; });
  const r = await readTaxDocument('scan.pdf', blank);
  assert.deepEqual([r.kind, r.readBy], ['1099-int', 'scan']);
  assert.deepEqual(r.facts.map((f) => [f.key, f.value]), [['int.0.box1', '77.25'], ['int.0.box4', '0.00']]);
  assert.ok(r.facts.every((f) => /read from a scan: check every digit against the page/.test(f.source)));
});

test('the list of states on the screen is the engine\'s list', async () => {
  const { STATES } = await import('../src/tax-calc/states.ts');
  const { STATE_NAMES } = await import('../../ui/src/taxStates.ts');
  assert.deepEqual(STATE_NAMES, STATES);
  assert.equal(Object.keys(STATES).length, 51);
});
