// Several companies open at once (MI-45): the one you work in is active, the others stay open and keep watching until the person closes them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp, tickEveryCompany } from '../src/server.ts';
import { lockPathOf } from '../src/lock.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const PW = 'correct horse battery staple';
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const world = () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-multi-'));
  const ws = createWorkspace({ dataDir: dir });
  return { dir, ws, done: () => { ws.close(); removeDir(dir); } };
};

test('opening a second company leaves the first open; the list says which are open and which is active', () => {
  const { ws, done } = world();
  const a = ws.create({ name: 'Business Co' }).file as string;
  const b = ws.create({ name: 'Personal Co' }).file as string;
  const files = ws.listFiles();
  assert.deepEqual(files.map((f) => [f.file, f.open, f.current]).sort(), [[a, true, false], [b, true, true]].sort());
  assert.deepEqual(ws.openServices().map((s) => s.file), [b, a], 'the active one first, then the ones watching');
  assert.equal(ws.info().open && ws.info().file, b);
  done();
});

test('each open company keeps its own books: nothing written in one shows in the other', () => {
  const { ws, done } = world();
  const a = ws.create({ name: 'Business Co' }).file as string;
  const [first] = ws.openServices();
  first.service.as('user-owner', () => first.service.createAccount({ code: '9100', name: 'Only in Business', type: 'expense' }));
  ws.create({ name: 'Personal Co' });
  assert.equal(ws.service!.listAccounts().some((x) => x.code === '9100'), false, 'the personal books never see it');
  ws.open({ file: a });
  assert.equal(ws.service!.listAccounts().some((x) => x.code === '9100'), true, 'and it is still there when you come back');
  done();
});

test('going back to an open company without a file password needs nothing more', () => {
  const { ws, done } = world();
  const a = ws.create({ name: 'Business Co' }).file as string;
  const svc = ws.service!;
  ws.create({ name: 'Personal Co' });
  ws.open({ file: a });
  assert.equal(ws.service, svc, 'the same engine that was left watching, not a second copy of the file');
  assert.equal(ws.info().open && ws.info().file, a);
  done();
});

test('an encrypted company left open still asks for its password to become active again, and wrong tries are counted', () => {
  const { ws, done } = world();
  const a = ws.create({ name: 'Secret Co', password: PW }).file as string;
  ws.create({ name: 'Other Co' });
  assert.equal(code(() => ws.open({ file: a })), 'password_required');
  assert.equal(code(() => ws.open({ file: a, password: 'wrong wrong wrong' })), 'wrong_password');
  assert.equal(ws.info().open && ws.info().file !== a, true, 'still on the other company');
  for (let i = 0; i < 4; i++) code(() => ws.open({ file: a, password: 'wrong wrong wrong' }));
  assert.equal(code(() => ws.open({ file: a, password: PW })), 'locked', 'five misses lock the file for a while, even though it is open');
  done();
});

test('the right password makes an open encrypted company active again', () => {
  const { ws, done } = world();
  const a = ws.create({ name: 'Secret Co', password: PW }).file as string;
  ws.create({ name: 'Other Co' });
  assert.equal(ws.open({ file: a, password: PW }).open, true);
  assert.equal(ws.info().open && ws.info().file, a);
  done();
});

test('closing a background company frees its file; the active one cannot be closed this way', () => {
  const { dir, ws, done } = world();
  const a = ws.create({ name: 'Business Co' }).file as string;
  const b = ws.create({ name: 'Personal Co' }).file as string;
  assert.equal(code(() => ws.closeBackground({ file: b })), 'company_active');
  assert.equal(code(() => ws.closeBackground({ file: 'nothing.books' })), 'not_open');
  assert.equal(code(() => ws.closeBackground({ file: '../x.books' })), 'validation_failed');
  assert.equal(code(() => ws.closeBackground({})), 'validation_failed');
  assert.ok(existsSync(lockPathOf(join(dir, a))));
  ws.closeBackground({ file: a });
  assert.ok(!existsSync(lockPathOf(join(dir, a))));
  assert.deepEqual(ws.openServices().map((s) => s.file), [b]);
  assert.equal(ws.listFiles().find((f) => f.file === a)!.open, false);
  assert.equal(ws.info().open && ws.info().file, b, 'the active company is undisturbed');
  done();
});

test('an encrypted company that was closed asks for its password like any other closed file', () => {
  const { ws, done } = world();
  const a = ws.create({ name: 'Secret Co', password: PW }).file as string;
  ws.create({ name: 'Other Co' });
  ws.closeBackground({ file: a });
  assert.equal(code(() => ws.open({ file: a })), 'password_required');
  assert.equal(ws.listFiles().find((f) => f.file === a)!.name, null, 'its name is hidden again');
  done();
});

test('a company that is open, active or watching, cannot be deleted', () => {
  const { ws, done } = world();
  const a = ws.create({ name: 'Business Co' }).file as string;
  const b = ws.create({ name: 'Personal Co' }).file as string;
  assert.equal(code(() => ws.remove({ file: a, confirm: 'Business Co' })), 'company_open');
  assert.equal(code(() => ws.remove({ file: b, confirm: 'Personal Co' })), 'company_open');
  ws.closeBackground({ file: a });
  assert.equal(code(() => ws.remove({ file: a, confirm: 'Business Co' })), 'no error');
  done();
});

test('a watching company whose lock is taken over is closed alone; the active one carries on', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-multi-lock-'));
  const ws = createWorkspace({ dataDir: dir, lock: { heartbeatMs: 25 } });
  const a = ws.create({ name: 'Watching Co' }).file as string;
  const b = ws.create({ name: 'Active Co' }).file as string;
  writeFileSync(lockPathOf(join(dir, a)), JSON.stringify({ machine: 'DESKTOP', pid: 5, since: new Date().toISOString(), token: 'other-token' }));
  await wait(150);
  assert.deepEqual(ws.openServices().map((s) => s.file), [b], 'only the one that lost its lock was closed');
  assert.equal(ws.info().open && ws.info().file, b);
  ws.close();
  removeDir(dir);
});

test('turning the network listener on is refused while any open company, watching or not, is unfit; nothing changes', () => {
  const { ws, done } = world();
  const a = ws.create({ name: 'Unfit Co' }).file as string; // no owner password
  ws.create({ name: 'Fit Co' });
  ws.service!.as('user-owner', () => ws.service!.setPassword('user-owner', { newPassword: PW }));
  assert.equal(code(() => ws.setHubMode(true)), 'hub_needs_passwords');
  assert.equal(ws.hubMode, false);
  ws.closeBackground({ file: a });
  ws.setHubMode(true);
  assert.equal(ws.hubMode, true);
  done();
});

test('over HTTP: a background company can be closed, the active one and an unknown one are refused', async (t) => {
  const { ws, done } = world();
  const a = ws.create({ name: 'Business Co' }).file as string;
  const b = ws.create({ name: 'Personal Co' }).file as string;
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); done(); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  assert.equal((await call('POST', '/api/company/close', { file: b })).status, 409);
  assert.equal((await call('POST', '/api/company/close', { file: 'nothing.books' })).status, 404);
  assert.equal((await call('GET', '/api/company/files')).json.find((f: any) => f.file === a).open, true);
  assert.equal((await call('POST', '/api/company/close', { file: a })).status, 200);
  assert.equal((await call('GET', '/api/company/files')).json.find((f: any) => f.file === a).open, false);
});

test('the mail monitor looks at every open company in turn, and one that fails does not stop the rest', async () => {
  const seen: string[] = []; const failed: string[] = [];
  await tickEveryCompany([
    { file: 'a.books', service: { mailTick: async () => { seen.push('a'); } } },
    { file: 'b.books', service: { mailTick: async () => { seen.push('b'); throw new Error('Microsoft said no'); } } },
    { file: 'c.books', service: { mailTick: async () => { seen.push('c'); } } },
  ], (file, message) => failed.push(`${file}: ${message}`));
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.deepEqual(failed, ['b.books: Microsoft said no']);
});

test('the mail monitor ticks every open company on its timer, skips a round still running, and one failure does not stop the others', async () => {
  const { startMailMonitor } = await import('../src/server.ts');
  const calls: string[] = [];
  let release: (() => void) | null = null;
  const errors: string[] = [];
  const all = [
    { file: 'a.books', service: { mailTick: async () => { calls.push('a'); throw new Error('boom'); } } },
    { file: 'b.books', service: { mailTick: () => { calls.push('b'); return new Promise<void>((r) => { release = r; }); } } },
  ];
  const timer = startMailMonitor({ openServices: () => all }, (f, m) => errors.push(`${f}:${m}`), 20);
  try {
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(errors, ['a.books:boom'], 'a failing company is reported once and the next company still ran');
    assert.deepEqual(calls, ['a', 'b'], 'while b is still running no second round starts');
    release!();
    await new Promise((r) => setTimeout(r, 120));
    assert.ok(calls.length >= 4, 'after it finishes the monitor goes on');
  } finally { clearInterval(timer); }
});
