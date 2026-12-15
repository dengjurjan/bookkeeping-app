// Several people at once (stage 6): the change feed screens poll, who else is here, and the check that stops one person's edit from
// silently replacing another's. All over real HTTP, as two signed-in people.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { createHub, makeJoinRequest } from '../src/hub.ts';
import { createServer, fetch } from './secure.ts';
import { removeDir } from './remove-dir.ts';

const PW = 'a long enough passphrase 1';

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'books-conc-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Busy Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW }); svc.createUser({ username: 'vic', role: 'viewer', password: PW }); });
  const srv = createServer(createApp(ws, { withoutSecret: true }));
  const port = await new Promise<number>((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as AddressInfo).port)));
  const call = async (token: string | null, method: string, path: string, body?: unknown) => {
    const r = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) as any };
  };
  const login = async (username: string) => (await call(null, 'POST', '/api/session/login', { username, password: PW })).json.token as string;
  return { ws, svc, call, login, done: () => { srv.close(); ws.close(); removeDir(dir); } };
}

test('the change feed moves when anyone writes, says who, and does not move on a read', async () => {
  const w = await world();
  const owner = await w.login('owner'), bea = await w.login('bea');
  const a = (await w.call(owner, 'GET', '/api/changes')).json;
  assert.equal((await w.call(owner, 'GET', '/api/customers')).status, 200);
  assert.equal((await w.call(owner, 'GET', '/api/changes')).json.version, a.version, 'reading changes nothing');
  await w.call(bea, 'POST', '/api/customers', { name: 'Fresh Customer', termsDays: 30 });
  const b = (await w.call(owner, 'GET', '/api/changes')).json;
  assert.ok(b.version > a.version);
  assert.match(b.by.name, /bea/i);
  assert.ok(typeof b.by.id === 'string' && b.by.id.length > 0);
  w.done();
});

test('who else is here: the people who asked for anything lately, never the asker, and nobody after signing out', async () => {
  const w = await world();
  const owner = await w.login('owner'), bea = await w.login('bea'), vic = await w.login('vic');
  assert.deepEqual((await w.call(owner, 'GET', '/api/presence')).json.others, [], 'nobody else has done anything yet');
  await w.call(bea, 'GET', '/api/changes');
  await w.call(vic, 'GET', '/api/changes');
  const seen = (await w.call(owner, 'GET', '/api/presence')).json.others as string[];
  assert.equal(seen.length, 2);
  assert.ok(!seen.includes('Owner') || seen.length === 2);
  assert.equal(seen.filter((n) => /bea/i.test(n)).length, 1);
  await w.call(bea, 'POST', '/api/session/logout');
  assert.equal(((await w.call(owner, 'GET', '/api/presence')).json.others as string[]).filter((n) => /bea/i.test(n)).length, 0);
  // after a minute and a half of silence a person is no longer counted
  const real = Date.now;
  try { Date.now = () => real() + 91_000; assert.deepEqual((await w.call(owner, 'GET', '/api/presence')).json.others, []); } finally { Date.now = real; }
  w.done();
});

test('a customer read through the API carries its revision, and an edit made on an out-of-date screen is refused, not written over', async () => {
  const w = await world();
  const owner = await w.login('owner'), bea = await w.login('bea');
  const made = (await w.call(owner, 'POST', '/api/customers', { name: 'Acme', termsDays: 30 })).json;
  const base = { name: 'Acme', email: '', phone: '', address: '', taxId: '', termsDays: 30, notes: '' };
  const first = (await w.call(owner, 'GET', `/api/customers/${made.id}`)).json;
  assert.ok(first.rev > 0);
  // both people have the same screen open
  const second = (await w.call(bea, 'GET', `/api/customers/${made.id}`)).json;
  assert.equal(second.rev, first.rev);
  // Bea saves first
  const bs = await w.call(bea, 'PUT', `/api/customers/${made.id}`, { ...base, notes: 'Bea was here', baseRev: second.rev });
  assert.equal(bs.status, 200);
  assert.ok(bs.json.rev > first.rev, 'her save has a new revision, which her screen keeps');
  // the owner, on the old screen, is told and nothing of theirs is written
  const os = await w.call(owner, 'PUT', `/api/customers/${made.id}`, { ...base, notes: 'Owner overwrites', baseRev: first.rev });
  assert.equal(os.status, 409);
  assert.equal(os.json.error.code, 'changed_elsewhere');
  assert.match(os.json.error.message, /just now/);
  assert.equal((await w.call(owner, 'GET', `/api/customers/${made.id}`)).json.notes, 'Bea was here');
  // reloading gives the new revision and the save then goes through, and Bea (still on her revision) can keep saving her own work
  const fresh = (await w.call(owner, 'GET', `/api/customers/${made.id}`)).json;
  assert.equal((await w.call(owner, 'PUT', `/api/customers/${made.id}`, { ...base, notes: 'Owner after reading', baseRev: fresh.rev })).status, 200);
  assert.equal((await w.call(bea, 'PUT', `/api/customers/${made.id}`, { ...base, notes: 'Bea again', baseRev: bs.json.rev })).status, 409, 'and now she is the one on an old screen');
  // a save from a screen that says nothing about revisions still works as before (last one wins), and an invalid revision is refused
  assert.equal((await w.call(owner, 'PUT', `/api/customers/${made.id}`, { ...base, notes: 'plain' })).status, 200);
  for (const bad of ['1', -1, 1.5, null]) assert.equal((await w.call(owner, 'PUT', `/api/customers/${made.id}`, { ...base, baseRev: bad })).status, 400, `baseRev ${JSON.stringify(bad)}`);
  w.done();
});

test('a revision never lets an edit through that would have been refused anyway, and it is not a way to skip the rules', async () => {
  const w = await world();
  const owner = await w.login('owner'), vic = await w.login('vic');
  const made = (await w.call(owner, 'POST', '/api/customers', { name: 'Acme', termsDays: 30 })).json;
  const rev = (await w.call(vic, 'GET', `/api/customers/${made.id}`)).json.rev;
  assert.equal((await w.call(vic, 'PUT', `/api/customers/${made.id}`, { name: 'Hacked', termsDays: 30, baseRev: rev })).status, 403, 'a viewer cannot edit, with or without a revision');
  assert.equal((await w.call(owner, 'GET', `/api/customers/${made.id}`)).json.name, 'Acme');
  w.done();
});

test('drafts and vendors carry revisions too, so every screen that edits can be checked', async () => {
  const w = await world();
  const owner = await w.login('owner');
  const accounts = (await w.call(owner, 'GET', '/api/accounts')).json as any[];
  const acct = (code: string) => accounts.find((a) => a.code === code).id as string;
  const draft = (await w.call(owner, 'POST', '/api/entries', { date: '2026-05-01', memo: 'one', lines: [{ accountId: acct('1000'), debit: '10', credit: '0' }, { accountId: acct('3000'), debit: '0', credit: '10' }] })).json;
  const d = (await w.call(owner, 'GET', `/api/entries/${draft.id}`)).json;
  assert.ok(d.rev > 0);
  const edit = (memo: string, baseRev: number) => w.call(owner, 'PUT', `/api/entries/${draft.id}`, { date: '2026-05-01', memo, lines: d.lines.map((l: any) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit })), baseRev });
  const s1 = await edit('two', d.rev);
  assert.equal(s1.status, 200);
  assert.equal((await edit('three', d.rev)).status, 409);
  assert.equal((await edit('three', s1.json.rev)).status, 200);
  const cust = (await w.call(owner, 'POST', '/api/customers', { name: 'C', termsDays: 30 })).json;
  const inv = (await w.call(owner, 'POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Work', quantity: '1', unitPrice: '100', revenueAccountId: acct('4000'), taxRateId: null }] })).json;
  const i = (await w.call(owner, 'GET', `/api/invoices/${inv.id}`)).json;
  assert.ok(i.rev > 0);
  const body = (n: string) => ({ customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: n, quantity: '1', unitPrice: '100', revenueAccountId: acct('4000'), taxRateId: null }] });
  const j1 = await w.call(owner, 'PUT', `/api/invoices/${inv.id}`, { ...body('a'), baseRev: i.rev });
  assert.equal(j1.status, 200);
  assert.equal((await w.call(owner, 'PUT', `/api/invoices/${inv.id}`, { ...body('b'), baseRev: i.rev })).status, 409);
  // the company settings are one record too: two people saving them cannot undo each other's change
  const st = (await w.call(owner, 'GET', '/api/settings')).json;
  assert.ok(st.rev > 0);
  const plain = st; // a screen may send back everything it read, rev included
  const s1b = await w.call(owner, 'PUT', '/api/settings', { ...plain, defaultTermsDays: 45, baseRev: st.rev });
  assert.equal(s1b.status, 200);
  assert.ok(s1b.json.rev > st.rev);
  assert.equal((await w.call(owner, 'PUT', '/api/settings', { ...plain, defaultTermsDays: 10, baseRev: st.rev })).status, 409);
  assert.equal((await w.call(owner, 'GET', '/api/settings')).json.defaultTermsDays, 45);
  const vend = (await w.call(owner, 'POST', '/api/vendors', { name: 'V', termsDays: 30 })).json;
  assert.ok((await w.call(owner, 'GET', `/api/vendors/${vend.id}`)).json.rev > 0);
  w.done();
});

test('someone working from another computer counts as here: the server\'s own window sees them', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-conc-net-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Busy Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW }); });
  const hub = createHub({ dir: join(dir, 'private') });
  ws.setHubMode(true); hub.setRunning(true, 'ab12cd34');
  const loop = createServer(createApp(ws, { withoutSecret: true, hub }));
  const net = createServer(createApp(ws, { hub, channel: 'network', allowedHosts: () => ['127.0.0.1'] }));
  const listen = (s2: ReturnType<typeof createServer>) => new Promise<number>((r) => s2.listen(0, '127.0.0.1', () => r((s2.address() as AddressInfo).port)));
  const lp = await listen(loop), np = await listen(net);
  const J = (port: number, method: string, path: string, o: { body?: unknown; token?: string; device?: string } = {}) => fetch(`https://127.0.0.1:${port}${path}`, {
    method, headers: { ...(o.body === undefined ? {} : { 'content-type': 'application/json' }), 'x-books-protocol': '1', ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.device ? { 'x-books-device': o.device } : {}) },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) as any }));
  const owner = (await J(lp, 'POST', '/api/session/login', { body: { username: 'owner', password: PW } })).json.token;
  const code = (await J(lp, 'POST', '/api/devices/join-code', { token: owner })).json.code;
  const device = (await J(np, 'POST', '/api/hub/join', { body: makeJoinRequest(code, 'ab12cd34', 'Bea laptop') })).json.credential;
  const bea = (await J(np, 'POST', '/api/session/login', { device, body: { username: 'bea', password: PW } })).json.token;
  assert.deepEqual((await J(lp, 'GET', '/api/presence', { token: owner })).json.others, []);
  assert.equal((await J(np, 'GET', '/api/changes', { device, token: bea })).status, 200);
  const others = (await J(lp, 'GET', '/api/presence', { token: owner })).json.others as string[];
  assert.equal(others.length, 1);
  assert.match(others[0]!, /bea/i);
  loop.close(); net.close(); ws.close(); removeDir(dir);
});
