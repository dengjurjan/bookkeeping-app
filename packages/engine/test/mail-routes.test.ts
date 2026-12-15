// A systematic look at who can do what over the web interface: every route is tried as a viewer, as nobody, and from another website.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, contentDisposition } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, request, fetch } from './secure.ts';


async function start(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'books-sec-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Security Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, o: { body?: unknown; token?: string; headers?: Record<string, string> } = {}) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, {
      method, headers: { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    return { status: res.status, json: await res.json().catch(() => null) as any, headers: res.headers };
  };
  return { call, port, ws };
}

async function withPeople(t: { after: (f: () => void) => void }) {
  const h = await start(t);
  const { call } = h;
  const oid = (await call('GET', '/api/users')).json[0].id as string;
  await call('POST', `/api/users/${oid}/password`, { body: { newPassword: 'purple tractor window 99' } });
  await call('PUT', '/api/session/auto-sign-in', { body: { userId: null } });
  const login = async (username: string, password: string) => (await call('POST', '/api/session/login', { body: { username, password } })).json.token as string;
  const ownerTk = await login('owner', 'purple tractor window 99');
  const PWD = 'a long enough passphrase';
  const ids: Record<string, string> = { owner: oid };
  for (const [u, role] of [['bookie', 'bookkeeper'], ['viewer1', 'viewer'], ['bookie2', 'bookkeeper']]) {
    ids[u] = (await call('POST', '/api/users', { token: ownerTk, body: { username: u, name: u, role, password: PWD } })).json.id as string;
  }
  return { ...h, ids, ownerTk, tokens: { bookie: await login('bookie', PWD), viewer1: await login('viewer1', PWD), bookie2: await login('bookie2', PWD) } };
}

// Mail intake rights, proved over the web interface (PLAN.md section 15.3 and MI-48): every mail address is tried as nobody, as a viewer, as a
// bookkeeper and as the owner. The engine checks the rights; this proves nothing can reach them by another door.
const ROUTES: [string, string, unknown?][] = [
  ['GET', '/api/mail/mailboxes'], ['GET', '/api/mail/documents'], ['POST', '/api/mail/signins', {}], ['POST', '/api/mail/mailboxes/x/approve'], ['POST', '/api/mail/mailboxes/x/access', {}],
  ['POST', '/api/mail/mailboxes/x/check'], ['POST', '/api/mail/mailboxes/x/disconnect'], ['POST', '/api/mail/mailboxes/x/hand-over', {}], ['GET', '/api/mail/mailboxes/x/senders'],
  ['POST', '/api/mail/mailboxes/x/senders', {}], ['GET', '/api/mail/mailboxes/x/held'], ['GET', '/api/mail/mailboxes/x/captures'], ['POST', '/api/mail/mailboxes/x/confirm', {}],
  ['POST', '/api/mail/mailboxes/x/reject', {}], ['POST', '/api/mail/captures/x/resolve', {}], ['POST', '/api/mail/captures/x/type', {}], ['GET', '/api/mail/outside-ai'],
  ['GET', '/api/mail/mailboxes/x/folders'], ['GET', '/api/mail/mailboxes/x/cleanup'], ['POST', '/api/mail/mailboxes/x/move', {}],
];

test('mail: nobody signed in gets nothing, a viewer gets no mail at all, a bookkeeper sees captured documents but manages no mailbox', async (t) => {
  const { call, tokens, ownerTk } = await withPeople(t);
  for (const [m, p, b] of ROUTES) {
    assert.equal((await call(m, p, { body: b })).status, 401, `nobody: ${m} ${p}`);
    const v = (await call(m, p, { token: tokens.viewer1, body: b })).status;
    assert.ok(v === 403 || v === 404, `viewer: ${m} ${p} answered ${v}`); // 404 only where the mailbox is looked up first, and never a success
    const o = (await call(m, p, { token: ownerTk, body: b })).status;
    assert.ok(o !== 401 && o !== 403, `owner: ${m} ${p} answered ${o}`);
  }
  // A bookkeeper (without the connector right) may read the captured documents and the outside-AI status, and is refused every mailbox right.
  const open = new Set(['GET /api/mail/documents', 'GET /api/mail/outside-ai']);
  const lookedUpFirst = new Set(['POST /api/mail/mailboxes/x/check', 'POST /api/mail/captures/x/resolve', 'POST /api/mail/captures/x/type']);
  for (const [m, p, b] of ROUTES) {
    const s = (await call(m, p, { token: tokens.bookie, body: b })).status;
    if (open.has(`${m} ${p}`)) assert.equal(s, 200, `bookkeeper: ${m} ${p}`);
    else if (!lookedUpFirst.has(`${m} ${p}`)) assert.equal(s, 403, `bookkeeper: ${m} ${p} answered ${s}`);
    else assert.ok(s !== 200, `bookkeeper: ${m} ${p} answered ${s}`);
  }
  assert.equal((await call('GET', '/api/mail/documents', { token: tokens.viewer1 })).status, 403, 'a viewer does not see captured documents (MI-48)');
});
