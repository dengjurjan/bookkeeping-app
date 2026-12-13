// Mail intake, Phase 3 (receipt slice): a released receipt is read into a DRAFT expense entry (MI-26, MI-27, decided 2026-12-13).
// What is proved: the program never posts; the bookkeeper chooses both accounts; the entry balances and carries the file; who may do what; the database
// refuses bad links on its own.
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
const receipt = (no: string, total = '48.20') => ['Corner Cafe', '12 High Street', 'RECEIPT', `Receipt No: ${no}    Date: May 2, 2026`, 'Lunch meeting    2    20.00    40.00', 'Tax    1    8.20    8.20', `Total    ${total}`];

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
const rejects = async (p: Promise<unknown>, status: number, why?: string) =>
  assert.rejects(p, (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);
const dbRefuses = (fn: () => unknown, text: RegExp) => assert.throws(fn, (e: Error) => text.test(e.message));
const noAi = () => { process.env.BOOKS_NO_AI = '1'; };
const done = () => { delete process.env.BOOKS_NO_AI; };

async function released(w: ReturnType<typeof world>, id: string, msg: string, no: string, kind: 'invoice' | 'receipt' = 'receipt', lines = receipt(no)) {
  w.gr.add({ id: msg, from: 'receipts@cornercafe.com', attachments: [w.gr.attachment(`${no}.pdf`, await pdf(lines))] });
  await w.read(id);
  const [c] = w.caps(msg);
  w.confirm(id, [c.id], kind);
  return c.id as string;
}
function accounts(w: ReturnType<typeof world>) {
  const all = w.as(w.OWNER, () => w.svc.listAccounts()) as { id: string; type: string; name: string }[];
  const meals = all.find((a) => a.type === 'expense')!;
  const bank = all.find((a) => a.type === 'asset' && !/receivable|deposit|prepaid/i.test(a.name))!;
  const expense2 = all.filter((a) => a.type === 'expense')[1]!;
  return { meals: meals.id, bank: bank.id, expense2: expense2.id };
}

test('a released receipt is read into a draft expense entry that balances, carries the file and is linked, and nothing is posted', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    const cap = await released(w, id, 'm1', 'R-1');
    const r = await w.as(w.bo, () => w.svc.readReceipt(cap, { chargeAccountId: a.meals, paidFromAccountId: a.bank })) as any;
    assert.equal(r.vendor, 'Corner Cafe'); assert.equal(r.total, '48.2'); assert.equal(r.date, '2026-05-02');
    const e = w.svc.loadEntry(r.entryId) as any;
    assert.equal(e.status, 'draft');
    assert.match(e.memo, /^Receipt from Corner Cafe/);
    const debit = e.lines.filter((l: any) => l.accountId === a.meals).reduce((s: number, l: any) => s + Number(l.debit), 0);
    const credit = e.lines.filter((l: any) => l.accountId === a.bank).reduce((s: number, l: any) => s + Number(l.credit), 0);
    assert.equal(debit, 48.2); assert.equal(credit, 48.2);
    assert.equal(w.count("SELECT COUNT(*) n FROM attachments WHERE parent_kind = 'journal_entry' AND parent_id = ?", r.entryId), 1);
    assert.equal(w.count("SELECT COUNT(*) n FROM journal_entries WHERE status = 'posted'"), 0);
    const list = w.as(w.bo, () => w.svc.listDocuments()) as any[];
    assert.deepEqual(list.find((x) => x.id === cap).entryDraft, { entryId: r.entryId, statementLine: null });
    await rejects(w.as(w.bo, () => w.svc.readReceipt(cap, { chargeAccountId: a.meals, paidFromAccountId: a.bank })), 409, 'already_read');
    w.as(w.bo, () => w.svc.deleteDraft(r.entryId));
    assert.equal(w.count('SELECT COUNT(*) n FROM mail_entry_drafts'), 0, 'deleting the draft frees the receipt to be read again');
  } finally { done(); }
});

test('both accounts are the bookkeeper’s choice and must make sense', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    const cap = await released(w, id, 'm1', 'R-1');
    await rejects(w.as(w.bo, () => w.svc.readReceipt(cap, {})), 422);
    await rejects(w.as(w.bo, () => w.svc.readReceipt(cap, { chargeAccountId: a.meals, paidFromAccountId: a.meals })), 422);
    await rejects(w.as(w.bo, () => w.svc.readReceipt(cap, { chargeAccountId: a.bank, paidFromAccountId: a.meals })), 422);
    await rejects(w.as(w.bo, () => w.svc.readReceipt(cap, { chargeAccountId: a.meals, paidFromAccountId: a.expense2 })), 422);
    assert.equal(w.count('SELECT COUNT(*) n FROM mail_entry_drafts'), 0);
  } finally { done(); }
});

test('only a released receipt is read, only by an owner or a bookkeeper, and a file with no total makes nothing', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    const body = { chargeAccountId: a.meals, paidFromAccountId: a.bank };
    const inv = await released(w, id, 'm1', 'I-1', 'invoice');
    await rejects(w.as(w.bo, () => w.svc.readReceipt(inv, body)), 409, 'not_a_receipt');
    const cap = await released(w, id, 'm2', 'R-2');
    await rejects(w.as(w.vi, () => w.svc.readReceipt(cap, body)), 403);
    await rejects(w.as(w.bo, () => w.svc.readReceipt('nope', body)), 404);
    w.gr.add({ id: 'm3', attachments: [w.gr.attachment('x.pdf', await pdf(receipt('R-3')))] });
    await w.read(id);
    await rejects(w.as(w.bo, () => w.svc.readReceipt(w.caps('m3')[0].id, body)), 404);
    w.gr.add({ id: 'm4', attachments: [w.gr.attachment('blank.pdf', await pdf(['hello there, this is just a note with no amounts at all']))] });
    await w.read(id);
    const [b] = w.caps('m4'); w.confirm(id, [b.id], 'receipt');
    await rejects(w.as(w.bo, () => w.svc.readReceipt(b.id, body)), 422);
    assert.equal(w.count('SELECT COUNT(*) n FROM mail_entry_drafts'), 0);
    assert.equal(w.count('SELECT COUNT(*) n FROM journal_entries'), 0);
  } finally { done(); }
});

test('the database refuses a receipt draft that is linked wrongly, and a link is never changed', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    const cap = await released(w, id, 'm1', 'R-1');
    const r = await w.as(w.bo, () => w.svc.readReceipt(cap, { chargeAccountId: a.meals, paidFromAccountId: a.bank })) as any;
    dbRefuses(() => w.db.prepare('UPDATE mail_entry_drafts SET paid_from_account_id = ? WHERE capture_id = ?').run(a.expense2, cap), /not changed/);
    const inv = await released(w, id, 'm2', 'I-2', 'invoice');
    const e2 = w.svc.createDraft({ date: '2026-05-02', memo: 'x', lines: [{ accountId: a.meals, debit: '1', credit: '0', memo: '' }, { accountId: a.bank, debit: '0', credit: '1', memo: '' }] }) as any;
    const ins = (capture: string, entry: string, by: string, charge: string, paid: string) =>
      w.db.prepare("INSERT INTO mail_entry_drafts(capture_id, entry_id, created_by, created_at, charge_account_id, paid_from_account_id) VALUES (?,?,?,'2026-06-30T12:00:00.000Z',?,?)").run(capture, entry, by, charge, paid);
    dbRefuses(() => ins(inv, e2.id, w.bo, a.meals, a.bank), /released receipt/);
    const rc2 = await released(w, id, 'm3', 'R-3');
    dbRefuses(() => ins(rc2, e2.id, w.vi, a.meals, a.bank), /owner or a bookkeeper/);
    dbRefuses(() => ins(rc2, e2.id, w.bo, a.bank, a.meals), /expense account/);
    w.as(w.OWNER, () => w.svc.postEntry(e2.id));
    dbRefuses(() => ins(rc2, e2.id, w.bo, a.meals, a.bank), /draft entry/);
    void r;
  } finally { done(); }
});

test('a CSV is refused as a bill or a receipt, with the way forward', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    w.gr.add({ id: 'm1', attachments: [w.gr.attachment('table', Buffer.from('Date,Amount\n2026-05-02,10.00\n'))] });
    await w.read(id);
    const [c] = w.caps('m1'); w.confirm(id, [c.id], 'receipt');
    await rejects(w.as(w.bo, () => w.svc.readReceipt(c.id, { chargeAccountId: a.meals, paidFromAccountId: a.bank })), 422, 'csv_not_a_bill');
    w.gr.add({ id: 'm2', attachments: [w.gr.attachment('table2', Buffer.from('Date,Amount\n2026-05-03,11.00\n'))] });
    await w.read(id);
    const [d] = w.caps('m2'); w.confirm(id, [d.id], 'invoice');
    assert.throws(() => w.as(w.bo, () => w.svc.startRead(d.id)), (e: { code?: string }) => e.code === 'csv_not_a_bill');
  } finally { done(); }
});
