// Fixes from the preliminary audit (V03, V05, V07, V09, V13, V14): each one is pinned by a test that fails if it is undone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:http';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { sameOrigin } from '../src/origin.ts';
import { createApp, limitRequests } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { checkBuild } from '../../desktop/release-guard.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const read = (p: string) => readFileSync(join(here, p), 'utf8');

test('V09: an origin must match exactly, not just start the same way', () => {
  const o = 'http://127.0.0.1:5174';
  assert.equal(sameOrigin('http://127.0.0.1:5174/', o), true);
  assert.equal(sameOrigin('http://127.0.0.1:5174/app?x=1', o), true);
  assert.equal(sameOrigin('http://127.0.0.1:51740/', o), false, 'port 51740 is not port 5174');
  assert.equal(sameOrigin('http://127.0.0.1:5174.evil.test/', o), false);
  assert.equal(sameOrigin('http://127.0.0.1:5174@evil.test/', o), false); // secret-scan:allow
  assert.equal(sameOrigin('https://127.0.0.1:5174/', o), false, 'another scheme is another origin');
  assert.equal(sameOrigin('about:blank', o), false);
  assert.equal(sameOrigin('not a url', o), false);
});

test('V09: the shell trusts only the main frame of its own page', () => {
  const main = read('../../desktop/src/main.ts');
  assert.match(main, /sameOrigin\(e\.senderFrame\.url, origin\)/);
  assert.match(main, /e\.senderFrame === mainWindow\.webContents\.mainFrame/);
  assert.doesNotMatch(main, /senderFrame\.url\.startsWith/);
});


test('V14: a request from the same host but another scheme or port is refused', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'books-hard-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Hard Co' });
  const server = limitRequests(createServer(createApp(ws)));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); rmSync(dir, { recursive: true, force: true }); });
  const port = (server.address() as AddressInfo).port;
  const get = (origin?: string) => fetch(`http://127.0.0.1:${port}/api/session`, { headers: origin ? { origin } : {} }).then((r) => r.status);
  assert.equal(await get(), 200);
  assert.equal(await get(`http://127.0.0.1:${port}`), 200);
  assert.equal(await get(`https://127.0.0.1:${port}`), 403, 'https is not the http origin');
  assert.equal(await get(`http://127.0.0.1:${port + 1}`), 403);
  assert.equal(await get('http://evil.test'), 403);
  assert.equal(await get('null'), 403);

  // V05: a body that declares itself too big is refused before it is sent, and one that lies is cut off.
  const send = (headers: Record<string, string>, chunks: Buffer[]) => new Promise<{ status: number | null; closed: boolean }>((resolve) => {
    const req = request({ host: '127.0.0.1', port, method: 'POST', path: '/api/accounts', headers: { 'content-type': 'application/json', ...headers } }, (res) => {
      res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? null, closed: false }));
    });
    req.on('error', () => resolve({ status: null, closed: true }));
    for (const c of chunks) req.write(c);
    req.end();
  });
  const declared = await send({ 'content-length': String(5_000_000) }, [Buffer.from('{')]);
  assert.equal(declared.status, 413, 'the declared size alone is enough to refuse');
  const flood = await send({}, Array.from({ length: 40 }, () => Buffer.alloc(100_000, 120)));
  assert.ok(flood.status === 413 || flood.closed, 'a chunked body past twice the limit is refused or cut off');
});

test('V05: the engine puts time limits on how a request arrives', () => {
  const s = { headersTimeout: 0, requestTimeout: 0, keepAliveTimeout: 0 };
  limitRequests(s);
  assert.ok(s.headersTimeout > 0 && s.headersTimeout <= 30_000);
  assert.ok(s.requestTimeout > 0 && s.requestTimeout <= 300_000);
  assert.ok(s.keepAliveTimeout > 0 && s.keepAliveTimeout <= 10_000);
  assert.match(read('../src/server.ts'), /limitRequests\(createServer\(createApp\(workspace/, 'the standalone engine uses them');
  assert.match(read('../../desktop/src/main.ts'), /limitRequests\(createServer\(createApp\(/, 'and so does the desktop app');
});

test('V07: the standalone engine keeps no request log unless asked', () => {
  assert.match(read('../src/server.ts'), /devLog: process\.env\.BOOKS_DEV_LOG === '1'/);
  assert.doesNotMatch(read('../src/server.ts'), /createApp\(workspace, \{ devLog: true \}\)/);
  assert.match(read('../../../package.json'), /"engine": "BOOKS_DEV_LOG=1 node/, 'the development script still turns it on');
});

test('V13: a release must be signed and updates must come over https', () => {
  assert.deepEqual(checkBuild({ release: false, signing: false, updateUrl: undefined }), [], 'an unsigned development build is fine');
  assert.equal(checkBuild({ release: true, signing: false, updateUrl: 'https://updates.example.com' }).length, 1);
  assert.equal(checkBuild({ release: true, signing: true, updateUrl: undefined }).length, 1);
  assert.equal(checkBuild({ release: true, signing: true, updateUrl: 'https://updates.example.com/app' }).length, 0);
  assert.equal(checkBuild({ release: false, signing: false, updateUrl: 'http://updates.example.com' }).length, 1, 'plain http is never accepted');
  assert.equal(checkBuild({ release: false, signing: false, updateUrl: 'not a url' }).length, 1);
  assert.match(read('../../desktop/pack.mjs'), /checkBuild\(/);
  assert.match(read('../../../package.json'), /"desktop:release": ".*BOOKS_RELEASE=1/);
});

test('V03: company files and their leftovers can never be committed or packaged', () => {
  const ignore = read('../../../.gitignore').split('\n');
  for (const p of ['*.books', '*.books-*', '*.books.*', 'data/', '*.pem', '*.p12', '.env']) assert.ok(ignore.includes(p), `.gitignore must keep ${p}`);
  const script = read('../../../scripts/package-source.mjs');
  assert.match(script, /git\('archive'/, 'the source package is built from what git tracks');
  assert.match(script, /Refusing to package/);
});
