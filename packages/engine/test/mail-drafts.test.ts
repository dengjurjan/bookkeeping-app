// Mail intake, Phase 3 (invoice slice): a released invoice is read into a DRAFT bill (MI-26, MI-27, MI-29, decided 2026-12-13).
// What is proved: the program never posts; the reading is the bill reader's; the link between capture and draft is kept; a bill from a new vendor or an
// unseen sender domain cannot be posted until an owner or a bookkeeper confirms it (the database refuses even a raw update); who may do what.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import PDFDocument from 'pdfkit';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { secureOwner } from './support.ts';
import { fakeGraph, fakeMicrosoft, memorySecrets } from './mail-fake.ts';

const PW = 'a long enough passphrase 1';
function pdf(lines: string[]): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c)); d.on('end', () => resolve(Buffer.concat(chunks)));
    let y = 60; for (const l of lines) { d.text(l, 40, y, { lineBreak: false }); y += 18; }
    d.end();
  });
}
const bill = (no: string, total = '371.93') => ['Hartwell Office Supply Co.', '412 Mill Street, Columbus OH 43215', 'INVOICE', `Invoice No: ${no}    Invoice Date: March 4, 2026`,
  'Bill To: Test Company    Due Date: April 3, 2026', 'Copy paper, case    4    38.50    154.00', 'Toner cartridge    2    89.99    179.98',
  'Shipping    1    12.00    12.00', 'Subtotal    345.98', 'Sales tax (7.5%)    25.95', `Total Due    ${total}`];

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

/** A released invoice from this sender, ready to be read. */
async function released(w: ReturnType<typeof world>, id: string, msg: string, from: string, no: string, kind: 'invoice' | 'receipt' = 'invoice') {
  w.gr.add({ id: msg, from, attachments: [w.gr.attachment(`${no}.pdf`, await pdf(bill(no)))] });
  await w.read(id);
  const [c] = w.caps(msg);
  w.confirm(id, [c.id], kind);
  return c.id as string;
}
async function readInto(w: ReturnType<typeof world>, who: string, captureId: string) {
  const { jobId } = w.as(who, () => w.svc.startRead(captureId)) as { jobId: string };
  for (let i = 0; i < 400; i++) { const p = w.as(who, () => w.svc.billDropProgress(jobId)); if (p.done) return p.result!; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('never finished');
}
const noAi = () => { process.env.BOOKS_NO_AI = '1'; };
const done = () => { delete process.env.BOOKS_NO_AI; };

test('a released invoice is read into a draft bill that is linked to it, and nothing is posted', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only');
    const cap = await released(w, id, 'm1', 'billing@hartwell.com', 'HW-1');
    const r = await readInto(w, w.bo, cap);
    assert.equal(r.status, 'created', r.message ?? '');
    const b = w.svc.getBill(r.billId!);
    assert.equal(b.status, 'draft');
    assert.equal(b.vendorRef, 'HW-1');
    const d = w.db.prepare('SELECT * FROM mail_drafts WHERE capture_id = ?').get(cap) as Record<string, any>;
    assert.deepEqual([d.bill_id, d.created_by, d.sender_domain, d.vendor_created, d.review, d.reasons], [r.billId, w.bo, 'hartwell.com', 1, 'needs_confirmation', 'new_vendor,new_sender_domain']);
    const list = w.as(w.bo, () => w.svc.listDocuments()) as any[];
    assert.deepEqual(list.find((x) => x.id === cap).draft, { billId: r.billId, review: 'needs_confirmation', reasons: ['new_vendor', 'new_sender_domain'], confirmedAt: null });
    assert.equal(w.count("SELECT COUNT(*) n FROM journal_entries WHERE source = 'bill'"), 0, 'the program posts nothing');
    assert.equal(w.count("SELECT COUNT(*) n FROM change_log WHERE action = 'mail_draft_made'"), 1);
    refused(() => w.as(w.bo, () => w.svc.startRead(cap)), 409, 'already_read');
  } finally { done(); }
});

test('a bill from a new vendor or an unseen sender domain cannot be posted until it is confirmed, and the database refuses it too', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only');
    const cap = await released(w, id, 'm1', 'billing@hartwell.com', 'HW-1');
    const r = await readInto(w, w.bo, cap);
    refused(() => w.as(w.bo, () => w.svc.postBill(r.billId!)), 409, 'mail_confirmation_needed');
    dbRefuses(() => w.db.prepare("UPDATE bills SET status = 'posted' WHERE id = ?").run(r.billId), /needs its sender confirmed/);
    refused(() => w.as(w.vi, () => w.svc.confirmSender(cap)), 403);
    assert.equal((w.as(w.bo, () => w.svc.confirmSender(cap)) as any).confirmed, true);
    refused(() => w.as(w.bo, () => w.svc.confirmSender(cap)), 409, 'already_done');
    const d = w.db.prepare('SELECT confirmed_by, confirmed_at FROM mail_drafts WHERE capture_id = ?').get(cap) as Record<string, any>;
    assert.equal(d.confirmed_by, w.bo); assert.ok(d.confirmed_at);
    w.as(w.bo, () => w.svc.postBill(r.billId!));
    assert.equal(w.svc.getBill(r.billId!).status, 'posted');
    dbRefuses(() => w.db.prepare("UPDATE mail_drafts SET reasons = '' WHERE capture_id = ?").run(cap), /not changed/);
  } finally { done(); }
});

test('the same vendor from a domain already seen with it is clear, and from a new domain needs confirming again', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only');
    const c1 = await released(w, id, 'm1', 'billing@hartwell.com', 'HW-1');
    const r1 = await readInto(w, w.bo, c1);
    w.as(w.bo, () => w.svc.confirmSender(c1));
    const c2 = await released(w, id, 'm2', 'ar@hartwell.com', 'HW-2');
    const r2 = await readInto(w, w.bo, c2);
    assert.equal(r2.status, 'created', r2.message ?? '');
    assert.equal(r2.vendorCreated, false);
    const d2 = w.db.prepare('SELECT review, reasons FROM mail_drafts WHERE capture_id = ?').get(c2) as Record<string, any>;
    assert.deepEqual([d2.review, d2.reasons], ['clear', ''], 'a confirmed sender domain is known for that vendor');
    w.as(w.bo, () => w.svc.postBill(r2.billId!));
    const c3 = await released(w, id, 'm3', 'billing@hartwell-payments.net', 'HW-3');
    const r3 = await readInto(w, w.bo, c3);
    const d3 = w.db.prepare('SELECT review, reasons FROM mail_drafts WHERE capture_id = ?').get(c3) as Record<string, any>;
    assert.deepEqual([d3.review, d3.reasons], ['needs_confirmation', 'new_sender_domain']);
    refused(() => w.as(w.bo, () => w.svc.postBill(r3.billId!)), 409, 'mail_confirmation_needed');
    void r1;
  } finally { done(); }
});

test('an unconfirmed first draft does not make its domain known', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only');
    const c1 = await released(w, id, 'm1', 'billing@hartwell.com', 'HW-1');
    const r1 = await readInto(w, w.bo, c1);
    w.as(w.bo, () => w.svc.deleteBillDraft(r1.billId!));
    const c2 = await released(w, id, 'm2', 'ar@elsewhere.org', 'HW-9');
    await readInto(w, w.bo, c2);
    const d = w.db.prepare('SELECT review, reasons FROM mail_drafts WHERE capture_id = ?').get(c2) as Record<string, any>;
    assert.equal(d.review, 'needs_confirmation');
    assert.equal(w.count('SELECT COUNT(*) n FROM mail_drafts WHERE capture_id = ?', c1), 0, 'deleting the draft frees the capture to be read again');
  } finally { done(); }
});

test('only a released invoice is read, and only by an owner or a bookkeeper', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only');
    const receipt = await released(w, id, 'm1', 'billing@hartwell.com', 'HW-1', 'receipt');
    refused(() => w.as(w.bo, () => w.svc.startRead(receipt)), 409, 'not_an_invoice');
    const cap = await released(w, id, 'm2', 'billing@hartwell.com', 'HW-2');
    refused(() => w.as(w.vi, () => w.svc.startRead(cap)), 403);
    refused(() => w.as(w.bo, () => w.svc.startRead('nope')), 404);
    w.gr.add({ id: 'm3', attachments: [w.gr.attachment('x.pdf', await pdf(bill('HW-3')))] });
    await w.read(id);
    const held = w.caps('m3')[0];
    refused(() => w.as(w.bo, () => w.svc.startRead(held.id)), 404);
    dbRefuses(() => w.db.prepare("INSERT INTO mail_drafts(capture_id, bill_id, created_by, created_at, sender_domain, vendor_created, review, reasons) VALUES (?, 'x', ?, '2026-06-30T12:00:00.000Z', 'a.com', 0, 'clear', '')").run(held.id, w.bo), /./);
  } finally { done(); }
});

test('a file with no bill in it makes nothing: no draft, no vendor, and the capture can be read again', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only');
    w.gr.add({ id: 'm1', attachments: [w.gr.attachment('blank.pdf', await pdf(['hello']))] });
    await w.read(id);
    const [c] = w.caps('m1'); w.confirm(id, [c.id], 'invoice');
    const r = await readInto(w, w.bo, c.id);
    assert.notEqual(r.status, 'created');
    assert.equal(w.count('SELECT COUNT(*) n FROM mail_drafts'), 0);
    assert.equal(w.count('SELECT COUNT(*) n FROM vendors'), 0);
  } finally { done(); }
});

const withBank = (no: string, account: string) => [...bill(no), 'Remit by ACH', `Routing: 021000021   Account No: ${account}`];
async function releasedWith(w: ReturnType<typeof world>, id: string, msg: string, from: string, lines: string[]) {
  w.gr.add({ id: msg, from, attachments: [w.gr.attachment(`${msg}.pdf`, await pdf(lines))] });
  await w.read(id);
  const [c] = w.caps(msg); w.confirm(id, [c.id], 'invoice');
  return c.id as string;
}
const bankRow = (w: ReturnType<typeof world>, cap: string) => w.db.prepare('SELECT reason, confirmed_at FROM mail_draft_bank WHERE capture_id = ?').get(cap) as Record<string, any> | undefined;

test('changed bank details: the first ones seen are confirmed, the same ones pass, a different account needs confirming even from a known sender', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only');
    const c1 = await releasedWith(w, id, 'm1', 'billing@hartwell.com', withBank('HW-1', '123456789012'));
    const r1 = await readInto(w, w.bo, c1);
    assert.equal(r1.status, 'created', r1.message ?? '');
    assert.equal(bankRow(w, c1)!.reason, 'new_bank_details');
    const doc = (w.as(w.bo, () => w.svc.listDocuments()) as any[]).find((x) => x.id === c1);
    assert.deepEqual(doc.bankFlag.found.sort(), ['account ending 9012', 'routing number 021000021']);
    refused(() => w.as(w.bo, () => w.svc.postBill(r1.billId!)), 409, 'mail_confirmation_needed');
    w.as(w.bo, () => w.svc.confirmSender(c1));
    assert.ok(bankRow(w, c1)!.confirmed_at);
    assert.equal(w.count('SELECT COUNT(*) n FROM vendor_bank_details'), 2);
    w.as(w.bo, () => w.svc.postBill(r1.billId!));

    const c2 = await releasedWith(w, id, 'm2', 'billing@hartwell.com', withBank('HW-2', '123456789012'));
    const r2 = await readInto(w, w.bo, c2);
    assert.equal(bankRow(w, c2), undefined, 'the same details need nothing');
    assert.equal((w.db.prepare('SELECT review FROM mail_drafts WHERE capture_id = ?').get(c2) as any).review, 'clear');
    w.as(w.bo, () => w.svc.postBill(r2.billId!));

    const c3 = await releasedWith(w, id, 'm3', 'billing@hartwell.com', withBank('HW-3', '999988887777'));
    const r3 = await readInto(w, w.bo, c3);
    assert.equal((w.db.prepare('SELECT review FROM mail_drafts WHERE capture_id = ?').get(c3) as any).review, 'clear', 'the sender is known');
    assert.equal(bankRow(w, c3)!.reason, 'changed_bank_details');
    refused(() => w.as(w.bo, () => w.svc.postBill(r3.billId!)), 409, 'mail_confirmation_needed');
    dbRefuses(() => w.db.prepare("UPDATE bills SET status = 'posted' WHERE id = ?").run(r3.billId), /bank details confirmed/);
    refused(() => w.as(w.vi, () => w.svc.confirmSender(c3)), 403);
    w.as(w.bo, () => w.svc.confirmSender(c3));
    refused(() => w.as(w.bo, () => w.svc.confirmSender(c3)), 409, 'already_done');
    w.as(w.bo, () => w.svc.postBill(r3.billId!));
    assert.equal(w.count('SELECT COUNT(*) n FROM vendor_bank_details'), 3, 'the new account is added; the routing number was already known');
  } finally { done(); }
});

test('known bank details and confirmations cannot be rewritten or removed', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only');
    const c1 = await releasedWith(w, id, 'm1', 'billing@hartwell.com', withBank('HW-1', '123456789012'));
    await readInto(w, w.bo, c1);
    dbRefuses(() => w.db.prepare("UPDATE mail_draft_bank SET confirmed_by = ?, confirmed_at = '2026-06-30T12:00:00.000Z' WHERE capture_id = ?").run(w.vi, c1), /confirmed once/);
    w.as(w.bo, () => w.svc.confirmSender(c1));
    dbRefuses(() => w.db.prepare('UPDATE vendor_bank_details SET shown = ?').run('x'), /not changed/);
    dbRefuses(() => w.db.prepare('DELETE FROM vendor_bank_details').run(), /not removed/);
    dbRefuses(() => w.db.prepare("UPDATE mail_draft_bank SET reason = 'changed_bank_details' WHERE capture_id = ?").run(c1), /confirmed once/);
  } finally { done(); }
});
