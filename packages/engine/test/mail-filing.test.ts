// Mail intake, Phase 2c: filing the email in the mailbox (MI-17 to MI-22 and the decisions of 2026-12-13).
// Books files mail only when a person has decided something (a type at confirm, or later; a flag that needs attention) and never guesses a type.
// What is proved: where each email ends up, that every move is recorded and can be undone, that a stop or a refusal leaves a move to try again and
// never loses one, and that a read-only mailbox is never touched. Rules that matter are also proved with raw SQL, the way the database refuses on its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { GraphError, createGraphClient } from '../src/mail-graph.ts';
import { secureOwner } from './support.ts';
import { fakeGraph, fakeMicrosoft, memorySecrets } from './mail-fake.ts';

const PW = 'a long enough passphrase 1';
const PDF = (n: number) => Buffer.from(`%PDF-1.4\n${n} 0 obj<<>>endobj\n%%EOF\n`);
const LINK = (name = 'Invoice on OneDrive') => ({ id: `link-${name}`, name, contentType: '', size: 0, isInline: false, kind: 'reference' as const });

function world(opts: { encrypted?: boolean } = {}) {
  let now = Date.parse('2026-06-30T12:00:00.000Z');
  const db = openDb(':memory:');
  const ms = fakeMicrosoft(() => now);
  const gr = fakeGraph();
  const secrets = memorySecrets();
  const deferred: (() => Promise<unknown>)[] = [];
  const svc = createService(db, { clock: () => new Date(now), today: () => new Date(now).toISOString().slice(0, 10), secrets, microsoft: ms.client, graph: gr.client, isEncrypted: () => opts.encrypted ?? true, defer: (w) => { deferred.push(w); } });
  secureOwner(svc);
  const OWNER = 'user-owner';
  const mk = (username: string, role: 'owner' | 'bookkeeper' | 'viewer', connector = false) => svc.createUser({ username, role, password: PW, connector }).id;
  const ann = mk('annie', 'bookkeeper', true);
  const bo = mk('bobby', 'bookkeeper');
  const vi = mk('vivian', 'viewer');
  const as = <T>(id: string, fn: () => T) => svc.as(id, fn);
  const wait = (seconds: number) => { now += seconds * 1000; };
  const connect = async (access: 'read_only' | 'full', address = 'ap@example.com') => {
    ms.account = { address, name: 'AP Team' };
    const s = await as(ann, () => svc.startSignIn({ access }));
    wait(ms.intervalSeconds + 1);
    const r = await as(ann, () => svc.checkSignIn(s.id)) as { mailbox?: { id: string } };
    as(OWNER, () => svc.approveMailbox(r.mailbox!.id));
    return r.mailbox!.id;
  };
  /** Reads the Inbox (the monitor) without filing, so each step can be looked at on its own. */
  const read = async (id: string) => { await as(ann, () => svc.checkNow(id)); };
  const flush = async () => { while (deferred.length) await deferred.shift()!(); };
  const file = (id: string, manual = false) => svc.mailFile(id, { manual });
  const count = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  const caps = (messageId: string) => db.prepare('SELECT c.* FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id WHERE g.provider_message_id = ? ORDER BY c.held_at, c.rowid').all(messageId) as Record<string, any>[];
  const filings = (messageId?: string) => db.prepare(`SELECT f.* FROM mail_filings f JOIN mail_captures c ON c.id = f.capture_id JOIN mail_messages g ON g.id = c.message_id ${messageId ? 'WHERE g.provider_message_id = ?' : ''} ORDER BY f.rowid`).all(...(messageId ? [messageId] : [])) as Record<string, any>[];
  const confirm = (id: string, ids: string[], kind: 'invoice' | 'receipt' | 'statement') => as(ann, () => svc.confirmCaptures(id, { ids, kind }));
  return { db, svc, ms, gr, secrets, OWNER, ann, bo, vi, as, wait, connect, read, flush, file, count, caps, filings, confirm, deferred };
}
const refused = (fn: () => unknown, status: number, why?: string) =>
  assert.throws(fn, (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);
const dbRefuses = (fn: () => unknown, text: RegExp) => assert.throws(fn, (e: Error) => text.test(e.message));

test('nothing moves until a person decides: a captured email stays in the Inbox and no folder is made', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv.pdf', PDF(1))] });
  await w.read(id);
  await w.flush();
  assert.equal(w.gr.where('m1'), 'Inbox');
  assert.deepEqual(w.gr.calls.filter((c) => ['create', 'move', 'folders'].includes(c.what)), []);
  assert.equal(w.filings().length, 0);
});

test('confirming with a type files the email in that type’s folder, made if missing, and records where it came from', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv.pdf', PDF(1))] });
  await w.read(id);
  const [c] = w.caps('m1');
  assert.equal(w.confirm(id, [c.id], 'invoice').confirmed, 1);
  assert.equal(w.deferred.length, 1, 'the move is queued to run soon, not done inside the request');
  assert.equal(w.gr.where('m1'), 'Inbox');
  await w.flush();
  assert.equal(w.gr.where('m1'), 'Invoices');
  assert.deepEqual([...w.gr.folders.values()], ['Invoices'], 'only the folder that is needed is made');
  const [f] = w.filings('m1');
  assert.deepEqual([f.state, f.to_folder, f.from_folder_id, f.from_folder_name, f.attempts, f.last_error], ['done', 'Invoices', 'inbox-id', 'Inbox', 1, null]);
  const row = w.caps('m1')[0];
  assert.deepEqual([row.kind, row.kind_set_by, row.state], ['invoice', w.ann, 'released']);
  assert.ok(row.kind_set_at);
  // A second confirm of the same item changes nothing and moves nothing.
  refused(() => w.confirm(id, [c.id], 'invoice'), 409, 'not_held');
  await w.flush();
  assert.equal(w.gr.moves.length, 1);
});

test('a type is always chosen at confirm, and it must be one of the three', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv.pdf', PDF(1))] });
  await w.read(id);
  const [c] = w.caps('m1');
  refused(() => w.as(w.ann, () => w.svc.confirmCaptures(id, { ids: [c.id] })), 422);
  refused(() => w.as(w.ann, () => w.svc.confirmCaptures(id, { ids: [c.id], kind: 'unknown' })), 422);
  refused(() => w.as(w.ann, () => w.svc.confirmCaptures(id, { ids: [c.id], kind: 'junk' })), 422);
  assert.equal(w.caps('m1')[0].state, 'held');
});

test('a folder that already exists is reused, whatever the case of its name', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.folders.set('theirs', 'invoices');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv.pdf', PDF(1))] });
  await w.read(id);
  w.confirm(id, [w.caps('m1')[0].id], 'invoice'); await w.flush();
  assert.equal(w.gr.calls.filter((c) => c.what === 'create').length, 0);
  assert.equal(w.gr.moves[0].to, 'invoices');
});

test('a flag sends the email to Needs attention at capture; confirming keeps it there; marking it done files it by its type', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [LINK()] });
  await w.read(id); await w.flush(); await w.file(id);
  assert.equal(w.gr.where('m1'), 'Needs attention');
  const [c] = w.caps('m1');
  assert.equal(c.flag, 'link_only');
  w.confirm(id, [c.id], 'receipt'); await w.flush();
  assert.equal(w.gr.where('m1'), 'Needs attention', 'a flag nobody has dealt with keeps it where a person will look');
  w.as(w.bo, () => w.svc.resolveFlag(c.id, {})); await w.flush();
  assert.equal(w.gr.where('m1'), 'Receipts');
  assert.deepEqual(w.filings('m1').map((f) => [f.to_folder, f.from_folder_name, f.state]), [['Needs attention', 'Inbox', 'done'], ['Receipts', 'Needs attention', 'done']]);
});

test('marking a flag done can give the type in the same step', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [LINK()] });
  await w.read(id); await w.file(id);
  const [c] = w.caps('m1');
  w.confirm(id, [c.id], 'invoice');           // released with a type, flag still open
  refused(() => w.as(w.bo, () => w.svc.resolveFlag(c.id, { kind: 'receipt' })), 409, 'already_typed');
  w.as(w.bo, () => w.svc.resolveFlag(c.id, { kind: 'invoice' })); await w.flush();
  assert.equal(w.gr.where('m1'), 'Invoices');
});

test('"not financial" moves the email back to the folder it came from, and the move is recorded as undone', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [LINK()] });
  await w.read(id); await w.file(id);
  assert.equal(w.gr.where('m1'), 'Needs attention');
  w.as(w.ann, () => w.svc.rejectCaptures(id, { ids: [w.caps('m1')[0].id] })); await w.flush();
  assert.equal(w.gr.where('m1'), 'Inbox');
  const [f] = w.filings('m1');
  assert.equal(f.state, 'undone');
  assert.ok(f.undone_at);
  assert.equal(w.count("SELECT count(*) AS n FROM change_log WHERE action = 'mail_filing_undone'"), 1);
  // Nothing more happens the next time.
  const calls = w.gr.calls.length; await w.file(id, true);
  assert.equal(w.gr.calls.filter((c) => c.what === 'move').length, 2);
  assert.ok(w.gr.calls.length >= calls);
});

test('rejecting an email that was never moved moves nothing', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv.pdf', PDF(1))] });
  await w.read(id);
  w.as(w.ann, () => w.svc.rejectCaptures(id, { ids: [w.caps('m1')[0].id] })); await w.flush();
  assert.equal(w.gr.moves.length, 0);
  assert.equal(w.filings().length, 0);
});

test('an email with two attachments goes home only when every one of them is rejected', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('a.pdf', PDF(1)), w.gr.attachment('b.pdf', PDF(2))] });
  await w.read(id);
  const [a, b] = w.caps('m1');
  w.confirm(id, [a.id], 'invoice'); await w.flush();
  assert.equal(w.gr.where('m1'), 'Invoices');
  w.as(w.ann, () => w.svc.rejectCaptures(id, { ids: [b.id] })); await w.flush();
  assert.equal(w.gr.where('m1'), 'Invoices', 'one attachment still stands, so the email stays filed');
  assert.equal(w.filings('m1')[0].state, 'done');
});

test('mail released without a type (a trusted sender) stays put until a person sets its type, once', async () => {
  const w = world(); const id = await w.connect('full');
  w.as(w.ann, () => w.svc.setSenderRule(id, { address: 'billing@vendor.com', rule: 'trusted' }));
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv.pdf', PDF(1))] });
  await w.read(id); await w.flush();
  const [c] = w.caps('m1');
  assert.deepEqual([c.state, c.released_by, c.kind], ['released', 'trusted', 'unknown']);
  assert.equal(w.gr.where('m1'), 'Inbox');
  refused(() => w.as(w.vi, () => w.svc.setType(c.id, { kind: 'statement' })), 403);
  refused(() => w.as(w.ann, () => w.svc.setType(c.id, { kind: 'unknown' })), 422);
  assert.deepEqual(w.as(w.bo, () => w.svc.setType(c.id, { kind: 'statement' })), { kind: 'statement' });
  await w.flush();
  assert.equal(w.gr.where('m1'), 'Statements');
  refused(() => w.as(w.bo, () => w.svc.setType(c.id, { kind: 'invoice' })), 409, 'already_typed');
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET kind = 'invoice' WHERE id = ?").run(c.id), /set once, from unknown/);
});

test('a held item has no type to set: it is confirmed with one', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv.pdf', PDF(1))] });
  await w.read(id);
  refused(() => w.as(w.ann, () => w.svc.setType(w.caps('m1')[0].id, { kind: 'invoice' })), 404);
});

test('a read-only mailbox is never filed, whatever is confirmed', async () => {
  const w = world(); const id = await w.connect('read_only');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv.pdf', PDF(1))] });
  w.gr.add({ id: 'm2', attachments: [LINK()] });
  await w.read(id);
  w.confirm(id, [w.caps('m1')[0].id], 'invoice');
  assert.equal(w.deferred.length, 0, 'nothing is even queued');
  await w.flush();
  const r = await w.file(id, true);
  assert.deepEqual([r.status, r.why], ['stopped', 'not_full_access']);
  assert.equal(w.filings().length, 0);
  assert.deepEqual(w.gr.calls.filter((c) => ['create', 'move', 'folders'].includes(c.what)), []);
  assert.equal(w.caps('m1')[0].kind, 'invoice', 'the type is still kept as a record');
});

test('nothing is filed in a company file that is not encrypted', async () => {
  const w = world({ encrypted: false });
  const id = await w.connect('full');
  const r = await w.file(id, true);
  assert.deepEqual([r.status, r.why], ['stopped', 'encryption_needed']);
  assert.equal(w.gr.calls.length, 0);
});

test('a refused move is kept and tried again; the timer gives up after ten tries and a person’s check tries once more', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('inv.pdf', PDF(1))] });
  await w.read(id);
  w.gr.failMove.set('m1', { error: new GraphError('failed'), times: -1 });
  w.confirm(id, [w.caps('m1')[0].id], 'invoice'); await w.flush();
  let [f] = w.filings('m1');
  assert.deepEqual([f.state, f.attempts, f.last_error], ['failed', 1, 'microsoft_error']);
  assert.equal(w.gr.where('m1'), 'Inbox', 'nothing was lost: the email is where it was');
  for (let i = 0; i < 12; i++) await w.file(id);
  [f] = w.filings('m1');
  assert.deepEqual([f.state, f.attempts], ['failed', 10], 'the timer stops at ten');
  const card = w.as(w.ann, () => w.svc.listMailboxes()).find((m: any) => m.id === id) as any;
  assert.deepEqual(card.filing, { waiting: 0, failed: 1 });
  w.gr.failMove.clear();
  assert.equal((await w.file(id)).moved, 0, 'the timer does not try again');
  assert.equal((await w.file(id, true)).moved, 1, 'a person asking does');
  [f] = w.filings('m1');
  assert.deepEqual([f.state, f.attempts, f.last_error], ['done', 11, null]);
  assert.equal(w.gr.where('m1'), 'Invoices');
});

test('Microsoft asking to slow down stops the run and leaves the move waiting until the time named', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  w.gr.add({ id: 'm2', attachments: [w.gr.attachment('b.pdf', PDF(2))] });
  await w.read(id);
  w.gr.failMove.set('m1', { error: new GraphError('throttled', 90), times: 1 });
  w.confirm(id, [w.caps('m1')[0].id, w.caps('m2')[0].id], 'invoice'); await w.flush();
  assert.equal(w.gr.where('m1'), 'Inbox');
  assert.equal(w.gr.where('m2'), 'Inbox', 'the run stopped instead of pushing on');
  const calls = w.gr.calls.length;
  assert.equal((await w.file(id)).status, 'waiting');
  assert.equal(w.gr.calls.length, calls);
  w.wait(91);
  const r = await w.file(id);
  assert.equal(r.moved, 2);
  assert.deepEqual([w.gr.where('m1'), w.gr.where('m2')], ['Invoices', 'Invoices']);
});

test('a folder deleted since it was listed is made again and the move is tried once more', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  w.gr.add({ id: 'm2', attachments: [w.gr.attachment('b.pdf', PDF(2))] });
  await w.read(id);
  w.confirm(id, [w.caps('m1')[0].id], 'invoice'); await w.flush();
  const first = [...w.gr.folders.keys()][0];
  w.gr.folders.delete(first); // the person deletes the Invoices folder
  w.confirm(id, [w.caps('m2')[0].id], 'invoice'); await w.flush();
  assert.equal(w.gr.where('m2'), 'Invoices');
  assert.equal(w.gr.calls.filter((c) => c.what === 'create').length, 2, 'it was made again');
});

test('an email that is no longer there fails its move with a plain reason and does not stop the others', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  w.gr.add({ id: 'm2', attachments: [w.gr.attachment('b.pdf', PDF(2))] });
  await w.read(id);
  w.gr.failMove.set('m1', { error: new GraphError('gone'), times: -1 });
  w.confirm(id, [w.caps('m1')[0].id, w.caps('m2')[0].id], 'invoice'); await w.flush();
  assert.equal(w.filings('m1')[0].last_error, 'message_gone');
  assert.equal(w.filings('m1')[0].state, 'failed');
  assert.equal(w.gr.where('m2'), 'Invoices');
});

test('if the folder it came from is gone, the email goes back to the Inbox', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', parentFolderId: 'vanished-id', folderId: 'inbox-id', attachments: [LINK()] });
  await w.read(id); await w.file(id);
  assert.equal(w.gr.where('m1'), 'Needs attention');
  assert.equal(w.filings('m1')[0].from_folder_id, 'vanished-id', 'the folder it came from is kept for every move');
  w.as(w.ann, () => w.svc.rejectCaptures(id, { ids: [w.caps('m1')[0].id] })); await w.flush();
  assert.equal(w.gr.where('m1'), 'Inbox');
  assert.equal(w.filings('m1')[0].state, 'undone');
});

test('a move back that Microsoft refuses is kept on the email’s record and tried again', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [LINK()] });
  await w.read(id); await w.file(id);
  w.as(w.ann, () => w.svc.rejectCaptures(id, { ids: [w.caps('m1')[0].id] }));
  w.gr.failMove.set('m1', { error: new GraphError('unreachable'), times: 1 }); await w.flush();
  assert.equal(w.gr.where('m1'), 'Needs attention');
  assert.deepEqual([w.filings('m1')[0].state, w.filings('m1')[0].last_error], ['done', 'microsoft_unreachable']);
  await w.file(id);
  assert.equal(w.gr.where('m1'), 'Inbox');
  assert.deepEqual([w.filings('m1')[0].state, w.filings('m1')[0].last_error], ['undone', null]);
});

test('the same email read again after it was filed is not captured twice (its id does not change when it moves)', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  await w.read(id);
  w.confirm(id, [w.caps('m1')[0].id], 'invoice'); await w.flush();
  // The person drags it back into the Inbox by hand: Microsoft reports it again as a change.
  w.gr.messages[0].folderId = 'inbox-id';
  w.gr.add({ id: 'm9', attachments: [w.gr.attachment('z.pdf', PDF(9))] });
  await w.read(id);
  assert.equal(w.count('SELECT count(*) AS n FROM mail_messages'), 2);
  assert.equal(w.count('SELECT count(*) AS n FROM mail_captures'), 2);
});

test('the database refuses what the engine would never do', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  w.gr.add({ id: 'm2', attachments: [LINK()] });
  await w.read(id);
  const held = w.caps('m1')[0]; const flagged = w.caps('m2')[0];
  const ins = (cap: string, to: string) => w.db.prepare("INSERT INTO mail_filings(id, capture_id, mailbox_id, from_folder_id, from_folder_name, to_folder, state, at) VALUES (?, ?, ?, 'f', 'Inbox', ?, 'pending', '2026-06-30T00:00:00.000Z')").run(`x-${cap}-${to}`, cap, id, to);
  dbRefuses(() => ins(held.id, 'Invoices'), /filed where its capture says/);         // not yet confirmed
  dbRefuses(() => ins(held.id, 'Needs attention'), /filed where its capture says/);  // no flag
  w.confirm(id, [held.id], 'invoice');
  dbRefuses(() => ins(held.id, 'Receipts'), /filed where its capture says/);         // wrong type
  dbRefuses(() => ins(held.id, 'Invoices'), /UNIQUE/);                                // the confirm already queued one: only one waits at a time
  assert.equal(flagged.flag, 'link_only');
  // A type is set by a person who looks after the mailbox, with their name and the time, from unknown, once.
  w.gr.add({ id: 'm3', attachments: [w.gr.attachment('c.pdf', PDF(3))] });
  w.as(w.ann, () => w.svc.setSenderRule(id, { address: 'billing@vendor.com', rule: 'trusted' }));
  await w.read(id);
  const t = w.caps('m3')[0];
  assert.equal(t.kind, 'unknown');
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET kind = 'invoice' WHERE id = ?").run(t.id), /set once/);                       // nobody named
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET kind = 'invoice', kind_set_by = ?, kind_set_at = '2026-06-30T00:00:00.000Z' WHERE id = ?").run(w.vi, t.id), /set once/); // a viewer
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET kind_set_by = ? WHERE id = ?").run(w.ann, t.id), /has the person, the time and a real type/); // a person with no type or time
  w.db.prepare("UPDATE mail_captures SET kind = 'invoice', kind_set_by = ?, kind_set_at = '2026-06-30T00:00:00.000Z' WHERE id = ?").run(w.ann, t.id);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET kind = 'receipt', kind_set_by = ?, kind_set_at = '2026-06-30T00:00:01.000Z' WHERE id = ?").run(w.ann, t.id), /set once/);
});

// ---------------------------------------------------------------------------------------------------- the real Graph client
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

test('every Graph request asks for immutable ids, so a moved email keeps its id', async () => {
  const seen: { url: string; method: string; prefer: string | null; body: unknown }[] = [];
  const g = createGraphClient({ fetch: async (url, init) => {
    const i = init as RequestInit; seen.push({ url: String(url), method: String(i.method), prefer: new Headers(i.headers).get('prefer'), body: i.body ? JSON.parse(String(i.body)) : null });
    if (String(url).includes('/childFolders') && i.method === 'POST') return reply(201, { id: 'F1', displayName: 'Invoices' });
    if (String(url).includes('/childFolders')) return reply(200, { value: [{ id: 'F0', displayName: 'Receipts' }] });
    if (String(url).endsWith('/move')) return reply(201, { id: 'same' });
    if (String(url).includes('/delta')) return reply(200, { value: [], '@odata.deltaLink': 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta?$deltatoken=1' });
    return reply(200, { value: [] });
  } });
  await g.inboxPage('T', null, '2026-01-01');
  await g.attachments('T', 'M');
  await g.attachmentBytes('T', 'M', 'A', 10).catch(() => null);
  assert.deepEqual(await g.inboxFolders('T'), [{ id: 'F0', name: 'Receipts' }]);
  assert.deepEqual(await g.createInboxFolder('T', 'Invoices'), { id: 'F1', name: 'Invoices' });
  await g.moveMessage('T', 'MSG/1', 'F1');
  for (const s of seen) assert.match(s.prefer ?? '', /IdType="ImmutableId"/, s.url);
  assert.match(seen[0].prefer ?? '', /odata\.maxpagesize=/, 'the page size is kept next to it');
  const create = seen.find((s) => s.method === 'POST' && s.url.endsWith('/inbox/childFolders'))!;
  assert.deepEqual(create.body, { displayName: 'Invoices' });
  const move = seen.find((s) => s.url.endsWith('/move'))!;
  assert.match(move.url, /\/me\/messages\/MSG%2F1\/move$/);
  assert.deepEqual(move.body, { destinationId: 'F1' });
});

test('the Graph client reads every page of folders and maps the two new refusals', async () => {
  let n = 0;
  const paged = createGraphClient({ fetch: async () => (n++ === 0 ? reply(200, { value: [{ id: 'A', displayName: 'One' }], '@odata.nextLink': 'https://graph.microsoft.com/v1.0/next' }) : reply(200, { value: [{ id: 'B', displayName: 'Two' }] })) });
  assert.deepEqual((await paged.inboxFolders('T')).map((f) => f.name), ['One', 'Two']);
  const away = createGraphClient({ fetch: async () => reply(200, { value: [], '@odata.nextLink': 'https://evil.example.com/x' }) });
  assert.deepEqual(await away.inboxFolders('T'), [], 'a link to another host is not followed');
  const kind = (status: number) => createGraphClient({ fetch: async () => reply(status, {}) }).moveMessage('T', 'M', 'D').then(() => 'ok', (e: GraphError) => e.kind);
  assert.equal(await kind(403), 'forbidden');
  assert.equal(await kind(404), 'gone');
  assert.equal(await kind(429), 'throttled');
});

test('D3: through the monitor, a trusted sender is released only when Microsoft\'s own result says the email passed', async () => {
  const w = world(); const id = await w.connect('full');
  w.as(w.ann, () => w.svc.setSenderRule(id, { address: 'billing@vendor.com', rule: 'trusted' }));
  w.gr.add({ id: 'ok1', attachments: [w.gr.attachment('a.pdf', PDF(1))] });
  w.gr.add({ id: 'forged', attachments: [w.gr.attachment('b.pdf', PDF(2))], authResults: 'spf=fail smtp.mailfrom=vendor.com; dmarc=fail header.from=vendor.com' });
  w.gr.add({ id: 'none', attachments: [w.gr.attachment('c.pdf', PDF(3))], authResults: null });
  await w.read(id); await w.flush();
  assert.equal(w.caps('ok1')[0].state, 'released');
  assert.equal(w.caps('forged')[0].state, 'held');
  assert.equal(w.caps('none')[0].state, 'held');
});
