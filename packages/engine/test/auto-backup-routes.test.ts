// Automatic backups through the real engine: who may see and change them, and the safety copies around a period close and a restore (stage 8).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { createServer, fetch } from './secure.ts';
import { removeDir } from './remove-dir.ts';

const PW = 'a long enough passphrase 1';

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'books-autoroutes-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Backup Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => {
    svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null);
    svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW });
    svc.createUser({ username: 'vic', role: 'viewer', password: PW });
  });
  const app = createServer(createApp(ws, { withoutSecret: true }));
  const port = await new Promise<number>((r) => app.listen(0, '127.0.0.1', () => r((app.address() as AddressInfo).port)));
  const call = (method: string, path: string, token?: string, body?: unknown) => fetch(`https://127.0.0.1:${port}${path}`, {
    method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) as any }));
  const login = async (u: string) => (await call('POST', '/api/session/login', undefined, { username: u, password: PW })).json.token as string;
  return { ws, svc, call, login, dir, done: () => { app.close(); ws.close(); removeDir(dir); } };
}

test('only the owner sees or changes the backup choices, and a refused change changes nothing', async () => {
  const w = await world();
  const [owner, bea, vic] = [await w.login('owner'), await w.login('bea'), await w.login('vic')];
  for (const t of [bea, vic, undefined]) {
    for (const [m, p, b] of [['GET', '/api/company/backup-settings'], ['PUT', '/api/company/backup-settings', { tiers: { daily: 3, weekly: 1, quarterly: 1, annual: 1 } }], ['POST', '/api/company/backup-settings/preview', { tiers: { daily: 3, weekly: 1, quarterly: 1, annual: 1 } }], ['DELETE', '/api/company/backups/safety/x.books']] as const) {
      const r = await w.call(m, p, t, b);
      assert.ok([401, 403].includes(r.status), `${m} ${p} for ${t === bea ? 'a bookkeeper' : t === vic ? 'a viewer' : 'nobody'} -> ${r.status}`);
    }
  }
  const s = await w.call('GET', '/api/company/backup-settings', owner);
  assert.deepEqual(s.json.tiers, { daily: 7, weekly: 4, quarterly: 4, annual: 7 });
  assert.equal((await w.call('PUT', '/api/company/backup-settings', owner, { tiers: { daily: 0, weekly: 1, quarterly: 1, annual: 1 } })).status, 422);
  assert.deepEqual((await w.call('GET', '/api/company/backup-settings', owner)).json.tiers, { daily: 7, weekly: 4, quarterly: 4, annual: 7 });
  assert.equal((await w.call('PUT', '/api/company/backup-settings', owner, { tiers: { daily: 3, weekly: 1, quarterly: 1, annual: 1 } })).json.tiers.daily, 3);
  assert.equal((await w.call('POST', '/api/company/backup-settings/preview', owner, { tiers: { daily: 1, weekly: 0, quarterly: 0, annual: 0 } })).status, 200);
  w.done();
});

test('closing a period makes a safety copy first, checks the books after, and a refused close leaves no copy behind', async () => {
  const w = await world();
  const owner = await w.login('owner');
  assert.equal((await w.call('POST', '/api/periods/2099-01/close', owner)).status, 422, 'a period that has not ended is refused');
  assert.equal((await w.call('GET', '/api/company/backup-settings', owner)).json.safety.length, 0, 'the refused close left no copy');
  assert.equal((await w.call('POST', '/api/periods/2020-01/close', await w.login('bea'))).status, 403);
  assert.equal((await w.call('GET', '/api/company/backup-settings', owner)).json.safety.length, 0, 'a refused person costs nothing');
  const closed = await w.call('POST', '/api/periods/2020-01/close', owner);
  assert.equal(closed.status, 200);
  const s = (await w.call('GET', '/api/company/backup-settings', owner)).json;
  assert.equal(s.safety.length, 1);
  assert.equal(s.safety[0].reason, 'period_close');
  assert.equal(s.safety[0].healthOk, true, 'the books were checked by themselves straight after');
  const list = (await w.call('GET', '/api/company/backups', owner)).json as { file: string; kind: string; reason?: string }[];
  const copy = list.find((b) => b.kind === 'safety')!;
  assert.equal(copy.file, s.safety[0].file);
  assert.equal(copy.reason, 'period_close');
  // the owner can remove it, and it goes
  assert.equal((await w.call('DELETE', `/api/company/backups/safety/${encodeURIComponent(copy.file)}`, owner)).status, 200);
  assert.ok(!existsSync(join(w.dir, 'backups', copy.file)));
  assert.equal((await w.call('DELETE', `/api/company/backups/safety/${encodeURIComponent('Backup Co.books')}`, owner)).status, 404, 'only a safety copy can be removed this way');
  w.done();
});

test('the automatic backup is listed as automatic, a manual one as manual, and a restore keeps the open company as a safety copy', async () => {
  const w = await world();
  const owner = await w.login('owner');
  const made = w.ws.auto.run();
  assert.ok(made.made);
  const manual = (await w.call('POST', '/api/company/backups', owner)).json.file as string;
  const list = (await w.call('GET', '/api/company/backups', owner)).json as { file: string; kind: string }[];
  assert.equal(list.find((b) => b.file === made.made)!.kind, 'automatic');
  assert.equal(list.find((b) => b.file === manual)!.kind, 'manual');
  const restored = await w.call('POST', '/api/company/restore', owner, { backup: manual, name: 'Restored Co' });
  assert.equal(restored.status, 200);
  const after = (await w.call('GET', '/api/company/backups', owner)).json as { file: string; kind: string; reason?: string }[];
  assert.ok(after.some((b) => b.kind === 'safety' && b.reason === 'restore'), 'the company that was open is kept as it was');
  w.done();
});
