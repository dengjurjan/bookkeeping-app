// Mail intake, Phase 3: an emailed receipt with no attachment (MI-15, decided 2026-12-13). Only an email that says it is a receipt AND shows an amount is kept
// as a body document, held for the connector like everything else; the rest of the mail is never kept. A confirmed one is read into a draft entry like a file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { bodyToText, looksLikeReceipt } from '../src/mail-schema.ts';
import { secureOwner } from './support.ts';
import { fakeGraph, fakeMicrosoft, memorySecrets } from './mail-fake.ts';

const PW = 'a long enough passphrase 1';
const RECEIPT_HTML = '<html><head><style>p{color:red}</style></head><body><p>Thanks for your order!</p><table><tr><td>Order number</td><td>A-1001</td></tr><tr><td>Date</td><td>May 2, 2026</td></tr><tr><td>Coffee beans</td><td>$18.00</td></tr><tr><td>Total</td><td>$18.00</td></tr></table><script>alert(1)</script><p>Cafe &amp; Co</p></body></html>';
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


function accounts(w: ReturnType<typeof world>) {
  const all = w.as(w.OWNER, () => w.svc.listAccounts()) as { id: string; type: string; name: string }[];
  const meals = all.find((a) => a.type === 'expense')!;
  const bank = all.find((a) => a.type === 'asset' && !/receivable|deposit|prepaid/i.test(a.name))!;
  const expense2 = all.filter((a) => a.type === 'expense')[1]!;
  return { meals: meals.id, bank: bank.id, expense2: expense2.id };
}

const noAi = () => { process.env.BOOKS_NO_AI = '1'; };
const done = () => { delete process.env.BOOKS_NO_AI; };
const rejects = async (p: Promise<unknown>, status: number, why?: string) =>
  assert.rejects(p, (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);

test('the body is turned into plain text without markup, scripts or styles, and only a receipt with an amount is taken for one', () => {
  const t = bodyToText(RECEIPT_HTML, 'html');
  assert.ok(!/[<>]|alert|color:red/.test(t));
  assert.match(t, /Order number\s+A-1001/); assert.match(t, /Cafe & Co/);
  assert.equal(looksLikeReceipt('Your receipt from Cafe', t), true);
  assert.equal(looksLikeReceipt('Weekly news', 'Our newsletter. Save $20.00 on your next trip! Unsubscribe'), false, 'an amount alone is not a receipt');
  assert.equal(looksLikeReceipt('Your invoice is ready', 'Log in to see your invoice.'), false, 'the word alone, with no amount, is not a receipt');
  assert.equal(looksLikeReceipt('Order confirmation', 'Total: 12.50 EUR'), true);
});

test('a receipt in the email body is captured and held, and nothing else without an attachment is kept', async () => {
  const w = world(); const id = await w.connect('read_only');
  w.gr.add({ id: 'r1', subject: 'Your receipt from Corner Cafe', from: 'orders@cornercafe.com', hasAttachments: false, attachments: [], body: RECEIPT_HTML, bodyType: 'html' });
  w.gr.add({ id: 'n1', subject: 'Weekly deals', from: 'news@shop.com', hasAttachments: false, attachments: [], body: 'Big sale, save $20.00. Unsubscribe', bodyType: 'text' });
  w.gr.add({ id: 'n2', subject: 'Hello', from: 'friend@example.com', hasAttachments: false, attachments: [], body: 'Lunch tomorrow?', bodyType: 'text' });
  await w.read(id);
  assert.equal(w.count('SELECT COUNT(*) n FROM mail_messages'), 1, 'only the receipt is recorded');
  const [c] = w.caps('r1');
  assert.deepEqual([c.flag, c.state, c.document_id], ['body_document', 'held', null]);
  const body = (w.db.prepare('SELECT body_text FROM mail_messages').get() as any).body_text as string;
  assert.match(body, /Total\s+\$18\.00/);
});

test('a confirmed body receipt is read into a draft entry that keeps the text, and it leaves the list of what needs a person', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    w.gr.add({ id: 'r1', subject: 'Your receipt from Corner Cafe', from: 'orders@cornercafe.com', hasAttachments: false, attachments: [], body: RECEIPT_HTML, bodyType: 'html' });
    await w.read(id);
    const [c] = w.caps('r1'); w.confirm(id, [c.id], 'receipt');
    const r = await w.as(w.bo, () => w.svc.readReceipt(c.id, { chargeAccountId: a.meals, paidFromAccountId: a.bank })) as any;
    assert.equal(r.total, '18'); assert.equal(r.date, '2026-05-02');
    const e = w.svc.loadEntry(r.entryId) as any;
    assert.equal(e.status, 'draft');
    const att = w.db.prepare("SELECT filename, content_type, size FROM attachments WHERE parent_kind = 'journal_entry' AND parent_id = ?").get(r.entryId) as any;
    assert.match(att.filename, /^email-\d{4}-\d{2}-\d{2}\.txt$/); assert.equal(att.content_type, 'text/plain');
    assert.ok((w.caps('r1')[0] as any).flag_resolved_at, 'the flag is dealt with');
    await rejects(w.as(w.bo, () => w.svc.readReceipt(c.id, { chargeAccountId: a.meals, paidFromAccountId: a.bank })), 409, 'already_read');
    const list = w.as(w.bo, () => w.svc.listDocuments()) as any[];
    assert.deepEqual(list.find((x) => x.id === c.id).entryDraft, { entryId: r.entryId, statementLine: null });
  } finally { done(); }
});

test('a body invoice is not read into a bill (there is no file), and the database allows a body receipt link only for a receipt', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only');
    w.gr.add({ id: 'r1', subject: 'Invoice 88 from Hartwell', from: 'billing@hartwell.com', hasAttachments: false, attachments: [], body: 'Invoice 88. Total due $154.00', bodyType: 'text' });
    await w.read(id);
    const [c] = w.caps('r1'); w.confirm(id, [c.id], 'invoice');
    assert.throws(() => w.as(w.bo, () => w.svc.startRead(c.id)), (e: { code?: string }) => e.code === 'no_file');
    const all = w.as(w.OWNER, () => w.svc.listAccounts()) as any[];
    const e2 = w.svc.createDraft({ date: '2026-05-02', memo: 'x', lines: [{ accountId: all.find((x) => x.type === 'expense').id, debit: '1', credit: '0', memo: '' }, { accountId: all.find((x) => x.type === 'asset' && !/receivable|deposit|prepaid/i.test(x.name)).id, debit: '0', credit: '1', memo: '' }] }) as any;
    assert.throws(() => w.db.prepare("INSERT INTO mail_entry_drafts(capture_id, entry_id, created_by, created_at, charge_account_id, paid_from_account_id) VALUES (?, ?, ?, '2026-06-30T12:00:00.000Z', ?, ?)")
      .run(c.id, e2.id, w.bo, all.find((x) => x.type === 'expense').id, all.find((x) => x.type === 'asset' && !/receivable|deposit|prepaid/i.test(x.name)).id), /released receipt/);
  } finally { done(); }
});
