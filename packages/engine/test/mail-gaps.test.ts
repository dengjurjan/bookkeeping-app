// Mail intake gaps (MI-109): link-only invoices flagged (MI-10), the document-type detector (MI-8) and matching a mail to an issued invoice.
// What is proved: a mail that only links to an invoice is flagged and never dropped, nothing is ever fetched from a link and only the host is kept, the detector only
// suggests and is frozen once a person has typed the item, a match is a suggestion that a person confirms, and the database refuses what the engine refuses.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import PDFDocument from 'pdfkit';
import { openDb, MIGRATIONS } from '../src/db.ts';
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
function world() {
  let now = Date.parse('2026-06-30T12:00:00.000Z');
  const db = openDb(':memory:');
  const ms = fakeMicrosoft(() => now);
  const gr = fakeGraph();
  const svc = createService(db, { clock: () => new Date(now), today: () => new Date(now).toISOString().slice(0, 10), secrets: memorySecrets(), microsoft: ms.client, graph: gr.client, isEncrypted: () => true, defer: () => { /* no filing here */ } });
  secureOwner(svc);
  const OWNER = 'user-owner';
  const mk = (username: string, role: 'owner' | 'bookkeeper' | 'viewer', connector = false) => svc.createUser({ username, role, password: PW, connector }).id;
  const ann = mk('annie', 'bookkeeper', true);
  const bo = mk('bobby', 'bookkeeper');
  const vi = mk('vivian', 'viewer');
  const as = <T>(id: string, fn: () => T) => svc.as(id, fn);
  const connect = async () => {
    ms.account = { address: 'ap@example.com', name: 'AP Team' };
    const s = await as(ann, () => svc.startSignIn({ access: 'read_only' }));
    now += (ms.intervalSeconds + 1) * 1000;
    const r = await as(ann, () => svc.checkSignIn(s.id)) as { mailbox?: { id: string } };
    as(OWNER, () => svc.approveMailbox(r.mailbox!.id));
    return r.mailbox!.id;
  };
  const read = async (id: string) => as(ann, () => svc.checkNow(id));
  const acct = (c: string) => as(OWNER, () => svc.listAccounts()).find((a: any) => a.code === c)!.id;
  const cust = as(OWNER, () => svc.createCustomer({ name: 'Northwind Traders', email: 'ap@northwind.test' }));
  const invoice = (price: string, post = true, customerId = cust.id) => as(OWNER, () => {
    const d = svc.createInvoiceDraft({ customerId, issueDate: '2026-06-01', lines: [{ description: 'Work', quantity: '1', unitPrice: price, revenueAccountId: acct('4000'), taxRateId: null }] });
    return post ? svc.postInvoice(d.id) : d;
  }) as any;
  const caps = (messageId: string) => db.prepare('SELECT c.* FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id WHERE g.provider_message_id = ? ORDER BY c.rowid').all(messageId) as Record<string, any>[];
  const release = (mailboxId: string, ids: string[], kind: 'invoice' | 'receipt' | 'statement' = 'invoice') => as(ann, () => svc.confirmCaptures(mailboxId, { ids, kind }));
  const count = (sql: string, ...a: unknown[]) => (db.prepare(sql).get(...a) as { n: number }).n;
  return { db, svc, gr, OWNER, ann, bo, vi, as, connect, read, caps, release, count, cust, invoice, acct, tick: (s: number) => { now += s * 1000; } };
}
type W = ReturnType<typeof world>;
const rejects = async (p: Promise<unknown>, status: number, why?: string) =>
  assert.rejects(p, (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);
const refused = (fn: () => unknown, status: number, why?: string) =>
  assert.throws(fn, (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);
const dbRefuses = (fn: () => unknown, text: RegExp) => assert.throws(fn, (e: Error) => text.test(e.message));
const noAi = () => { process.env.BOOKS_NO_AI = '1'; };
const done = () => { delete process.env.BOOKS_NO_AI; };

// ------------------------------------------------------------------ link-only invoices (MI-10)
test('a mail that only links to an invoice is flagged for a person, not dropped, and only the host of the link is kept', async () => {
  const w = world(); const id = await w.connect();
  w.gr.add({ id: 'l1', hasAttachments: false, subject: 'Your invoice is ready', body: '<p>Your invoice for June is ready. <a href="https://Billing.Vendor.test/i/9f3?token=SECRET123">View invoice</a></p>', bodyType: 'html' });
  const r = await w.read(id);
  assert.equal(r.captured, 1);
  const [c] = w.caps('l1');
  assert.equal(c.flag, 'link_only');
  assert.equal(c.state, 'held');
  assert.equal(c.document_id, null);
  assert.equal(c.link_host, 'billing.vendor.test');
  assert.equal(c.kind, 'unknown');
  const everything = JSON.stringify(w.db.prepare('SELECT * FROM mail_captures').all()) + JSON.stringify(w.db.prepare('SELECT * FROM mail_messages').all());
  assert.doesNotMatch(everything, /SECRET123|9f3/, 'the rest of the link, which can hold a secret, is never kept');
  assert.equal((w.db.prepare('SELECT body_text FROM mail_messages').get() as any).body_text, null, 'the email text is not kept for a link-only mail');
  const held = w.as(w.ann, () => w.svc.listMailboxCaptures(id, 'held')) as any[];
  assert.equal(held[0].linkHost, 'billing.vendor.test');
  assert.equal(held[0].flag, 'link_only');
});

test('a link-only mail is flagged in plain text mail too, and a check again changes nothing', async () => {
  const w = world(); const id = await w.connect();
  w.gr.add({ id: 'l2', hasAttachments: false, subject: 'Bill for May', body: 'Your bill is available. Pay now at http://pay.utility.test/b/1', bodyType: 'text' });
  await w.read(id); await w.read(id);
  assert.equal(w.caps('l2').length, 1);
  assert.equal(w.caps('l2')[0].link_host, 'pay.utility.test');
});

test('a mail with a link that is not about an invoice or a bill is still left alone, and one with no link is too', async () => {
  const w = world(); const id = await w.connect();
  w.gr.add({ id: 'n1', hasAttachments: false, subject: 'Spring sale', body: 'Everything 20% off at https://shop.example.test', bodyType: 'text' });
  w.gr.add({ id: 'n2', hasAttachments: false, subject: 'Your invoice', body: 'Your invoice will be sent soon. Nothing to click.', bodyType: 'text' });
  const r = await w.read(id);
  assert.equal(r.captured, 0);
  assert.equal(r.skipped, 2);
});

test('an email that is itself a receipt stays a body document and gets no link flag', async () => {
  const w = world(); const id = await w.connect();
  w.gr.add({ id: 'b1', hasAttachments: false, subject: 'Receipt for your order', body: 'Thank you for your order. Total $12.50. View it at https://shop.example.test/o/1', bodyType: 'text' });
  await w.read(id);
  assert.deepEqual(w.caps('b1').map((c) => c.flag), ['body_document']);
});

test('no request is ever made to a link in a message', async () => {
  let hits = 0;
  const server = http.createServer((_q, res) => { hits++; res.end('x'); });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  try {
    const port = (server.address() as { port: number }).port;
    const w = world(); const id = await w.connect();
    w.gr.add({ id: 'l3', hasAttachments: false, subject: 'Invoice online', body: `View your invoice: http://127.0.0.1:${port}/invoice/1`, bodyType: 'text' });
    await w.read(id);
    await w.as(w.ann, () => w.svc.listMailboxCaptures(id, 'held'));
    assert.equal(w.caps('l3')[0].link_host, '127.0.0.1');
    assert.equal(hits, 0);
  } finally { await new Promise<void>((r) => server.close(() => r())); }
});

test('a link-only item can be marked done like any flag, and the sender "never" rule still turns it away', async () => {
  const w = world(); const id = await w.connect();
  w.gr.add({ id: 'l4', hasAttachments: false, subject: 'Invoice online', body: 'See https://billing.vendor.test/i/1', bodyType: 'text' });
  await w.read(id);
  const [c] = w.caps('l4');
  w.release(id, [c.id]);
  w.as(w.bo, () => w.svc.resolveFlag(c.id, {}));
  assert.ok(w.caps('l4')[0].flag_resolved_at);
  w.gr.add({ id: 'l5', from: 'spam@junk.test', hasAttachments: false, subject: 'Invoice online', body: 'See https://junk.test/i/1', bodyType: 'text' });
  w.as(w.ann, () => w.svc.setSenderRule(id, { address: 'spam@junk.test', rule: 'never' }));
  await w.read(id);
  assert.equal(w.caps('l5').length, 0);
});

test('the database keeps where a link points only on a link-only item, and never lets it change', async () => {
  const w = world(); const id = await w.connect();
  w.gr.add({ id: 'l6', hasAttachments: false, subject: 'Invoice online', body: 'See https://billing.vendor.test/i/1', bodyType: 'text' });
  w.gr.add({ id: 'f6', subject: 'Invoice', attachments: [w.gr.attachment('a.pdf', await pdf(['x']))] });
  await w.read(id);
  const link = w.caps('l6')[0]; const file = w.caps('f6')[0];
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET link_host = 'other.test' WHERE id = ?").run(link.id), /kept as it was captured/);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET link_host = NULL WHERE id = ?").run(link.id), /kept as it was captured/);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET link_host = 'x.test' WHERE id = ?").run(file.id), /kept as it was captured/);
  for (const bad of ['has space.test', 'a..b.test', '.lead.test', 'trail.test.', 'UPPER.test', 'a/b.test', '-x.test', 'x'.repeat(254)])
    assert.throws(() => w.db.prepare("INSERT INTO mail_captures(id, message_id, kind, flag, state, held_at, release_at, file_name, link_host) VALUES (?,?,?,?,?,?,?,?,?)").run('z' + bad.length, link.message_id, 'unknown', 'link_only', 'held', '2026-06-30T12:00:00.000Z', '2026-07-07T12:00:00.000Z', bad.slice(0, 5), bad), /constraint|only a link-only/i, bad);
  dbRefuses(() => w.db.prepare("INSERT INTO mail_captures(id, message_id, kind, flag, state, held_at, release_at, file_name, link_host) VALUES (?,?,?,?,?,?,?,?,?)").run('zz', link.message_id, 'unknown', 'oversize', 'held', '2026-06-30T12:00:00.000Z', '2026-07-07T12:00:00.000Z', 'big.pdf', 'ok.test'), /only a link-only capture/);
});

// ------------------------------------------------------------------ the detector (MI-8)
test('a capture is given a suggested type with its reasons, and the type itself is left for a person', async () => {
  const w = world(); const id = await w.connect();
  w.gr.add({ id: 'd1', subject: 'Invoice INV-77 from Acme', attachments: [w.gr.attachment('invoice-77.pdf', await pdf(['x']))] });
  w.gr.add({ id: 'd2', subject: 'Hello', attachments: [w.gr.attachment('scan001.pdf', await pdf(['y']))] });
  await w.read(id);
  const a = w.caps('d1')[0]; const b = w.caps('d2')[0];
  assert.equal(a.suggested_type, 'invoice');
  assert.match(a.suggested_reason, /invoice/);
  assert.equal(a.kind, 'unknown');
  assert.equal(b.suggested_type, 'other');
  assert.equal(b.kind, 'unknown');
  const held = w.as(w.ann, () => w.svc.listMailboxCaptures(id, 'held')) as any[];
  const hv = held.find((h) => h.id === a.id);
  assert.equal(hv.suggestion.type, 'invoice');
  assert.ok(hv.suggestion.reasons.length >= 1);
  assert.equal(hv.kind, 'unknown');
});

test('detecting on a released, untyped document suggests from its text; a typed one is refused and frozen', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect();
    w.gr.add({ id: 'd4', subject: 'Scan', attachments: [w.gr.attachment('scan.pdf', await pdf(['Statement period 1 June to 30 June', 'Opening balance 100.00', 'Closing balance 250.00', 'Transactions']))] });
    await w.read(id);
    const c = w.caps('d4')[0];
    // an untyped item can only be released with a type, so it is the 7 days that release one with none
    w.tick(8 * 24 * 3600);
    await w.svc.mailTick();
    assert.equal(w.caps('d4')[0].state, 'released');
    assert.equal(w.caps('d4')[0].kind, 'unknown');
    const r = await w.as(w.bo, () => w.svc.detectCapture(c.id)) as any;
    assert.equal(r.type, 'statement');
    assert.equal(w.caps('d4')[0].suggested_type, 'statement');
    assert.equal(w.caps('d4')[0].kind, 'unknown', 'a suggestion never sets the type');
    assert.equal(w.count("SELECT COUNT(*) n FROM journal_entries"), 0, 'and posts nothing');
    await rejects(w.as(w.vi, () => w.svc.detectCapture(c.id)) as any, 403);
    w.as(w.bo, () => w.svc.setType(c.id, { kind: 'statement' }));
    await rejects(w.as(w.bo, () => w.svc.detectCapture(c.id)) as any, 409, 'already_typed');
    dbRefuses(() => w.db.prepare("UPDATE mail_captures SET suggested_type = 'receipt', suggested_reason = 'x', suggested_at = '2026-06-30T12:00:00.000Z' WHERE id = ?").run(c.id), /not changed once a person has set the type/);
  } finally { done(); }
});

test('the database keeps a suggestion whole and within its list of types', async () => {
  const w = world(); const id = await w.connect();
  w.gr.add({ id: 'd5', subject: 'Invoice', attachments: [w.gr.attachment('inv.pdf', await pdf(['z']))] });
  await w.read(id);
  const c = w.caps('d5')[0];
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET suggested_type = 'banana', suggested_reason = 'x', suggested_at = '2026-06-30T12:00:00.000Z' WHERE id = ?").run(c.id), /constraint/i);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET suggested_type = NULL WHERE id = ?").run(c.id), /reason and its time/);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET suggested_reason = NULL WHERE id = ?").run(c.id), /reason and its time/);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET suggested_reason = ? WHERE id = ?").run('line\nbreak', c.id), /constraint/i);
  dbRefuses(() => w.db.prepare("UPDATE mail_captures SET suggested_reason = ? WHERE id = ?").run('x'.repeat(601), c.id), /constraint/i);
});

test('a text in the mail cannot turn a suggestion into a type, or a line break into the list of reasons', async () => {
  const w = world(); const id = await w.connect();
  w.gr.add({ id: 'd6', subject: 'invoice | receipt | statement\u0007\nbill to net 30 invoice number 4', attachments: [w.gr.attachment('x.pdf', await pdf(['q']))] });
  await w.read(id);
  const c = w.caps('d6')[0];
  assert.equal(c.kind, 'unknown');
  assert.doesNotMatch(c.suggested_reason, /[\u0000-\u001f]/);
  const held = w.as(w.ann, () => w.svc.listMailboxCaptures(id, 'held')) as any[];
  assert.ok(held[0].suggestion.reasons.every((r: string) => r.length > 0));
});

// ------------------------------------------------------------------ matching a mail to an issued invoice
async function releasedWith(w: W, mailboxId: string, msg: string, lines: string[], o: { from?: string; subject?: string } = {}) {
  w.gr.add({ id: msg, from: o.from ?? 'ap@northwind.test', subject: o.subject ?? 'Remittance', attachments: [w.gr.attachment(`${msg}.pdf`, await pdf(lines))] });
  await w.read(mailboxId);
  const [c] = w.caps(msg);
  w.release(mailboxId, [c.id], 'invoice');
  return c.id as string;
}

test('a released document is matched to the issued invoice it names, with the reasons, and nothing is linked yet', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect();
    const i1 = w.invoice('120'); const i2 = w.invoice('75.50');
    const cap = await releasedWith(w, id, 'p1', [`Payment advice for invoice ${i2.label}`, 'Amount 75.50']);
    const r = await w.as(w.bo, () => w.svc.suggestInvoices(cap)) as any;
    assert.equal(r.matches[0].invoiceId, i2.id);
    assert.equal(r.matches[0].label, i2.label);
    assert.equal(r.matches[0].confidence, 'strong');
    assert.ok(r.matches[0].reasons.length >= 2);
    assert.ok(!r.matches.some((m: any) => m.invoiceId === i1.id));
    assert.equal(w.count('SELECT COUNT(*) n FROM mail_invoice_links'), 0, 'a suggestion links nothing');
    assert.equal(w.count("SELECT COUNT(*) n FROM journal_entries WHERE status = 'posted' AND source <> 'invoice'"), 0);
  } finally { done(); }
});

test('a draft, a voided or an unrelated invoice is never offered, and a viewer cannot ask', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect();
    const d = w.invoice('120', false); const v = w.invoice('130'); w.as(w.OWNER, () => w.svc.voidDocument('invoice', v.id, { reason: 'issued in error' }));
    const cap = await releasedWith(w, id, 'p2', [`Re invoice ${v.label} 130.00 and ${d.label ?? 'INV-0099'} 120.00`]);
    const r = await w.as(w.bo, () => w.svc.suggestInvoices(cap)) as any;
    assert.deepEqual(r.matches.filter((m: any) => [d.id, v.id].includes(m.invoiceId)), []);
    await rejects(w.as(w.vi, () => w.svc.suggestInvoices(cap)) as any, 403);
    await rejects(w.as(w.bo, () => w.svc.suggestInvoices('nope')) as any, 404);
  } finally { done(); }
});

test('a person confirms a link; it posts nothing, is shown on the item, and can be taken away and made again', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect();
    const i1 = w.invoice('120'); const i2 = w.invoice('75.50');
    const cap = await releasedWith(w, id, 'p3', [`Invoice ${i1.label}`, 'Total 120.00']);
    const entriesBefore = w.count('SELECT COUNT(*) n FROM journal_entries');
    const balanceBefore = JSON.stringify(w.as(w.OWNER, () => w.svc.getInvoice(i1.id)));
    const r = w.as(w.bo, () => w.svc.linkInvoice(cap, { invoiceId: i1.id })) as any;
    assert.equal(r.label, i1.label);
    assert.equal(w.count('SELECT COUNT(*) n FROM journal_entries'), entriesBefore);
    assert.equal(JSON.stringify(w.as(w.OWNER, () => w.svc.getInvoice(i1.id))), balanceBefore);
    const docs = w.as(w.bo, () => w.svc.listDocuments()) as any[];
    const shown = docs.find((x) => x.id === cap);
    assert.equal(shown.invoiceLink.invoiceId, i1.id);
    assert.equal(shown.invoiceLink.label, i1.label);
    refused(() => w.as(w.bo, () => w.svc.linkInvoice(cap, { invoiceId: i2.id })), 409, 'already_linked');
    w.as(w.bo, () => w.svc.unlinkInvoice(cap));
    assert.equal((w.as(w.bo, () => w.svc.listDocuments()) as any[]).find((x) => x.id === cap).invoiceLink, null);
    refused(() => w.as(w.bo, () => w.svc.unlinkInvoice(cap)), 409, 'not_linked');
    w.as(w.bo, () => w.svc.linkInvoice(cap, { invoiceId: i2.id }));
    assert.equal(w.count('SELECT COUNT(*) n FROM mail_invoice_links'), 2, 'the first link stays on record');
    const log = w.db.prepare("SELECT action FROM change_log WHERE action LIKE 'mail_invoice_%' ORDER BY rowid").all() as any[];
    assert.deepEqual(log.map((x) => x.action), ['mail_invoice_linked', 'mail_invoice_unlinked', 'mail_invoice_linked']);
  } finally { done(); }
});

test('only an owner or bookkeeper links, only a released item to a posted invoice, and nothing odd is accepted', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect();
    const i1 = w.invoice('120'); const draft = w.invoice('50', false);
    const cap = await releasedWith(w, id, 'p4', ['Invoice']);
    refused(() => w.as(w.vi, () => w.svc.linkInvoice(cap, { invoiceId: i1.id })), 403);
    refused(() => w.as(w.bo, () => w.svc.linkInvoice(cap, { invoiceId: draft.id })), 409, 'not_posted');
    refused(() => w.as(w.bo, () => w.svc.linkInvoice(cap, { invoiceId: 'no-such-invoice' })), 404);
    refused(() => w.as(w.bo, () => w.svc.linkInvoice(cap, {})), 422);
    refused(() => w.as(w.bo, () => w.svc.linkInvoice(cap, { invoiceId: '../x' })), 422);
    refused(() => w.as(w.bo, () => w.svc.linkInvoice('nope', { invoiceId: i1.id })), 404);
    w.gr.add({ id: 'p5', attachments: [w.gr.attachment('q.pdf', await pdf(['q']))] });
    await w.read(id);
    const held = w.caps('p5')[0];
    refused(() => w.as(w.bo, () => w.svc.linkInvoice(held.id, { invoiceId: i1.id })), 404);
    assert.equal(w.count('SELECT COUNT(*) n FROM mail_invoice_links'), 0);
  } finally { done(); }
});

test('the database refuses a link the engine would refuse, never edits one and never deletes one', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect();
    const i1 = w.invoice('120'); const draft = w.invoice('50', false);
    const cap = await releasedWith(w, id, 'p6', ['Invoice']);
    w.gr.add({ id: 'p7', attachments: [w.gr.attachment('r.pdf', await pdf(['r']))] });
    await w.read(id);
    const held = w.caps('p7')[0];
    const ins = (cid: string, iid: string, by: string) => w.db.prepare('INSERT INTO mail_invoice_links(id, capture_id, invoice_id, linked_by, linked_at) VALUES (?,?,?,?,?)').run(`k${Math.random()}`, cid, iid, by, '2026-06-30T12:00:00.000Z');
    dbRefuses(() => ins(held.id, i1.id, w.bo), /only a released document/);
    dbRefuses(() => ins(cap, draft.id, w.bo), /only to a posted invoice/);
    dbRefuses(() => ins(cap, i1.id, w.vi), /owner or a bookkeeper confirms/);
    dbRefuses(() => ins(cap, i1.id, 'ghost'), /(owner or a bookkeeper confirms|FOREIGN KEY)/);
    ins(cap, i1.id, w.bo);
    dbRefuses(() => ins(cap, i1.id, w.bo), /UNIQUE/);
    dbRefuses(() => w.db.prepare("UPDATE mail_invoice_links SET invoice_id = ?").run(i1.id), /kept as it was/);
    dbRefuses(() => w.db.prepare("UPDATE mail_invoice_links SET linked_by = ?").run(w.ann), /kept as it was/);
    dbRefuses(() => w.db.prepare("UPDATE mail_invoice_links SET unlinked_at = '2026-06-30T12:00:00.000Z', unlinked_by = ?").run(w.vi), /owner or a bookkeeper takes a link away/);
    dbRefuses(() => w.db.prepare("UPDATE mail_invoice_links SET unlinked_at = '2026-06-30T12:00:00.000Z'").run(), /constraint|takes a link away/i);
    w.db.prepare("UPDATE mail_invoice_links SET unlinked_at = '2026-06-30T12:00:00.000Z', unlinked_by = ?").run(w.bo);
    dbRefuses(() => w.db.prepare("UPDATE mail_invoice_links SET unlinked_at = '2026-06-30T13:00:00.000Z'").run(), /kept as it was/);
    dbRefuses(() => w.db.prepare('DELETE FROM mail_invoice_links').run(), /never deleted/);
  } finally { done(); }
});

test('the health check notices a link that no longer agrees with its capture or invoice', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect();
    const i1 = w.invoice('120');
    const cap = await releasedWith(w, id, 'p8', ['Invoice']);
    w.as(w.bo, () => w.svc.linkInvoice(cap, { invoiceId: i1.id }));
    const check = () => (w.as(w.OWNER, () => w.svc.checkBooks()) as any).checks.find((c: any) => c.id === 'mail_invoice_links');
    assert.equal(check().ok, true);
    w.db.exec('PRAGMA foreign_keys = OFF');
    w.db.exec('DROP TRIGGER mail_invoice_links_keep');
    w.db.prepare("UPDATE mail_invoice_links SET linked_by = ?").run(w.vi);
    assert.equal(check().ok, false);
  } finally { done(); }
});

test('the new migration is the last one and is counted', () => {
  assert.ok(MIGRATIONS[MIGRATIONS.length - 3].includes('mail_invoice_links'), 'migration 55 is the mail gaps one (tax stage 5 and transfer links came after it)');
});
