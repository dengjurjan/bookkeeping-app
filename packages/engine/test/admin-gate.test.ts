// A1 of docs/PLAN-ADDENDUM.md (SEC-1): the start-up Administrator login is a gate in the engine, not only a screen. While an Administrator exists
// every file action (list, open, new, backups, restore, delete) needs the proof the start-up login hands out, even for the owner of the open company.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const admin = { username: 'admin', firstName: 'Ada', lastName: 'Lovelace', password: 'an unrelated phrase of words 7' };

async function start(t: { after: (f: () => void) => void }, o: { withAdmin?: boolean; clock?: () => Date } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'books-gate-'));
  const ws = createWorkspace({ dataDir: dir, ...(o.clock ? { clock: o.clock } : {}) });
  if (o.withAdmin !== false) { ws.create({ name: 'Alpha Co', owner: admin }); ws.create({ name: 'Beta Co', owner: admin }); ws.open({ file: 'alpha-co.books' }); }
  else ws.create({ name: 'Alpha Co' });
  const server = createServer(createApp(ws, { secret: 's'.repeat(64) }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, x: { body?: unknown; token?: string; proof?: string; confirm?: string } = {}) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, {
      method, headers: { 'x-books-secret': 's'.repeat(64), ...(x.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(x.token ? { authorization: `Bearer ${x.token}` } : {}), ...(x.proof ? { 'x-books-admin': x.proof } : {}), ...(x.confirm ? { 'x-books-confirm': x.confirm } : {}) },
      body: x.body === undefined ? undefined : JSON.stringify(x.body),
    });
    return { status: res.status, json: await res.json().catch(() => null) as any };
  };
  const login = async () => (await call('POST', '/api/session/login', { body: { username: admin.username, password: admin.password } })).json.token as string;
  const proofNow = async () => (await call('POST', '/api/company/app-login', { body: { username: admin.username, password: admin.password } })).json.proof as string;
  return { call, ws, login, proofNow };
}

const ACTIONS: [string, string, unknown][] = [
  ['GET', '/api/company/files', undefined], ['POST', '/api/company/new', { name: 'Planted Co' }], ['POST', '/api/company/open', { file: 'beta-co.books' }],
  ['GET', '/api/company/backups', undefined], ['POST', '/api/company/backups', {}], ['GET', '/api/company/backups/anything.books', undefined],
  ['POST', '/api/company/backups/import', { path: '/nowhere/x.books' }], ['POST', '/api/company/restore', { file: 'x.books' }], ['POST', '/api/company/delete', { file: 'beta-co.books', name: 'Beta Co' }],
];

test('SEC-1: with an Administrator, every file action is refused without the proof, even for the signed-in owner', async (t) => {
  const { call, login } = await start(t);
  const token = await login();
  for (const [m, p, b] of ACTIONS) {
    const r = await call(m, p, { token, body: b });
    assert.equal(r.status, 403, `${m} ${p}`);
    assert.equal(r.json?.error?.code, 'admin_required', `${m} ${p}`);
  }
  for (const bad of ['', 'x', 'A'.repeat(43), 'not-a-proof-at-all']) {
    assert.equal((await call('GET', '/api/company/files', { token, proof: bad || undefined })).status, 403, `proof "${bad.slice(0, 6)}"`);
  }
});

test('SEC-1: with the proof from the start-up login the same actions work, and the proof is the Administrator\'s only', async (t) => {
  const { call, login, proofNow } = await start(t);
  const token = await login();
  assert.equal((await call('POST', '/api/company/app-login', { body: { username: 'admin', password: 'wrong wrong wrong wrong' } })).status, 401, 'a wrong password gives no proof');
  const proof = await proofNow();
  assert.ok(proof && proof.length >= 40);
  assert.equal((await call('GET', '/api/company/files', { token, proof })).status, 200);
  const b = await call('POST', '/api/company/backups', { token, proof });
  assert.equal(b.status, 200);
  assert.equal((await call('GET', `/api/company/backups/${encodeURIComponent(b.json.file)}`, { token, proof })).status, 200, 'download with the proof');
  assert.equal((await call('GET', `/api/company/backups/${encodeURIComponent(b.json.file)}`, { token })).status, 403, 'and not without it');
  assert.equal((await call('POST', '/api/company/open', { token, proof, body: { file: 'beta-co.books', adminPassword: admin.password } })).status, 200);
});

test('SEC-1: an owner of one company, without the Administrator proof, cannot touch another company or the shared backups', async (t) => {
  const { call, login, proofNow } = await start(t);
  const token = await login();
  const proof = await proofNow();
  // a second owner of Alpha who knows only their own company password
  const made = await call('POST', '/api/users', { token, body: { username: 'olga', role: 'owner', password: 'purple tractor window 99' }, confirm: admin.password });
  assert.equal(made.status, 200);
  const olga = (await call('POST', '/api/session/login', { body: { username: 'olga', password: 'purple tractor window 99' } })).json.token as string;
  const copy = await call('POST', '/api/company/backups', { token, proof });
  for (const [m, p, b] of [['POST', '/api/company/open', { file: 'beta-co.books' }], ['POST', '/api/company/delete', { file: 'beta-co.books', name: 'Beta Co' }], ['GET', '/api/company/backups', undefined],
    ['GET', `/api/company/backups/${encodeURIComponent(copy.json.file)}`, undefined], ['POST', '/api/company/restore', { file: copy.json.file }]] as [string, string, unknown][])
    assert.equal((await call(m, p, { token: olga, body: b })).status, 403, `${m} ${p} as the second owner`);
  assert.equal((await call('GET', '/api/company/files', { token, proof })).json.some((f: any) => f.file === 'beta-co.books'), true, 'Beta still exists');
});

test('SEC-1: a proof ends after two idle hours and after twelve hours in all', async (t) => {
  let now = new Date('2026-12-14T10:00:00Z').getTime();
  const { call, login, proofNow, ws } = await start(t, { clock: () => new Date(now) });
  const token = await login();
  const p1 = await proofNow();
  now += 119 * 60_000; assert.equal((await call('GET', '/api/company/files', { token, proof: p1 })).status, 200, 'just inside two hours');
  now += 121 * 60_000; assert.equal((await call('GET', '/api/company/files', { token, proof: p1 })).status, 403, 'idle for over two hours');
  const p2 = await proofNow();
  for (let i = 0; i < 6; i++) { now += 110 * 60_000; await call('GET', '/api/company/files', { token, proof: p2 }); }
  now += 110 * 60_000; assert.equal((await call('GET', '/api/company/files', { token, proof: p2 })).status, 403, 'twelve hours in all, however active');
});

test('SEC-1: before an Administrator exists (first start) nothing is demanded, and info and close stay open to the company\'s own users', async (t) => {
  const { call } = await start(t, { withAdmin: false });
  assert.equal((await call('GET', '/api/company/files')).status, 200);
  const { call: call2, login, proofNow } = await start(t);
  const token = await login();
  assert.equal((await call2('GET', '/api/company', { token })).status, 200, 'info is not a file action');
  assert.ok(await proofNow());
});

test('SEC-1: recovering the Administrator with the seed ends every proof given before', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-gate-'));
  const ws = createWorkspace({ dataDir: dir });
  const { seed } = ws.startRecovery();
  ws.create({ name: 'Alpha Co', owner: admin });
  const server = createServer(createApp(ws, { secret: 's'.repeat(64) }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown, proof?: string, token?: string) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: { 'x-books-secret': 's'.repeat(64), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(proof ? { 'x-books-admin': proof } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) as any };
  };
  const token = (await call('POST', '/api/session/login', { username: admin.username, password: admin.password })).json.token as string;
  const old = (await call('POST', '/api/company/app-login', { username: admin.username, password: admin.password })).json.proof as string;
  assert.equal((await call('GET', '/api/company/files', undefined, old, token)).status, 200);
  assert.equal((await call('POST', '/api/company/recover', { seed, newPassword: 'brand new phrase of words 9' })).status, 200);
  const t2 = (await call('POST', '/api/session/login', { username: admin.username, password: 'brand new phrase of words 9' })).json.token as string;
  assert.equal((await call('GET', '/api/company/files', undefined, old, t2)).status, 403, 'the old proof no longer works');
  const fresh = (await call('POST', '/api/company/app-login', { username: admin.username, password: 'brand new phrase of words 9' })).json.proof as string;
  assert.equal((await call('GET', '/api/company/files', undefined, fresh, t2)).status, 200);
});
