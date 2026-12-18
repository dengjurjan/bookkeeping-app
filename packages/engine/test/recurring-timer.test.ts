// The recurring timer (KP-9): off unless an owner switches it on, and then it runs exactly what the "Run what is due" button runs, signed as the
// system in the change log, never twice, one template's failure never stopping another, and never on a company that is not open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { startRecurringTimer, tickRecurringEveryCompany } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';
import { OWNER_PW, secureOwner } from './support.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const PW = 'a long enough passphrase 1';
const SYSTEM = 'system:recurring-timer';

function company(start = '2026-04-15') {
  let day = start;
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => day, clock: () => new Date(`${day}T09:00:00.000Z`) });
  secureOwner(svc);
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const cust = svc.createCustomer({ name: 'Cust' });
  const invLine = (amount: string) => ({ description: 'Monthly service', quantity: '1', unitPrice: amount, revenueAccountId: acct('4000'), taxRateId: null });
  const template = (over: Record<string, unknown> = {}) => ({
    kind: 'invoice', name: 'Retainer', frequency: 'monthly', startDate: '2026-02-10', mode: 'draft',
    payload: { customerId: cust.id, reference: 'RET {month}', memo: 'Retainer {month}', lines: [invLine('250')] }, ...over,
  });
  const total = () => (db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
  const log = (after = 0) => db.prepare('SELECT user_id, table_name, action FROM change_log WHERE id > ? ORDER BY id').all(after) as { user_id: string; table_name: string; action: string }[];
  const lastLogId = () => (db.prepare('SELECT MAX(id) AS n FROM change_log').get() as { n: number }).n;
  const timer = () => svc.getRecurringTimer() as any;
  return { db, svc, acct, cust, invLine, template, total, log, lastLogId, timer, setDay: (d: string) => { day = d; } };
}
const healthy = (svc: ReturnType<typeof company>['svc']) => assert.equal(svc.checkBooks().ok, true, JSON.stringify(svc.checkBooks().checks.filter((c) => !c.ok)));

test('the timer is off by default and an off timer touches nothing, however much is due', () => {
  const w = company();
  w.svc.createRecurring(w.template());
  assert.deepEqual([w.timer().enabled, w.timer().lastRun, w.timer().lastCheckedAt, w.timer().enabledBy], [false, null, null, null]);
  const before = w.total();
  assert.deepEqual(w.svc.recurringTimerTick(), { ran: false, reason: 'off' });
  assert.equal(w.total(), before, 'not one row was written');
  assert.equal((w.svc.listInvoices({ status: 'draft' }) as any[]).length, 0);
});

test('only an owner can switch it on or off, and the database says the same', () => {
  const w = company();
  const bo = w.svc.createUser({ username: 'bobby', role: 'bookkeeper', password: PW }).id;
  const vi = w.svc.createUser({ username: 'vic', role: 'viewer', password: PW }).id;
  for (const id of [bo, vi]) {
    assert.equal(code(() => w.svc.as(id, () => w.svc.setRecurringTimer({ enabled: true }))), 'forbidden');
    assert.equal(w.timer().enabled, false);
  }
  assert.equal(w.svc.as(vi, () => w.svc.getRecurringTimer() as any).enabled, false, 'anyone who can read may see the setting');
  assert.equal(code(() => w.svc.setRecurringTimer({ enabled: 'yes' })), 'validation_failed');
  assert.equal(code(() => w.svc.setRecurringTimer({ enabled: true, extra: 1 })), 'validation_failed');
  assert.throws(() => w.db.prepare("INSERT INTO recurring_timer(id, enabled, enabled_by, enabled_at, updated_at) VALUES (1, 1, ?, 'x', 'x')").run(bo), /active owner/);
  assert.throws(() => w.db.prepare("INSERT INTO recurring_timer(id, enabled, enabled_by, enabled_at, updated_at) VALUES (1, 1, NULL, NULL, 'x')").run(), /active owner|CHECK/);
  const on = w.svc.setRecurringTimer({ enabled: true }) as any;
  assert.deepEqual([on.enabled, on.enabledBy.id, on.stopped], [true, 'user-owner', null]);
  assert.throws(() => w.db.prepare('UPDATE recurring_timer SET enabled_by = ?').run(bo), /active owner/);
  assert.throws(() => w.db.prepare('DELETE FROM recurring_timer').run(), /cannot be deleted/);
  const off = w.svc.setRecurringTimer({ enabled: false }) as any;
  assert.deepEqual([off.enabled, off.enabledBy, off.enabledAt], [false, null, null]);
  assert.deepEqual(w.log().filter((l) => l.table_name === 'recurring_timer').map((l) => [l.user_id, l.action]), [['user-owner', 'enable'], ['user-owner', 'disable']]);
});

test('switched on, it creates what the button creates, as drafts or posted exactly as each template says, and never twice', () => {
  const w = company('2026-04-15');
  w.svc.closePeriod('2026-02');
  const draftT = w.svc.createRecurring(w.template({ name: 'Drafts', startDate: '2026-03-10' })) as any;
  const postT = w.svc.createRecurring(w.template({ name: 'Posts', mode: 'post', startDate: '2026-02-10' })) as any;
  w.svc.setRecurringTimer({ enabled: true });
  const r = w.svc.recurringTimerTick();
  assert.deepEqual([r.ran, r.created, r.failed], [true, 5, 0]);
  const last = w.timer().lastRun;
  assert.deepEqual([last.status, last.created, last.posted, last.drafted, last.failed], ['problems', 5, 2, 3, 0], 'a template that could not post is flagged');
  assert.match(last.message, /5 created \(2 posted, 3 saved as drafts\); 1 could not be posted and were kept as drafts/);
  assert.deepEqual(last.items.map((i: any) => [i.name, i.date, i.status]).sort(), [['Drafts', '2026-03-10', 'drafted'], ['Drafts', '2026-04-10', 'drafted'], ['Posts', '2026-02-10', 'drafted'], ['Posts', '2026-03-10', 'posted'], ['Posts', '2026-04-10', 'posted']]);
  assert.equal((w.svc.listInvoices({ status: 'draft' }) as any[]).length, 3, 'the closed period kept a draft with its reason');
  assert.equal((w.svc.listInvoices({ status: 'open' }) as any[]).length, 2);
  assert.equal((w.svc.getRecurring(draftT.id) as any).occurrences, 2);
  assert.equal((w.svc.getRecurring(postT.id) as any).occurrences, 3);
  // twice in a row, and the button after the timer: nothing more is made
  const before = w.total();
  const again = w.svc.recurringTimerTick();
  assert.deepEqual([again.ran, again.created], [true, 0]);
  assert.equal(w.svc.runRecurring().created.length, 0);
  assert.equal((w.db.prepare('SELECT COUNT(*) AS n FROM recurring_timer_runs').get() as any).n, 1, 'a look that found nothing is not a run');
  assert.equal((w.db.prepare('SELECT COUNT(*) AS n FROM invoices').get() as any).n, 5);
  assert.ok(w.total() - before <= 3, 'a quiet look only notes when it looked');
  assert.equal(w.timer().lastCheckedAt, '2026-04-15T09:00:00.000Z');
  healthy(w.svc);
});

test('the clock decides: a later day creates the next occurrence once', () => {
  const w = company('2026-04-15');
  w.svc.createRecurring(w.template({ startDate: '2026-04-10' }));
  w.svc.setRecurringTimer({ enabled: true });
  assert.equal(w.svc.recurringTimerTick().created, 1);
  w.setDay('2026-05-09');
  assert.equal(w.svc.recurringTimerTick().created, 0, 'the 10th has not come yet');
  w.setDay('2026-05-10');
  assert.equal(w.svc.recurringTimerTick().created, 1);
  assert.equal(w.svc.recurringTimerTick().created, 0);
  assert.equal((w.svc.listInvoices({ status: 'draft' }) as any[]).length, 2);
  assert.equal(w.timer().recent.length, 2);
  assert.equal(w.timer().lastCheckedAt, '2026-05-10T09:00:00.000Z');
});

test('everything the timer does is signed as the system in the change log, and the documents belong to the owner who switched it on', () => {
  const w = company('2026-04-15');
  w.svc.createRecurring(w.template({ startDate: '2026-04-01', mode: 'post' }));
  w.svc.setRecurringTimer({ enabled: true });
  const mark = w.lastLogId();
  w.svc.recurringTimerTick();
  const lines = w.log(mark);
  assert.ok(lines.length >= 3, 'the draft, the post and the run itself are all in the log');
  assert.deepEqual([...new Set(lines.map((l) => l.user_id))], [SYSTEM]);
  assert.ok(lines.some((l) => l.table_name === 'recurring_timer' && l.action === 'run'));
  assert.equal((w.db.prepare('SELECT created_by FROM invoices').get() as any).created_by, 'user-owner');
  // a person acting afterwards is signed as themselves again
  const mark2 = w.lastLogId();
  w.svc.createCustomer({ name: 'Later' });
  assert.deepEqual([...new Set(w.log(mark2).map((l) => l.user_id))], ['user-owner']);
  assert.equal(w.svc.auditChain().problem, null);
});

test('a template that fails is recorded and the others still run; the same failure is not recorded again every hour', () => {
  const w = company('2026-04-15');
  const other = w.svc.createCustomer({ name: 'Other' });
  const bad = w.svc.createRecurring(w.template({ name: 'Broken', startDate: '2026-03-01' })) as any;
  w.svc.createRecurring(w.template({ name: 'Fine', startDate: '2026-04-01', payload: { customerId: other.id, lines: [w.invLine('10')] } }));
  w.svc.setCustomerArchived(w.cust.id, true);
  w.svc.setRecurringTimer({ enabled: true });
  const r = w.svc.recurringTimerTick();
  assert.deepEqual([r.created, r.failed], [1, 1]);
  const last = w.timer().lastRun;
  assert.equal(last.status, 'problems');
  assert.deepEqual([last.errors[0].name, last.errors[0].date], ['Broken', '2026-03-01']);
  assert.match((w.svc.getRecurring(bad.id) as any).lastError, /2026-03-01/);
  w.svc.recurringTimerTick(); w.svc.recurringTimerTick();
  assert.equal((w.db.prepare('SELECT COUNT(*) AS n FROM recurring_timer_runs').get() as any).n, 1, 'the same problem is written down once');
  w.svc.setCustomerArchived(w.cust.id, false);
  const fixed = w.svc.recurringTimerTick();
  assert.deepEqual([fixed.created, fixed.failed], [2, 0]);
  assert.equal(w.timer().lastRun.status, 'ok');
  healthy(w.svc);
});

test('if the owner who switched it on is no longer an active owner, nothing is created and the screen says so', () => {
  const w = company('2026-04-15');
  const olive = w.svc.createUser({ username: 'olive', role: 'owner', password: PW }, OWNER_PW) as any;
  w.svc.createRecurring(w.template({ startDate: '2026-04-01' }));
  w.svc.as(olive.id, () => w.svc.setRecurringTimer({ enabled: true }));
  assert.equal(w.timer().enabledBy.id, olive.id);
  w.db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(olive.id);
  const r = w.svc.recurringTimerTick();
  assert.deepEqual([r.ran, r.reason], [false, 'stopped']);
  assert.equal((w.svc.listInvoices({ status: 'draft' }) as any[]).length, 0);
  assert.match(w.timer().stopped, /no longer an active owner/);
  assert.equal(w.timer().lastRun.status, 'stopped');
  w.svc.recurringTimerTick();
  assert.equal((w.db.prepare('SELECT COUNT(*) AS n FROM recurring_timer_runs').get() as any).n, 1);
  w.svc.setRecurringTimer({ enabled: true }); // the remaining owner takes it over
  assert.equal(w.timer().stopped, null);
  assert.equal(w.svc.recurringTimerTick().created, 1);
});

test('the record of runs can never be changed, and its counts must add up', () => {
  const w = company('2026-04-15');
  w.svc.createRecurring(w.template({ startDate: '2026-04-01' }));
  w.svc.setRecurringTimer({ enabled: true });
  w.svc.recurringTimerTick();
  assert.throws(() => w.db.prepare("UPDATE recurring_timer_runs SET created = 9, posted = 9").run(), /cannot be changed/);
  assert.throws(() => w.db.prepare('DELETE FROM recurring_timer_runs').run(), /cannot be deleted/);
  const ins = (status: string, c: number, p: number, d: number, f: number, msg = 'm') =>
    w.db.prepare("INSERT INTO recurring_timer_runs(id, at, authorized_by, status, created, posted, drafted, failed, message, detail) VALUES (?, 'x', 'user-owner', ?, ?, ?, ?, ?, ?, '{}')").run(`id${Math.random()}`, status, c, p, d, f, msg);
  assert.throws(() => ins('ok', 3, 1, 1, 0), /CHECK/, 'created must equal posted plus drafted');
  assert.throws(() => ins('ok', 0, 0, 0, 2), /CHECK/, 'a run with failures is not "ok"');
  assert.throws(() => ins('stopped', 1, 1, 0, 0), /CHECK/);
  assert.throws(() => ins('stopped', 0, 0, 0, 0, ''), /CHECK/);
  assert.throws(() => ins('weird', 0, 0, 0, 0), /CHECK/);
});

test('the host looks only at open companies, one failure never stops another, and it can be stopped', async () => {
  const seen: string[] = [];
  const errors: string[] = [];
  const open = [
    { file: 'a.books', service: { recurringTimerTick: () => { seen.push('a'); } } },
    { file: 'b.books', service: { recurringTimerTick: () => { throw new Error('disk trouble'); } } },
    { file: 'c.books', service: { recurringTimerTick: () => { seen.push('c'); } } },
  ];
  tickRecurringEveryCompany(open, (file, message) => errors.push(`${file}: ${message}`));
  assert.deepEqual([seen, errors], [['a', 'c'], ['b.books: disk trouble']]);
  // a company that is closed, locked or not unlocked is not in the workspace's list at all, so it is never touched
  let list: typeof open = [];
  const calls: string[] = [];
  const stop = startRecurringTimer({ openServices: () => list }, (f, m) => calls.push(`${f}${m}`), 20, 5);
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual([seen.length, calls], [2, []], 'nothing open: nothing touched');
  list = [open[0]];
  await new Promise((r) => setTimeout(r, 80));
  assert.ok(seen.length > 2, 'an open company is looked at on the timer');
  stop();
  const n = seen.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(seen.length, n, 'stopped');
  // a workspace that fails to answer is reported, not thrown
  const stop2 = startRecurringTimer({ openServices: () => { throw new Error('no list'); } }, (f, m) => calls.push(m), 10, 5);
  await new Promise((r) => setTimeout(r, 40));
  stop2();
  assert.ok(calls.includes('no list'));
});

test('HTTP: the setting is read and changed on its own route (not taken for a template), and a draft can have a file attached right after it is made', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-timer-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Timer Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (res.headers.get('content-type') ?? '').includes('json') ? await res.json() as any : null };
  };
  const off = await call('GET', '/api/recurring/timer');
  assert.deepEqual([off.status, off.json.enabled, off.json.lastRun], [200, false, null]);
  assert.equal((await call('PUT', '/api/recurring/timer', { enabled: 'sometimes' })).status, 422);
  const on = await call('PUT', '/api/recurring/timer', { enabled: true });
  assert.deepEqual([on.status, on.json.enabled, on.json.enabledBy.id], [200, true, 'user-owner']);
  assert.equal((await call('GET', '/api/recurring/timer')).json.enabled, true);
  assert.equal((await call('GET', '/api/recurring')).status, 200);
  assert.equal((await call('PUT', '/api/recurring/timer', { enabled: false })).json.enabled, false);
  // a file is attached to each kind of draft right after the draft is saved, by the same route and rules as any file
  const acct = ((await call('GET', '/api/accounts')).json as any[]);
  const id = (c: string) => acct.find((a) => a.code === c).id;
  const PDF = Buffer.from('%PDF-1.4\n% test\n%%EOF\n').toString('base64');
  const cust = (await call('POST', '/api/customers', { name: 'C' })).json;
  const vend = (await call('POST', '/api/vendors', { name: 'V' })).json;
  const drafts: [string, any][] = [
    ['invoice', (await call('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'x', quantity: '1', unitPrice: '5', revenueAccountId: id('4000') }] })).json],
    ['credit_memo', (await call('POST', '/api/credit-memos', { customerId: cust.id, date: '2026-05-01', lines: [{ description: 'x', quantity: '1', unitPrice: '5', revenueAccountId: id('4000') }] })).json],
    ['bill', (await call('POST', '/api/bills', { vendorId: vend.id, billDate: '2026-05-01', lines: [{ description: 'x', quantity: '1', unitPrice: '5', accountId: id('6100') }] })).json],
    ['vendor_credit', (await call('POST', '/api/vendor-credits', { vendorId: vend.id, date: '2026-05-01', lines: [{ description: 'x', quantity: '1', unitPrice: '5', accountId: id('6100') }] })).json],
    ['journal_entry', (await call('POST', '/api/entries', { date: '2026-05-01', memo: 'm', lines: [{ accountId: id('6100'), debit: '5', credit: '0', memo: '' }, { accountId: id('1000'), debit: '0', credit: '5', memo: '' }] })).json],
  ];
  for (const [kind, d] of drafts) {
    assert.ok(d.id, `${kind} draft was made`);
    const a = await call('POST', '/api/attachments', { parentKind: kind, parentId: d.id, filename: 'scan.pdf', contentBase64: PDF });
    assert.equal(a.status, 200, `${kind}: ${JSON.stringify(a.json)}`);
    assert.equal(a.json.canDelete, true, 'removable while it is a draft');
  }
  const bad = await call('POST', '/api/attachments', { parentKind: 'invoice', parentId: drafts[0][1].id, filename: 'run.exe', contentBase64: Buffer.from('MZ....').toString('base64') });
  assert.deepEqual([bad.status, bad.json.error.code], [422, 'validation_failed']);
});
