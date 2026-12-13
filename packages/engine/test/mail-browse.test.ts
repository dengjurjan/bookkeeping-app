// Mail intake, Phase 4 (the mail client, read only): browsing a mailbox's folders, messages and files. What is proved: only the connector and the owner may,
// an owner's reads leave a record, nothing is changed in the mailbox (not even the read flag), and a hostile email is made harmless (and the screen's frame
// does not depend on that being perfect).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { FRAME_POLICY, sanitizeEmailHtml } from '../src/mail-reader.ts';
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
const writes = (w: ReturnType<typeof world>) => w.gr.calls.filter((c) => ['create', 'move'].includes(c.what));

test('the connector sees every folder with counts, on a read-only mailbox too, and nothing is written', async () => {
  const w = world(); const id = await w.connect('read_only');
  w.gr.add({ id: 'a', isRead: false }); w.gr.add({ id: 'b', isRead: true });
  const r = await w.as(w.ann, () => w.svc.browseFolders(id)) as any;
  assert.equal(r.access, 'read_only');
  const inbox = r.folders.find((f: any) => f.wellKnown === 'inbox');
  assert.deepEqual([inbox.name, inbox.unread, inbox.total], ['Inbox', 1, 2]);
  assert.ok(r.folders.some((f: any) => f.wellKnown === 'sentitems'));
  assert.deepEqual(writes(w), []);
});

test('messages come newest first, a page at a time, with a plain position to continue from', async () => {
  const w = world(); const id = await w.connect('read_only');
  for (let i = 0; i < 30; i++) w.gr.add({ id: `m${i}`, subject: `S${i}`, receivedAt: `2026-06-${String(1 + (i % 28)).padStart(2, '0')}T10:00:00Z`.replace('T10', `T${String(10 + Math.floor(i / 28)).padStart(2, '0')}`) });
  const p1 = await w.as(w.ann, () => w.svc.browseMessages(id, { folderId: 'inbox-id' })) as any;
  assert.equal(p1.messages.length, 25); assert.equal(p1.next, 25);
  assert.ok(p1.messages[0].receivedAt >= p1.messages[24].receivedAt);
  const p2 = await w.as(w.ann, () => w.svc.browseMessages(id, { folderId: 'inbox-id', skip: 25 })) as any;
  assert.equal(p2.messages.length, 5); assert.equal(p2.next, null);
  await rejects(w.as(w.ann, () => w.svc.browseMessages(id, { folderId: 'inbox-id', skip: -1 })), 422);
  await rejects(w.as(w.ann, () => w.svc.browseMessages(id, { folderId: 'inbox-id', skip: 'https://evil.example/x' })), 422);
  await rejects(w.as(w.ann, () => w.svc.browseMessages(id, {})), 422);
});

test('an email is opened as safe HTML with its text, its files are listed, and reading it changes nothing', async () => {
  const w = world(); const id = await w.connect('full');
  const html = '<html><body onload="steal()"><p onclick="x()" style="color:red;background:url(http://evil/x)">Hello <a href="javascript:alert(1)">bad</a> <a href="https://shop.example/pay">pay</a></p><img src="http://tracker.example/p.gif" alt="logo"><script>alert(1)</script><iframe src="http://evil"></iframe></body></html>';
  w.gr.add({ id: 'h1', subject: 'Hi', body: html, bodyType: 'html', attachments: [w.gr.attachment('inv.pdf', Buffer.from('%PDF-1.4 x'))], to: [{ name: 'Me', address: 'me@example.com' }] });
  const m = await w.as(w.ann, () => w.svc.browseMessage(id, 'h1')) as any;
  assert.equal(m.policy, FRAME_POLICY);
  assert.ok(!/script|iframe|onclick|onload|javascript:|tracker|evil|<img/i.test(m.html), m.html);
  assert.match(m.html, /\[image: logo\]/); assert.match(m.html, /title="https:\/\/shop\.example\/pay"/);
  assert.match(m.text, /Hello bad pay/);
  assert.deepEqual(m.attachments.map((a: any) => a.name), ['inv.pdf']);
  assert.deepEqual(m.to, [{ name: 'Me', address: 'me@example.com' }]);
  assert.deepEqual(writes(w), []);
  assert.equal(w.gr.messages.find((x) => x.id === 'h1')!.isRead ?? false, false, 'opening an email does not mark it read');
  w.gr.add({ id: 't1', body: 'Plain <b>text</b> mail', bodyType: 'text' });
  const t = await w.as(w.ann, () => w.svc.browseMessage(id, 't1')) as any;
  assert.equal(t.html, null); assert.equal(t.text, 'Plain <b>text</b> mail');
  await rejects(w.as(w.ann, () => w.svc.browseMessage(id, 'nope')), 404);
  await rejects(w.as(w.ann, () => w.svc.browseMessage(id, '')), 422);
});

test('only the connector and the owner may read, and the owner leaves a record for each act in someone else’s mailbox', async () => {
  const w = world(); const id = await w.connect('read_only');
  w.gr.add({ id: 'a', attachments: [w.gr.attachment('x.pdf', Buffer.from('%PDF-1.4 x'))] });
  await rejects(w.as(w.bo, () => w.svc.browseFolders(id)), 403);
  await rejects(w.as(w.vi, () => w.svc.browseFolders(id)), 403);
  await rejects(w.as(w.vi, () => w.svc.browseMessage(id, 'a')), 403);
  const audits = () => w.count("SELECT COUNT(*) n FROM change_log WHERE action = 'mail_owner_read'");
  await w.as(w.ann, () => w.svc.browseFolders(id));
  assert.equal(audits(), 0, 'a person reading their own mailbox is not an owner read');
  await w.as(w.OWNER, () => w.svc.browseFolders(id));
  await w.as(w.OWNER, () => w.svc.browseMessages(id, { folderId: 'inbox-id' }));
  await w.as(w.OWNER, () => w.svc.browseMessage(id, 'a'));
  assert.equal(audits(), 3);
  const what = (w.db.prepare("SELECT detail FROM change_log WHERE action = 'mail_owner_read' ORDER BY rowid DESC LIMIT 1").get() as any).detail as string;
  assert.match(what, /message_read/);
});

test('a mailbox that is not approved, or an unknown one, cannot be read', async () => {
  const w = world();
  w.ms.account = { address: 'new@example.com', name: 'N' };
  const s = await w.as(w.ann, () => w.svc.startSignIn({ access: 'read_only' }));
  w.wait(w.ms.intervalSeconds + 1);
  const r = await w.as(w.ann, () => w.svc.checkSignIn(s.id)) as { mailbox?: { id: string } };
  await rejects(w.as(w.ann, () => w.svc.browseFolders(r.mailbox!.id)), 409, 'not_approved');
  await rejects(w.as(w.ann, () => w.svc.browseFolders('nope')), 404);
});

test('a file of an email downloads under a safe name, and one that is too big or not a file is refused', async () => {
  const w = world(); const id = await w.connect('read_only');
  w.gr.add({ id: 'a', attachments: [w.gr.attachment('../../evil.pdf', Buffer.from('%PDF-1.4 hello')), w.gr.attachment('big.pdf', Buffer.from('%PDF-1.4'), { size: 30 * 1024 * 1024 })] });
  const ok = await w.as(w.ann, () => w.svc.browseAttachment(id, 'a', 'att-../../evil.pdf')) as any;
  assert.equal(ok.filename, '.._.._evil.pdf'); assert.equal(ok.data.toString(), '%PDF-1.4 hello');
  await rejects(w.as(w.ann, () => w.svc.browseAttachment(id, 'a', 'att-big.pdf')), 413);
  await rejects(w.as(w.ann, () => w.svc.browseAttachment(id, 'a', 'att-missing')), 404);
  await rejects(w.as(w.bo, () => w.svc.browseAttachment(id, 'a', 'att-big.pdf')), 403);
});

test('the sanitiser removes active content in the ways attackers try, and keeps ordinary formatting', () => {
  const bad = [
    '<SCRIPT>alert(1)</SCRIPT>', '<scr<script>ipt>alert(1)</scr</script>ipt>', '<img src=x onerror=alert(1)>', '<svg onload=alert(1)><circle/></svg>', '<a href="JaVaScRiPt:alert(1)">x</a>',
    '<a href="&#106;avascript:alert(1)">x</a>', '<body onload=alert(1)>', '<div style="background:url(javascript:alert(1))">x</div>', '<meta http-equiv="refresh" content="0;url=http://evil">',
    '<base href="http://evil/">', '<link rel=stylesheet href="http://evil/x.css">', '<form action="http://evil"><input name=a></form>', '<object data="http://evil"></object>',
    '<style>@import url(http://evil/x.css);</style>', '<math><mtext></form><form><mglyph><style></math><img src onerror=alert(1)>', '<iframe srcdoc="<script>alert(1)</script>"></iframe>',
  ];
  for (const b of bad) {
    const out = sanitizeEmailHtml(`<p>before</p>${b}<p>after</p>`);
    assert.ok(!/<(script|svg|iframe|object|form|meta|base|link|style|math|input)\b|\bon\w+\s*=|javascript:|http-equiv|@import|evil|url\(/i.test(out), `${b} -> ${out}`);
    assert.match(out, /before/); assert.match(out, /after/);
  }
  const good = sanitizeEmailHtml('<table><tr><td colspan="2"><b>Total</b> <i>$5</i></td></tr></table><ul><li>one</li></ul><br><h2>Hi</h2>');
  assert.match(good, /<table><tr><td colspan="2"><b>Total<\/b> <i>\$5<\/i><\/td><\/tr><\/table>/); assert.match(good, /<ul><li>one<\/li><\/ul>/); assert.match(good, /<h2>Hi<\/h2>/);
});
