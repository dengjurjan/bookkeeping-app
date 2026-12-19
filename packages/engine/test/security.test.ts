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
  const harmless = /\/(preview|suggest|void-check|unapply-check|logout|login)$|^\/api\/presence\/viewing$|^\/api\/import\/[a-z_]+\/preview$|^\/api\/(session|company\/(new|open|recover|start|app-login))|^\/api\/tax\/(report|return-report|return-export|return-scenario|entries|document|export)$/; // the tax-year report asks with a body (it carries other companies' sign-ins) but only ever reads: tax-year.test.ts holds it to signed-in users of each company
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
    if (/^\/api\/(session|company\/(new|open|recover|start|app-login)$|company$|company\/files$)/.test(path) && !path.startsWith('/api/session/')) continue;
    if (path === '/api/session' || path === '/api/session/login') continue;
    if (path === '/api/app/mode') continue; // public on purpose: the screens ask which mode this is before anyone signs in; it says only that (see the next test)
    for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
      const r = await call(method, path, { body: method === 'GET' || method === 'DELETE' ? undefined : {} });
      if (![401, 404].includes(r.status)) open.push(`${method} ${path} -> ${r.status}`);
    }
  }
  assert.deepEqual(open, [], open.join('\n'));
  void ws;
});

test('the one address open before sign-in says only which mode this is, and only to a GET', async (t) => {
  const { call } = await start(t);
  const r = await call('GET', '/api/app/mode');
  assert.deepEqual([r.status, r.json], [200, { mode: 'standalone' }]);
  for (const method of ['POST', 'PUT', 'DELETE']) assert.ok([401, 404].includes((await call(method, '/api/app/mode', { body: method === 'DELETE' ? undefined : {} })).status), method);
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
  const form = await fetch(`https://127.0.0.1:${(await start(t)).port}/api/customers`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'name=x' });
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

// ---------------------------------------------------------------- second phase: who may touch whose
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

test('nobody below an owner can read or change another person, and a missing person looks the same as an existing one', async (t) => {
  const { call, ids, tokens, ownerTk } = await withPeople(t);
  const missing = 'user-does-not-exist';
  const gaps: string[] = [];
  for (const who of ['bookie', 'viewer1'] as const) {
    const token = tokens[who];
    for (const target of [ids.owner, ids.bookie2, missing]) {
      if (target === ids.bookie2 && who === 'bookie') { /* another bookkeeper: still somebody else */ }
      const tries: [string, string, unknown][] = [
        ['POST', `/api/users/${target}/password`, { newPassword: 'another long passphrase 7' }],
        ['POST', `/api/users/${target}/password`, {}],
        ['PUT', `/api/users/${target}`, { role: 'owner' }],
        ['PUT', `/api/users/${target}/profile`, { firstName: 'X', lastName: 'Y' }],
        ['PUT', `/api/users/${target}/avatar`, { contentType: 'image/png', contentBase64: 'AAAA' }],
        ['DELETE', `/api/users/${target}/avatar`, undefined],
        ['GET', `/api/users/${target}/avatar`, undefined],
        ['POST', `/api/users/${target}/sign-out`, {}],
      ];
      for (const [m, p, b] of tries) {
        const r = await call(m, p, { token, body: b });
        if (r.status !== 403) gaps.push(`${who}: ${m} ${p} -> ${r.status} ${r.json?.error?.code ?? ''}`);
      }
    }
  }
  assert.deepEqual(gaps, [], gaps.join('\n'));
  // the same person can still change their own things
  const own = await call('PUT', `/api/users/${ids.viewer1}/profile`, { token: tokens.viewer1, body: { firstName: 'Vic', lastName: 'Viewer' } });
  assert.equal(own.status, 200, JSON.stringify(own.json));
  void ownerTk;
});

test('a sign-in list and "sign out elsewhere" only ever concern the person asking', async (t) => {
  const { call, tokens } = await withPeople(t);
  const second = (await call('POST', '/api/session/login', { body: { username: 'bookie', password: 'a long enough passphrase' } })).json.token as string;
  const mine = (await call('GET', '/api/sessions', { token: tokens.bookie })).json as any[];
  assert.equal(mine.length, 2, 'both of my own sign-ins, and nobody else\'s');
  const out = await call('POST', '/api/sessions/sign-out-others', { token: tokens.bookie });
  assert.equal(out.json.ended, 1);
  assert.equal((await call('GET', '/api/invoices', { token: second })).status, 401, 'my other sign-in ended');
  assert.equal((await call('GET', '/api/invoices', { token: tokens.bookie2 })).status, 200, 'somebody else\'s sign-in is untouched');
  assert.equal((await call('GET', '/api/invoices', { token: tokens.viewer1 })).status, 200);
});

test('a bookkeeper can do bookkeeping but reaches none of the owner-only areas', async (t) => {
  const { call, tokens } = await withPeople(t);
  const token = tokens.bookie;
  const ownerOnly: [string, string, unknown][] = [
    ['GET', '/api/users', undefined], ['POST', '/api/users', { username: 'zed', role: 'viewer', password: 'a long enough passphrase' }],
    ['PUT', '/api/settings', { name: 'Hijacked' }], ['PUT', '/api/session/auto-sign-in', { userId: null }],
    ['GET', '/api/export/full', undefined], ['POST', '/api/export/full', {}], ['GET', '/api/company/backups', undefined], ['POST', '/api/company/backup', {}],
    ['POST', '/api/company/restore', { backup: 'x.books', name: 'x' }], ['GET', '/api/company/files', undefined],
    ['POST', '/api/company/new', { name: 'Another' }], ['POST', '/api/company/open', { file: 'x.books' }],
  ];
  const gaps: string[] = [];
  for (const [m, p, b] of ownerOnly) { const r = await call(m, p, { token, body: b }); if (r.status !== 403) gaps.push(`${m} ${p} -> ${r.status} ${r.json?.error?.code ?? ''}`); }
  assert.deepEqual(gaps, [], gaps.join('\n'));
  assert.equal((await call('GET', '/api/accounts', { token })).status, 200);
  assert.equal((await call('POST', '/api/customers', { token, body: { name: 'A customer' } })).status < 300, true);
});

// ---------------------------------------------------------------- second phase: injection, hostile input, hosting
test('hostile bodies and addresses on every route never crash the engine or leak a server error', async (t) => {
  const { call } = await start(t);
  const oid = (await call('GET', '/api/users')).json[0].id;
  await call('POST', `/api/users/${oid}/password`, { body: { newPassword: 'purple tractor window 99' } });
  await call('PUT', '/api/session/auto-sign-in', { body: { userId: null } });
  const token = (await call('POST', '/api/session/login', { body: { username: 'owner', password: 'purple tractor window 99' } })).json.token as string;
  const bodies: unknown[] = [null, [], 'str', 5, {}, { name: "x'); DROP TABLE users;--" }, { __proto__: { admin: true }, constructor: { prototype: { x: 1 } } }, JSON.parse('{"__proto__":{"polluted":1}}'),
    { amount: 1e308, quantity: -1, name: 'a'.repeat(100000) }, { lines: 'x', items: [[[[[]]]]], date: '2026-02-30', id: { $ne: 1 } }, { csv: '\0\0', name: '\u0000bad', email: ['a'] },
    { lines: Array.from({ length: 3000 }, () => ({ description: 'x', quantity: '1', unitPrice: '1' })) }];
  const bad: string[] = [];
  const evil = ["x'%20OR%201=1--", '..%2f..%2fetc%2fpasswd', '%00', 'a'.repeat(300), '%E0%A4%A', ';DROP'];
  const paths = allPaths();
  for (const p of paths) for (const method of ['GET', 'POST', 'PUT', 'DELETE']) {
    if (p === '/api/events') continue; // a live stream that stays open on purpose; its own tests are in live.test.ts
    if (/\/session\/(logout)$|sign-out|sign-out-others|company\/(new|open|restore|delete)|auto-sign-in/.test(p)) continue;
    for (const b of (method === 'GET' || method === 'DELETE' ? [undefined] : bodies)) {
      const r = await call(method, p, { token, body: b }).catch((e) => ({ status: -1, json: String(e) }));
      if (r.status >= 500 || r.status === -1) bad.push(`${method} ${p} ${JSON.stringify(b)?.slice(0, 40)} -> ${r.status} ${JSON.stringify((r as any).json)?.slice(0, 80)}`);
    }
    if (p.includes('/x')) for (const e of evil) {
      const q = p.replace(/\/x(?=\/|$)/g, '/' + e);
      for (const method2 of ['GET', 'POST', 'PUT', 'DELETE']) {
        const r = await call(method2, q, { token, body: method2 === 'GET' || method2 === 'DELETE' ? undefined : {} }).catch((er) => ({ status: -1, json: String(er) }));
        if (r.status >= 500 || r.status === -1) bad.push(`${method2} ${q} -> ${r.status} ${JSON.stringify((r as any).json)?.slice(0, 80)}`);
      }
    }
  }
  const users = (await call('GET', '/api/users', { token })).status;
  assert.equal(users, 200, 'the engine is still up and the tables still there afterwards');
  assert.deepEqual([...new Set(bad)].slice(0, 30), [], `${bad.length} server errors`);
});

function rawGet(port: number, path: string, headers: Record<string, string>): Promise<{ status: number; headers: Record<string, unknown>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path, method: 'GET', headers, setHost: false }, (res) => {
      let b = ''; res.on('data', (d) => (b += d)); res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: b }));
    });
    req.on('error', reject); req.end();
  });
}

test('a name that merely starts like localhost cannot reach the engine (DNS rebinding)', async (t) => {
  const { port } = await start(t);
  const bad: string[] = [];
  for (const host of ['evil.example.com', 'localhost.evil.com', 'localhost@evil.com', '127.0.0.1.evil.com', 'localhostx', '127.0.0.12', '[::2]', '', 'localhost:99999x', 'localhost evil']) {
    const r = await rawGet(port, '/api/session', { host });
    if (r.status !== 403) bad.push(`${JSON.stringify(host)} -> ${r.status}`);
  }
  assert.deepEqual(bad, []);
  for (const host of ['localhost', `localhost:${port}`, `127.0.0.1:${port}`]) assert.equal((await rawGet(port, '/api/session', { host })).status, 200, host);
});

test('every answer says not to guess its type, and errors and downloads do too', async (t) => {
  const { port, call } = await start(t);
  const host = `127.0.0.1:${port}`;
  for (const p of ['/api/session', '/api/nothing-here', '/api/export/csv/accounts', '/%2e%2e/%2e%2e/etc/passwd', '/api/accounts/%']) {
    const r = await rawGet(port, p, { host });
    assert.equal(r.headers['x-content-type-options'], 'nosniff', p);
  }
  void call;
});

test('the page server stays inside its folder whatever the address says', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-ui-'));
  const data = mkdtempSync(join(tmpdir(), 'books-data-'));
  const { writeFileSync, mkdirSync } = await import('node:fs');
  mkdirSync(join(dir, 'ui'));
  writeFileSync(join(dir, 'ui', 'index.html'), '<p>home</p>');
  writeFileSync(join(dir, 'secret.txt'), 'outside the folder');
  const ws = createWorkspace({ dataDir: data });
  const server = createServer(createApp(ws, { withoutSecret: true, uiDir: join(dir, 'ui') }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); removeDir(data); });
  const port = (server.address() as AddressInfo).port;
  const leaks: string[] = [];
  for (const p of ['/../secret.txt', '/%2e%2e/secret.txt', '/..%2fsecret.txt', '/%2e%2e%2fsecret.txt', '/....//secret.txt', '/ui/../secret.txt', '/%252e%252e/secret.txt', '/..\\secret.txt', '/%5c..%5csecret.txt', '/index.html%00.txt', '//etc/passwd']) {
    const r = await rawGet(port, p, { host: `127.0.0.1:${port}` });
    if (r.body.includes('outside the folder') || r.body.includes('root:')) leaks.push(`${p} -> ${r.status}`);
  }
  assert.deepEqual(leaks, []);
  assert.match((await rawGet(port, '/', { host: `127.0.0.1:${port}` })).body, /home/);
});
