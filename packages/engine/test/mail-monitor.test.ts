// Mail intake, Phase 2b: the monitor reads the Inbox through Microsoft Graph (a stand-in here) and hands what it finds to the capture rules.
// What is proved: only real attachments are taken, a stop at any moment loses nothing and a replay changes nothing (C1), the cursor moves only after
// a whole page is recorded, Microsoft's refusals are noted without an address or token, and nothing is captured into a company file that is not encrypted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateRawSync } from 'node:zlib';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { GraphError, createGraphClient } from '../src/mail-graph.ts';
import { MAX_FILE_BYTES } from '../src/mail.ts';
import { secureOwner } from './support.ts';
import { fakeGraph, fakeMicrosoft, memorySecrets } from './mail-fake.ts';

const PW = 'a long enough passphrase 1';
const PDF = (n: number) => Buffer.from(`%PDF-1.4\n${n} 0 obj<<>>endobj\n%%EOF\n`);
const EXE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

function world(opts: { encrypted?: boolean } = {}) {
  let now = Date.parse('2026-06-30T12:00:00.000Z');
  let encrypted = opts.encrypted ?? true;
  const db = openDb(':memory:');
  const ms = fakeMicrosoft(() => now);
  const gr = fakeGraph();
  const secrets = memorySecrets();
  const svc = createService(db, { clock: () => new Date(now), today: () => new Date(now).toISOString().slice(0, 10), secrets, microsoft: ms.client, graph: gr.client, isEncrypted: () => encrypted });
  secureOwner(svc);
  const OWNER = 'user-owner';
  const mk = (username: string, role: 'owner' | 'bookkeeper' | 'viewer', connector = false) => svc.createUser({ username, role, password: PW, connector }).id;
  const ann = mk('annie', 'bookkeeper', true);
  const cam = mk('cameron', 'bookkeeper', true);
  const bo = mk('bobby', 'bookkeeper');
  const as = <T>(id: string, fn: () => T) => svc.as(id, fn);
  const wait = (seconds: number) => { now += seconds * 1000; };
  const connect = async (by: string, address = 'ap@example.com', access: 'read_only' | 'full' = 'read_only') => {
    ms.account = { address, name: 'AP Team' };
    const s = await as(by, () => svc.startSignIn({ access }));
    wait(ms.intervalSeconds + 1);
    const r = await as(by, () => svc.checkSignIn(s.id)) as { status: string; mailbox?: { id: string } };
    assert.equal(r.status, 'done');
    return r.mailbox!.id;
  };
  const approved = async (by = ann, address?: string) => { const id = await connect(by, address); as(OWNER, () => svc.approveMailbox(id)); return id; };
  const check = (by: string, id: string) => as(by, () => svc.checkNow(id));
  const box = (id: string) => db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(id) as Record<string, any>;
  const count = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  return { db, svc, ms, gr, secrets, OWNER, ann, cam, bo, as, wait, connect, approved, check, box, count, setEncrypted: (v: boolean) => { encrypted = v; }, nowMs: () => now };
}
const refusedAsync = async (fn: () => Promise<unknown>, status: number, why?: string) =>
  assert.rejects(fn, (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);

test('a check takes real attachments into the hold and leaves everything else', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv-1.pdf', PDF(1)), w.gr.attachment('logo.png', Buffer.from('x'), { isInline: true })] });
  w.gr.add({ id: 'm2', hasAttachments: false });                                               // no attachment: nothing to take
  w.gr.add({ id: 'm3', isDraft: true, attachments: [w.gr.attachment('draft.pdf', PDF(3))] });   // a draft is not mail that arrived
  w.gr.add({ id: 'm4', attachments: [{ id: 'a-mail', name: 'forwarded.eml', contentType: 'message/rfc822', size: 5, isInline: false, kind: 'item' }] }); // an attached email
  w.gr.add({ id: 'm5', attachments: [{ id: 'a-link', name: 'Invoice on OneDrive', contentType: '', size: 0, isInline: false, kind: 'reference' }] }); // a link to a file kept elsewhere
  w.gr.add({ id: 'm6', attachments: [w.gr.attachment('setup.exe', EXE)] });                      // not a kept type
  const r = await w.check(w.ann, id);
  assert.equal(r.status, 'done');
  assert.equal(r.messages, 6);
  assert.equal(r.captured, 3);
  assert.equal(r.skipped, 3);
  const rows = w.db.prepare('SELECT g.provider_message_id AS m, c.flag, c.state, c.file_name, c.document_id FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id ORDER BY g.provider_message_id').all() as any[];
  assert.deepEqual(rows.map((x) => [x.m, x.flag, x.state]), [['m1', 'none', 'held'], ['m5', 'link_only', 'held'], ['m6', 'unsupported_attachment', 'held']]);
  assert.equal(rows[0].document_id !== null, true);
  assert.equal(rows[1].file_name, 'Invoice on OneDrive');
  assert.equal(rows[2].file_name, 'setup.exe');
  assert.equal(w.gr.downloaded.includes('logo.png'), false, 'a picture inside the text is never downloaded');
  assert.equal(w.box(id).last_error, null);
  assert.equal(w.box(id).last_checked_at, new Date(w.nowMs()).toISOString());
});

test('a file over the limit is left on the server and flagged, never downloaded', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'big', attachments: [w.gr.attachment('scan.pdf', PDF(9), { size: MAX_FILE_BYTES + 1 })] });
  const r = await w.check(w.ann, id);
  assert.equal(r.captured, 1);
  const c = w.db.prepare('SELECT flag, file_name, document_id FROM mail_captures').get() as any;
  assert.deepEqual([c.flag, c.file_name, c.document_id], ['oversize', 'scan.pdf', null]);
  assert.deepEqual(w.gr.downloaded, []);
});

test('the same file in two emails is stored once, and a second check with nothing new changes nothing', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'a', attachments: [w.gr.attachment('inv.pdf', PDF(1))] });
  w.gr.add({ id: 'b', attachments: [w.gr.attachment('copy-of-inv.pdf', PDF(1))] });
  await w.check(w.ann, id);
  assert.equal(w.count('SELECT count(*) AS n FROM mail_documents'), 1);
  assert.equal(w.count('SELECT count(*) AS n FROM mail_captures'), 2);
  const again = await w.check(w.ann, id);
  assert.deepEqual([again.messages, again.captured], [0, 0]);
  assert.match(w.box(id).delta_token, /deltatoken=2$/);
  w.gr.add({ id: 'c', attachments: [w.gr.attachment('new.pdf', PDF(2))] });
  const next = await w.check(w.ann, id);
  assert.deepEqual([next.messages, next.captured], [1, 1]);
  assert.equal(w.count('SELECT count(*) AS n FROM mail_captures'), 3);
});

test('the first check asks only for mail from the day the mailbox is taken from', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'old', receivedAt: '2025-12-31T10:00:00Z', attachments: [w.gr.attachment('old.pdf', PDF(1))] });
  w.gr.add({ id: 'new', receivedAt: '2026-01-02T10:00:00Z', attachments: [w.gr.attachment('new.pdf', PDF(2))] });
  await w.check(w.ann, id);
  assert.equal(w.gr.calls.find((c) => c.what === 'page')!.since, '2026-01-01');
  assert.deepEqual((w.db.prepare('SELECT provider_message_id AS m FROM mail_messages').all() as any[]).map((r) => r.m), ['new']);
});

test('the program holds the start day itself even if Microsoft hands over older mail', async () => {
  const w = world(); const id = await w.approved();
  w.gr.ignoreSince = true;
  w.gr.add({ id: 'old', receivedAt: '2025-12-31T10:00:00Z', attachments: [w.gr.attachment('old.pdf', PDF(1))] });
  const r = await w.check(w.ann, id);
  assert.equal(r.captured, 0);
  assert.equal(r.skipped, 1);
  assert.equal(w.count('SELECT count(*) AS n FROM mail_messages'), 0);
});

test('a stop in the middle loses nothing: the cursor moves page by page and the rest is taken next time', async () => {
  const w = world(); const id = await w.approved();
  w.gr.pageSize = 2;
  for (let i = 1; i <= 5; i++) w.gr.add({ id: `m${i}`, attachments: [w.gr.attachment(`f${i}.pdf`, PDF(i))] });
  // Microsoft drops out after the first page is done.
  let pages = 0; const real = w.gr.client.inboxPage;
  w.gr.client.inboxPage = async (...a) => { if (pages++ === 1) throw new GraphError('unreachable'); return real(...a); };
  const first = await w.check(w.ann, id);
  assert.equal(first.status, 'failed');
  assert.equal(first.why, 'microsoft_unreachable');
  assert.equal(w.count('SELECT count(*) AS n FROM mail_messages'), 2);
  assert.match(w.box(id).delta_token, /skiptoken=0:2$/);
  assert.equal(w.box(id).last_error, 'microsoft_unreachable');
  assert.equal(w.box(id).last_checked_at, null, 'a half-finished round is not a completed check');
  w.gr.client.inboxPage = real;
  const second = await w.check(w.ann, id);
  assert.equal(second.status, 'done');
  assert.equal(w.count('SELECT count(*) AS n FROM mail_messages'), 5);
  assert.equal(w.count('SELECT count(*) AS n FROM mail_captures'), 5);
  assert.equal(w.box(id).last_error, null);
  assert.notEqual(w.box(id).last_checked_at, null);
});

test('a stop in the middle of a page replays that page and changes nothing already recorded', async () => {
  const w = world(); const id = await w.approved();
  w.gr.pageSize = 3;
  for (let i = 1; i <= 3; i++) w.gr.add({ id: `m${i}`, attachments: [w.gr.attachment(`f${i}.pdf`, PDF(i))] });
  w.gr.failAttachmentsFor.set('m3', new GraphError('unreachable'));
  const first = await w.check(w.ann, id);
  assert.equal(first.status, 'failed');
  assert.equal(w.count('SELECT count(*) AS n FROM mail_captures'), 2, 'the two emails before the failure are recorded');
  assert.equal(w.box(id).delta_token, null, 'the cursor did not move past the page that failed');
  w.gr.failAttachmentsFor.clear();
  const second = await w.check(w.ann, id);
  assert.equal(second.status, 'done');
  assert.equal(w.count('SELECT count(*) AS n FROM mail_captures'), 3, 'only the missing one is added');
  assert.equal(second.captured, 1);
});

test('an email Microsoft no longer has is counted as skipped and the round carries on', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'gone', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  w.gr.add({ id: 'here', attachments: [w.gr.attachment('b.pdf', PDF(2))] });
  w.gr.failAttachmentsFor.set('gone', new GraphError('gone'));
  const r = await w.check(w.ann, id);
  assert.deepEqual([r.status, r.captured, r.skipped], ['done', 1, 1]);
});

test('when Microsoft says the cursor is no good, the mailbox is read again from the start and nothing is doubled', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'a', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  await w.check(w.ann, id);
  w.gr.add({ id: 'b', attachments: [w.gr.attachment('b.pdf', PDF(2))] });
  w.gr.expired = true;                     // every link Microsoft gave before is refused
  const r = await w.check(w.ann, id);
  assert.equal(r.status, 'done');
  assert.equal(r.messages, 2, 'the whole Inbox since the start day was read again');
  assert.equal(r.captured, 1, 'only the email not yet recorded is new');
  assert.equal(w.count('SELECT count(*) AS n FROM mail_captures'), 2);
  assert.equal(w.count('SELECT count(*) AS n FROM mail_documents'), 2);
  assert.equal(w.gr.calls.filter((c) => c.what === 'page' && c.link === null).length, 2, 'the first check and the restart both began without a link');
});

test('Microsoft asking to slow down leaves the mailbox alone until the time it named', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'a', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  w.gr.failPages = { error: new GraphError('throttled', 120), times: 1 };
  const r1 = await w.check(w.ann, id);
  assert.deepEqual([r1.status, r1.why], ['failed', 'microsoft_busy']);
  const before = w.gr.calls.length;
  w.wait(60);
  const r2 = await w.check(w.ann, id);
  assert.deepEqual([r2.status, r2.why], ['waiting', 'microsoft_busy']);
  assert.equal(w.gr.calls.length, before, 'nothing was asked of Microsoft while it asked for time');
  w.wait(61);
  const r3 = await w.check(w.ann, id);
  assert.equal(r3.status, 'done');
  assert.equal(r3.captured, 1);
});

test('a refusal that is not about the sign-in is noted in plain words and the mailbox stays approved', async () => {
  const w = world(); const id = await w.approved();
  for (const [kind, why] of [['unauthorized', 'microsoft_refused'], ['failed', 'microsoft_error'], ['unreachable', 'microsoft_unreachable']] as const) {
    w.gr.failPages = { error: new GraphError(kind), times: 1 };
    const r = await w.check(w.ann, id);
    assert.deepEqual([r.status, r.why], ['failed', why]);
    assert.equal(w.box(id).last_error, why);
    assert.equal(w.box(id).status, 'approved');
  }
  const ok = await w.check(w.ann, id);
  assert.equal(ok.status, 'done');
  assert.equal(w.box(id).last_error, null);
});

test('Graph is asked with the mailbox’s own access token, and a sign-in Microsoft has withdrawn stops the mailbox', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'a', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  await w.check(w.ann, id);
  assert.ok(w.gr.calls.every((c) => /^ACCESS-\d+$/.test(c.token)));
  // The hour passes, the refresh is refused: the mailbox needs a person to sign in again, and no mail is read.
  w.wait(3 * 3600); w.ms.refreshAnswer = 'rejected';
  const before = w.gr.calls.length;
  const r = await w.check(w.ann, id);
  assert.deepEqual([r.status, r.why], ['failed', 'sign_in_expired']);
  assert.equal(w.box(id).status, 'needs_reconnect');
  assert.equal(w.gr.calls.length, before);
  const again = await w.check(w.ann, id).catch((e) => e);
  assert.equal(again.status, 409, 'a mailbox waiting to be signed in again is not checked');
});

test('nothing is captured into a company file that is not encrypted', async () => {
  const w = world({ encrypted: false });
  const id = await w.approved();
  w.gr.add({ id: 'a', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  await refusedAsync(() => w.check(w.ann, id), 409, 'encryption_needed');
  assert.equal(w.gr.calls.length, 0, 'Microsoft was not even asked');
  assert.throws(() => w.svc.recordCapture({ mailboxId: id, providerMessageId: 'x', senderAddress: 'a@b.com', receivedAt: '2026-06-20T10:00:00Z', originalFolderId: 'i', originalFolderName: 'Inbox', items: [] }), (e: { code?: string }) => e.code === 'encryption_needed');
  const t = await w.svc.mailTick();
  assert.equal(t.checked, 0);
  assert.equal(w.box(id).last_error, 'encryption_needed');
  assert.equal(w.count('SELECT count(*) AS n FROM mail_messages'), 0);
  w.setEncrypted(true);
  const ok = await w.check(w.ann, id);
  assert.equal(ok.captured, 1);
  assert.equal(w.box(id).last_error, null);
});

test('who may ask for a check, and when', async () => {
  const w = world(); const id = await w.approved();
  await refusedAsync(() => w.check(w.cam, id), 404);          // another connector: the mailbox does not exist for them
  await refusedAsync(() => w.check(w.bo, id), 404);           // a bookkeeper without the right
  assert.equal((await w.check(w.ann, id)).status, 'done');    // its connector
  assert.equal((await w.check(w.OWNER, id)).status, 'done');  // the owner
  const waiting = await w.connect(w.ann, 'other@example.com');
  await refusedAsync(() => w.check(w.ann, waiting), 409, 'not_approved');
  assert.equal(w.count("SELECT count(*) AS n FROM change_log WHERE action = 'mail_check_requested'"), 2);
});

test('two checks at once do not read the mailbox twice', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'a', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  const [x, y] = await Promise.all([w.check(w.ann, id), w.check(w.OWNER, id)]);
  assert.deepEqual([x.status, y.status].sort(), ['busy', 'done']);
  assert.equal(w.count('SELECT count(*) AS n FROM mail_captures'), 1);
});

test('the timer releases what has waited its seven days and checks only approved mailboxes', async () => {
  const w = world(); const id = await w.approved();
  await w.connect(w.cam, 'waiting@example.com');                // signed in, not yet approved: left alone
  w.gr.add({ id: 'a', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  const t1 = await w.svc.mailTick();
  assert.deepEqual(t1, { released: 0, checked: 1 });
  assert.equal(w.count("SELECT count(*) AS n FROM mail_captures WHERE state = 'held'"), 1);
  w.wait(7 * 24 * 3600 + 60);
  w.ms.refreshAnswer = 'ok';
  const t2 = await w.svc.mailTick();
  assert.equal(t2.released, 1);
  assert.equal(w.count("SELECT count(*) AS n FROM mail_captures WHERE state = 'released'"), 1);
  assert.equal(w.box(id).status, 'approved');
});

test('no secret and no address of the mailbox’s mail is kept in the notes the monitor leaves', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'a', subject: 'Secret subject line', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  await w.check(w.ann, id);
  w.gr.failPages = { error: new GraphError('unreachable'), times: 1 };
  await w.check(w.ann, id);
  const log = JSON.stringify(w.db.prepare('SELECT * FROM change_log').all());
  assert.equal(/ACCESS-\d|REFRESH-\d/.test(log), false);
  assert.equal(log.includes('Secret subject line'), false);
  assert.match(w.box(id).last_error ?? '', /^[a-z0-9_]+$/);
});

// ---------------------------------------------------------------------------------------------------- the real Graph client, with a stand-in for the network
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(typeof body === 'string' || body instanceof Uint8Array ? (body as BodyInit) : JSON.stringify(body), { status, headers });
const GRAPH = 'https://graph.microsoft.com/v1.0';

test('the Graph client reads a page of changes and refuses links that lead anywhere but Graph', async () => {
  const seen: { url: string; auth: string | null; prefer: string | null }[] = [];
  const answer = { value: [
    { id: 'M1', subject: 'Hi', from: { emailAddress: { name: 'Vendor', address: 'Billing@Vendor.com' } }, receivedDateTime: '2026-06-01T10:00:00Z', hasAttachments: true, isDraft: false, parentFolderId: 'F1', body: { contentType: 'html', content: '<p>x</p>' } },
    { id: 'M2', '@removed': { reason: 'deleted' } },
  ], '@odata.nextLink': `${GRAPH}/me/mailFolders/inbox/messages/delta?$skiptoken=abc` };
  const g = createGraphClient({ fetch: async (url, init) => { const h = new Headers((init as RequestInit).headers); seen.push({ url: String(url), auth: h.get('authorization'), prefer: h.get('prefer') }); return reply(200, answer); } });
  const p = await g.inboxPage('TOKEN', null, '2026-01-01');
  assert.equal(p.messages.length, 1);
  assert.equal(p.removed, 1);
  assert.equal(p.messages[0].senderAddress, 'billing@vendor.com');
  assert.equal(p.next, `${GRAPH}/me/mailFolders/inbox/messages/delta?$skiptoken=abc`);
  assert.equal(p.delta, null);
  assert.match(seen[0].url, /^https:\/\/graph\.microsoft\.com\/v1\.0\/me\/mailFolders\/inbox\/messages\/delta\?/);
  assert.match(decodeURIComponent(seen[0].url), /receivedDateTime ge 2026-01-01T00:00:00Z/);
  assert.equal(seen[0].auth, 'Bearer TOKEN');
  assert.match(seen[0].prefer ?? '', /odata\.maxpagesize=\d+/);
  // A link to another host is never followed, so a token cannot be steered away.
  await assert.rejects(() => g.inboxPage('TOKEN', 'https://evil.example.com/steal', '2026-01-01'), (e: GraphError) => e.kind === 'failed');
  assert.equal(seen.length, 1);
  // A reply carrying a link to another host is not trusted either.
  const bad = createGraphClient({ fetch: async () => reply(200, { value: [], '@odata.nextLink': 'https://evil.example.com/next' }) });
  await assert.rejects(() => bad.inboxPage('T', null, '2026-01-01'), (e: GraphError) => e.kind === 'failed');
});

test('the Graph client turns Microsoft’s answers into plain kinds', async () => {
  const kind = async (status: number, headers: Record<string, string> = {}) => {
    const g = createGraphClient({ fetch: async () => reply(status, { error: { code: 'x', message: 'someone@example.com' } }, headers) });
    return g.inboxPage('T', null, '2026-01-01').then(() => 'ok', (e: GraphError) => [e.kind, e.retryAfterSeconds, e.message.includes('someone@example.com')] as const);
  };
  assert.deepEqual(await kind(401), ['unauthorized', null, false]);
  assert.deepEqual(await kind(410), ['reset', null, false]);
  assert.deepEqual(await kind(404), ['gone', null, false]);
  assert.deepEqual(await kind(429, { 'retry-after': '30' }), ['throttled', 30, false]);
  assert.deepEqual(await kind(503), ['throttled', null, false]);
  assert.deepEqual(await kind(502), ['unreachable', null, false]);
  assert.deepEqual(await kind(400), ['failed', null, false]);
  const down = createGraphClient({ fetch: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(() => down.inboxPage('T', null, '2026-01-01'), (e: GraphError) => e.kind === 'unreachable');
  const odd = createGraphClient({ fetch: async () => reply(200, 'not json') });
  await assert.rejects(() => odd.inboxPage('T', null, '2026-01-01'), (e: GraphError) => e.kind === 'failed');
  const nothing = createGraphClient({ fetch: async () => reply(200, { value: [] }) });
  await assert.rejects(() => nothing.inboxPage('T', null, '2026-01-01'), (e: GraphError) => e.kind === 'failed', 'a round with neither a next nor a delta link is not understood');
});

test('the Graph client lists attachments by kind and stops downloading past the limit', async () => {
  const list = { value: [
    { '@odata.type': '#microsoft.graph.fileAttachment', id: 'A1', name: 'inv.pdf', contentType: 'application/pdf', size: 12, isInline: false },
    { '@odata.type': '#microsoft.graph.itemAttachment', id: 'A2', name: 'mail', contentType: 'message/rfc822', size: 5, isInline: false },
    { '@odata.type': '#microsoft.graph.referenceAttachment', id: 'A3', name: 'OneDrive', contentType: '', size: 0, isInline: false },
    { '@odata.type': '#microsoft.graph.fileAttachment', id: 'A4', name: 'logo.png', contentType: 'image/png', size: 3, isInline: true },
  ] };
  const urls: string[] = [];
  const g = createGraphClient({ fetch: async (url) => { urls.push(String(url)); return String(url).endsWith('/$value') ? reply(200, new Uint8Array(100)) : reply(200, list); } });
  const a = await g.attachments('T', 'MSG/1');
  assert.deepEqual(a.map((x) => [x.id, x.kind, x.isInline]), [['A1', 'file', false], ['A2', 'item', false], ['A3', 'reference', false], ['A4', 'file', true]]);
  assert.match(urls[0], /\/me\/messages\/MSG%2F1\/attachments\?/);
  assert.equal((await g.attachmentBytes('T', 'MSG', 'A1', 1000))?.length, 100);
  assert.equal(await g.attachmentBytes('T', 'MSG', 'A1', 50), null, 'a file bigger than the limit is dropped, not kept');
});

test('a connected mailbox\'s sign-in tokens are in the secret store only: not in the company file, a copy of it, or the full export (MI-6)', async () => {
  const w = world(); const id = await w.approved();
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv-1.pdf', PDF(1))] });
  await w.check(w.ann, id);
  const stored = Object.values(w.secrets.all()).join('\n');
  assert.match(stored, /REFRESH-\d+/, 'the tokens exist, in the secret store (so this test can notice a leak)');
  const tokens = [...stored.matchAll(/(?:REFRESH|ACCESS)-\d+/g)].map((m) => m[0]);
  assert.ok(tokens.length >= 2);
  // Every table of the company file, as text; and every file inside the full export, inflated (the export is a deflated zip).
  const tables = (w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
  const fileText = tables.map((n) => JSON.stringify(w.db.prepare(`SELECT * FROM "${n}"`).all())).join('\n');
  const zip = w.svc.as(w.OWNER, () => w.svc.exportFull()).bytes as Buffer;
  const inside: string[] = [];
  for (let at = 0; at + 30 <= zip.length && zip.readUInt32LE(at) === 0x04034b50; ) {
    const method = zip.readUInt16LE(at + 8), size = zip.readUInt32LE(at + 18), nameLen = zip.readUInt16LE(at + 26), extraLen = zip.readUInt16LE(at + 28);
    const start = at + 30 + nameLen + extraLen;
    const data = zip.subarray(start, start + size);
    inside.push((method === 8 ? inflateRawSync(data) : data).toString('utf8'));
    at = start + size;
  }
  assert.ok(inside.length > 3, 'the export was read');
  for (const t of tokens) {
    assert.ok(!fileText.includes(t), `${t} is in the company file`);
    assert.ok(!inside.some((f) => f.includes(t)), `${t} is in the full export`);
  }
});
