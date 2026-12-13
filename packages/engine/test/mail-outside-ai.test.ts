// Mail intake, Phase 3: outside AI for ONE document, on demand (MI-28). Off until the owner allows documents for a connected, chosen service; asked one
// document at a time; every use recorded and unchangeable; the answer is only a suggestion that is kept where the document's own text supports it.
// A local stand-in server plays the service, so the real ones are never contacted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import PDFDocument from 'pdfkit';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { secureOwner } from './support.ts';
import { fakeGraph, fakeMicrosoft, memorySecrets } from './mail-fake.ts';

const PW = 'a long enough passphrase 1';
const KEY = 'sk-ant-test-1234567890abcdefghijWXYZ'; // secret-scan:allow (a made-up test key)
function pdf(lines: string[]): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c)); d.on('end', () => resolve(Buffer.concat(chunks)));
    let y = 60; for (const l of lines) { d.text(l, 40, y, { lineBreak: false }); y += 18; }
    d.end();
  });
}
const BILL = ['Hartwell Office Supply Co.', 'INVOICE', 'Invoice No: HW-77    Invoice Date: March 4, 2026', 'Due Date: April 3, 2026', 'Copy paper    4    38.50    154.00', 'Total Due    154.00'];

type Seen = { method: string; url: string; body: string };
async function fakeApi(answer: (body: any) => object) {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = []; req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8'); seen.push({ method: req.method ?? '', url: req.url ?? '', body });
      res.writeHead(200, { 'content-type': 'application/json' });
      if (req.method === 'GET') res.end(JSON.stringify({ data: [{ id: 'claude-haiku-5-5' }, { id: 'claude-sonnet-5-5' }] }));
      else res.end(JSON.stringify({ content: [{ type: 'tool_use', name: 'record_document', input: answer(JSON.parse(body)) }] }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  process.env.BOOKS_ANTHROPIC_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { seen, close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }) };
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


const refused = async (p: Promise<unknown> | (() => unknown), status: number, why?: string) =>
  assert.rejects(async () => (typeof p === 'function' ? p() : p), (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);
const dbRefuses = (fn: () => unknown, text: RegExp) => assert.throws(fn, (e: Error) => text.test(e.message));
const settle = async (w: ReturnType<typeof world>, who: string, id: string, body: object = {}) => {
  const { jobId } = w.as(who, () => w.svc.startRead(id, body)) as { jobId: string };
  for (let i = 0; i < 400; i++) { const p = w.as(who, () => w.svc.billDropProgress(jobId)); if (p.done) return p.result!; await new Promise((r) => setTimeout(r, 25)); }
  throw new Error('never finished');
};
async function released(w: ReturnType<typeof world>, id: string, msg: string, kind: 'invoice' | 'receipt' = 'invoice') {
  w.gr.add({ id: msg, from: 'billing@hartwell.com', attachments: [w.gr.attachment(`${msg}.pdf`, await pdf(BILL))] });
  await w.read(id);
  const [c] = w.caps(msg); w.confirm(id, [c.id], kind);
  return c.id as string;
}
async function setup(answer: (b: any) => object = () => ({ vendor: 'Hartwell Office Supply Co.', number: 'HW-77', date: '2026-03-04', due: '2026-04-03', total: '154.00', lines: [] }), allowDocs = true) {
  process.env.BOOKS_NO_AI = '1';
  const api = await fakeApi(answer);
  const w = world(); const id = await w.connect('read_only');
  await w.as(w.OWNER, () => w.svc.aiConnect('anthropic', { apiKey: KEY, consent: true }));
  w.as(w.OWNER, () => w.svc.updateSettings({ ...w.svc.getSettings(), appleIntelligence: false, aiRemote: 'anthropic', aiModel: 'claude-haiku-5-5' }));
  if (allowDocs) w.as(w.OWNER, () => w.svc.aiSetAllowed('anthropic', { sendDocuments: true }));
  return { w, id, api };
}
const finish = async (api: { close: () => Promise<void> }) => { delete process.env.BOOKS_NO_AI; delete process.env.BOOKS_ANTHROPIC_URL; await api.close(); };

test('documents are not sent anywhere until the owner allows it, and the screen says why', async () => {
  const { w, id, api } = await setup(undefined, false);
  try {
    const cap = await released(w, id, 'm1');
    const st = w.as(w.bo, () => w.svc.outsideAiStatus()) as any;
    assert.equal(st.available, false); assert.match(st.reason, /not allowed to be sent documents/);
    await refused(() => w.as(w.bo, () => w.svc.startRead(cap, { outsideAi: true })), 409, 'outside_ai_unavailable');
    assert.equal(api.seen.filter((s) => s.method === 'POST').length, 0, 'nothing was sent');
    w.as(w.OWNER, () => w.svc.aiSetAllowed('anthropic', { sendDocuments: true }));
    assert.equal((w.as(w.bo, () => w.svc.outsideAiStatus()) as any).available, true);
    await refused(() => w.as(w.vi, () => w.svc.outsideAiStatus()), 403);
  } finally { await finish(api); }
});

test('asked for one invoice, the service is sent its text, the use is recorded, and only values found in the text are kept', async () => {
  const { w, id, api } = await setup(() => ({ vendor: 'Hartwell Office Supply Co.', number: 'ZZ-999', date: '2026-03-04', due: '', total: '154.00', lines: [] }));
  try {
    const cap = await released(w, id, 'm1');
    const r = await settle(w, w.bo, cap, { outsideAi: true });
    assert.equal(r.status, 'created', r.message ?? '');
    const bill = w.svc.getBill(r.billId!) as any;
    assert.equal(bill.vendorRef, 'HW-77', 'the invented number is dropped; the one in the document is read by the rules');
    const posts = api.seen.filter((s) => s.method === 'POST');
    assert.equal(posts.length, 1);
    assert.match(JSON.parse(posts[0]!.body).messages[0].content, /Hartwell Office Supply Co\./);
    const use = w.db.prepare('SELECT * FROM mail_ai_uses').all() as any[];
    assert.equal(use.length, 1);
    assert.deepEqual([use[0].capture_id, use[0].provider, use[0].model, use[0].purpose, use[0].used_by], [cap, 'anthropic', 'claude-haiku-5-5', 'invoice', w.bo]);
    assert.ok(use[0].chars_sent > 20);
    assert.equal(w.count("SELECT COUNT(*) n FROM change_log WHERE action = 'mail_outside_ai_used'"), 1);
    dbRefuses(() => w.db.prepare('UPDATE mail_ai_uses SET chars_sent = 1').run(), /not changed/);
    dbRefuses(() => w.db.prepare('DELETE FROM mail_ai_uses').run(), /not removed/);
  } finally { await finish(api); }
});

test('without asking, nothing is sent: the normal read never uses the outside service', async () => {
  const { w, id, api } = await setup();
  try {
    const cap = await released(w, id, 'm1');
    const r = await settle(w, w.bo, cap);
    assert.equal(r.status, 'created', r.message ?? '');
    assert.equal(api.seen.filter((s) => s.method === 'POST').length, 0);
    assert.equal(w.count('SELECT COUNT(*) n FROM mail_ai_uses'), 0);
  } finally { await finish(api); }
});

test('a receipt can ask too, and switching documents off stops it at once', async () => {
  const { w, id, api } = await setup(() => ({ vendor: 'Hartwell Office Supply Co.', number: '', date: '2026-03-04', due: '', total: '154.00', lines: [] }));
  try {
    const cap = await released(w, id, 'm1', 'receipt');
    const all = w.as(w.OWNER, () => w.svc.listAccounts()) as { id: string; type: string; name: string }[];
    const body = { chargeAccountId: all.find((a) => a.type === 'expense')!.id, paidFromAccountId: all.find((a) => a.type === 'asset' && !/receivable|deposit|prepaid/i.test(a.name))!.id, outsideAi: true };
    w.as(w.OWNER, () => w.svc.aiSetAllowed('anthropic', { sendDocuments: false }));
    await refused(w.as(w.bo, () => w.svc.readReceipt(cap, body)), 409, 'outside_ai_unavailable');
    w.as(w.OWNER, () => w.svc.aiSetAllowed('anthropic', { sendDocuments: true }));
    const r = await w.as(w.bo, () => w.svc.readReceipt(cap, body)) as any;
    assert.equal(r.vendor, 'Hartwell Office Supply Co.');
    assert.equal((w.db.prepare('SELECT purpose FROM mail_ai_uses').get() as any).purpose, 'receipt');
  } finally { await finish(api); }
});

test('the database refuses a record of use that the settings would not have allowed', async () => {
  const { w, id, api } = await setup(undefined, false);
  try {
    const cap = await released(w, id, 'm1');
    const ins = (by: string, provider = 'anthropic') => w.db.prepare("INSERT INTO mail_ai_uses(id, capture_id, provider, model, purpose, used_by, used_at, chars_sent) VALUES ('x', ?, ?, 'm', 'invoice', ?, '2026-06-30T12:00:00.000Z', 10)").run(cap, provider, by);
    dbRefuses(() => ins(w.bo), /outside AI is used only/);
    w.as(w.OWNER, () => w.svc.aiSetAllowed('anthropic', { sendDocuments: true }));
    dbRefuses(() => ins(w.vi), /outside AI is used only/);
    dbRefuses(() => ins(w.bo, 'openai'), /outside AI is used only/);
    ins(w.bo);
  } finally { await finish(api); }
});
