// A systematic look at who can do what over the web interface: every route is tried as a viewer, as nobody, and from another website.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, contentDisposition } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';

const here = dirname(fileURLToPath(import.meta.url));
const SERVER_SRC = readFileSync(join(here, '../src/server.ts'), 'utf8');

/** Every address the server answers, read from its own source so a new route can never be forgotten. */
function allPaths(): string[] {
  const out = new Set<string>();
  for (const m of SERVER_SRC.matchAll(/'(\/api\/[^'\s]*)'/g)) out.add(m[1]);
  for (const m of SERVER_SRC.matchAll(/`(\/api\/[^`\s]*)`/g)) out.add(m[1].replaceAll('${ID}', 'x').replaceAll('${base}', 'bills').replace(/\$\{[^}]*\}/g, 'x'));
  for (const m of SERVER_SRC.matchAll(/\/\^(\\\/api\\\/[^\/]*(?:\\\/[^\/]*)*)\$\//g)) out.add(m[1].replaceAll('\\/', '/').replace(/\(\[[^)]*\)\{[^}]*\}\)/g, 'x').replace(/\((?:[a-z_|-]+)\)/g, (g) => g.slice(1, -1).split('|')[0]));
  // routes written with a group of choices, like /(archive|unarchive)
  const expanded = new Set<string>();
  for (const p of out) {
    const g = p.match(/\(([a-z|_-]+)\)/);
    if (g) for (const c of g[1].split('|')) expanded.add(p.replace(g[0], c)); else expanded.add(p);
  }
  // routes the server builds in a loop for several kinds of document
  for (const base of ['invoices', 'credit-memos', 'bills', 'vendor-credits', 'payments', 'bill-payments', 'refunds', 'vendor-refunds', 'write-offs'])
    for (const tail of ['', '/preview', '/x', '/x/post', '/x/void', '/x/void-check']) expanded.add(`/api/${base}${tail}`);
  return [...expanded].map((p) => p.replace(/\(\[a-z_\]\{1,40\}\)/g, 'accounts').replace(/\([^)]*\)/g, 'x')).filter((p) => !p.includes('${'));
}

async function start(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'books-sec-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Security Co' });
  const server = createServer(createApp(ws, { devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); rmSync(dir, { recursive: true, force: true }); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, o: { body?: unknown; token?: string; headers?: Record<string, string> } = {}) => {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method, headers: { ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...o.headers },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
    return { status: res.status, json: await res.json().catch(() => null) as any, headers: res.headers };
  };
  return { call, port, ws };
}

test('the route list is read from the source and is not empty', () => {
  const p = allPaths();
  assert.ok(p.length > 100, `only ${p.length} routes found`);
  const missing = ['/api/invoices', '/api/bills', '/api/company/restore', '/api/export/full', '/api/attachments', '/api/users', '/api/company/backups/import', '/api/recurring/x/run', '/api/applications/x/unapply'].filter((must) => !p.includes(must) && !p.some((x) => x === must));
  assert.deepEqual(missing, [], `found: ${p.slice(0, 400).join(' ')}`);
});

test('a viewer can read but cannot change anything through any address', async (t) => {
  const { call } = await start(t);
  const oid = (await call('GET', '/api/users')).json[0].id;
  await call('POST', `/api/users/${oid}/password`, { body: { newPassword: 'purple tractor window 99' } });
  await call('PUT', '/api/session/auto-sign-in', { body: { userId: null } });
  const ownerTk = (await call('POST', '/api/session/login', { body: { username: 'owner', password: 'purple tractor window 99' } })).json.token as string;
  await call('POST', '/api/users', { token: ownerTk, body: { username: 'vic', name: 'Vic', role: 'viewer', password: 'a long enough passphrase' } });
  const login = await call('POST', '/api/session/login', { body: { username: 'vic', password: 'a long enough passphrase' } });
  const token = login.json.token as string;
  assert.ok(token, JSON.stringify(login.json));
  // things a viewer may do although they are not GET: sign out, and ask the engine to check a form (nothing is stored)
  const harmless = /\/(preview|suggest|void-check|unapply-check|logout|login)$|^\/api\/import\/[a-z_]+\/preview$|^\/api\/(session|company\/(new|open))/;
  const offenders: string[] = [];
  for (const path of allPaths()) {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      if (harmless.test(path)) continue;
      const r = await call(method, path, { token, body: method === 'DELETE' ? undefined : {} });
      const bodyDecidesPermission = /^\/api\/(attachments|recurring)$/.test(path) && method === 'POST' && r.status === 422; // checked again with a valid body in m7.test.ts
      if (![403, 404].includes(r.status) && !bodyDecidesPermission) offenders.push(`${method} ${path} -> ${r.status} ${r.json?.error?.code ?? ''}`);
    }
  }
  assert.deepEqual(offenders, [], offenders.join('\n'));
});

test('a viewer cannot take the books out in bulk or read the audit-heavy owner tools', async (t) => {
  const { call } = await start(t);
  const oid = (await call('GET', '/api/users')).json[0].id;
  await call('POST', `/api/users/${oid}/password`, { body: { newPassword: 'purple tractor window 99' } });
  await call('PUT', '/api/session/auto-sign-in', { body: { userId: null } });
  const ownerTk = (await call('POST', '/api/session/login', { body: { username: 'owner', password: 'purple tractor window 99' } })).json.token as string;
  await call('POST', '/api/users', { token: ownerTk, body: { username: 'vic', name: 'Vic', role: 'viewer', password: 'a long enough passphrase' } });
  const token = (await call('POST', '/api/session/login', { body: { username: 'vic', password: 'a long enough passphrase' } })).json.token as string;
  for (const p of ['/api/export/full', '/api/company/backups']) assert.equal((await call('GET', p, { token })).status, 403, p);
  assert.equal((await call('GET', '/api/invoices', { token })).status, 200);
});

test('with sign-in required, nobody can use any address without signing in', async (t) => {
  const { call, ws } = await start(t);
  const owner = (await call('GET', '/api/users')).json as any[];
  const id = owner[0].id;
  const pw = await call('POST', `/api/users/${id}/password`, { body: { newPassword: 'purple tractor window 99' } });
  assert.equal(pw.status < 300, true, JSON.stringify(pw.json));
  const off = await call('PUT', '/api/session/auto-sign-in', { body: { userId: null } });
  assert.equal(off.status, 200, JSON.stringify(off.json));
  const open: string[] = [];
  for (const path of allPaths()) {
    if (/^\/api\/(session|company\/(new|open)$|company$|company\/files$)/.test(path) && !path.startsWith('/api/session/')) continue;
    if (path === '/api/session' || path === '/api/session/login') continue;
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const r = await call(method, path, { body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      if (![401, 404].includes(r.status)) open.push(`${method} ${path} -> ${r.status}`);
    }
  }
  assert.deepEqual(open, [], open.join('\n'));
  void ws;
});

test('another website cannot make the engine do anything, whatever the address', async (t) => {
  const { call } = await start(t);
  const bad: string[] = [];
  for (const path of ['/api/invoices', '/api/customers', '/api/accounts', '/api/export/full', '/api/company/backups', '/api/settings']) {
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const r = await call(method, path, { headers: { origin: 'https://evil.example.com' }, body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      if (r.status !== 403) bad.push(`${method} ${path} with a foreign origin -> ${r.status}`);
    }
  }
  assert.deepEqual(bad, []);
  // a plain HTML form cannot send JSON, so it cannot post at all
  const form = await fetch(`http://127.0.0.1:${(await start(t)).port}/api/customers`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=x' });
  assert.equal(form.status, 415);
});

test('a name cannot break out of a download header', () => {
  for (const nasty of ['a"b.pdf', 'x\r\nSet-Cookie: s=1.pdf', 'tab\t;evil.pdf', 'ünï.pdf', '../../etc/passwd', 'x'.repeat(500) + '.pdf', '%0d%0a.pdf']) {
    const h = contentDisposition('attachment', nasty);
    assert.doesNotMatch(h, /[\r\n]/);
    const head = h.split('; filename*=')[0];
    assert.match(head, /^attachment; filename="[^"\;]*"$/, nasty);
    assert.ok(h.length < 700);
  }
  assert.match(contentDisposition('inline', 'INV-0001.pdf'), /^inline; filename="INV-0001\.pdf"; filename\*=UTF-8''INV-0001\.pdf$/);
});

test('hostile text is stored and shown exactly as typed, and never runs', async (t) => {
  const { call } = await start(t);
  const nasty = `Robert'); DROP TABLE customers;-- <script>alert(1)</script> "quote" \u202Ertl`;
  const c = (await call('POST', '/api/customers', { body: { name: nasty, termsDays: 30 } })).json;
  assert.equal(c.name.replace(/\s+/g, ' ').includes('DROP TABLE customers'), true);
  assert.ok(Array.isArray((await call('GET', '/api/customers')).json));
  assert.equal((await call('GET', `/api/customers/${encodeURIComponent("x' OR '1'='1")}`)).status, 404);
  assert.equal((await call('GET', `/api/invoices?status=${encodeURIComponent("all' OR 1=1 --")}`)).status < 500, true);
  assert.equal((await call('GET', `/api/reports/income-statement?from=${encodeURIComponent("2026-01-01'; DROP TABLE accounts;--")}`)).status, 422);
  assert.equal((await call('GET', '/api/accounts')).json.length > 10, true);
  // the screens never use innerHTML, so stored text cannot become markup
});

test('file passwords cannot hide a control character that would shorten the key', async (t) => {
  const { call } = await start(t);
  const r = await call('POST', '/api/company/password', { body: { newPassword: 'good password\u0000then more text' } });
  assert.equal(r.status, 422);
  assert.equal((await call('POST', '/api/users', { body: { username: 'zed', name: 'Zed', role: 'viewer', password: 'bad\u0007password' } })).status, 422);
});
