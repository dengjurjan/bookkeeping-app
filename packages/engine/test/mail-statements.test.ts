// Mail intake, Phase 3 (statement slice): a captured statement is imported on the Bank screen, which shows its checks first. Documents says which captured
// statements have been imported, derived from the stored file itself (a statement holding the very same file), so it cannot drift from the books.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import PDFDocument from 'pdfkit';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { secureOwner } from './support.ts';
import { fakeGraph, fakeMicrosoft, memorySecrets } from './mail-fake.ts';

const PW = 'a long enough passphrase 1';
const X = [40, 120, 330, 400, 470];
const ROWS = [
  ['Date', 'Description', 'Money out', 'Money in', 'Balance'],
  ['02/05/2026', 'Opening deposit', '', '1,000.00', '1,000.00'],
  ['09/05/2026', 'PARTS CO', '80.50', '', '919.50'],
];
const MAP = { skipRows: 0, dateColumn: 0, dateFormat: 'dmy', descriptionColumns: [1], amount: { kind: 'split', outColumn: 2, inColumn: 3 }, balanceColumn: 4, numberStyle: 'us' } as const;
function statementPdf(): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c)); d.on('end', () => resolve(Buffer.concat(chunks)));
    d.fontSize(14).text('Example Bank - Statement of account', 40, 40); d.fontSize(9).text('Period 01 May 2026 to 31 May 2026', 40, 70);
    let y = 120;
    for (const r of ROWS) { r.forEach((c, k) => { if (c) d.text(c, X[k]!, y, { width: k === 1 ? 200 : 70, align: k > 1 ? 'right' : 'left', lineBreak: false }); }); y += 16; }
    d.end();
  });
}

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


test('a captured statement shows as imported once a statement holding that very file exists, and not before', async () => {
  const w = world(); const id = await w.connect('read_only');
  const pdf = await statementPdf();
  w.gr.add({ id: 'm1', from: 'statements@examplebank.com', attachments: [w.gr.attachment('may.pdf', pdf)] });
  await w.read(id);
  const [c] = w.caps('m1'); w.confirm(id, [c.id], 'statement');
  const find = () => (w.as(w.bo, () => w.svc.listDocuments()) as any[]).find((x) => x.id === c.id);
  assert.equal(find().statementId, null);
  const bank = (w.svc.listAccounts() as any[]).find((a) => a.code === '1000').id;
  const s = w.as(w.bo, () => w.svc.importStatement({ accountId: bank, filename: 'may.pdf', pdfBase64: pdf.toString('base64'), mapping: MAP })) as any;
  assert.equal(find().statementId, s.id);
  w.as(w.bo, () => w.svc.removeStatement(s.id));
  assert.equal(find().statementId, null, 'removing the statement makes it importable again');
});

test('a different file with a similar name is not shown as imported', async () => {
  const w = world(); const id = await w.connect('read_only');
  const pdf = await statementPdf();
  w.gr.add({ id: 'm1', attachments: [w.gr.attachment('may.pdf', Buffer.concat([pdf, Buffer.from('\n% different')]))] });
  await w.read(id);
  const [c] = w.caps('m1'); w.confirm(id, [c.id], 'statement');
  const bank = (w.svc.listAccounts() as any[]).find((a) => a.code === '1000').id;
  w.as(w.bo, () => w.svc.importStatement({ accountId: bank, filename: 'may.pdf', pdfBase64: pdf.toString('base64'), mapping: MAP }));
  assert.equal((w.as(w.bo, () => w.svc.listDocuments()) as any[]).find((x) => x.id === c.id).statementId, null);
});
