// Plan addendum D4 (SEC-20, SEC-21): what a computer on the network can make the server read or do before it has signed in, and the places join
// attempts are counted against.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { createApp, DEVICE_REFUSALS_PER_MINUTE, PRE_SESSION_BODY } from '../src/server.ts';
import { createHub, HUB_PROTOCOL, joinSourceOf, makeJoinRequest } from '../src/hub.ts';
import { createServer, fetch } from './secure.ts';
import { removeDir } from './remove-dir.ts';

const PW = 'a long enough passphrase 1';
const FP = 'ab12cd34';

async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'books-netlim-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Limits Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW }); });
  const hub = createHub({ dir: join(dir, 'private') });
  ws.setHubMode(true); hub.setRunning(true, FP);
  const loop = createServer(createApp(ws, { withoutSecret: true, hub }));
  const net = createServer(createApp(ws, { hub, channel: 'network', allowedHosts: () => ['127.0.0.1'] }));
  const listen = (s: ReturnType<typeof createServer>) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const lp = await listen(loop), np = await listen(net);
  const L = (method: string, path: string, body?: unknown, token?: string) => fetch(`https://127.0.0.1:${lp}${path}`, { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const N = (method: string, path: string, o: { body?: string; device?: string; token?: string } = {}) => fetch(`https://127.0.0.1:${np}${path}`, {
    method, headers: { ...(o.body === undefined ? {} : { 'content-type': 'application/json' }), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.device ? { 'x-books-device': o.device } : {}), 'x-books-protocol': String(HUB_PROTOCOL) }, body: o.body,
  });
  const owner = (await (await L('POST', '/api/session/login', { username: 'owner', password: PW })).json() as any).token as string;
  const device = async (name: string) => {
    const c = await (await L('POST', '/api/devices/join-code', undefined, owner)).json() as any;
    const r = await (await N('POST', '/api/hub/join', { body: JSON.stringify(makeJoinRequest(c.code, FP, name)) })).json() as any;
    return r.credential as string;
  };
  return { ws, hub, L, N, device, done: () => { loop.close(); net.close(); ws.close(); removeDir(dir); } };
}

const filler = (n: number) => JSON.stringify({ username: 'bea', password: PW, padding: 'x'.repeat(n) });

test('SEC-20: from the network, a big upload with no sign-in is refused unread, and a small route reads only a small body', async () => {
  const w = await world();
  try {
  const device = await w.device('Bea laptop');
  const big = await w.N('POST', '/api/attachments', { device, body: JSON.stringify({ filler: 'x'.repeat(20_000_000) }) });
  assert.equal(big.status, 401, 'refused for want of a sign-in, not read and then judged too large');
  assert.equal(((await big.json()) as any).error.code, 'login_required');
  const medium = await w.N('POST', '/api/session/login', { device, body: filler(PRE_SESSION_BODY + 1000) });
  assert.equal(medium.status, 413, 'a sign-in is a few hundred bytes, never more than the small limit');
  const fine = await w.N('POST', '/api/session/login', { device, body: filler(100) });
  assert.equal(fine.status, 200, 'an ordinary sign-in still works');
  const token = ((await fine.json()) as any).token as string;
  const signedIn = await w.N('POST', '/api/session/login', { device, token, body: filler(PRE_SESSION_BODY + 1000) });
  assert.notEqual(signedIn.status, 413, 'a signed-in person is held to the ordinary limit, not the small one');
  const upload = await w.N('POST', '/api/attachments', { device, token, body: JSON.stringify({ parentKind: 'invoice', parentId: 'nope', filename: 'a.pdf', contentBase64: 'JVBERi0=' }) });
  assert.notEqual(upload.status, 401, 'a signed-in person may upload');
  } finally { w.done(); }
});

test('SEC-20: a paired computer that keeps causing refusals is told to slow down; others are not affected', async () => {
  const w = await world();
  try {
  const noisy = await w.device('Noisy'), calm = await w.device('Calm');
  let last = 0;
  for (let i = 0; i < DEVICE_REFUSALS_PER_MINUTE + 5; i++) last = (await w.N('GET', '/api/accounts', { device: noisy })).status; // 401: no sign-in
  assert.equal(last, 429);
  const again = await w.N('GET', '/api/accounts', { device: noisy });
  assert.equal(again.status, 429);
  assert.equal(((await again.json()) as any).error.code, 'slow_down');
  assert.equal((await w.N('GET', '/api/accounts', { device: calm })).status, 401, 'the other computer still gets its ordinary answer');
  assert.equal((await w.N('GET', '/api/hub/ping', { device: calm })).status, 200);
  } finally { w.done(); }
});

test('SEC-21: join attempts are counted per place: an IPv6 address counts as its /64, a mapped IPv4 as itself', () => {
  assert.equal(joinSourceOf('203.0.113.7'), '203.0.113.7');
  assert.equal(joinSourceOf('::ffff:203.0.113.7'), '203.0.113.7');
  assert.equal(joinSourceOf('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:0db8:0001:0002::/64');
  assert.equal(joinSourceOf('2001:db8:1:2::1'), '2001:0db8:0001:0002::/64');
  assert.equal(joinSourceOf('2001:DB8:1:2:ffff:ffff:ffff:ffff'), joinSourceOf('2001:db8:1:2::9'));
  assert.notEqual(joinSourceOf('2001:db8:1:3::1'), joinSourceOf('2001:db8:1:2::1'));
  assert.equal(joinSourceOf('fe80::1%en0'), 'fe80:0000:0000:0000::/64');
  assert.equal(joinSourceOf('::1'), '0000:0000:0000:0000::/64');
  assert.equal(joinSourceOf('local'), 'local');
});

test('SEC-21: moving between addresses of one IPv6 /64 does not escape a lock', () => {
  const hub = createHub({ dir: mkdtempSync(join(tmpdir(), 'books-hubsrc-')) });
  hub.setRunning(true, FP);
  hub.issueJoinCode();
  const wrong = makeJoinRequest('AAAAA-AAAAA', FP, 'x');
  let r: any;
  for (let i = 0; i < 5; i++) { hub.issueJoinCode(); r = hub.join(wrong, `2001:db8:9:9::${i + 1}`); }
  assert.equal(r.reason, 'wrong_code');
  assert.equal((hub.join(wrong, '2001:db8:9:9:ffff::77') as any).reason, 'locked', 'a different address in the same /64 is locked too');
  assert.notEqual((hub.join(wrong, '2001:db8:9:8::1') as any).reason, 'locked', 'another /64 is not');
});

test('SEC-21: a flood of made-up addresses cannot wash a lock away', () => {
  const hub = createHub({ dir: mkdtempSync(join(tmpdir(), 'books-hubflood-')) });
  hub.setRunning(true, FP);
  const wrong = makeJoinRequest('AAAAA-AAAAA', FP, 'x');
  for (let i = 0; i < 5; i++) { hub.issueJoinCode(); hub.join(wrong, '198.51.100.1'); }
  assert.equal((hub.join(wrong, '198.51.100.1') as any).reason, 'locked');
  for (let i = 0; i < 700; i++) hub.join(wrong, `192.0.2.${i % 250}-${i}`); // 700 different places
  assert.equal((hub.join(wrong, '198.51.100.1') as any).reason, 'locked', 'the lock on the first place is still there');
});

test('SEC-21: join codes have ten characters from the 31-letter alphabet, with no character favoured', () => {
  const hub = createHub({ dir: mkdtempSync(join(tmpdir(), 'books-hubcode-')) });
  hub.setRunning(true, FP);
  const seen = new Map<string, number>();
  for (let i = 0; i < 4000; i++) {
    const c = hub.issueJoinCode().code;
    assert.match(c, /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/);
    for (const ch of c.replace('-', '')) seen.set(ch, (seen.get(ch) ?? 0) + 1);
  }
  assert.equal(seen.size, 31, 'all 31 characters appear');
  const counts = [...seen.values()];
  const mean = 40_000 / 31;
  assert.ok(Math.max(...counts) < mean * 1.15 && Math.min(...counts) > mean * 0.85, `counts stay near ${Math.round(mean)}: ${Math.min(...counts)}..${Math.max(...counts)}`);
});
