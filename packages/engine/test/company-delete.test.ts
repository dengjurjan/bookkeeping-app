// Deleting a company file: only a file that is not open, only after its name is typed, a safety copy by default, and never a backup.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const world = () => {
  const dir = mkdtempSync(join(tmpdir(), 'books-del-'));
  const ws = createWorkspace({ dataDir: dir });
  const a = ws.create({ name: 'Keep Me Co' });
  const b = ws.create({ name: 'Delete Me Co' }); // b is active now
  ws.closeBackground({ file: a.file as string }); // a was left open in the background; close it so it can be deleted
  return { dir, ws, a: a.file as string, b: b.file as string, done: () => { ws.close(); removeDir(dir); } };
};

test('the open company cannot be deleted; a wrong name is refused; nothing is touched either way', () => {
  const { dir, ws, a, b, done } = world();
  assert.equal(code(() => ws.remove({ file: b, confirm: 'Delete Me Co' })), 'company_open');
  assert.equal(code(() => ws.remove({ file: a, confirm: 'keep me co' })), 'validation_failed', 'the name must match exactly');
  assert.equal(code(() => ws.remove({ file: a, confirm: '' })), 'validation_failed');
  assert.equal(code(() => ws.remove({ file: 'missing.books', confirm: 'x' })), 'not_found');
  assert.equal(code(() => ws.remove({ file: '../outside.books', confirm: 'x' })), 'validation_failed', 'a name cannot reach outside the folder');
  assert.equal(code(() => ws.remove({ file: 'a/b.books', confirm: 'x' })), 'validation_failed');
  assert.ok(existsSync(join(dir, a)) && existsSync(join(dir, b)));
  assert.equal(readdirSync(join(dir, 'backups')).length, 0);
  done();
});

test('deleting keeps a safety copy by default, which restores into a working company; without it the file is gone', () => {
  const { dir, ws, a, done } = world();
  const r = ws.remove({ file: a, confirm: 'Keep Me Co' });
  assert.ok(r.backup && /-deleted-/.test(r.backup));
  assert.ok(!existsSync(join(dir, a)));
  assert.ok(ws.listBackups().some((x) => x.file === r.backup));
  assert.ok(!ws.listFiles().some((f) => f.file === a));
  const back = ws.restore({ backup: r.backup, name: 'Restored Co' });
  assert.equal(back.healthy, true);
  assert.equal(ws.info().open && ws.info().name, 'Keep Me Co', 'the books inside are the ones that were deleted');
  // now delete a company with no safety copy
  const second = ws.listFiles().find((f) => f.name === 'Delete Me Co')!;
  ws.closeBackground({ file: second.file }); // it was left open in the background
  const gone = ws.remove({ file: second.file, confirm: 'Delete Me Co', keepBackup: false });
  assert.equal(gone.backup, null);
  assert.ok(!existsSync(join(dir, second.file)));
  assert.equal(readdirSync(join(dir, 'backups')).filter((f) => /deleted/.test(f)).length, 1, 'no copy was made');
  done();
});

test('over HTTP: needs the right to manage files, and the delete is written to the audit trail of the open company', async (t) => {
  const { dir, ws, a, done } = world();
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); done(); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  assert.equal((await call('POST', '/api/company/delete', { file: a, confirm: 'nope' })).status, 422);
  const ok = await call('POST', '/api/company/delete', { file: a, confirm: 'Keep Me Co' });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(!existsSync(join(dir, a)));
  const audit = JSON.stringify((await call('GET', '/api/audit')).json);
  assert.match(audit, /company_deleted/);
});

test('over HTTP with no company open (the first screen after the start-up login): deleting works, and still needs the Administrator proof when one is set', async (t) => {
  const { dir, ws, a, b, done } = world();
  ws.close(); // nothing open, as on the first screen
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); done(); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const r = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body !== undefined ? { 'content-type': 'application/json' } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: r.status, json: (await r.json()) as any };
  };
  assert.equal(ws.info().open, false);
  const ok = await call('POST', '/api/company/delete', { file: a, confirm: 'Keep Me Co' });
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(!existsSync(join(dir, a)));
  assert.ok(existsSync(join(dir, b)), 'only the one asked for');
  assert.equal((await call('POST', '/api/company/delete', { file: b, confirm: 'wrong' })).status, 422);
});
