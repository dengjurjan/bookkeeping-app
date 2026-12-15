// A3 of docs/PLAN-ADDENDUM.md (SEC-5): actions that could hand the company to someone else ask for the signed-in person's OWN password again.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { createSecretStore } from '../src/secrets.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const admin = { username: 'admin', firstName: 'Ada', lastName: 'Lovelace', password: 'an unrelated phrase of words 7' };
const FILE_PW = 'a different file phrase 55';
const keychain = { available: () => true, encrypt: (s: string) => Buffer.from(s, 'utf8'), decrypt: (b: Buffer) => b.toString('utf8') };

async function start(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'books-step-'));
  const ws = createWorkspace({ dataDir: dir, secrets: createSecretStore(join(dir, 'secrets.json'), keychain) });
  ws.create({ name: 'Step Co', owner: admin, password: FILE_PW });
  const server = createServer(createApp(ws, { secret: 's'.repeat(64) }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  let proof = '';
  const call = async (method: string, path: string, x: { body?: unknown; token?: string; confirm?: string } = {}) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, {
      method, headers: { 'x-books-secret': 's'.repeat(64), ...(proof ? { 'x-books-admin': proof } : {}), ...(x.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(x.token ? { authorization: `Bearer ${x.token}` } : {}), ...(x.confirm ? { 'x-books-confirm': x.confirm } : {}) },
      body: x.body === undefined ? undefined : JSON.stringify(x.body),
    });
    return { status: res.status, json: await res.json().catch(() => null) as any };
  };
  proof = (await call('POST', '/api/company/app-login', { body: { username: 'admin', password: admin.password } })).json.proof;
  const token = (await call('POST', '/api/session/login', { body: { username: 'admin', password: admin.password } })).json.token as string;
  return { call, token };
}
const errCode = (r: { json: any }) => r.json?.error?.code;

test('SEC-5: making an owner, promoting to owner and resetting another person\'s password need the caller\'s own password', async (t) => {
  const { call, token } = await start(t);
  const o = { role: 'owner', username: 'olga', password: 'purple tractor window 99' };
  assert.equal(errCode(await call('POST', '/api/users', { token, body: o })), 'step_up_required');
  assert.equal(errCode(await call('POST', '/api/users', { token, body: o, confirm: 'not my password at all' })), 'step_up_failed');
  assert.equal((await call('POST', '/api/users', { token, body: o, confirm: admin.password })).status, 200, 'with the right one it goes through');
  // a bookkeeper needs no step-up to be made, but promoting them does
  const b = await call('POST', '/api/users', { token, body: { role: 'bookkeeper', username: 'bob', password: 'purple tractor window 98' } });
  assert.equal(b.status, 200, 'creating a non-owner is not a step-up action');
  assert.equal(errCode(await call('PUT', `/api/users/${b.json.id}`, { token, body: { role: 'owner' } })), 'step_up_required');
  assert.equal((await call('PUT', `/api/users/${b.json.id}`, { token, body: { role: 'owner' }, confirm: admin.password })).status, 200);
  assert.equal((await call('PUT', `/api/users/${b.json.id}`, { token, body: { role: 'viewer' } })).status, 200, 'demoting is not a step-up action');
  assert.equal(errCode(await call('POST', `/api/users/${b.json.id}/password`, { token, body: { newPassword: 'another long phrase 1234' } })), 'step_up_required');
  assert.equal((await call('POST', `/api/users/${b.json.id}/password`, { token, body: { newPassword: 'another long phrase 1234' }, confirm: admin.password })).status, 200);
});

test('SEC-5: a full export, and enabling, changing or removing file encryption or open at start, need the caller\'s own password', async (t) => {
  const { call, token } = await start(t);
  assert.equal(errCode(await call('GET', '/api/export/full', { token })), 'step_up_required');
  assert.equal((await call('GET', '/api/export/full', { token, confirm: admin.password })).status, 200);
  const pw = { currentPassword: FILE_PW, newPassword: 'brand new file phrase 56' };
  assert.equal(errCode(await call('POST', '/api/company/password', { token, body: pw })), 'step_up_required');
  assert.equal(errCode(await call('POST', '/api/company/password/remove', { token, body: { currentPassword: FILE_PW } })), 'step_up_required');
  assert.equal(errCode(await call('POST', '/api/company/auto-unlock', { token, body: { enabled: true, password: FILE_PW } })), 'step_up_required');
  assert.equal((await call('POST', '/api/company/auto-unlock', { token, body: { enabled: true, password: FILE_PW }, confirm: admin.password })).status, 200);
  assert.equal((await call('POST', '/api/company/password', { token, body: pw, confirm: admin.password })).status, 200);
  assert.equal((await call('POST', '/api/company/password/remove', { token, body: { currentPassword: pw.newPassword }, confirm: admin.password })).status, 200);
});

test('SEC-5: wrong confirmations are counted and lock the person like wrong sign-ins', async (t) => {
  const { call, token } = await start(t);
  for (let i = 0; i < 5; i++) assert.equal(errCode(await call('GET', '/api/export/full', { token, confirm: 'wrong wrong wrong ' + i })), 'step_up_failed');
  const r = await call('GET', '/api/export/full', { token, confirm: admin.password });
  assert.equal(r.status, 429, 'even the right password waits');
  assert.equal(errCode(r), 'locked');
});
