// Mail intake, Phase 5: receipts and invoices meet the statement. The statement is the source of truth, so the money is entered once:
// a receipt's draft entry can BE the entry of the statement line that paid it, an undo lets go without deleting the receipt's entry, and every other
// way of entering the same money twice is shown to the person or refused by the database.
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
const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' } as const;
const statement = (w: ReturnType<typeof world>, accountId: string, rows: [string, string, string][], opening = '1000.00') => {
  let bal = Number(opening);
  const csv = ['Date,Description,Amount,Balance', ...rows.map(([d, t, a]) => { bal += Number(a); return `${d},${t},${a},${bal.toFixed(2)}`; })].join('\n');
  const s = w.as(w.OWNER, () => w.svc.importStatement({ accountId, filename: `s${Math.random()}.csv`, csv, mapping: MAP, openingBalance: opening })) as { id: string };
  return (w.as(w.OWNER, () => w.svc.listLines({ statementId: s.id })) as { lines: any[] }).lines.sort((x, y) => x.seq - y.seq);
};
async function readIt(w: ReturnType<typeof world>, id: string, a: ReturnType<typeof accounts>, msg = 'm1', no = 'R-1') {
  const cap = await released(w, id, msg, no);
  const r = await w.as(w.bo, () => w.svc.readReceipt(cap, { chargeAccountId: a.meals, paidFromAccountId: a.bank })) as any;
  return { cap, r };
}

test('a receipt draft is offered for the statement line that paid it, linked once, and no second entry is made', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    const { cap, r } = await readIt(w, id, a);
    const [line, other] = statement(w, a.bank, [['2026-05-03', 'CORNER CAFE', '-48.20'], ['2026-05-04', 'SOMETHING ELSE', '-10.00']]);
    const sug = w.as(w.bo, () => w.svc.bankLineSuggestions(line.id)) as any[];
    assert.equal(sug.length, 1); assert.equal(sug[0].kind, 'receipt'); assert.equal(sug[0].id, r.entryId); assert.equal(sug[0].party, 'Vendor Billing'); assert.equal(sug[0].daysApart, 1);
    assert.equal((w.as(w.bo, () => w.svc.bankLineSuggestions(other.id)) as any[]).length, 0, 'a different amount is not offered');
    const before = w.count('SELECT COUNT(*) n FROM journal_entries');
    const linked = w.as(w.bo, () => w.svc.matchBankLine(line.id, { entryId: r.entryId })) as any;
    assert.equal(linked.state, 'drafted'); assert.equal(linked.entry.id, r.entryId); assert.equal(linked.entry.fromReceipt, true); assert.equal(linked.entry.status, 'draft');
    assert.equal(w.count('SELECT COUNT(*) n FROM journal_entries'), before, 'no second entry exists');
    assert.deepEqual((w.as(w.bo, () => w.svc.listDocuments()) as any[]).find((x) => x.id === cap).entryDraft.statementLine, { id: line.id, date: '2026-05-03' });
    assert.deepEqual(w.as(w.bo, () => w.svc.bankLineSuggestions(line.id)), [], 'a decided line has no suggestions');
    // the entry posts, still equal to the line, and the books agree with themselves
    w.as(w.bo, () => w.svc.postEntry(r.entryId));
    assert.equal(w.svc.checkBooks().ok, true, JSON.stringify(w.svc.checkBooks().checks.filter((c: any) => !c.ok)));
  } finally { done(); }
});

test('undoing a link lets go of the receipt’s entry and never deletes it, draft or posted', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    const { r } = await readIt(w, id, a);
    const [line] = statement(w, a.bank, [['2026-05-03', 'CORNER CAFE', '-48.20']]);
    w.as(w.bo, () => w.svc.matchBankLine(line.id, { entryId: r.entryId }));
    assert.equal((w.as(w.bo, () => w.svc.undoBankLine(line.id)) as any).state, 'new');
    assert.equal(w.count("SELECT COUNT(*) n FROM journal_entries WHERE id = ? AND status = 'draft'", r.entryId), 1, 'the receipt keeps its draft entry');
    assert.equal(w.count('SELECT COUNT(*) n FROM mail_entry_drafts'), 1);
    assert.equal((w.as(w.bo, () => w.svc.bankLineSuggestions(line.id)) as any[]).length, 1, 'and it is on offer again');
    w.as(w.bo, () => w.svc.matchBankLine(line.id, { entryId: r.entryId }));
    w.as(w.bo, () => w.svc.postEntry(r.entryId));
    assert.equal((w.as(w.bo, () => w.svc.undoBankLine(line.id)) as any).state, 'new', 'a posted entry can be let go of too');
    assert.equal(w.count("SELECT COUNT(*) n FROM journal_entries WHERE id = ? AND status = 'posted'", r.entryId), 1);
    // and a draft the line itself made is still deleted by the undo, as before
    const [l2] = statement(w, a.bank, [['2026-05-10', 'OTHER', '-5.00']], '951.80');
    const d = w.as(w.bo, () => w.svc.codeBankLine(l2.id, { accountId: a.meals })) as any;
    w.as(w.bo, () => w.svc.undoBankLine(l2.id));
    assert.equal(w.count('SELECT COUNT(*) n FROM journal_entries WHERE id = ?', d.entry.id), 0);
  } finally { done(); }
});

test('what cannot be linked is refused, with the reason', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    const { r } = await readIt(w, id, a);
    const [good, wrongAmount, again] = statement(w, a.bank, [['2026-05-03', 'CORNER CAFE', '-48.20'], ['2026-05-04', 'ELSEWHERE', '-48.00'], ['2026-05-05', 'CORNER CAFE AGAIN', '-48.20']]);
    refused(() => w.as(w.bo, () => w.svc.matchBankLine(wrongAmount.id, { entryId: r.entryId })), 422, 'cannot_match');
    refused(() => w.as(w.vi, () => w.svc.matchBankLine(good.id, { entryId: r.entryId })), 403);
    refused(() => w.as(w.bo, () => w.svc.matchBankLine(good.id, { entryId: 'nope' })), 404, 'cannot_match');
    const manual = w.as(w.bo, () => w.svc.createDraft({ date: '2026-05-03', memo: 'manual', lines: [{ accountId: a.meals, debit: '48.20', credit: '0' }, { accountId: a.bank, debit: '0', credit: '48.20' }] })) as any;
    refused(() => w.as(w.bo, () => w.svc.matchBankLine(good.id, { entryId: manual.id })), 404, 'cannot_match'); // not one a receipt made
    w.as(w.bo, () => w.svc.matchBankLine(good.id, { entryId: r.entryId }));
    refused(() => w.as(w.bo, () => w.svc.matchBankLine(again.id, { entryId: r.entryId })), 409, 'cannot_match'); // one receipt, one line
    refused(() => w.as(w.bo, () => w.svc.matchBankLine(good.id, { entryId: r.entryId })), 409, 'already_decided');
    refused(() => w.as(w.bo, () => w.svc.matchBankLine(again.id, {})), 422);
    // a receipt paid from another account is not this account’s
    const other = (w.as(w.OWNER, () => w.svc.listAccounts()) as any[]).find((x) => x.type === 'asset' && x.id !== a.bank && !/receivable/i.test(x.name))!;
    const [oline] = statement(w, other.id, [['2026-05-03', 'CORNER CAFE', '-48.20']], '0.00');
    refused(() => w.as(w.bo, () => w.svc.matchBankLine(oline.id, { entryId: r.entryId })), 422, 'cannot_match');
  } finally { done(); }
});

test('the same money is flagged whichever came first: the line, or the receipt', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    const [waiting, coded] = statement(w, a.bank, [['2026-05-03', 'CORNER CAFE', '-48.20'], ['2026-05-20', 'CORNER CAFE LATER', '-30.00']]);
    // the line is still waiting when the receipt is read
    let m = await readIt(w, id, a);
    assert.ok(m.r.warnings.some((x: string) => /waiting on the Bank screen/.test(x) && /2026-05-03/.test(x)), JSON.stringify(m.r.warnings));
    // the line was already given an entry of its own when another receipt is read
    w.as(w.bo, () => w.svc.deleteDraft(m.r.entryId));
    const d = w.as(w.bo, () => w.svc.codeBankLine(waiting.id, { accountId: a.meals })) as any;
    m = await readIt(w, id, a, 'm2', 'R-2');
    assert.ok(m.r.warnings.some((x: string) => /already has its own entry/.test(x) && /count it twice/.test(x)), JSON.stringify(m.r.warnings));
    assert.deepEqual((w.as(w.bo, () => w.svc.bankLineSuggestions(waiting.id)) as any[]), [], 'a coded line is not offered a receipt: it would be counted twice');
    assert.equal(d.state, 'drafted'); void coded;
  } finally { done(); }
});

test('an unpaid invoice of the same amount is shown on the line, never linked by it', () => {
  const db = openDb(':memory:'); const svc = createService(db, { today: () => '2026-06-30' });
  secureOwner(svc);
  const acct = (c: string) => svc.listAccounts().find((x) => x.code === c)!.id;
  const bank = acct('1000'); const vendor = svc.createVendor({ name: 'Parts Co', termsDays: 30 });
  const bill = svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: '2026-05-01', vendorRef: 'INV-9', lines: [{ description: 'Parts', quantity: '1', unitPrice: '80.50', accountId: acct('6100') }] }).id) as any;
  const csv = ['Date,Description,Amount,Balance', '2026-05-09,PARTS CO,-80.50,919.50'].join('\n');
  const s = svc.importStatement({ accountId: bank, filename: 'a.csv', csv, mapping: MAP, openingBalance: '1000.00' }) as any;
  const [line] = svc.listLines({ statementId: s.id }).lines as any[];
  const sug = svc.bankLineSuggestions(line.id) as any[];
  assert.equal(sug.length, 1); assert.equal(sug[0].kind, 'bill'); assert.equal(sug[0].id, bill.id); assert.equal(sug[0].reference, 'INV-9');
  refused(() => svc.matchBankLine(line.id, { billId: bill.id } as any), 422);
  // once the bill is paid, the payment is what matches, and the invoice is no longer shown
  const bp = svc.recordBillPayment({ vendorId: vendor.id, date: '2026-05-09', method: 'check', accountId: bank, amount: '80.50', allocations: [{ billId: bill.id, amount: '80.50' }] }) as any;
  const after = svc.bankLineSuggestions(line.id) as any[];
  assert.deepEqual(after.map((x) => x.kind), ['bill_payment']); assert.equal(after[0].id, bp.id);
});

test('the database alone refuses a line that does not equal its entry, and one that stands for a reversed entry', async () => {
  noAi(); try {
    const w = world(); const id = await w.connect('read_only'); const a = accounts(w);
    const { r } = await readIt(w, id, a);
    const [good, bad] = statement(w, a.bank, [['2026-05-03', 'CORNER CAFE', '-48.20'], ['2026-05-04', 'ELSEWHERE', '-48.00']]);
    dbRefuses(() => w.db.prepare("UPDATE bank_lines SET state = 'drafted', entry_id = ? WHERE id = ?").run(r.entryId, bad.id), /exactly the amount of the line/);
    w.as(w.bo, () => w.svc.postEntry(r.entryId));
    const rev = w.as(w.bo, () => w.svc.reverseEntry(r.entryId, {})) as any;
    dbRefuses(() => w.db.prepare("UPDATE bank_lines SET state = 'drafted', entry_id = ? WHERE id = ?").run(r.entryId, good.id), /reversed entry/);
    dbRefuses(() => w.db.prepare("UPDATE bank_lines SET state = 'drafted', entry_id = ? WHERE id = ?").run(rev.id ?? rev.entryId, good.id), /reversed entry|reversal/);
    refused(() => w.as(w.bo, () => w.svc.matchBankLine(good.id, { entryId: r.entryId })), 422, 'cannot_match');
    assert.deepEqual(w.as(w.bo, () => w.svc.bankLineSuggestions(good.id)), [], 'a reversed receipt is not offered');
  } finally { done(); }
});
