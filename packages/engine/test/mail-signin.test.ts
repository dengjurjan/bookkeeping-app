// Mail intake, Phase 2: signing in to Microsoft (MI-1, MI-2, MI-5, MI-6, MI-41). Microsoft is a stand-in here and the secret store lives in memory, so nothing
// reaches the network. The rules that matter most are proved twice: through the service, and with raw SQL for what the database refuses on its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { accountAddress, createMicrosoftClient, MICROSOFT_CLIENT_ID, scopesFor } from '../src/mail-microsoft.ts';
import { secureOwner } from './support.ts';
import { fakeMicrosoft, idToken, memorySecrets } from './mail-fake.ts';

const PW = 'a long enough passphrase 1';

function world(opts: { vault?: boolean } = {}) {
  let now = Date.parse('2026-06-30T12:00:00.000Z');
  const db = openDb(':memory:');
  const ms = fakeMicrosoft(() => now);
  const secrets = memorySecrets();
  const svc = createService(db, { clock: () => new Date(now), today: () => new Date(now).toISOString().slice(0, 10), secrets: opts.vault === false ? undefined : secrets, microsoft: ms.client, isEncrypted: () => true });
  secureOwner(svc);
  const mk = (username: string, role: 'owner' | 'bookkeeper' | 'viewer', connector = false) => svc.createUser({ username, role, password: PW, connector }).id;
  const ann = mk('annie', 'bookkeeper', true);
  const bo = mk('bobby', 'bookkeeper');
  const vc = mk('victor', 'bookkeeper', true);
  const OWNER = 'user-owner';
  const as = <T>(id: string, fn: () => T) => svc.as(id, fn);
  const wait = (seconds: number) => { now += seconds * 1000; };
  const begin = (by: string, access: 'read_only' | 'full' = 'read_only', mailboxId?: string) => as(by, () => svc.startSignIn({ access, mailboxId }));
  const finish = async (by: string, id: string) => { wait(ms.intervalSeconds + 1); return await as(by, () => svc.checkSignIn(id)) as { status: string; mailbox?: any }; };
  const connect = async (by: string, address = 'ap@example.com', access: 'read_only' | 'full' = 'read_only') => {
    ms.account = { address, name: 'AP Team' };
    const s = await begin(by, access);
    const r = await finish(by, s.id);
    assert.equal(r.status, 'done');
    return r.mailbox as { id: string; status: string; address: string; signedInAt: string | null; needsSignIn: boolean };
  };
  const approve = (id: string) => as(OWNER, () => svc.approveMailbox(id));
  const tokenOf = (id: string) => secrets.get(`mt-${id.replace(/-/g, '')}`);
  return { db, svc, ms, secrets, ann, bo, vc, OWNER, as, wait, begin, finish, connect, approve, tokenOf, now: () => now };
}
const refused = async (fn: () => unknown, status: number, why?: string) =>
  assert.rejects(async () => fn(), (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);
const dbRefuses = (fn: () => unknown, text: RegExp) => assert.throws(fn, (e: Error) => text.test(e.message));

// ---------------------------------------------------------------- the client that talks to Microsoft
test('P2 only the permission for the chosen level is asked of Microsoft: a read only mailbox is never asked for one that can change mail', async () => {
  assert.match(scopesFor('read_only'), /Mail\.Read$/);
  assert.doesNotMatch(scopesFor('read_only'), /ReadWrite/);
  assert.match(scopesFor('full'), /Mail\.ReadWrite$/);
  for (const access of ['read_only', 'full'] as const) assert.match(scopesFor(access), /offline_access/);
  // and the request that really goes out carries exactly that scope, to the multi-tenant authority, with this app's client id
  const seen: { url: string; body: URLSearchParams; init: RequestInit }[] = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ url, body: new URLSearchParams(String(init.body)), init });
    return new Response(JSON.stringify({ device_code: 'D', user_code: 'U', verification_uri: 'https://login.microsoft.com/device', expires_in: 900, interval: 5 }), { status: 200 });
  }) as unknown as typeof fetch;
  const client = createMicrosoftClient({ fetch: fetchFn });
  await client.startDeviceCode('read_only');
  assert.match(seen[0].url, /^https:\/\/login\.microsoftonline\.com\/common\/oauth2\/v2\.0\/devicecode$/);
  assert.equal(seen[0].body.get('client_id'), MICROSOFT_CLIENT_ID);
  assert.equal(seen[0].body.get('scope'), scopesFor('read_only'));
  assert.equal(seen[0].init.redirect, 'error', 'a redirect is never followed');
  await client.startDeviceCode('full');
  assert.equal(seen[1].body.get('scope'), scopesFor('full'));
});

test('P2 the client reads Microsoft\'s answers carefully: pending, declined, expired, refused sign-in, and a service that is down', async () => {
  const reply = (status: number, body: unknown) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;
  const poll = (status: number, body: unknown) => createMicrosoftClient({ fetch: reply(status, body) }).pollDeviceCode('D', 'read_only');
  assert.deepEqual(await poll(400, { error: 'authorization_pending' }), { status: 'pending' });
  assert.deepEqual(await poll(400, { error: 'slow_down' }), { status: 'slow_down' });
  assert.deepEqual(await poll(400, { error: 'authorization_declined' }), { status: 'declined' });
  assert.deepEqual(await poll(400, { error: 'expired_token' }), { status: 'expired' });
  await assert.rejects(poll(400, { error: 'something_new' }), /could not use/);
  await assert.rejects(poll(200, { access_token: 'A' }), /could not use/); // no refresh token: not a usable sign-in
  const done = await poll(200, { access_token: 'A', refresh_token: 'R', id_token: 'I', expires_in: 3600, scope: 's' });
  assert.equal(done.status === 'done' && done.tokens.refreshToken, 'R');
  const refresh = (status: number, body: unknown) => createMicrosoftClient({ fetch: reply(status, body) }).refresh('R', 'read_only');
  assert.equal((await refresh(400, { error: 'invalid_grant' })).status, 'rejected');
  assert.equal((await refresh(400, { error: 'interaction_required' })).status, 'rejected');
  assert.equal((await refresh(503, { error: 'temporarily_unavailable' })).status, 'unreachable', 'a busy service is not a reason to sign in again');
  const down = createMicrosoftClient({ fetch: (async () => { throw new Error('connect ECONNREFUSED login.microsoftonline.com'); }) as unknown as typeof fetch });
  await assert.rejects(down.startDeviceCode('full'), (e: Error) => /could not be reached/.test(e.message) && !/ECONNREFUSED|login\./.test(e.message), 'the error holds no address');
  assert.equal((await down.refresh('R', 'full')).status, 'unreachable');
  // a verification page that is not Microsoft's is refused: the person is only ever sent to Microsoft
  const fake = createMicrosoftClient({ fetch: reply(200, { device_code: 'D', user_code: 'U', verification_uri: 'https://evil.example/device', expires_in: 900 }) });
  await assert.rejects(fake.startDeviceCode('read_only'), /could not use/);
});

test('P2 the signed-in account is read from the id token, and an address Books cannot store is refused', () => {
  assert.deepEqual(accountAddress(idToken({ email: 'Ap@Example.com', name: 'AP' })), { address: 'ap@example.com', name: 'AP' });
  assert.deepEqual(accountAddress(idToken({ preferred_username: 'x@corp.example' })), { address: 'x@corp.example', name: '' });
  assert.equal(accountAddress(null), null);
  assert.equal(accountAddress('not.a.token'), null);
  assert.equal(accountAddress(idToken({ email: 'a b@c.com' })), null);
  assert.equal(accountAddress(idToken({ name: 'no address' })), null);
});

// ---------------------------------------------------------------- the sign-in flow
test('P2 a mailbox is made by signing in: Microsoft names the address, the owner approves, and the tokens never enter the company file', async () => {
  const w = world();
  const start = await w.begin(w.ann, 'full');
  assert.match(start.userCode, /^USER/);
  assert.deepEqual(w.ms.asked.filter((a) => a.what === 'start'), [{ what: 'start', access: 'full' }], 'asked for the level chosen');
  w.ms.account = { address: 'AP@Example.com', name: 'AP Team' };
  const r = await w.finish(w.ann, start.id);
  assert.equal(r.status, 'done');
  assert.equal(r.mailbox.address, 'ap@example.com', 'the address is the one Microsoft confirmed, in one form');
  assert.equal(r.mailbox.status, 'waiting_approval');
  assert.equal(r.mailbox.needsSignIn, false);
  assert.ok(w.tokenOf(r.mailbox.id), 'the sign-in is kept in the protected store');
  assert.equal(w.approve(r.mailbox.id).status, 'approved');
  // nothing of the sign-in is anywhere in the company file or its log
  const dump = [...(w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[])]
    .map((t) => JSON.stringify(w.db.prepare(`SELECT * FROM "${t.name}"`).all())).join('\n');
  for (const secret of ['ACCESS-', 'REFRESH-', 'DEVICECODE-', start.userCode]) assert.ok(!dump.includes(secret), `${secret} must not be stored in the company file`);
});

test('P2 only a person who may connect can start a sign-in, and nobody can finish someone else\'s', async () => {
  const w = world();
  await refused(() => w.begin(w.bo), 403, 'forbidden');
  const s = await w.begin(w.ann);
  await refused(() => w.as(w.vc, () => w.svc.checkSignIn(s.id)), 404, 'not_found'); // another connector learns nothing
  await refused(() => w.as(w.OWNER, () => w.svc.checkSignIn(s.id)), 404, 'not_found'); // not even the owner: the code was made for that person
  w.ms.account = { address: 'ap@example.com', name: '' };
  assert.equal((await w.finish(w.ann, s.id)).status, 'done');
  await refused(() => w.as(w.ann, () => w.svc.checkSignIn(s.id)), 404, 'not_found'); // a code answers once
  await refused(() => w.as(w.bo, () => w.svc.startSignIn({ access: 'read_only', mailboxId: 'x' })), 403, 'forbidden');
  const owner = w.begin(w.OWNER, 'read_only'); assert.ok(await owner, 'an owner may connect without the flag');
});

test('P2 Microsoft is asked no more often than it allows, and a code that runs out or is declined makes no mailbox', async () => {
  const w = world();
  const s = await w.begin(w.ann);
  const polls = () => w.ms.asked.filter((a) => a.what === 'poll').length;
  assert.equal((await w.as(w.ann, () => w.svc.checkSignIn(s.id))).status, 'pending');
  assert.equal(polls(), 0, 'too soon: Microsoft was not asked');
  w.ms.poll = 'pending';
  w.wait(6);
  assert.equal((await w.as(w.ann, () => w.svc.checkSignIn(s.id))).status, 'pending');
  assert.equal(polls(), 1);
  assert.equal((await w.as(w.ann, () => w.svc.checkSignIn(s.id))).status, 'pending');
  assert.equal(polls(), 1, 'asked again straight away: still not asked');
  w.ms.poll = 'declined'; w.wait(6);
  assert.equal((await w.as(w.ann, () => w.svc.checkSignIn(s.id))).status, 'declined');
  await refused(() => w.as(w.ann, () => w.svc.checkSignIn(s.id)), 404);
  const t = await w.begin(w.ann);
  w.wait(t.expiresInSeconds + 1);
  await refused(() => w.as(w.ann, () => w.svc.checkSignIn(t.id)), 404, 'not_found'); // the code has run out
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM mailboxes').get()!.n, 0);
  for (let i = 0; i < 5; i++) await w.begin(w.ann);
  await refused(() => w.begin(w.ann), 429, 'too_many_signins');
});

test('P2 a sign-in that cannot be used makes nothing: no account named, address already connected, Microsoft down, no safe place for the token', async () => {
  const w = world();
  w.ms.account = null;
  const s = await w.begin(w.ann); w.wait(6);
  await refused(() => w.as(w.ann, () => w.svc.checkSignIn(s.id)), 422, 'account_unreadable');
  w.ms.startFails = true;
  await refused(() => w.begin(w.ann), 502, 'microsoft_unreachable');
  w.ms.startFails = false;
  await w.connect(w.ann, 'ap@example.com');
  await refused(() => w.connect(w.vc, 'AP@example.com'), 409, 'mailbox_exists');
  assert.equal(w.db.prepare('SELECT COUNT(*) n FROM mailboxes').get()!.n, 1);
  const bare = world({ vault: false });
  await refused(() => bare.begin(bare.ann), 409, 'no_vault');
});

test('P2 the owner can approve only a mailbox Microsoft has confirmed at the level asked for, in the service and in the database', async () => {
  const w = world();
  const m = await w.connect(w.ann, 'ap@example.com', 'read_only');
  // moving up to full asks Microsoft for more consent: until the connector signs in again, the owner cannot approve
  w.as(w.OWNER, () => w.svc.approveMailbox(m.id));
  const up = w.as(w.ann, () => w.svc.changeMailboxAccess(m.id, { access: 'full' }));
  assert.equal(up.needsSignIn, true);
  await refused(() => w.approve(m.id), 409, 'sign_in_needed');
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET status='approved', approved_by='user-owner', approved_at='2026-06-30T12:00:00.000Z', approved_access='full' WHERE id=?").run(m.id), /confirmed it at the level/);
  const s = await w.begin(w.ann, 'read_only', m.id); // the level comes from the mailbox, never from the request
  assert.deepEqual(w.ms.asked.filter((a) => a.what === 'start').at(-1), { what: 'start', access: 'full' });
  w.ms.account = { address: 'ap@example.com', name: '' };
  const r = await w.finish(w.ann, s.id);
  assert.equal(r.mailbox.needsSignIn, false);
  assert.equal(w.approve(m.id).status, 'approved');
  // a mailbox made with no sign-in at all cannot be approved either
  const id = 'plain-1';
  w.db.prepare("INSERT INTO mailboxes(id, provider, address, connector_id, access, status, created_at) VALUES (?, 'microsoft', 'plain@example.com', ?, 'read_only', 'waiting_approval', '2026-06-30T12:00:00.000Z')").run(id, w.ann);
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET status='approved', approved_by='user-owner', approved_at='2026-06-30T12:00:00.000Z', approved_access='read_only', backfill_from='2026-01-01' WHERE id=?").run(id), /confirmed it at the level/);
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET signed_in_at='2026-06-30T12:00:00.000Z' WHERE id=?").run(id), /both a day and a level/);
});

test('P2 moving a mailbox down to read only drops the broader sign-in, so nothing that can change mail is kept for it', async () => {
  const w = world();
  const m = await w.connect(w.ann, 'ap@example.com', 'full');
  w.approve(m.id);
  assert.ok(w.tokenOf(m.id));
  const down = w.as(w.ann, () => w.svc.changeMailboxAccess(m.id, { access: 'read_only' }));
  assert.equal(w.tokenOf(m.id), null, 'the full-access token is gone');
  assert.equal(down.signedInAt, null);
  assert.equal(down.needsSignIn, true);
  await refused(() => w.approve(m.id), 409, 'sign_in_needed');
  const s = await w.begin(w.ann, 'full', m.id);
  assert.deepEqual(w.ms.asked.filter((a) => a.what === 'start').at(-1), { what: 'start', access: 'read_only' }, 'signed in again asks only for reading');
  w.ms.account = { address: 'ap@example.com', name: '' };
  await w.finish(w.ann, s.id);
  assert.equal(w.approve(m.id).status, 'approved');
});

test('P2 signing in again must be as the same mailbox; another account is refused and the stored sign-in is left alone', async () => {
  const w = world();
  const m = await w.connect(w.ann, 'ap@example.com');
  w.approve(m.id);
  const before = w.tokenOf(m.id);
  w.ms.account = { address: 'someone.else@example.com', name: '' };
  const s = await w.begin(w.ann, 'read_only', m.id);
  w.wait(6);
  await refused(() => w.as(w.ann, () => w.svc.checkSignIn(s.id)), 409, 'wrong_account');
  assert.equal(w.tokenOf(m.id), before);
  assert.equal(w.db.prepare('SELECT address FROM mailboxes WHERE id = ?').get(m.id)!.address, 'ap@example.com');
  await refused(() => w.begin(w.vc, 'read_only', m.id), 404, 'not_found'); // another connector cannot even tell it exists
  w.ms.account = { address: 'AP@example.com', name: '' };
  const ok = await w.begin(w.ann, 'read_only', m.id); w.wait(6);
  assert.equal((await w.as(w.ann, () => w.svc.checkSignIn(ok.id)) as any).status, 'done');
  assert.notEqual(w.tokenOf(m.id), before, 'the new sign-in replaced the old one');
});

test('P2 a sign-in that Microsoft no longer honours puts the mailbox into "needs reconnect", and only signing in again brings it back', async () => {
  const w = world();
  const m = await w.connect(w.ann, 'ap@example.com');
  w.approve(m.id);
  // a token that is still good is handed out without asking Microsoft
  assert.match((await w.svc.mailAccessToken(m.id))!, /^ACCESS-/);
  assert.equal(w.ms.asked.filter((a) => a.what === 'refresh').length, 0);
  // a token about to lapse is refreshed, and the new one is kept (Microsoft rotates the refresh token)
  const old = w.tokenOf(m.id);
  w.wait(3600);
  const fresh = await w.svc.mailAccessToken(m.id);
  assert.match(fresh!, /^ACCESS-/);
  assert.notEqual(w.tokenOf(m.id), old);
  // Microsoft being unreachable is only noted: capture is not stopped for it
  w.wait(3600); w.ms.refreshAnswer = 'unreachable';
  assert.equal(await w.svc.mailAccessToken(m.id), null);
  let row = w.db.prepare('SELECT status, last_error FROM mailboxes WHERE id = ?').get(m.id) as any;
  assert.deepEqual(row, { status: 'approved', last_error: 'microsoft_unreachable' });
  // Microsoft refusing the sign-in is "needs reconnect", with a reason that holds no secret
  w.ms.refreshAnswer = 'rejected';
  assert.equal(await w.svc.mailAccessToken(m.id), null);
  row = w.db.prepare('SELECT status, last_error FROM mailboxes WHERE id = ?').get(m.id) as any;
  assert.deepEqual(row, { status: 'needs_reconnect', last_error: 'sign_in_expired' });
  assert.equal(await w.svc.mailAccessToken(m.id), null, 'no token is handed out for a mailbox that needs reconnecting');
  assert.ok(w.db.prepare("SELECT 1 FROM change_log WHERE action = 'mailbox_needs_reconnect'").get());
  // the database refuses to call it reconnected without a fresh sign-in
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET status = 'approved' WHERE id = ?").run(m.id), /only by signing in again/);
  const s = await w.begin(w.ann, 'read_only', m.id);
  w.ms.account = { address: 'ap@example.com', name: '' };
  const r = await w.finish(w.ann, s.id);
  assert.equal(r.mailbox.status, 'approved');
  assert.equal(w.db.prepare('SELECT last_error FROM mailboxes WHERE id = ?').get(m.id)!.last_error, null);
  w.ms.refreshAnswer = 'ok';
  assert.match((await w.svc.mailAccessToken(m.id))!, /^ACCESS-/);
  // a vanished token (the hub's store was lost, MI-6) also means "reconnect", never a silent failure
  w.secrets.delete(`mt-${m.id.replace(/-/g, '')}`);
  assert.equal(await w.svc.mailAccessToken(m.id), null);
  assert.equal(w.db.prepare('SELECT status FROM mailboxes WHERE id = ?').get(m.id)!.status, 'needs_reconnect');
});

test('P2 disconnecting deletes the sign-in from the protected store and the database holds none for a disconnected mailbox', async () => {
  const w = world();
  const m = await w.connect(w.ann, 'ap@example.com');
  w.approve(m.id);
  assert.ok(w.tokenOf(m.id));
  w.as(w.ann, () => w.svc.disconnectMailbox(m.id));
  assert.equal(w.tokenOf(m.id), null);
  assert.deepEqual(w.db.prepare('SELECT status, signed_in_at, signed_in_access FROM mailboxes WHERE id = ?').get(m.id), { status: 'disconnected', signed_in_at: null, signed_in_access: null });
  assert.equal(await w.svc.mailAccessToken(m.id), null);
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET signed_in_at='2026-06-30T12:00:00.000Z', signed_in_access='read_only' WHERE id=?").run(m.id), /disconnected mailbox holds no sign-in|that is not a step|CHECK/);
  await refused(() => w.begin(w.ann, 'read_only', m.id), 404, 'not_found'); // the connector no longer has it
  await refused(() => w.begin(w.OWNER, 'read_only', m.id), 409, 'disconnected');
  const again = await w.connect(w.ann, 'ap@example.com'); // connected afresh, never revived
  assert.notEqual(again.id, m.id);
});

test('P2 no route can hand out a token, and the sign-in routes are the only way a mailbox is made', () => {
  const src = readFileSync(new URL('../src/server.ts', import.meta.url), 'utf8');
  assert.ok(!/mailAccessToken|accessToken/.test(src), 'no route reaches a token');
  assert.ok(!/service\.requestMailbox/.test(src), 'a mailbox is never made from a typed address');
  assert.match(src, /\/api\/mail\/signins/);
});
