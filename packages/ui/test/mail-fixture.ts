// A company file filled, before the screens start, with a mailbox and held captures that the real capture rules read from made-up mail (a stand-in for Microsoft
// and Graph, no network). Not a test file itself: the mail screen tests share it.
import { join } from 'node:path';
import PDFDocument from 'pdfkit';

const engineSrc = new URL('../../engine/src/', import.meta.url).pathname;
const engineTest = new URL('../../engine/test/', import.meta.url).pathname;
const load = async (p: string) => import(/* @vite-ignore */ p);

export function pdf(lines: string[]): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c)); d.on('end', () => resolve(Buffer.concat(chunks)));
    let y = 60; for (const l of lines) { d.text(l, 40, y, { lineBreak: false }); y += 18; }
    d.end();
  });
}

/** Four mails (two invoices from one sender, a statement, a link-only invoice), HELD unless `release` moves the clock past the 7 days. The company file must be closed and have no password. */
export async function fillHeld(ws: any, opts: { release?: boolean } = {}): Promise<{ mailboxId: string }> {
  const { openDb } = await load(engineSrc + 'db.ts');
  const { createService } = await load(engineSrc + 'service.ts');
  const fake = await load(engineTest + 'mail-fake.ts');
  const f = ws.listFiles()[0];
  const db = openDb(join(f.folder, f.file));
  let now = Date.now();
  const ms = fake.fakeMicrosoft(() => now); const gr = fake.fakeGraph();
  const svc = createService(db, { clock: () => new Date(now), today: () => new Date(now).toISOString().slice(0, 10), secrets: fake.memorySecrets(), microsoft: ms.client, graph: gr.client, isEncrypted: () => true, defer: () => {} });
  const OWNER = 'user-owner';
  ms.account = { address: 'ap@example.com', name: 'AP Team' };
  const s = await svc.as(OWNER, () => svc.startSignIn({ access: 'read_only' }));
  now += (ms.intervalSeconds + 1) * 1000;
  const r = await svc.as(OWNER, () => svc.checkSignIn(s.id));
  svc.as(OWNER, () => svc.approveMailbox(r.mailbox.id));
  gr.add({ id: 'v1', subject: 'Invoice 1001', from: 'billing@vendor.test', attachments: [gr.attachment('inv-1001.pdf', await pdf(['Invoice 1001', 'Amount due 120.00']))] });
  gr.add({ id: 'v2', subject: 'Invoice 1002', from: 'billing@vendor.test', attachments: [gr.attachment('inv-1002.pdf', await pdf(['Invoice 1002', 'Amount due 80.00']))] });
  gr.add({ id: 'n1', subject: 'Statement', from: 'bank@example.test', attachments: [gr.attachment('stmt.pdf', await pdf(['Statement period 1 June to 30 June', 'Opening balance 100.00', 'Closing balance 250.00', 'Transactions']))] });
  gr.add({ id: 'lk', hasAttachments: false, subject: 'Your invoice is ready', from: 'billing@other.test', body: 'View your invoice: https://billing.other.test/i/9?token=SECRET', bodyType: 'text' });
  await svc.as(OWNER, () => svc.checkNow(r.mailbox.id));
  if (opts.release) { now += 8 * 24 * 3600 * 1000; await svc.mailTick(); }
  db.close();
  return { mailboxId: r.mailbox.id };
}
