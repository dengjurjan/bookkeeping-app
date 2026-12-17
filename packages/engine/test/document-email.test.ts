// Draft emails for invoices and statements (MI-97). Books never sends: it saves a draft with the PDF attached in a connected mailbox for a person to
// read and send. What is proved: the draft carries exactly what was asked and a real PDF, nothing is ever sent, only a full-access mailbox looked after by
// the right person is used, a draft invoice is never emailed, bad addresses are refused, a failure leaves no record, and the record cannot be changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { GraphError } from '../src/mail-graph.ts';
import { secureOwner } from './support.ts';
import { fakeGraph, fakeMicrosoft, memorySecrets } from './mail-fake.ts';

const PW = 'a long enough passphrase 1';
function world() {
  let now = Date.parse('2026-06-30T12:00:00.000Z');
  const db = openDb(':memory:');
  const ms = fakeMicrosoft(() => now);
  const gr = fakeGraph();
  const svc = createService(db, { clock: () => new Date(now), today: () => new Date(now).toISOString().slice(0, 10), secrets: memorySecrets(), microsoft: ms.client, graph: gr.client, isEncrypted: () => true, defer: () => { /* nothing runs by itself here */ } });
  secureOwner(svc);
  const OWNER = 'user-owner';
  const mk = (username: string, role: 'owner' | 'bookkeeper' | 'viewer', connector = false) => svc.createUser({ username, role, password: PW, connector }).id;
  const ann = mk('annie', 'bookkeeper', true);
  const bo = mk('bobby', 'bookkeeper', true);
  const vi = mk('vivian', 'viewer');
  const as = <T>(id: string, fn: () => T) => svc.as(id, fn);
  const connect = async (access: 'read_only' | 'full', address = 'ap@example.com', who = ann) => {
    ms.account = { address, name: 'AP Team' };
    const s = await as(who, () => svc.startSignIn({ access }));
    now += (ms.intervalSeconds + 1) * 1000;
    const r = await as(who, () => svc.checkSignIn(s.id)) as { mailbox?: { id: string } };
    as(OWNER, () => svc.approveMailbox(r.mailbox!.id));
    return r.mailbox!.id;
  };
  const acct = (c: string) => as(OWNER, () => svc.listAccounts()).find((a: any) => a.code === c)!.id;
  const cust = as(OWNER, () => svc.createCustomer({ name: 'Acme Ltd', email: 'Pay@Acme.com' }));
  const inv = (post = true) => as(OWNER, () => {
    const d = svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-06-01', lines: [{ description: 'Work', quantity: '1', unitPrice: '250', revenueAccountId: acct('4000'), taxRateId: null }] });
    return post ? svc.postInvoice(d.id) : d;
  });
  return { db, svc, ms, gr, OWNER, ann, bo, vi, as, connect, cust, inv };
}
type W = ReturnType<typeof world>;
const rejects = async (p: Promise<unknown>, status: number, why?: string) =>
  assert.rejects(p, (e: { status?: number; code?: string }) => e.status === status && (why === undefined || e.code === why), `expected ${status}${why ? ' ' + why : ''}`);
const ask = { to: 'pay@acme.com', subject: 'Invoice INV-0001', body: 'Hello,\n\nPlease find it attached.' };
const sendInvoice = (w: W, mailboxId: string, id: string, extra: Record<string, unknown> = {}, who = w.ann) => w.as(who, () => w.svc.emailInvoiceDraft(id, { mailboxId, ...ask, ...extra })) as Promise<any>;
const rows = (w: W) => w.db.prepare('SELECT * FROM document_emails ORDER BY rowid').all() as any[];

test('an invoice becomes a draft in the mailbox, with the real PDF, and nothing is sent', async () => {
  const w = world(); const mb = await w.connect('full'); const i = w.inv();
  const r = await sendInvoice(w, mb, i.id);
  assert.equal(r.mailbox, 'ap@example.com');
  assert.equal(w.gr.drafts.length, 1);
  const d = w.gr.drafts[0];
  assert.deepEqual([d.to, d.subject, d.body, d.contentType], ['pay@acme.com', 'Invoice INV-0001', ask.body, 'application/pdf']);
  assert.equal(d.fileName, `${i.label}.pdf`);
  assert.equal(d.bytes.subarray(0, 5).toString(), '%PDF-');
  assert.deepEqual(w.gr.calls.filter((c) => c.what === 'draft').length, 1);
  assert.ok(!w.gr.calls.some((c) => (c.what as string) === 'send'), 'there is no send call at all');
  const [row] = rows(w);
  assert.deepEqual([row.kind, row.invoice_id, row.customer_id, row.recipient, row.provider_message_id, row.actor_id, row.mailbox_id], ['invoice', i.id, w.cust.id, 'pay@acme.com', d.id, w.ann, mb]);
});

test('a statement becomes a draft too, with its date', async () => {
  const w = world(); const mb = await w.connect('full'); w.inv();
  await w.as(w.ann, () => w.svc.emailStatementDraft(w.cust.id, { mailboxId: mb, asOf: '2026-06-15', ...ask, subject: 'Your statement' }));
  const d = w.gr.drafts[0];
  assert.equal(d.subject, 'Your statement');
  assert.match(d.fileName, /^Statement-Acme_Ltd-2026-06-15\.pdf$/);
  assert.equal(d.bytes.subarray(0, 5).toString(), '%PDF-');
  const [row] = rows(w);
  assert.deepEqual([row.kind, row.invoice_id, row.as_of], ['statement', null, '2026-06-15']);
});

test('the dialog starts from the customer\'s address, a subject, and only the mailboxes that may hold a draft', async () => {
  const w = world(); const full = await w.connect('full'); await w.connect('read_only', 'ro@example.com'); const i = w.inv();
  const o = w.as(w.ann, () => w.svc.emailDraftOptions('invoice', i.id)) as any;
  assert.equal(o.to, 'Pay@Acme.com');
  assert.match(o.subject, new RegExp(i.label));
  assert.match(o.body, /250/);
  assert.deepEqual(o.mailboxes.map((m: any) => m.id), [full]);
  const s = w.as(w.ann, () => w.svc.emailDraftOptions('statement', w.cust.id, '2026-06-15')) as any;
  assert.match(s.subject, /2026-06-15/);
});

test('a read-only mailbox is never written to, and the database would refuse it too', async () => {
  const w = world(); const ro = await w.connect('read_only'); const i = w.inv();
  await rejects(sendInvoice(w, ro, i.id), 409, 'read_only');
  assert.equal(w.gr.drafts.length, 0); assert.equal(rows(w).length, 0);
  assert.throws(() => w.db.prepare("INSERT INTO document_emails(id, mailbox_id, actor_id, kind, invoice_id, customer_id, recipient, subject, provider_message_id, at) VALUES ('x',?,?,'invoice',?,?,'a@b.com','s','m','2026-06-30T12:00:00.000Z')").run(ro, w.ann, i.id, w.cust.id), /full access/);
});

test('only a posted invoice is emailed', async () => {
  const w = world(); const mb = await w.connect('full'); const d = w.inv(false);
  await rejects(sendInvoice(w, mb, d.id), 409, 'not_posted');
  assert.throws(() => w.as(w.ann, () => w.svc.emailDraftOptions('invoice', d.id)), (e: any) => e.code === 'not_posted');
  assert.equal(w.gr.drafts.length, 0);
});

test('addresses, subjects and messages that are not right are refused before anything is made', async () => {
  const w = world(); const mb = await w.connect('full'); const i = w.inv();
  for (const to of ['', 'nobody', 'a@b', 'a@b.com,c@d.com', 'a b@c.com', 'a@@b.com', '<x@y.com>', 'a@b..com', 'x@y.com\nBcc: z@z.com'])
    await rejects(sendInvoice(w, mb, i.id, { to }), 422, 'validation_failed');
  await rejects(sendInvoice(w, mb, i.id, { subject: '' }), 422);
  await rejects(sendInvoice(w, mb, i.id, { subject: 'a\nb' }), 422);
  await rejects(sendInvoice(w, mb, i.id, { subject: 'x'.repeat(301) }), 422);
  await rejects(sendInvoice(w, mb, i.id, { body: 'x'.repeat(5001) }), 422);
  assert.equal(w.gr.drafts.length, 0);
});

test('who may: the person who looks after the mailbox or an owner; a viewer or another person may not', async () => {
  const w = world(); const mb = await w.connect('full'); const i = w.inv();
  await rejects(sendInvoice(w, mb, i.id, {}, w.vi), 403);
  await rejects(sendInvoice(w, mb, i.id, {}, w.bo), 404, 'not_found'); // another connector's mailbox does not exist for them
  await sendInvoice(w, mb, i.id, {}, w.OWNER);
  assert.equal(w.gr.drafts.length, 1);
  assert.equal(w.db.prepare("SELECT COUNT(*) n FROM change_log WHERE action = 'mail_owner_read'").get().n >= 1, true, 'an owner using someone else\'s mailbox leaves a record');
});

test('when Microsoft refuses, nothing is recorded and the problem is plain', async () => {
  const w = world(); const mb = await w.connect('full'); const i = w.inv();
  w.gr.failDraft = { error: new GraphError('forbidden'), times: 1 };
  await rejects(sendInvoice(w, mb, i.id), 403, 'forbidden');
  assert.equal(rows(w).length, 0);
  w.gr.failDraft = { error: new GraphError('unreachable'), times: 1 };
  await rejects(sendInvoice(w, mb, i.id), 502, 'microsoft_unreachable');
  assert.equal(rows(w).length, 0);
  await sendInvoice(w, mb, i.id); // and it works again afterwards
  assert.equal(rows(w).length, 1);
});

test('the record of a draft is never changed or deleted, and a customer with one cannot be deleted', async () => {
  const w = world(); const mb = await w.connect('full'); const i = w.inv();
  await sendInvoice(w, mb, i.id);
  const id = rows(w)[0].id;
  assert.throws(() => w.db.prepare("UPDATE document_emails SET recipient = 'x@y.com' WHERE id = ?").run(id), /never changed/);
  assert.throws(() => w.db.prepare('DELETE FROM document_emails WHERE id = ?').run(id), /never deleted/);
  await assert.rejects(Promise.resolve().then(() => w.as(w.OWNER, () => w.svc.deleteCustomer(w.cust.id))), (e: any) => e.code === 'has_history');
});

test('the database refuses an invoice that is not posted, or not the customer\'s', async () => {
  const w = world(); const mb = await w.connect('full'); const d = w.inv(false);
  const other = w.as(w.OWNER, () => w.svc.createCustomer({ name: 'Other Co' }));
  const ins = (inv: string, cust: string) => w.db.prepare("INSERT INTO document_emails(id, mailbox_id, actor_id, kind, invoice_id, customer_id, recipient, subject, provider_message_id, at) VALUES (lower(hex(randomblob(8))),?,?,'invoice',?,?,'a@b.com','s','m','2026-06-30T12:00:00.000Z')").run(mb, w.ann, inv, cust);
  assert.throws(() => ins(d.id, w.cust.id), /posted invoice/);
  const p = w.inv();
  assert.throws(() => ins(p.id, other.id), /posted invoice/);
  ins(p.id, w.cust.id);
});

// Over the real web interface the signed-in person is only known while a call runs, so the waits (drawing the PDF) must not lose them.
import { mkdtempSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApp } from '../src/server.ts';
import { createWorkspace } from '../src/workspace.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

test('over the web interface the person is still known after the PDF is drawn, and a mailbox that is not theirs is simply unknown', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-email-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Email Co' });
  const server = createServer(createApp(ws, { withoutSecret: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, { method, headers: body === undefined ? {} : { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) as any };
  };
  const accounts = (await call('GET', '/api/accounts')).json as any[];
  const cust = (await call('POST', '/api/customers', { name: 'Acme Ltd', email: 'pay@acme.com' })).json;
  const draft = (await call('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-06-01', lines: [{ description: 'Work', quantity: '1', unitPrice: '250', revenueAccountId: accounts.find((a) => a.code === '4000').id, taxRateId: null }] })).json;
  // a draft invoice is refused, and the options say the same
  assert.equal((await call('GET', `/api/invoices/${draft.id}/email-draft`)).json.error.code, 'not_posted');
  assert.equal((await call('POST', `/api/invoices/${draft.id}/email-draft`, { mailboxId: 'nope', to: 'a@b.com', subject: 's', body: '' })).json.error.code, 'not_posted');
  await call('POST', `/api/invoices/${draft.id}/post`, {});
  const opts = await call('GET', `/api/invoices/${draft.id}/email-draft`);
  assert.equal(opts.status, 200);
  assert.equal(opts.json.to, 'pay@acme.com');
  assert.deepEqual(opts.json.mailboxes, []);
  // after the PDF is drawn the call still knows who is asking: the answer is "no such mailbox", not "nobody is signed in"
  const r = await call('POST', `/api/invoices/${draft.id}/email-draft`, { mailboxId: 'nope', to: 'a@b.com', subject: 's', body: '' });
  assert.deepEqual([r.status, r.json.error.code], [404, 'not_found']);
  const s = await call('POST', `/api/customers/${cust.id}/statement/email-draft`, { mailboxId: 'nope', to: 'a@b.com', subject: 's', body: '' });
  assert.deepEqual([s.status, s.json.error.code], [404, 'not_found']);
});
