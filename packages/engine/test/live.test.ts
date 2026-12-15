// The live channel (stage 6b): server-sent events from the engine to every open window, and who has which record open.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { createHub, makeJoinRequest } from '../src/hub.ts';
import { createLive, MAX_STREAMS, MAX_STREAMS_PER_USER, RECORD_KEY } from '../src/live.ts';
import { createServer, fetch, request } from './secure.ts';
import { removeDir } from './remove-dir.ts';

const PW = 'a long enough passphrase 1';

// ---- the module on its own, with a pretend response ----
function pretend() {
  const wrote: string[] = [];
  const res: any = Object.assign(new EventEmitter(), { socket: { setNoDelay() {}, setTimeout() {} }, writeHead() { return res; }, write(s: string) { wrote.push(s); return true; }, end() { res.emit('close'); } });
  const req = new EventEmitter();
  const events = () => wrote.filter((w) => w.startsWith('event:')).map((w) => ({ event: /^event: (\w+)/.exec(w)![1]!, data: JSON.parse(/data: (.*)\n/.exec(w)![1]!) }));
  return { res: res as any, req: req as any, wrote, events, hangUp: () => { req.emit('close'); } };
}
const BEA = { id: 'u-bea', name: 'Bea' }, VIC = { id: 'u-vic', name: 'Vic' };
const TAB1 = 'tab-aaaaaaaa', TAB2 = 'tab-bbbbbbbb';

test('a window hears about a change once the audit trail moves, never about the state it started from', () => {
  let version = 5;
  const live = createLive({ version: () => ({ version, by: VIC }) });
  const a = pretend();
  assert.ok(live.attach(a.req, a.res, BEA, () => true));
  assert.deepEqual(a.events().map((e) => e.event), ['hello']);
  assert.equal(a.events()[0]!.data.version, 5);
  live.changed();
  assert.equal(a.events().length, 1, 'nothing changed');
  version = 6; live.changed();
  assert.deepEqual(a.events().slice(1), [{ event: 'change', data: { version: 6, by: VIC } }]);
  live.changed();
  assert.equal(a.events().length, 2, 'said once');
  a.hangUp();
});

test('working on a record: shown while someone types, not for just saying where the window is, and over after a few seconds', async () => {
  let clock = 1_000_000;
  const live = createLive({ version: () => ({ version: 1, by: null }), now: () => clock });
  const a = pretend(), b = pretend(); // Bea has her window open (a stream), Vic watches
  live.attach(a.req, a.res, BEA, () => true); live.attach(b.req, b.res, VIC, () => true);
  const state = () => ((b.events().at(-1)!.data as any).viewers['customers/abc'] as { id: string; editing: boolean }[]).map((u) => `${u.id}:${u.editing}`);
  live.view(BEA, TAB1, 'customers/abc');
  assert.deepEqual(state(), [`${BEA.id}:false`], 'opened is not working');
  assert.equal(live.view(BEA, TAB1, 'customers/abc', true), true);
  assert.deepEqual(state(), [`${BEA.id}:true`]);
  live.view(BEA, TAB1, 'customers/abc'); // the window saying where it is again must not keep "working" going
  assert.deepEqual(state(), [`${BEA.id}:true`]);
  clock += 9_000; live._tick();
  assert.deepEqual(state(), [`${BEA.id}:false`], 'a few seconds after the last keystroke it is over');
  live.view(BEA, TAB1, 'customers/abc', true);
  live.view(BEA, TAB1, 'invoices/x1'); // moving to another record carries no work along
  assert.deepEqual(((b.events().at(-1)!.data as any).viewers['invoices/x1'] as any[]).map((u) => u.editing), [false]);
  for (const bad of ['yes', 1, null, {}]) assert.equal(live.view(BEA, TAB1, 'customers/abc', bad), false, String(bad));
  a.hangUp(); b.hangUp();
});

test('who has what open: told to everyone when it changes, not when it does not, forgotten when the window goes or goes quiet', () => {
  let clock = 1_000_000;
  const live = createLive({ version: () => ({ version: 1, by: null }), now: () => clock });
  const a = pretend(), b = pretend();
  live.attach(a.req, a.res, BEA, () => true); live.attach(b.req, b.res, VIC, () => true);
  assert.equal(live.view(BEA, TAB1, 'customers/abc'), true);
  assert.deepEqual(b.events().at(-1), { event: 'viewers', data: { viewers: { 'customers/abc': [{ ...BEA, editing: false }] } } });
  const n = b.events().length;
  live.view(BEA, TAB1, 'customers/abc'); // the window saying it again changes nothing
  assert.equal(b.events().length, n);
  live.view(VIC, TAB2, 'customers/abc');
  assert.deepEqual((b.events().at(-1)!.data as any).viewers['customers/abc'], [{ ...BEA, editing: false }, { ...VIC, editing: false }]);
  live.view(BEA, TAB1, null);
  assert.deepEqual((b.events().at(-1)!.data as any).viewers['customers/abc'], [{ ...VIC, editing: false }]);
  // a window that stops saying it is forgotten after 45 seconds
  clock += 46_000; live._tick();
  assert.deepEqual((b.events().at(-1)!.data as any).viewers, {});
  // a window that is closed is forgotten at once
  live.view(BEA, TAB1, 'invoices/x1');
  a.hangUp();
  assert.deepEqual(live.viewers(), {});
  b.hangUp();
});

test('only real records, and only a handful per person', () => {
  const live = createLive({ version: () => ({ version: 1, by: null }) });
  const a = pretend(); live.attach(a.req, a.res, BEA, () => true);
  for (const bad of ['customers', 'customers/', 'x/1', 'customers/a b', '../etc/passwd', 'customers/' + 'a'.repeat(65), 5, undefined, {}]) assert.equal(live.view(BEA, TAB1, bad), false, String(bad));
  for (const tab of ['short', 'has space here', 5, null, undefined]) assert.equal(live.view(BEA, tab, 'customers/a'), false, String(tab));
  assert.ok(RECORD_KEY.test('credit-memos/abc-123') && RECORD_KEY.test('entries/' + 'f'.repeat(36)));
  for (let i = 0; i < 20; i++) assert.equal(live.view(BEA, `tab-${String(i).padStart(8, '0')}`, `customers/c${i}`), true);
  assert.equal(live.view(BEA, 'tab-99999999', 'customers/over'), false, 'the 21st window of one person');
  assert.equal(live.view(BEA, 'tab-00000000', 'customers/moved'), true, 'a window already counted may move');
  a.hangUp();
});

test('limits on streams: per person and in all; a stream whose sign-in ended does not count and is closed', () => {
  const live = createLive({ version: () => ({ version: 1, by: null }) });
  const mine = Array.from({ length: MAX_STREAMS_PER_USER }, () => pretend());
  for (const m of mine) assert.ok(live.attach(m.req, m.res, BEA, () => true));
  const extra = pretend();
  assert.equal(live.attach(extra.req, extra.res, BEA, () => true), false);
  assert.ok(live.attach(extra.req, extra.res, VIC, () => true), 'another person is not held back');
  let signedIn = true;
  const d = pretend(); live.attach(d.req, d.res, { id: 'u-dee', name: 'Dee' }, () => signedIn);
  signedIn = false; live.revalidate();
  assert.equal(live.users().some((u) => u.id === 'u-dee'), false);
  for (const m of mine) m.hangUp(); extra.hangUp();
  const many = Array.from({ length: MAX_STREAMS }, (_, i) => { const p = pretend(); assert.ok(live.attach(p.req, p.res, { id: `u${i}`, name: `U${i}` }, () => true)); return p; });
  const over = pretend();
  assert.equal(live.attach(over.req, over.res, { id: 'late', name: 'Late' }, () => true), false);
  many.forEach((m) => m.hangUp());
  assert.equal(live.streams, 0);
});

// ---- over real HTTPS ----
async function world() {
  const dir = mkdtempSync(join(tmpdir(), 'books-live-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Busy Co' });
  const svc = ws.service!;
  svc.as('user-owner', () => { svc.setPassword('user-owner', { newPassword: PW }); svc.setAutoSignIn(null); svc.createUser({ username: 'bea', role: 'bookkeeper', password: PW }); });
  const hub = createHub({ dir: join(dir, 'private') });
  ws.setHubMode(true); hub.setRunning(true, 'ab12cd34');
  const loop = createServer(createApp(ws, { withoutSecret: true, hub }));
  const net = createServer(createApp(ws, { hub, channel: 'network', allowedHosts: () => ['127.0.0.1'] }));
  const listen = (s: ReturnType<typeof createServer>) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as AddressInfo).port)));
  const lp = await listen(loop), np = await listen(net);
  const J = (port: number, method: string, path: string, o: { body?: unknown; token?: string; device?: string } = {}) => fetch(`https://127.0.0.1:${port}${path}`, {
    method, headers: { ...(o.body === undefined ? {} : { 'content-type': 'application/json' }), 'x-books-protocol': '1', ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.device ? { 'x-books-device': o.device } : {}) },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  }).then(async (r) => ({ status: r.status, json: await r.json().catch(() => null) as any }));
  const login = async (port: number, username: string, device?: string) => (await J(port, 'POST', '/api/session/login', { device, body: { username, password: PW } })).json.token as string;
  /** Opens the stream and keeps what arrives. */
  const stream = (port: number, o: { token?: string; device?: string }) => new Promise<{ status: number; type: string; events: { event: string; data: any }[]; ended: Promise<void>; close(): void; next(event: string, from?: number): Promise<any> }>((resolve) => {
    const events: { event: string; data: any }[] = [];
    const waiters: (() => void)[] = [];
    let buf = '';
    let endedResolve!: () => void;
    const ended = new Promise<void>((r) => { endedResolve = r; });
    const req = request({ host: '127.0.0.1', port, path: '/api/events', method: 'GET', headers: { 'x-books-protocol': '1', ...(o.token ? { authorization: `Bearer ${o.token}` } : {}), ...(o.device ? { 'x-books-device': o.device } : {}) } }, (res) => {
      res.setEncoding('utf8');
      res.on('data', (c: string) => {
        buf += c;
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const block = buf.slice(0, i); buf = buf.slice(i + 2);
          const m = /^event: (\w+)\ndata: (.*)$/s.exec(block);
          if (m) { events.push({ event: m[1]!, data: JSON.parse(m[2]!) }); waiters.splice(0).forEach((w) => w()); }
        }
      });
      res.on('end', endedResolve); res.on('close', endedResolve); res.on('error', endedResolve);
      const next = async (event: string, from = 0) => {
        const deadline = Date.now() + 4000;
        for (;;) {
          const hit = events.slice(from).find((e) => e.event === event);
          if (hit) return hit.data;
          if (Date.now() > deadline) throw new Error(`no ${event} event; got ${events.map((e) => e.event).join(',')}`);
          await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 200); });
        }
      };
      resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type']), events, ended, close: () => req.destroy(), next });
    });
    req.on('error', () => endedResolve());
    req.end();
  });
  return { dir, ws, svc, hub, lp, np, J, login, stream, done: () => { loop.close(); net.close(); ws.close(); removeDir(dir); } };
}

test('over HTTPS: signed-in windows get a stream, hear about changes by others at once, and see who has a record open', async () => {
  const w = await world();
  const owner = await w.login(w.lp, 'owner');
  // a stream needs a sign-in
  const anon = await w.stream(w.lp, {});
  assert.equal(anon.status, 401); anon.close();
  const s = await w.stream(w.lp, { token: owner });
  assert.equal(s.status, 200);
  assert.match(s.type, /^text\/event-stream/);
  const hello = await s.next('hello');
  assert.ok(hello.version > 0);
  // Bea works from the server's own window too; her save reaches the owner's stream
  const bea = await w.login(w.lp, 'bea');
  const made = (await w.J(w.lp, 'POST', '/api/customers', { token: bea, body: { name: 'Acme', termsDays: 30 } })).json;
  const change = await s.next('change');
  assert.ok(change.version > hello.version);
  assert.match(change.by.name, /bea/i);
  // Bea opens the customer: the owner is told, and told again when she leaves
  const mark = s.events.length;
  assert.equal((await w.J(w.lp, 'PUT', '/api/presence/viewing', { token: bea, body: { tab: 'tab-aaaaaaaa', record: `customers/${made.id}` } })).status, 200);
  const viewers = await s.next('viewers', mark);
  assert.match(viewers.viewers[`customers/${made.id}`][0].name, /bea/i);
  const mark2 = s.events.length;
  await w.J(w.lp, 'PUT', '/api/presence/viewing', { token: bea, body: { tab: 'tab-aaaaaaaa', record: null } });
  assert.deepEqual((await s.next('viewers', mark2)).viewers, {});
  // nonsense is refused
  assert.equal((await w.J(w.lp, 'PUT', '/api/presence/viewing', { token: bea, body: { tab: 'tab-aaaaaaaa', record: 'customers/../../x' } })).status, 422);
  assert.equal((await w.J(w.lp, 'PUT', '/api/presence/viewing', { body: { tab: 'tab-aaaaaaaa', record: null } })).status, 401);
  s.close(); await s.ended;
  w.done();
});

test('a stream ends when its sign-in ends, and a closed window is no longer "here"', async () => {
  const w = await world();
  const owner = await w.login(w.lp, 'owner'), bea = await w.login(w.lp, 'bea');
  const s = await w.stream(w.lp, { token: bea });
  await s.next('hello');
  assert.deepEqual(((await w.J(w.lp, 'GET', '/api/presence', { token: owner })).json.others as string[]).map((n) => n.toLowerCase()), ['bea'], 'an open stream counts as being here, though it asks for nothing');
  await w.J(w.lp, 'POST', '/api/session/logout', { token: bea });
  await Promise.race([s.ended, new Promise((_, r) => setTimeout(() => r(new Error('the stream stayed open after sign-out')), 4000))]);
  assert.deepEqual((await w.J(w.lp, 'GET', '/api/presence', { token: owner })).json.others, []);
  // an owner ending somebody's sign-ins ends their stream too
  const bea2 = await w.login(w.lp, 'bea');
  const s2 = await w.stream(w.lp, { token: bea2 });
  await s2.next('hello');
  const users = (await w.J(w.lp, 'GET', '/api/users', { token: owner })).json as any[];
  await w.J(w.lp, 'POST', `/api/users/${users.find((u) => u.username === 'bea').id}/sign-out`, { token: owner });
  await Promise.race([s2.ended, new Promise((_, r) => setTimeout(() => r(new Error('the stream stayed open after the owner ended the sign-in')), 4000))]);
  w.done();
});

test('over the network: the stream needs the device as well as the person, and ends when the device is removed', async () => {
  const w = await world();
  const owner = await w.login(w.lp, 'owner');
  const code = (await w.J(w.lp, 'POST', '/api/devices/join-code', { token: owner })).json.code;
  const device = (await w.J(w.np, 'POST', '/api/hub/join', { body: makeJoinRequest(code, 'ab12cd34', 'Bea laptop') })).json.credential as string;
  const bea = await w.login(w.np, 'bea', device);
  const noDevice = await w.stream(w.np, { token: bea });
  assert.equal(noDevice.status, 401); noDevice.close();
  const s = await w.stream(w.np, { token: bea, device });
  assert.equal(s.status, 200);
  await s.next('hello');
  // a change made at the server reaches the other computer
  const mark = s.events.length;
  await w.J(w.lp, 'POST', '/api/customers', { token: owner, body: { name: 'From the server', termsDays: 30 } });
  assert.ok(await s.next('change', mark));
  // the owner removes the computer: its stream ends
  const list = (await w.J(w.lp, 'GET', '/api/devices', { token: owner })).json.devices as { id: string }[];
  await w.J(w.lp, 'DELETE', `/api/devices/${list[0]!.id}`, { token: owner });
  await Promise.race([s.ended, new Promise((_, r) => setTimeout(() => r(new Error('the stream stayed open after the device was removed')), 4000))]);
  w.done();
});

test('a person can only hold so many streams open', async () => {
  const w = await world();
  const owner = await w.login(w.lp, 'owner');
  const open = [];
  for (let i = 0; i < MAX_STREAMS_PER_USER; i++) { const s = await w.stream(w.lp, { token: owner }); assert.equal(s.status, 200); open.push(s); }
  const over = await w.stream(w.lp, { token: owner });
  assert.equal(over.status, 429); over.close();
  open[0]!.close(); await open[0]!.ended;
  await new Promise((r) => setTimeout(r, 100));
  const again = await w.stream(w.lp, { token: owner });
  assert.equal(again.status, 200);
  again.close(); open.forEach((s) => s.close());
  w.done();
});
