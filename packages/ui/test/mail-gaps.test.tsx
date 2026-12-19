// The mail gaps of MI-109 on the Documents screen, through the real engine over a company file that was filled with the real mail rules (a stand-in for Microsoft
// and Graph, no network): a link-only invoice is flagged with where its link points, a suggested type is shown with its reasons and never set for the person,
// "Look inside the file" suggests from the file's text, and a mail is matched to an issued invoice that a person confirms.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import PDFDocument from 'pdfkit';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { api } from '../src/api.ts';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const engineSrc = new URL('../../engine/src/', import.meta.url).pathname;
const engineTest = new URL('../../engine/test/', import.meta.url).pathname;
const load = async (p: string) => import(/* @vite-ignore */ p);
const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });
function pdf(lines: string[]): Promise<Buffer> {
  return new Promise((resolve) => {
    const d = new PDFDocument({ size: 'A4', margin: 40 });
    const chunks: Buffer[] = [];
    d.on('data', (c: Buffer) => chunks.push(c)); d.on('end', () => resolve(Buffer.concat(chunks)));
    let y = 60; for (const l of lines) { d.text(l, 40, y, { lineBreak: false }); y += 18; }
    d.end();
  });
}

/** Fills the company file (closed, no password) with a mailbox, three mails read by the real capture rules, released by the 7 days, and one issued invoice. */
async function fillMail(ws: any): Promise<{ label: string }> {
  const { openDb } = await load(engineSrc + 'db.ts');
  const { createService } = await load(engineSrc + 'service.ts');
  const fake = await load(engineTest + 'mail-fake.ts');
  const f = ws.listFiles()[0];
  const db = openDb(join(f.folder, f.file));
  let now = Date.parse('2026-06-30T12:00:00.000Z');
  const ms = fake.fakeMicrosoft(() => now); const gr = fake.fakeGraph();
  const svc = createService(db, { clock: () => new Date(now), today: () => new Date(now).toISOString().slice(0, 10), secrets: fake.memorySecrets(), microsoft: ms.client, graph: gr.client, isEncrypted: () => true, defer: () => {} });
  const OWNER = 'user-owner';
  ms.account = { address: 'ap@example.com', name: 'AP Team' };
  const s = await svc.as(OWNER, () => svc.startSignIn({ access: 'read_only' }));
  now += (ms.intervalSeconds + 1) * 1000;
  const r = await svc.as(OWNER, () => svc.checkSignIn(s.id));
  svc.as(OWNER, () => svc.approveMailbox(r.mailbox.id));
  const acct = svc.as(OWNER, () => svc.listAccounts()).find((a: any) => a.code === '4000').id;
  const cust = svc.as(OWNER, () => svc.createCustomer({ name: 'Northwind Traders', email: 'ap@northwind.test' }));
  const inv = svc.as(OWNER, () => { const d = svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-06-01', lines: [{ description: 'Work', quantity: '1', unitPrice: '250', revenueAccountId: acct, taxRateId: null }] }); return svc.postInvoice(d.id); });
  gr.add({ id: 'link', hasAttachments: false, subject: 'Your invoice is ready', from: 'billing@vendor.test', body: 'View your invoice: https://billing.vendor.test/i/9?token=SECRET', bodyType: 'text' });
  gr.add({ id: 'scan', subject: 'Scan', from: 'scanner@example.com', attachments: [gr.attachment('scan.pdf', await pdf(['Statement period 1 June to 30 June', 'Opening balance 100.00', 'Closing balance 250.00', 'Transactions']))] });
  gr.add({ id: 'advice', subject: 'Remittance', from: 'ap@northwind.test', attachments: [gr.attachment('advice.pdf', await pdf([`Payment advice for invoice ${inv.label}`, 'Amount 250.00']))] });
  await svc.as(OWNER, () => svc.checkNow(r.mailbox.id));
  now += 8 * 24 * 3600 * 1000;
  await svc.mailTick();
  db.close();
  return { label: inv.label };
}

test('Documents: a link-only invoice says where it points, a type is suggested and never set, and a mail is matched to an invoice a person confirms', async (t) => {
  process.env.BOOKS_NO_AI = '1';
  let seeded: { label: string } | null = null;
  const e = await startEngine((ws) => { ws.create({ name: 'Mail Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { delete process.env.BOOKS_NO_AI; cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  seeded = await fillMail(e.workspace);
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await user.click((await screen.findAllByTitle(/^Ingestion/))[0]!);
  await user.click(await screen.findByRole('tab', { name: /^Documents/ }));

  // 1. the link-only invoice is flagged, with the host and not the rest of the link
  await shown('Link only');
  assert.ok(screen.getByText(/Books never opens links/));
  assert.ok(screen.getByText('billing.vendor.test'));
  assert.doesNotMatch(document.body.textContent ?? '', /SECRET/);

  // 2. a suggestion is shown, and "Look inside the file" finds the statement in the file's own text; the type stays Unknown throughout
  const scanRow = (await screen.findByText('scan.pdf')).closest('tr')!;
  assert.ok(within(scanRow).getByText('Unknown'));
  await user.click(within(scanRow).getByText('Look inside the file', { selector: 'button' }));
  await waitFor(() => { if (!within(scanRow).queryByTestId('suggestion')) throw new Error('no suggestion yet'); });
  assert.match(within(scanRow).getByTestId('suggestion').textContent ?? '', /Looks like a statement \(a suggestion, not a decision\)/);
  assert.ok(within(scanRow).getByText('Unknown'), 'a suggestion does not set the type');
  assert.equal((await api<any[]>('GET', '/api/mail/documents')).find((c) => c.document?.filename === 'scan.pdf').kind, 'unknown');

  // 3. matching: the invoice the payment advice names is offered with its reasons; nothing is linked until it is chosen
  const adviceRow = (await screen.findByText('advice.pdf')).closest('tr')!;
  await user.click(within(adviceRow).getByText('Match to an invoice', { selector: 'button' }));
  const dlg = await screen.findByRole('dialog');
  await within(dlg).findByText(seeded.label);
  assert.ok(within(dlg).getByText('Strong'));
  assert.equal((await api<any[]>('GET', '/api/mail/documents')).find((c) => c.document?.filename === 'advice.pdf').invoiceLink, null);
  await user.click(within(dlg).getByRole('button', { name: `Link to invoice ${seeded.label}` }));
  await shown(`Linked to invoice ${seeded.label}`);
  const linked = (await api<any[]>('GET', '/api/mail/documents')).find((c) => c.document?.filename === 'advice.pdf');
  assert.equal(linked.invoiceLink.label, seeded.label);
  const inv = (await api<any[]>('GET', '/api/invoices'))[0];
  assert.equal(inv.status, 'posted'); assert.equal(inv.balance, '250', 'linking changes no balance');
});
