// Mail intake, Phase 1 (docs/MAIL-INTAKE-PHASE-1.md): the records, who may see and do what, and the rules that hold even when the program is bypassed.
// No mail is read anywhere here; captures are handed to `recordCapture`, which the Phase 2 monitor will call. Each rule is proved twice where it matters:
// through the service (the plain-language refusal) and with raw SQL (the database refusing on its own, which is what protects against a bug).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { sniffContentType, HOLD_DAYS, MAX_FILE_BYTES } from '../src/mail.ts';
import { secureOwner } from './support.ts';
import { fakeMicrosoft, memorySecrets } from './mail-fake.ts';

const PW = 'a long enough passphrase 1';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\n%%EOF\n');
const PDF2 = Buffer.from('%PDF-1.4\n2 0 obj<<>>endobj\n%%EOF\n');
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest of the picture')]);
const EXE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]);

function world() {
  let now = Date.parse('2026-06-30T12:00:00.000Z');
  const db = openDb(':memory:');
  let clockNow = () => 0;
  const ms = fakeMicrosoft(() => clockNow());
  const secrets = memorySecrets();
  const svc = createService(db, { clock: () => new Date(now), today: () => new Date(now).toISOString().slice(0, 10), secrets, microsoft: ms.client, isEncrypted: () => true });
  secureOwner(svc);
  const OWNER = 'user-owner';
  const mk = (username: string, role: 'owner' | 'bookkeeper' | 'viewer', connector = false) => svc.createUser({ username, role, password: PW, connector }).id;
  const ann = mk('annie', 'bookkeeper', true); // a bookkeeper with the connector right
  const bo = mk('bobby', 'bookkeeper'); // a bookkeeper without it
  const vi = mk('vivian', 'viewer'); // a viewer without it
  const vc = mk('victor', 'bookkeeper', true); // a bookkeeper with it (a viewer cannot hold it: decision 2026-12-14, see mail-rights.test.ts)
  const as = <T>(id: string, fn: () => T) => svc.as(id, fn);
  clockNow = () => now;
  const advanceDays = (d: number) => { now += d * 24 * 3600 * 1000; };
  /** Connects a mailbox the way a person does: Microsoft's sign-in, then the mailbox waits for the owner. */
  const request = async (by: string, address = 'ap@example.com', access: 'read_only' | 'full' = 'read_only') => {
    ms.account = { address, name: '' };
    const s = await as(by, () => svc.startSignIn({ access }));
    now += (ms.intervalSeconds + 1) * 1000; // Microsoft is asked no sooner than it allows
    const r = await as(by, () => svc.checkSignIn(s.id)) as { status: string; mailbox?: any };
    assert.equal(r.status, 'done');
    return r.mailbox as { id: string; status: string; address: string; connectorId: string };
  };
  /** Signs in again to a mailbox that exists (the level of access stays whatever the mailbox has). */
  const signInAgain = async (by: string, mailboxId: string, address?: string) => {
    const addr = address ?? (db.prepare('SELECT address FROM mailboxes WHERE id = ?').get(mailboxId) as { address: string }).address;
    ms.account = { address: addr, name: '' };
    const s = await as(by, () => svc.startSignIn({ access: 'read_only', mailboxId }));
    now += (ms.intervalSeconds + 1) * 1000;
    return await as(by, () => svc.checkSignIn(s.id)) as { status: string; mailbox?: any };
  };
  const approved = async (by: string, address = 'ap@example.com', access: 'read_only' | 'full' = 'read_only') => {
    const m = await request(by, address, access);
    as(OWNER, () => svc.approveMailbox(m.id));
    return m.id;
  };
  let seq = 0;
  const capture = (mailboxId: string, items: { kind?: 'invoice' | 'receipt' | 'statement' | 'unknown'; file?: { filename: string; data: Buffer }; flag?: any }[], o: { sender?: string; at?: string; id?: string; body?: string; verified?: boolean } = {}) =>
    svc.recordCapture({
      mailboxId, providerMessageId: o.id ?? `msg-${++seq}`, senderAddress: o.sender ?? 'billing@vendor.com', senderName: 'Vendor Billing', receivedAt: o.at ?? '2026-06-20T10:00:00Z',
      subject: 'Your invoice', originalFolderId: 'inbox-id', originalFolderName: 'Inbox', bodyText: o.body, senderVerified: o.verified ?? true, items: items.map((i) => ({ kind: i.kind ?? 'invoice', ...i })),
    }) as Extract<ReturnType<typeof svc.recordCapture>, { messageId: string }>;
  return { db, svc, ms, secrets, signInAgain, OWNER, ann, bo, vi, vc, as, advanceDays, request, approved, capture, count: (sql: string) => (db.prepare(sql).get() as { n: number }).n, nowIso: () => new Date(now).toISOString() };
}
const refusedAsync = async (fn: () => Promise<unknown>, status: number, why?: string) =>
  assert.rejects(fn, (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);
const refused = (fn: () => unknown, status: number, why?: string) =>
  assert.throws(fn, (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);
const dbRefuses = (fn: () => unknown, text: RegExp) => assert.throws(fn, (e: Error) => text.test(e.message));
const count = (db: any, sql: string, ...a: unknown[]) => Number(db.prepare(sql).get(...a).n);

test('P1 the connector right: owners always may, others only with the right, and the flag is in the audit trail', async () => {
  const w = world();
  await refusedAsync(() => w.request(w.bo), 403, 'forbidden'); // a bookkeeper without the right
  await refusedAsync(() => w.request(w.vi), 403, 'forbidden');
  assert.equal((await w.request(w.ann, 'a@example.com')).status, 'waiting_approval');
  assert.equal((await w.request(w.vc, 'v@example.com')).connectorId, w.vc, 'a bookkeeper with the right may connect');
  assert.equal((await w.request(w.OWNER, 'o@example.com')).connectorId, w.OWNER, 'an owner may with or without the flag');
  await refusedAsync(() => w.request(w.ann, 'A@Example.com'), 409, 'mailbox_exists'); // the same address, in another case
  // only someone who manages users can give or take the right
  refused(() => w.as(w.ann, () => w.svc.updateUser(w.bo, { connector: true })), 403);
  assert.equal(w.as(w.OWNER, () => w.svc.updateUser(w.bo, { connector: true })).connector, true);
  assert.ok(w.svc.listAudit().some((a: any) => a.table === 'users' && /connector/.test(JSON.stringify(a.detail ?? a))), 'the change is recorded');
});

test('P1 nothing is captured, in the service or the database, until an owner approves the mailbox', async () => {
  const w = world();
  const m = await w.request(w.ann);
  refused(() => w.capture(m.id, [{ file: { filename: 'a.pdf', data: PDF } }]), 409, 'mailbox_not_approved');
  dbRefuses(() => w.db.prepare("INSERT INTO mail_messages(id, mailbox_id, provider_message_id, sender_address, received_at, original_folder_id, original_folder_name, captured_at) VALUES ('x', ?, 'p', 'a@b.co', '2026-06-20T00:00:00Z', 'f', 'Inbox', '2026-06-20T00:00:00Z')").run(m.id), /owner has not approved/);
  refused(() => w.as(w.ann, () => w.svc.approveMailbox(m.id)), 403); // the connector cannot approve their own
  refused(() => w.as(w.bo, () => w.svc.approveMailbox(m.id)), 403);
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET status='approved', approved_by=?, approved_at='2026-06-30T00:00:00.000Z', approved_access=access, backfill_from='2026-01-01' WHERE id=?").run(w.ann, m.id), /only an owner can approve/);
  const ok = w.as(w.OWNER, () => w.svc.approveMailbox(m.id));
  assert.equal(ok.status, 'approved');
  assert.equal(ok.backfillFrom, '2026-01-01', 'the first day is the start of the fiscal year');
  assert.equal(w.capture(m.id, [{ file: { filename: 'a.pdf', data: PDF } }]).captures.length, 1);
  refused(() => w.as(w.OWNER, () => w.svc.approveMailbox(m.id)), 409, 'not_waiting');
});

test('P1 a changed level of access stops capture until the owner approves it again, and the database agrees', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  const changed = w.as(w.ann, () => w.svc.changeMailboxAccess(id, { access: 'full' }));
  assert.equal(changed.status, 'waiting_approval');
  assert.equal(changed.approvedAt, null);
  refused(() => w.capture(id, [{ file: { filename: 'a.pdf', data: PDF } }]), 409, 'mailbox_not_approved');
  refused(() => w.as(w.ann, () => w.svc.changeMailboxAccess(id, { access: 'full' })), 409, 'same_access');
  refused(() => w.as(w.OWNER, () => w.svc.approveMailbox(id)), 409, 'sign_in_needed'); // Microsoft has not yet consented to the higher level
  await w.signInAgain(w.ann, id);
  w.as(w.OWNER, () => w.svc.approveMailbox(id));
  const row = w.db.prepare('SELECT access, approved_access, backfill_from FROM mailboxes WHERE id = ?').get(id) as any;
  assert.deepEqual(row, { access: 'full', approved_access: 'full', backfill_from: '2026-01-01' });
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET access = 'read_only' WHERE id = ?").run(id), /approve it again|approved_access|CHECK/);
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET backfill_from = '2020-01-01' WHERE id = ?").run(id), /never moved/);
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET address = 'other@example.com' WHERE id = ?").run(id), /keeps its address/);
  dbRefuses(() => w.db.prepare('DELETE FROM mailboxes WHERE id = ?').run(id), /never deleted/);
});

test('P1 who sees what: a connector sees their own, the owner everything and leaves a record, bookkeepers only what is released', async () => {
  const w = world();
  const a = await w.approved(w.ann, 'ann@example.com');
  const v = await w.approved(w.vc, 'vic@example.com');
  const cap = w.capture(a, [{ file: { filename: 'inv.pdf', data: PDF } }]).captures[0];
  // held: the connector and the owner may see it; bookkeepers, viewers and other connectors may not
  assert.equal(w.as(w.ann, () => w.svc.listHeld(a)).bySender[0].items.length, 1);
  refused(() => w.as(w.bo, () => w.svc.listHeld(a)), 403);
  refused(() => w.as(w.vi, () => w.svc.listHeld(a)), 403);
  refused(() => w.as(w.vc, () => w.svc.listHeld(a)), 404, 'not_found'); // another connector is told it does not exist
  refused(() => w.as(w.bo, () => w.svc.getCaptureFile(cap.id)), 404, 'not_found');
  refused(() => w.as(w.vi, () => w.svc.getCaptureFile(cap.id)), 403);
  assert.deepEqual(w.as(w.bo, () => w.svc.listDocuments()), [], 'nothing released yet');
  refused(() => w.as(w.vi, () => w.svc.listDocuments()), 403, 'forbidden');
  assert.equal(w.as(w.ann, () => w.svc.listMailboxes()).length, 1);
  assert.equal(w.as(w.OWNER, () => w.svc.listMailboxes()).length, 2);
  refused(() => w.as(w.bo, () => w.svc.listMailboxes()), 403);
  // the owner's look at someone else's held mail is written down; looking at their own is not
  const before = count(w.db, "SELECT COUNT(*) n FROM change_log WHERE action = 'mail_owner_read'");
  w.as(w.OWNER, () => w.svc.listHeld(a));
  assert.equal(count(w.db, "SELECT COUNT(*) n FROM change_log WHERE action = 'mail_owner_read'"), before + 1);
  assert.equal(w.as(w.OWNER, () => w.svc.getCaptureFile(cap.id)).data.equals(PDF), true);
  assert.equal(count(w.db, "SELECT COUNT(*) n FROM change_log WHERE action = 'mail_owner_read'"), before + 2);
  const own = w.OWNER;
  const m3 = await w.approved(own, 'own@example.com');
  const c3 = w.capture(m3, [{ file: { filename: 'o.pdf', data: PDF2 } }]).captures[0];
  w.as(own, () => w.svc.listHeld(m3)); w.as(own, () => w.svc.getCaptureFile(c3.id));
  assert.equal(count(w.db, "SELECT COUNT(*) n FROM change_log WHERE action = 'mail_owner_read'"), before + 2, 'the owner reading their own mailbox leaves no extra record');
  // released: bookkeepers and the owner see it, a viewer does not, a viewer-connector sees their own mailbox's captures in any state
  w.as(w.ann, () => w.svc.confirmCaptures(a, { ids: [cap.id], kind: 'invoice' }));
  const docs = w.as(w.bo, () => w.svc.listDocuments());
  assert.equal(docs.length, 1);
  assert.equal((docs[0] as any).message.subject, 'Your invoice');
  assert.equal(JSON.stringify(docs).includes('body'), false, 'the body of an email is never in what bookkeepers see');
  assert.equal(w.as(w.bo, () => w.svc.getCaptureFile(cap.id)).data.equals(PDF), true);
  refused(() => w.as(w.vi, () => w.svc.getCaptureFile(cap.id)), 403);
  const vcap = w.capture(v, [{ file: { filename: 'v.pdf', data: PNG } }]).captures[0];
  w.as(w.vc, () => w.svc.confirmCaptures(v, { ids: [vcap.id], kind: 'invoice' }));
  assert.equal(w.as(w.vc, () => w.svc.listMailboxCaptures(v)).length, 1, 'a bookkeeper who is the connector sees their own mailbox, released or not');
  assert.equal(w.as(w.vc, () => w.svc.getCaptureFile(vcap.id)).data.equals(PNG), true);
});

test('P1 a file is typed by its own bytes, never by its name; what is not kept becomes a flag with no file', async () => {
  assert.equal(sniffContentType(PDF), 'application/pdf');
  assert.equal(sniffContentType(PNG), 'image/png');
  assert.equal(sniffContentType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0])), 'image/jpeg');
  assert.equal(sniffContentType(Buffer.from('date,amount\n2026-01-01,10\n')), 'text/csv');
  assert.equal(sniffContentType(EXE), null);
  assert.equal(sniffContentType(Buffer.alloc(0)), null);
  const w = world();
  const id = await w.approved(w.ann);
  const r = w.capture(id, [
    { file: { filename: 'invoice.jpg', data: PDF } }, // a PDF with a picture's name: kept as a PDF
    { file: { filename: 'update.pdf', data: EXE } }, // a program with a PDF's name: not kept
    { file: { filename: '../../etc/passwd.pdf', data: PNG } },
    { flag: 'link_only' as const, kind: 'unknown' as const },
  ]).captures;
  assert.equal(r[0].flag, 'none');
  assert.equal(w.db.prepare('SELECT content_type FROM mail_documents WHERE id = ?').get(r[0].documentId as string).content_type, 'application/pdf');
  assert.equal(r[1].flag, 'unsupported_attachment');
  assert.equal(r[1].documentId, null);
  assert.equal(w.db.prepare('SELECT filename FROM mail_documents WHERE id = ?').get(r[2].documentId as string).filename.includes('/'), false);
  assert.equal(r[3].flag, 'link_only');
  const big = w.capture(id, [{ file: { filename: 'huge.pdf', data: Buffer.concat([Buffer.from('%PDF-'), Buffer.alloc(MAX_FILE_BYTES)]) } }]).captures[0];
  assert.equal(big.flag, 'oversize');
  assert.equal(big.documentId, null);
  // the database holds the same line
  dbRefuses(() => w.db.prepare("INSERT INTO mail_documents(id, filename, content_type, size, sha256, data, created_at) VALUES ('d', 'x.pdf', 'application/pdf', 4, ?, ?, '2026-06-30T00:00:00.000Z')").run(createHash('sha256').update('abcd').digest('hex'), Buffer.from('abcd')), /not what its type says/);
  dbRefuses(() => w.db.prepare('UPDATE mail_documents SET filename = ?').run('other.pdf'), /never edited/);
  dbRefuses(() => w.db.prepare('DELETE FROM mail_documents').run(), /never deleted/);
});

test('P1 everything is held at first, for 7 days, and then released by the program, never earlier', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  const c = w.capture(id, [{ file: { filename: 'a.pdf', data: PDF } }]).captures[0];
  assert.equal(c.state, 'held');
  const row = () => w.db.prepare('SELECT state, release_at, released_by FROM mail_captures WHERE id = ?').get(c.id) as any;
  assert.equal(new Date(row().release_at).getTime() - Date.parse(w.nowIso()), HOLD_DAYS * 24 * 3600 * 1000);
  assert.equal(w.svc.releaseDue().released, 0, 'nothing is due yet');
  w.advanceDays(HOLD_DAYS - 1);
  assert.equal(w.svc.releaseDue().released, 0);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET state='released', released_at=?, released_by='auto' WHERE id=?").run(w.nowIso(), c.id), /7 days are over/);
  w.advanceDays(1);
  assert.equal(w.svc.releaseDue().released, 1);
  assert.equal(row().state, 'released');
  assert.equal(row().released_by, 'auto');
  assert.equal(w.svc.releaseDue().released, 0, 'a second run does nothing');
  assert.equal(w.as(w.bo, () => w.svc.listDocuments()).length, 1);
});

test('P1 a decision is final: nothing is reopened, rejected, released again or edited, and the hold only moves later', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  const [a, b] = w.capture(id, [{ file: { filename: 'a.pdf', data: PDF } }, { file: { filename: 'b.pdf', data: PDF2 } }]).captures;
  refused(() => w.as(w.bo, () => w.svc.confirmCaptures(id, { ids: [a.id], kind: 'invoice' })), 403); // not a connector
  refused(() => w.as(w.vc, () => w.svc.confirmCaptures(id, { ids: [a.id], kind: 'invoice' })), 404);
  assert.deepEqual(w.as(w.ann, () => w.svc.confirmCaptures(id, { ids: [a.id], kind: 'invoice' })), { confirmed: 1 });
  refused(() => w.as(w.ann, () => w.svc.confirmCaptures(id, { ids: [a.id], kind: 'invoice' })), 409, 'not_held');
  refused(() => w.as(w.ann, () => w.svc.rejectCaptures(id, { ids: [a.id] })), 409, 'not_held');
  assert.deepEqual(w.as(w.ann, () => w.svc.rejectCaptures(id, { ids: [b.id] })), { rejected: 1 });
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET state='held', released_at=NULL, released_by=NULL, reviewed_by=NULL WHERE id=?").run(a.id), /cannot be reopened|decided capture is not changed|CHECK/);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET state='released', released_at=?, released_by=?, reviewed_by=?, rejected_at=NULL WHERE id=?").run(w.nowIso(), w.ann, w.ann, b.id), /cannot be reopened|decided capture is not changed/);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET kind='receipt' WHERE id=?").run(a.id), /set once, from unknown/);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET document_id=NULL WHERE id=?").run(a.id), /never changed/);
  dbRefuses(() => w.db.prepare('DELETE FROM mail_captures WHERE id=?').run(a.id), /never deleted/);
  dbRefuses(() => w.db.prepare('DELETE FROM mail_messages').run(), /never removed/);
  dbRefuses(() => w.db.prepare("UPDATE mail_messages SET subject='x'").run(), /never edited/);
  const c = w.capture(id, [{ file: { filename: 'c.pdf', data: Buffer.from('%PDF-1.4 third') } }]).captures[0];
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET release_at = '2026-06-01T00:00:00.000Z' WHERE id=?").run(c.id), /only be moved later/);
  // a stranger to the mailbox cannot decide it, even straight in the database
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET state='released', released_at=?, released_by=?, reviewed_by=? WHERE id=?").run(w.nowIso(), w.bo, w.bo, c.id), /connector or an owner/);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET state='rejected', rejected_at=?, reviewed_by=? WHERE id=?").run(w.nowIso(), w.vi, c.id), /connector or an owner/);
  refused(() => w.as(w.ann, () => w.svc.confirmCaptures(id, { ids: ['not-there'], kind: 'invoice' })), 404);
  const other = await w.approved(w.OWNER, 'other@example.com');
  refused(() => w.as(w.OWNER, () => w.svc.confirmCaptures(other, { ids: [c.id], kind: 'invoice' })), 404, 'not_found'); // an item of another mailbox
});

test('P1 a replayed email changes nothing, and an unchanged file is stored once', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  const first = w.capture(id, [{ file: { filename: 'a.pdf', data: PDF } }], { id: 'same' });
  const again = w.capture(id, [{ file: { filename: 'a.pdf', data: PDF } }], { id: 'same' });
  assert.equal(again.messageId, first.messageId);
  assert.equal(again.captures[0].isNew, false);
  assert.equal(count(w.db, 'SELECT COUNT(*) n FROM mail_captures'), 1);
  assert.equal(count(w.db, 'SELECT COUNT(*) n FROM mail_messages'), 1);
  // the same flag twice from one message is also one
  w.capture(id, [{ flag: 'link_only', kind: 'unknown' }], { id: 'links' });
  w.capture(id, [{ flag: 'link_only', kind: 'unknown' }], { id: 'links' });
  assert.equal(count(w.db, "SELECT COUNT(*) n FROM mail_captures WHERE flag = 'link_only'"), 1);
  w.capture(id, [{ file: { filename: 'copy.pdf', data: PDF } }], { id: 'other-mail' });
  assert.equal(count(w.db, 'SELECT COUNT(*) n FROM mail_documents'), 1, 'one stored file, two mails that brought it');
  assert.equal(count(w.db, 'SELECT COUNT(*) n FROM mail_captures WHERE document_id IS NOT NULL'), 2);
});

test('P1 a repeat of a file follows that file inside one mailbox, and another mailbox decides for itself', async () => {
  const w = world();
  const a = await w.approved(w.ann, 'a@example.com');
  const b = await w.approved(w.vc, 'b@example.com');
  const file = (n: string, d = PDF) => [{ file: { filename: n, data: d } }];
  const first = w.capture(a, file('1.pdf')).captures[0];
  // still held: the repeat is held with the same wait
  const rep1 = w.capture(a, file('2.pdf')).captures[0];
  assert.equal(rep1.state, 'held');
  // released through mailbox A: a later repeat in A is released at once, linked to the same document
  w.as(w.ann, () => w.svc.confirmCaptures(a, { ids: [first.id, rep1.id], kind: 'invoice' }));
  const rep2 = w.capture(a, file('3.pdf')).captures[0];
  assert.equal(rep2.state, 'released');
  assert.equal(rep2.documentId, first.documentId);
  assert.equal((w.db.prepare('SELECT released_by FROM mail_captures WHERE id = ?').get(rep2.id) as any).released_by, 'linked');
  // the same file in mailbox B: held for B's own connector, and linked to the one stored document
  const inB = w.capture(b, file('4.pdf')).captures[0];
  assert.equal(inB.state, 'held');
  assert.equal(inB.documentId, first.documentId);
  w.as(w.vc, () => w.svc.rejectCaptures(b, { ids: [inB.id] }));
  assert.equal((w.db.prepare('SELECT state FROM mail_captures WHERE id = ?').get(first.id) as any).state, 'released', 'a rejection in B never rejects A');
  // in B every copy was rejected, so a repeat in B is rejected too; in A it is still released
  assert.equal(w.capture(b, file('5.pdf')).captures[0].state, 'rejected');
  assert.equal(w.capture(a, file('6.pdf')).captures[0].state, 'released');
  // the database refuses a "linked" release with no released copy in that mailbox
  const lone = w.capture(b, file('7.pdf', PDF2)).captures[0];
  assert.equal(lone.state, 'held');
  dbRefuses(() => w.db.prepare(`INSERT INTO mail_captures(id, message_id, kind, flag, state, held_at, release_at, released_at, released_by, document_id)
    SELECT 'forged', message_id, 'invoice', 'none', 'released', '2026-06-30T00:00:00.000Z', '2026-07-07T00:00:00.000Z', '2026-06-30T00:00:00.000Z', 'linked', document_id FROM mail_captures WHERE id = ?`).run(lone.id), /held until the connector/);
});

test('P1 a trusted sender skips the hold, a never sender is turned away with only a count, and a rejected file stays rejected', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  w.as(w.ann, () => w.svc.setSenderRule(id, { address: 'Trusted@Vendor.com', rule: 'trusted' }));
  w.as(w.ann, () => w.svc.setSenderRule(id, { address: 'spam@junk.io', rule: 'never' }));
  refused(() => w.as(w.bo, () => w.svc.setSenderRule(id, { address: 'x@y.io', rule: 'never' })), 403);
  refused(() => w.as(w.vc, () => w.svc.setSenderRule(id, { address: 'x@y.io', rule: 'never' })), 404);
  const t = w.capture(id, [{ file: { filename: 't.pdf', data: PDF } }], { sender: 'trusted@vendor.com' }).captures[0];
  assert.equal(t.state, 'released');
  assert.equal((w.db.prepare('SELECT released_by, reviewed_by FROM mail_captures WHERE id = ?').get(t.id) as any).released_by, 'trusted');
  const never = w.capture(id, [{ file: { filename: 'n.pdf', data: PDF2 } }], { sender: 'spam@junk.io' });
  assert.deepEqual(never, { skipped: 'sender_never' });
  assert.equal(count(w.db, "SELECT COUNT(*) n FROM mail_messages WHERE sender_address = 'spam@junk.io'"), 0, 'nothing of the email is kept');
  assert.equal(w.as(w.ann, () => w.svc.listSenders(id)).find((s: any) => s.address === 'spam@junk.io')!.turnedAway, 1);
  // a file a person rejected is not released because the sender is trusted
  const stranger = w.capture(id, [{ file: { filename: 'r.pdf', data: Buffer.from('%PDF-1.4 reject me') } }], { sender: 'stranger@x.com' }).captures[0];
  w.as(w.ann, () => w.svc.rejectCaptures(id, { ids: [stranger.id] }));
  const again = w.capture(id, [{ file: { filename: 'r2.pdf', data: Buffer.from('%PDF-1.4 reject me') } }], { sender: 'trusted@vendor.com' }).captures[0];
  assert.equal(again.state, 'rejected');
  // "not financial, and never from this sender" in one action
  const c = w.capture(id, [{ file: { filename: 'm.pdf', data: Buffer.from('%PDF-1.4 marketing') } }], { sender: 'promo@shop.com' }).captures[0];
  w.as(w.ann, () => w.svc.rejectCaptures(id, { ids: [c.id], neverSender: 'promo@shop.com' }));
  assert.deepEqual(w.capture(id, [{ file: { filename: 'm2.pdf', data: PDF } }], { sender: 'promo@shop.com' }), { skipped: 'sender_never' });
  // the database: a "trusted" release needs a trusted rule, and a decided sender rule needs someone who may review
  dbRefuses(() => w.db.prepare(`INSERT INTO mail_captures(id, message_id, kind, flag, state, held_at, release_at, released_at, released_by, document_id)
    SELECT 'forged', m.id, 'invoice', 'none', 'released', '2026-06-30T00:00:00.000Z', '2026-07-07T00:00:00.000Z', '2026-06-30T00:00:00.000Z', 'trusted', ? FROM mail_messages m WHERE m.sender_address = 'promo@shop.com'`).run(t.documentId), /held until the connector/);
  dbRefuses(() => w.db.prepare("INSERT INTO mail_senders(mailbox_id, address, domain, rule, set_by, set_at) VALUES (?, 'q@r.com', 'r.com', 'trusted', ?, '2026-06-30T00:00:00.000Z')").run(id, w.bo), /connector or an owner/);
});

test('P1 mail from before the start day is skipped, and the database refuses it too', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  assert.deepEqual(w.capture(id, [{ file: { filename: 'old.pdf', data: PDF } }], { at: '2025-12-31T23:00:00Z' }), { skipped: 'before_start' });
  assert.equal(count(w.db, 'SELECT COUNT(*) n FROM mail_messages'), 0);
  dbRefuses(() => w.db.prepare("INSERT INTO mail_messages(id, mailbox_id, provider_message_id, sender_address, received_at, original_folder_id, original_folder_name, captured_at) VALUES ('o', ?, 'p', 'a@b.co', '2025-06-01T00:00:00Z', 'f', 'Inbox', '2026-06-30T00:00:00.000Z')").run(id), /before the day/);
});

test('P1 a person who connects a mailbox cannot be removed or lose the right until it passes to the owner, and capture goes on', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  const held = w.capture(id, [{ file: { filename: 'a.pdf', data: PDF } }]).captures[0];
  w.advanceDays(5);
  dbRefuses(() => w.db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(w.ann), /hand it to the owner/);
  dbRefuses(() => w.db.prepare('UPDATE users SET connector = 0 WHERE id = ?').run(w.ann), /hand it to the owner/);
  const r = w.as(w.OWNER, () => w.svc.updateUser(w.ann, { active: false }));
  assert.equal(r.active, false);
  const box = w.as(w.OWNER, () => w.svc.listMailboxes())[0];
  assert.equal(box.connectorId, w.OWNER);
  assert.equal(box.status, 'approved', 'the mailbox keeps running');
  assert.equal(w.capture(id, [{ file: { filename: 'b.pdf', data: PDF2 } }]).captures[0].state, 'held');
  // what was held starts its 7 days again from the hand-over
  const releaseAt = (w.db.prepare('SELECT release_at FROM mail_captures WHERE id = ?').get(held.id) as any).release_at;
  assert.equal(new Date(releaseAt).getTime() - Date.parse(w.nowIso()), HOLD_DAYS * 24 * 3600 * 1000);
  assert.equal(count(w.db, "SELECT COUNT(*) n FROM change_log WHERE action = 'mailbox_handed_over'"), 1);
  // the owner now reviews what the connector had
  assert.deepEqual(w.as(w.OWNER, () => w.svc.confirmCaptures(id, { ids: [held.id], kind: 'invoice' })), { confirmed: 1 });
  // a mailbox can only be handed to an owner or a connector
  dbRefuses(() => w.db.prepare('UPDATE mailboxes SET connector_id = ? WHERE id = ?').run(w.bo, id), /handed only to/);
  dbRefuses(() => w.db.prepare('UPDATE mailboxes SET connector_id = ? WHERE id = ?').run(w.vi, id), /handed only to/);
});

test('P1 disconnecting: the connector or the owner may; captures stay and held items go to the owner; it cannot be revived', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  const held = w.capture(id, [{ file: { filename: 'a.pdf', data: PDF } }]).captures[0];
  w.as(w.ann, () => w.svc.setSenderRule(id, { address: 'x@y.io', rule: 'never' }));
  refused(() => w.as(w.bo, () => w.svc.disconnectMailbox(id)), 403);
  refused(() => w.as(w.vc, () => w.svc.disconnectMailbox(id)), 404);
  const out = w.as(w.ann, () => w.svc.disconnectMailbox(id));
  assert.equal(out.status, 'disconnected');
  assert.equal(out.connectorId, w.OWNER, 'held items go to the owner');
  assert.equal(count(w.db, 'SELECT COUNT(*) n FROM mail_captures'), 1, 'what was captured stays');
  refused(() => w.capture(id, [{ file: { filename: 'b.pdf', data: PDF2 } }]), 409, 'mailbox_not_approved');
  refused(() => w.as(w.ann, () => w.svc.disconnectMailbox(id)), 404); // no longer theirs
  refused(() => w.as(w.OWNER, () => w.svc.disconnectMailbox(id)), 409, 'disconnected');
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET status='approved', disconnected_at=NULL WHERE id=?").run(id), /disconnected mailbox is connected afresh|CHECK/);
  assert.deepEqual(w.as(w.OWNER, () => w.svc.confirmCaptures(id, { ids: [held.id], kind: 'invoice' })), { confirmed: 1 });
  // the same address can be connected afresh
  assert.equal((await w.request(w.ann)).status, 'waiting_approval');
});

test('P1 filings are only for a full mailbox, belong to its own mail, and are never deleted', async () => {
  const w = world();
  const ro = await w.approved(w.ann, 'ro@example.com', 'read_only');
  const full = await w.approved(w.ann, 'full@example.com', 'full');
  const cRo = w.capture(ro, [{ file: { filename: 'a.pdf', data: PDF } }]).captures[0];
  const cFull = w.capture(full, [{ flag: 'link_only' }]).captures[0]; // a flag: the email is queued for Needs attention at once
  const ins = (cap: string, mailbox: string) => w.db.prepare("INSERT INTO mail_filings(id, capture_id, mailbox_id, from_folder_id, from_folder_name, to_folder, state, at) VALUES (?, ?, ?, 'f', 'Inbox', 'Invoices', 'pending', '2026-06-30T00:00:00.000Z')").run(`f-${cap}-${mailbox}`, cap, mailbox);
  dbRefuses(() => ins(cRo.id, ro), /full access|filed where its capture says/);
  dbRefuses(() => ins(cFull.id, ro), /full access|belongs to the mailbox|filed where its capture says/);
  dbRefuses(() => ins(cRo.id, full), /belongs to the mailbox|filed where its capture says/);
  assert.equal(w.count("SELECT count(*) AS n FROM mail_filings WHERE capture_id = '" + cFull.id + "' AND state = 'pending'"), 1, 'the flag queued exactly one move');
  dbRefuses(() => w.db.prepare("UPDATE mail_filings SET to_folder = 'Receipts'").run(), /keeps the folder/);
  dbRefuses(() => w.db.prepare("UPDATE mail_filings SET state = 'undone', undone_at = '2026-06-30T00:00:00.000Z'").run(), /not a step/); // pending cannot be undone
  w.db.prepare("UPDATE mail_filings SET state = 'done'").run();
  w.db.prepare("UPDATE mail_filings SET state = 'undone', undone_at = '2026-06-30T00:00:00.000Z'").run();
  dbRefuses(() => w.db.prepare("UPDATE mail_filings SET state = 'done', undone_at = NULL").run(), /not a step/);
  dbRefuses(() => w.db.prepare('DELETE FROM mail_filings').run(), /never deleted/);
});

test('P1 no secret has a place in the records, and every mail address is stored in one form', async () => {
  const w = world();
  const cols = (t: string) => (w.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  for (const t of ['mailboxes', 'mail_senders', 'mail_messages', 'mail_captures', 'mail_documents', 'mail_filings'])
    for (const c of cols(t)) assert.equal(/password|secret|access_token|refresh_token|device_code|user_code|credential/i.test(c), false, `${t}.${c}`);
  // the only "token" kept is the position in the mailbox (a delta link), which opens nothing
  assert.deepEqual(cols('mailboxes').filter((c) => /token/.test(c)), ['delta_token']);
  const id = await w.approved(w.ann);
  dbRefuses(() => w.db.prepare("UPDATE mailboxes SET address = 'UPPER@example.com' WHERE id = ?").run(id), /keeps its address|CHECK/);
  await refusedAsync(() => w.request(w.ann, 'not an address'), 422);
  await refusedAsync(() => w.request(w.ann, 'a@b@c.com'), 422);
  assert.equal((await w.request(w.ann, '  New@Example.COM ')).address, 'new@example.com');
});

test('P1 the books check covers mail: healthy when the rules held, and it says so when the program that releases held mail has stopped', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  w.capture(id, [{ file: { filename: 'a.pdf', data: PDF } }]);
  const mailChecks = () => w.svc.checkBooks().checks.filter((c: any) => c.id.startsWith('mail_'));
  assert.deepEqual(mailChecks().map((c: any) => c.id), ['mail_mailboxes', 'mail_documents', 'mail_captures', 'mail_hold', 'mail_filings', 'mail_invoice_links']);
  assert.equal(mailChecks().every((c: any) => c.ok), true);
  w.advanceDays(HOLD_DAYS + 2); // overdue, and nothing released it
  assert.equal(mailChecks().find((c: any) => c.id === 'mail_hold')!.ok, false);
  w.svc.releaseDue();
  assert.equal(mailChecks().find((c: any) => c.id === 'mail_hold')!.ok, true);
});

test('P1 a connector may hand their own mailbox to the owner; the owner cannot, and nobody hands over another person\'s', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  const held = w.capture(id, [{ file: { filename: 'a.pdf', data: PDF } }]).captures[0];
  w.advanceDays(5);
  refused(() => w.as(w.vc, () => w.svc.handOverMailbox(id)), 404, 'not_found');
  refused(() => w.as(w.bo, () => w.svc.handOverMailbox(id)), 403);
  refused(() => w.as(w.OWNER, () => w.svc.handOverMailbox(id)), 409, 'already_owner');
  assert.deepEqual(w.as(w.ann, () => w.svc.handOverMailbox(id)), { handedTo: w.OWNER });
  const box = w.as(w.OWNER, () => w.svc.listMailboxes())[0];
  assert.equal(box.connectorId, w.OWNER);
  assert.equal(box.status, 'approved', 'capture goes on');
  assert.equal(w.as(w.ann, () => w.svc.listMailboxes()).length, 0, 'it is no longer theirs');
  const releaseAt = (w.db.prepare('SELECT release_at FROM mail_captures WHERE id = ?').get(held.id) as any).release_at;
  assert.equal(new Date(releaseAt).getTime() - Date.parse(w.nowIso()), HOLD_DAYS * 24 * 3600 * 1000, 'the 7 days start again');
  refused(() => w.as(w.ann, () => w.svc.handOverMailbox(id)), 404, 'not_found');
});

test('P1 a flag is marked done once, by people who may see documents, and stays on record', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  const link = w.capture(id, [{ flag: 'link_only', kind: 'unknown' }]).captures[0];
  const plain = w.capture(id, [{ file: { filename: 'a.pdf', data: PDF } }]).captures[0];
  refused(() => w.as(w.bo, () => w.svc.resolveFlag(link.id)), 404, 'not_found'); // still held
  w.as(w.ann, () => w.svc.confirmCaptures(id, { ids: [link.id, plain.id], kind: 'invoice' }));
  refused(() => w.as(w.vi, () => w.svc.resolveFlag(link.id)), 403);
  refused(() => w.as(w.bo, () => w.svc.resolveFlag(plain.id)), 409, 'no_flag');
  assert.deepEqual(w.as(w.bo, () => w.svc.resolveFlag(link.id)), { resolved: true });
  refused(() => w.as(w.bo, () => w.svc.resolveFlag(link.id)), 409, 'already_done');
  const row = w.db.prepare('SELECT flag_resolved_by, flag_resolved_at FROM mail_captures WHERE id = ?').get(link.id) as any;
  assert.equal(row.flag_resolved_by, w.bo);
  assert.ok(row.flag_resolved_at);
  assert.equal(count(w.db, "SELECT COUNT(*) n FROM change_log WHERE action = 'mail_flag_resolved'"), 1);
  const docs = w.as(w.bo, () => w.svc.listDocuments()) as any[];
  assert.equal(docs.find((d) => d.id === link.id).releasedByName.length > 0, true, 'who released it is named');
  assert.equal(docs.find((d) => d.id === link.id).mailbox.address, 'ap@example.com');
});

test('D3: a trusted sender whose email did not pass sender authentication is held, and the held list says so', async () => {
  const w = world();
  const id = await w.approved(w.ann);
  w.as(w.ann, () => w.svc.setSenderRule(id, { address: 'trusted@vendor.com', rule: 'trusted' }));
  const good = w.capture(id, [{ file: { filename: 'g.pdf', data: PDF } }], { sender: 'trusted@vendor.com' }).captures[0];
  assert.equal(good.state, 'released', 'an email that passed authentication still skips the hold');
  const spoofed = w.capture(id, [{ file: { filename: 's.pdf', data: PDF2 } }], { sender: 'trusted@vendor.com', verified: false }).captures[0];
  assert.equal(spoofed.state, 'held', 'the same sender, but the email did not pass: held like any other');
  const held = w.as(w.ann, () => w.svc.listHeld(id));
  const item = held.bySender[0].items.find((i: any) => i.id === spoofed.id)!;
  assert.equal(item.message.unverifiedSender, true);
  const other = w.capture(id, [{ file: { filename: 'o.pdf', data: Buffer.from('%PDF-1.4 other') } }], { sender: 'stranger@x.com', verified: false }).captures[0];
  assert.equal(w.as(w.ann, () => w.svc.listHeld(id)).bySender.flatMap((g: any) => g.items).find((i: any) => i.id === other.id).message.unverifiedSender, false, 'a sender who is not trusted is simply held; nothing to flag');
});
