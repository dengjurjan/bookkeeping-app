import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { createWorkspace } from '../src/workspace.ts';
import { createApp } from '../src/server.ts';
import { renderInvoicePdf } from '../src/pdf.ts';
import { removeDir } from './remove-dir.ts';
import { createServer, fetch } from './secure.ts';

const PW = 'a long enough passphrase';

async function start(t: { after: (f: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'books-http-'));
  const ws = createWorkspace({ dataDir: dir });
  ws.create({ name: 'Http Sales Co' });
  const server = createServer(createApp(ws, { withoutSecret: true, devLog: true }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { server.close(); ws.close(); removeDir(dir); });
  const port = (server.address() as AddressInfo).port;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const res = await fetch(`https://127.0.0.1:${port}${path}`, {
      method, headers: { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const type = res.headers.get('content-type') ?? '';
    return { status: res.status, type, json: type.includes('json') ? await res.json() : null, bytes: type.includes('json') ? null : Buffer.from(await res.arrayBuffer()) };
  };
  return { call, ws };
}

/** The text a PDF reader would show: decodes every text-drawing instruction, joining words the library split for letter spacing. */
function pdfText(buf: Buffer): string {
  const out: string[] = [];
  for (const m of buf.toString('latin1').matchAll(/\[(.*?)\]\s*TJ/gs))
    out.push([...m[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join(''));
  return out.join('\n');
}
const hasText = (buf: Buffer, text: string) => pdfText(buf).includes(text);

test('HTTP: a whole sales cycle through the API', async (t) => {
  const { call } = await start(t);
  const accounts = (await call('GET', '/api/accounts')).json as any[];
  const id = (c: string) => accounts.find((a) => a.code === c).id;
  const cust = (await call('POST', '/api/customers', { name: 'HTTP Customer', address: '1 Main St\nTown', termsDays: 14 })).json;
  assert.equal(cust.termsDays, 14);
  const tax = (await call('POST', '/api/tax-rates', { name: 'VAT 20', ratePercent: '20', accountId: id('2100') })).json;
  assert.equal(tax.ratePercent, '20');
  const body = { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Consulting', quantity: '3', unitPrice: '100', revenueAccountId: id('4100'), taxRateId: tax.id }] };
  const preview = (await call('POST', '/api/invoices/preview', body)).json;
  assert.deepEqual([preview.valid, preview.subtotal, preview.taxTotal, preview.total, preview.dueDate], [true, '300', '60', '360', '2026-05-15']);
  assert.equal((await call('POST', '/api/invoices/preview', { ...body, lines: [] })).json.valid, false);
  const draft = (await call('POST', '/api/invoices', body)).json;
  assert.equal(draft.status, 'draft');
  const posted = (await call('POST', `/api/invoices/${draft.id}/post`)).json;
  assert.deepEqual([posted.label, posted.total, posted.balance], ['INV-0001', '360', '360']);
  // the PDF
  const pdf = await call('GET', `/api/invoices/${posted.id}/pdf`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.type, 'application/pdf');
  assert.equal(pdf.bytes!.subarray(0, 5).toString(), '%PDF-');
  assert.ok(pdf.bytes!.length > 1500);
  // payment: preview, suggest, record
  const sugg = (await call('POST', '/api/payments/suggest', { customerId: cust.id, amount: '400' })).json;
  assert.deepEqual([sugg.allocations[0].amount, sugg.unapplied], ['360', '40']);
  const pay = { customerId: cust.id, date: '2026-05-10', method: 'transfer', accountId: id('1000'), amount: '400', allocations: sugg.allocations.map((a: any) => ({ invoiceId: a.invoiceId, amount: a.amount })) };
  assert.deepEqual([(await call('POST', '/api/payments/preview', pay)).json.valid, (await call('POST', '/api/payments/preview', pay)).json.unapplied], [true, '40']);
  const rec = (await call('POST', '/api/payments', pay)).json;
  assert.deepEqual([rec.label, rec.remainder], ['PMT-0001', '40']);
  // checks the screen relies on, and the engine's answers
  assert.equal((await call('POST', `/api/invoices/${posted.id}/void-check`, {})).json.ok, false);
  assert.equal((await call('POST', `/api/payments/${rec.id}/void-check`, {})).json.ok, true);
  const aging = (await call('GET', '/api/reports/ar-aging')).json;
  assert.equal(aging.reconciliation.receivablesAgrees, true);
  assert.equal(aging.totals.unappliedPayments, '40');
  assert.equal((await call('GET', '/api/books/check')).json.ok, true);
  // voiding, in the right order
  assert.equal((await call('POST', `/api/payments/${rec.id}/void`, { reason: 'wrong customer' })).json.status, 'voided');
  assert.equal((await call('POST', `/api/invoices/${posted.id}/void`, { reason: 'wrong customer' })).json.status, 'voided');
  assert.equal((await call('GET', `/api/customers/${cust.id}`)).json.owes, '0');
  // errors are clear
  const bad = await call('POST', '/api/invoices', { ...body, lines: [{ ...body.lines[0], quantity: '0' }] });
  assert.equal(bad.status, 422);
  assert.ok(bad.json.error.issues.some((i: any) => i.path === 'lines.0.quantity'));
  assert.equal((await call('GET', '/api/invoices/does-not-exist')).status, 404);
  assert.equal((await call('POST', `/api/invoices/${posted.id}/void`, { reason: 'x' })).status, 422);
  assert.equal((await call('POST', `/api/invoices/${posted.id}/void`, { reason: 'again please' })).status, 409);
  assert.equal((await call('POST', '/api/invoices/not%20an%20id/post')).status, 404);
});

test('HTTP: viewers can read sales but not change anything', async (t) => {
  const { call } = await start(t);
  const accounts = (await call('GET', '/api/accounts')).json as any[];
  const cust = (await call('POST', '/api/customers', { name: 'Read Only Co' })).json;
  await call('POST', '/api/users/user-owner/password', { newPassword: 'a long first passphrase' });
  await call('PUT', '/api/session/auto-sign-in', { userId: null });
  const ownerTok = (await call('POST', '/api/session/login', { username: 'owner', password: 'a long first passphrase' })).json.token;
  await call('POST', '/api/users', { username: 'vic', name: 'Vic', role: 'viewer', password: PW }, ownerTok);
  const vic = (await call('POST', '/api/session/login', { username: 'vic', password: PW })).json.token;
  assert.equal((await call('GET', '/api/customers', undefined, vic)).status, 200);
  assert.equal((await call('GET', '/api/invoices', undefined, vic)).status, 200);
  assert.equal((await call('GET', '/api/reports/ar-aging', undefined, vic)).status, 200);
  for (const [m, p, b] of [['POST', '/api/customers', { name: 'X' }], ['POST', '/api/invoices', {}], ['POST', '/api/payments', {}], ['POST', '/api/refunds', {}],
    ['POST', '/api/tax-rates', { name: 'x', ratePercent: '1', accountId: accounts[0].id }], ['PUT', `/api/customers/${cust.id}`, { name: 'Y' }], ['DELETE', `/api/customers/${cust.id}`, undefined]] as const)
    assert.equal((await call(m, p, b, vic)).status, 403, `${m} ${p}`);
  assert.equal((await call('GET', '/api/invoices')).status, 401); // and nobody anonymous
});

test('the invoice PDF carries the invoice, the customer and the totals, and marks voids and drafts', async () => {
  const data = {
    company: { name: 'Acme Plumbing', currency: 'USD' }, customer: { name: 'Jane Customer', address: '1 Main St\nTown', email: 'jane@example.test', taxId: '' },
    invoice: { label: 'INV-0042', status: 'posted', issueDate: '2026-05-01', dueDate: '2026-05-31', reference: 'PO-9', memo: 'Thank you', subtotal: '300', taxTotal: '60', total: '360', applied: '0', writtenOff: '0', balance: '360',
      lines: [{ description: 'Consulting', quantity: '3', unitPrice: '100', taxName: 'VAT 20', taxPercent: '20', net: '300', tax: '60' }] },
    format: { amountDecimals: 2, unitDecimals: 2, numberFormat: 'us' as const, dateFormat: 'MM/DD/YYYY' },
  };
  const pdf = await renderInvoicePdf(data, { compress: false });
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-');
  for (const text of ['INV-0042', 'Acme Plumbing', 'Jane Customer', 'Consulting', '360.00', '300.00', '60.00', '05/31/2026', 'PO-9'])
    assert.ok(hasText(pdf, text), `the PDF should contain ${text}`);
  assert.ok(!hasText(pdf, 'VOID'));
  assert.ok(hasText(await renderInvoicePdf({ ...data, invoice: { ...data.invoice, status: 'voided' } }, { compress: false }), 'VOID'));
  assert.ok(hasText(await renderInvoicePdf({ ...data, invoice: { ...data.invoice, status: 'draft', label: 'Draft' } }, { compress: false }), 'DRAFT'));
  // many lines flow onto more pages without breaking
  const many = { ...data, invoice: { ...data.invoice, lines: Array.from({ length: 80 }, (_, i) => ({ ...data.invoice.lines[0], description: `Line ${i + 1} ` + 'long description '.repeat(4) })) } };
  const big = await renderInvoicePdf(many, { compress: false });
  assert.ok(big.length > pdf.length);
  assert.ok((big.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length >= 2);
  // a euro-style number format and a different decimal setting are respected
  const eu = await renderInvoicePdf({ ...data, invoice: { ...data.invoice, total: '1234567.5' }, format: { ...data.format, numberFormat: 'eu', amountDecimals: 2 } }, { compress: false });
  assert.ok(hasText(eu, '1.234.567,50'));
});
