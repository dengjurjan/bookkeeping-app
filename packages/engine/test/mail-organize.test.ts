// Mail intake, Phase 4b (organizing from the mail client): moving emails (also to Deleted Items), making and renaming folders, and Undo. What is proved: only a
// mailbox approved with full access is ever changed, only by its connector or an owner, every act is written down first and settled after, an undo is allowed
// only while it is still the latest thing done to that email or folder, the folders Books files into keep their names, and the database holds each of these rules itself.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { GraphError } from '../src/mail-graph.ts';
import { secureOwner } from './support.ts';
import { fakeGraph, fakeMicrosoft, memorySecrets } from './mail-fake.ts';

const PW = 'a long enough passphrase 1';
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


const rejects = async (p: Promise<unknown>, status: number, why?: string) =>
  assert.rejects(p, (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);
const actions = (w: ReturnType<typeof world>) => w.db.prepare('SELECT * FROM mail_actions ORDER BY rowid').all() as any[];
const move = (w: ReturnType<typeof world>, id: string, ids: string[], to: string, who = w.ann) => w.as(who, () => w.svc.moveMessages(id, { messageIds: ids, toFolderId: to })) as Promise<any>;

test('a read-only mailbox is never changed: the engine says so, and the database would refuse anyway', async () => {
  const w = world(); const id = await w.connect('read_only');
  w.gr.add({ id: 'a' });
  await rejects(move(w, id, ['a'], 'deleted-id'), 409, 'read_only');
  await rejects(w.as(w.ann, () => w.svc.createFolder(id, { parentId: null, name: 'Taxes' })), 409, 'read_only');
  await rejects(w.as(w.ann, () => w.svc.renameFolder(id, { folderId: 'x', name: 'Y' })), 409, 'read_only');
  assert.deepEqual(w.gr.calls.filter((c) => ['move', 'create_folder', 'rename'].includes(c.what)), []);
  assert.throws(() => w.db.prepare("INSERT INTO mail_actions(id, mailbox_id, actor_id, kind, state, new_name, at) VALUES ('x', ?, ?, 'create_folder', 'pending', 'T', '2026-06-30T12:00:00Z')").run(id, w.ann), /read-only mailbox is never changed/);
  const f = await w.as(w.ann, () => w.svc.browseFolders(id)) as any; assert.equal(f.canOrganize, false);
});

test('an email moves to a folder and back, and each step is on record', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.folders.set('f-tax', 'Taxes'); w.gr.add({ id: 'a', subject: 'Receipt 1' });
  assert.equal(((await w.as(w.ann, () => w.svc.browseFolders(id))) as any).canOrganize, true);
  const r = await move(w, id, ['a'], 'f-tax');
  assert.equal(r.results[0].state, 'done'); assert.equal(w.gr.where('a'), 'Taxes');
  const row = actions(w)[0];
  assert.deepEqual([row.kind, row.state, row.message_id, row.subject, row.from_folder_name, row.to_folder_name], ['move', 'done', 'a', 'Receipt 1', 'Inbox', 'Taxes']);
  assert.equal(w.count("SELECT COUNT(*) n FROM change_log WHERE action = 'mail_moved'"), 1);
  const list = await w.as(w.ann, () => w.svc.listActions(id)) as any;
  assert.equal(list.actions[0].undoable, true);
  await w.as(w.ann, () => w.svc.undoAction(id, row.id));
  assert.equal(w.gr.where('a'), 'Inbox');
  assert.equal(actions(w)[0].state, 'undone');
  await rejects(w.as(w.ann, () => w.svc.undoAction(id, row.id)), 409, 'already_undone');
  assert.equal(w.count("SELECT COUNT(*) n FROM change_log WHERE action = 'mail_action_undone'"), 1);
});

test('delete is a move to Deleted Items, never a permanent delete, and it can be undone', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.add({ id: 'a' });
  const r = await move(w, id, ['a'], 'deleted-id');
  assert.equal(r.results[0].state, 'done'); assert.equal(w.gr.where('a'), 'deleted-id');
  assert.equal(actions(w)[0].to_folder_name, 'Deleted Items');
  await w.as(w.ann, () => w.svc.undoAction(id, actions(w)[0].id));
  assert.equal(w.gr.where('a'), 'Inbox');
  assert.ok(!w.gr.calls.some((c) => (c.what as string) === 'delete'));
});

test('several emails move together; one that is gone or already there does not stop the rest, and a throttle stops the rest politely', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.folders.set('f-tax', 'Taxes');
  w.gr.add({ id: 'a' }); w.gr.add({ id: 'b' }); w.gr.add({ id: 'c', parentFolderId: 'f-tax', folderId: 'f-tax' }); w.gr.add({ id: 'd' }); w.gr.add({ id: 'e' });
  w.gr.failMove.set('d', { error: new GraphError('throttled'), times: -1 });
  const r = await move(w, id, ['a', 'ghost', 'c', 'b', 'd', 'e'], 'f-tax');
  assert.deepEqual(r.results.map((x: any) => [x.messageId, x.state, x.why ?? null]), [['a', 'done', null], ['ghost', 'failed', 'gone'], ['c', 'skipped', 'same_folder'], ['b', 'done', null], ['d', 'failed', 'throttled'], ['e', 'failed', 'throttled']]);
  assert.deepEqual(actions(w).map((x) => [x.message_id, x.state, x.last_error]), [['a', 'done', null], ['b', 'done', null], ['d', 'failed', 'throttled']]);
  await rejects(move(w, id, [], 'f-tax'), 422);
  await rejects(move(w, id, Array.from({ length: 51 }, (_v, i) => `m${i}`), 'f-tax'), 422);
  await rejects(move(w, id, ['a'], 'nowhere'), 404, 'folder_not_found');
});

test('an undo is refused when the email was moved again, in Books or outside it, and when its first folder is gone', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.folders.set('f-a', 'A'); w.gr.folders.set('f-b', 'B'); w.gr.add({ id: 'm' });
  await move(w, id, ['m'], 'f-a'); await move(w, id, ['m'], 'f-b');
  const [first, second] = actions(w);
  await rejects(w.as(w.ann, () => w.svc.undoAction(id, first.id)), 409, 'changed_since');
  const list = await w.as(w.ann, () => w.svc.listActions(id)) as any;
  assert.deepEqual(list.actions.map((a: any) => a.undoable), [true, false]);
  assert.throws(() => w.db.prepare("UPDATE mail_actions SET state = 'undone', undone_at = '2026-06-30T12:00:00Z', undone_by = ? WHERE id = ?").run(w.ann, first.id), /latest thing done/);
  w.gr.messages.find((x) => x.id === 'm')!.folderId = 'archive-id'; // moved in Outlook
  await rejects(w.as(w.ann, () => w.svc.undoAction(id, second.id)), 409, 'changed_since');
  w.gr.folders.set('f-src', 'Source'); w.gr.folders.set('f-dest', 'Dest');
  w.gr.add({ id: 'n', parentFolderId: 'f-src', folderId: 'f-src' });
  await move(w, id, ['n'], 'f-dest');
  w.gr.folders.delete('f-src'); // the folder it came from was deleted in Outlook
  await rejects(w.as(w.ann, () => w.svc.undoAction(id, actions(w).at(-1).id)), 409, 'folder_gone');
  assert.equal(w.gr.where('n'), 'Dest');
});

test('a failed move is on record as failed, writes no change log entry, and a busy mailbox refuses a second change', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.folders.set('f-tax', 'Taxes'); w.gr.add({ id: 'a' }); w.gr.add({ id: 'b' });
  w.gr.failMove.set('a', { error: new GraphError('forbidden'), times: 1 });
  const r = await move(w, id, ['a'], 'f-tax');
  assert.deepEqual([r.results[0].state, r.results[0].why], ['failed', 'forbidden']);
  assert.equal(w.count("SELECT COUNT(*) n FROM change_log WHERE action = 'mail_moved'"), 0);
  assert.equal(w.gr.where('a'), 'Inbox');
  const both = await Promise.allSettled([move(w, id, ['a'], 'f-tax'), move(w, id, ['b'], 'f-tax')]);
  assert.equal(both.filter((x) => x.status === 'rejected').length, 1);
  assert.equal((both.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason.code, 'busy');
});

test('folders are made anywhere, never twice, never with a reserved or odd name, and making one is not undone', async () => {
  const w = world(); const id = await w.connect('full');
  const mk = (body: unknown, who = w.ann) => w.as(who, () => w.svc.createFolder(id, body)) as Promise<any>;
  const top = await mk({ parentId: null, name: '  Taxes 2026  ' });
  assert.equal(top.folder.name, 'Taxes 2026'); assert.equal(top.folder.parentId, null);
  const child = await mk({ parentId: top.folder.id, name: 'Q1' });
  assert.equal(w.gr.extra.get(child.folder.id)!.parentId, top.folder.id);
  await rejects(mk({ parentId: null, name: 'taxes 2026' }), 409, 'name_taken');
  await mk({ parentId: top.folder.id, name: 'taxes 2026' }); // the same name in another place is fine
  await rejects(mk({ parentId: 'inbox-id', name: 'invoices' }), 409, 'reserved_name');
  await mk({ parentId: null, name: 'Invoices' }); // only the Inbox's children are the Books folders
  await rejects(mk({ parentId: 'nowhere', name: 'X' }), 404, 'folder_not_found');
  for (const name of ['', '   ', '..', 'a\nb', 'x'.repeat(256), 5]) await rejects(mk({ parentId: null, name }), 422);
  await rejects(w.as(w.ann, () => w.svc.undoAction(id, actions(w)[0].id)), 409, 'not_undoable');
  assert.equal(actions(w)[0].folder_id, top.folder.id);
  w.gr.failCreate = { error: new GraphError('forbidden'), times: 1 };
  await rejects(mk({ parentId: null, name: 'Nope' }), 403);
  assert.equal(actions(w).at(-1).state, 'failed');
});

test('a folder is renamed and renamed back; Microsoft’s folders and the Books folders keep their names', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.folders.set('f-inv', 'Invoices'); w.gr.folders.set('f-mine', 'Mine'); w.gr.folders.set('f-other', 'Other');
  const ren = (folderId: string, name: string) => w.as(w.ann, () => w.svc.renameFolder(id, { folderId, name })) as Promise<any>;
  await ren('f-mine', 'Taxes');
  assert.equal(w.gr.folders.get('f-mine'), 'Taxes');
  assert.deepEqual([actions(w)[0].old_name, actions(w)[0].new_name], ['Mine', 'Taxes']);
  await rejects(ren('f-mine', 'Taxes'), 409, 'same_name');
  await rejects(ren('f-mine', 'other'), 409, 'name_taken');
  await rejects(ren('f-mine', 'receipts'), 409, 'reserved_name');
  await rejects(ren('f-inv', 'Bills'), 409, 'folder_kept');
  await rejects(ren('inbox-id', 'Main'), 409, 'folder_kept');
  await rejects(ren('deleted-id', 'Bin'), 409, 'folder_kept');
  await rejects(ren('nowhere', 'X'), 404, 'folder_not_found');
  await rejects(ren('f-mine', ''), 422);
  await ren('f-mine', 'Taxes 2026');
  const [first, second] = actions(w);
  await rejects(w.as(w.ann, () => w.svc.undoAction(id, first.id)), 409, 'changed_since');
  w.gr.folders.set('f-mine', 'Renamed outside'); // renamed in Outlook
  await rejects(w.as(w.ann, () => w.svc.undoAction(id, second.id)), 409, 'changed_since');
  w.gr.folders.set('f-mine', 'Taxes 2026');
  await w.as(w.ann, () => w.svc.undoAction(id, second.id));
  assert.equal(w.gr.folders.get('f-mine'), 'Taxes');
  await w.as(w.ann, () => w.svc.undoAction(id, first.id));
  assert.equal(w.gr.folders.get('f-mine'), 'Mine');
});

test('only the connector and the owner may organize; the owner’s changes to another person’s mailbox are on record', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.folders.set('f-tax', 'Taxes'); w.gr.add({ id: 'a' }); w.gr.add({ id: 'b' });
  const other = w.svc.createUser({ username: 'carla', role: 'bookkeeper', password: PW, connector: true }).id;
  for (const who of [w.bo, w.vi]) {
    await rejects(move(w, id, ['a'], 'f-tax', who), 403);
    await rejects(w.as(who, () => w.svc.listActions(id)), 403);
    await rejects(w.as(who, () => w.svc.createFolder(id, { parentId: null, name: 'X' })), 403);
  }
  await rejects(move(w, id, ['a'], 'f-tax', other), 404);
  await rejects(w.as(other, () => w.svc.undoAction(id, 'x')), 404);
  const audits = () => w.count("SELECT COUNT(*) n FROM change_log WHERE action = 'mail_owner_read'");
  await move(w, id, ['a'], 'f-tax'); assert.equal(audits(), 0);
  await move(w, id, ['b'], 'f-tax', w.OWNER); assert.equal(audits(), 1);
  const list = await w.as(w.OWNER, () => w.svc.listActions(id)) as any;
  assert.deepEqual(list.actions.map((a: any) => a.mine), [true, false]);
  assert.equal(audits(), 2);
  await w.as(w.OWNER, () => w.svc.undoAction(id, actions(w)[1].id)); assert.equal(audits(), 3);
  assert.equal(w.gr.where('b'), 'Inbox');
});

test('the database keeps the record: no edits, no deletes, set transitions, and only people who look after the mailbox', async () => {
  const w = world(); const id = await w.connect('full');
  w.gr.folders.set('f-tax', 'Taxes'); w.gr.add({ id: 'a' });
  await move(w, id, ['a'], 'f-tax');
  const row = actions(w)[0];
  const run = (sql: string, ...a: unknown[]) => w.db.prepare(sql).run(...a);
  assert.throws(() => run('DELETE FROM mail_actions WHERE id = ?', row.id), /is kept/);
  assert.throws(() => run("UPDATE mail_actions SET subject = 'x' WHERE id = ?", row.id), /not edited afterwards/);
  assert.throws(() => run("UPDATE mail_actions SET actor_id = ? WHERE id = ?", w.bo, row.id), /not edited afterwards/);
  assert.throws(() => run("UPDATE mail_actions SET state = 'pending', last_error = NULL WHERE id = ?", row.id), /no other way/);
  assert.throws(() => run("UPDATE mail_actions SET state = 'failed' WHERE id = ?", row.id), /no other way/);
  assert.throws(() => run("UPDATE mail_actions SET state = 'undone', undone_at = '2026-06-30T12:00:00Z', undone_by = ? WHERE id = ?", w.vi, row.id), /only by the person who looks after/);
  assert.throws(() => run("UPDATE mail_actions SET state = 'undone', undone_at = '2026-06-30T12:00:00Z', undone_by = ? WHERE id = ?", w.bo, row.id), /only by the person who looks after/);
  assert.throws(() => run("INSERT INTO mail_actions(id, mailbox_id, actor_id, kind, state, new_name, at) VALUES ('y', ?, ?, 'create_folder', 'pending', 'T', '2026-06-30T12:00:00Z')", id, w.bo), /only by the person who looks after it or an owner/);
  assert.throws(() => run("INSERT INTO mail_actions(id, mailbox_id, actor_id, kind, state, new_name, at) VALUES ('y', ?, ?, 'create_folder', 'done', 'T', '2026-06-30T12:00:00Z')", id, w.ann), /pending first/);
  assert.throws(() => run("INSERT INTO mail_actions(id, mailbox_id, actor_id, kind, state, message_id, from_folder_id, from_folder_name, to_folder_id, to_folder_name, at) VALUES ('y', ?, ?, 'move', 'pending', 'm', 'same', 'S', 'same', 'S', '2026-06-30T12:00:00Z')", id, w.ann), /CHECK/);
  assert.throws(() => run("INSERT INTO mail_actions(id, mailbox_id, actor_id, kind, state, new_name, at) VALUES ('y', ?, ?, 'create_folder', 'pending', ?, '2026-06-30T12:00:00Z')", id, w.ann, 'a\u0001b'), /CHECK/);
  run("UPDATE mail_actions SET state = 'undone', undone_at = '2026-06-30T12:00:00Z', undone_by = ? WHERE id = ?", w.ann, row.id); // the owner/connector may
  assert.equal(actions(w)[0].state, 'undone');
});
