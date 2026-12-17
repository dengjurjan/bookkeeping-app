// A company that writes dates DD/MM/YYYY sees no ISO date (2026-05-01) written out on any screen. Inputs hold their value in an attribute, not
// in text, so what is scanned is what a person reads. Real engine, real data on every list.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { api as rawApi } from '../src/api.ts';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });
const api = async <T,>(m: string, p: string, b?: unknown): Promise<T> => { try { return await rawApi<T>(m, p, b); } catch (e: any) { throw new Error(`${m} ${p}: ${e.message} ${JSON.stringify(e.issues ?? e.body ?? '')}`); } };
const ISO = /\b\d{4}-\d{2}-\d{2}\b/g;

const SCREENS: [string, string][] = [
  ['Dashboard', 'Dashboard'], ['Sales', 'Customers'], ['Sales', 'Invoices'], ['Sales', 'Payments'], ['Sales', 'Credit memos'],
  ['Purchases', 'Vendors'], ['Purchases', 'Bills'], ['Purchases', 'Bill payments'], ['Purchases', 'Vendor credits'],
  ['Accounting', 'Journal'], ['Accounting', 'Bank'], ['Accounting', 'Accounts'], ['Accounting', 'Periods'],
  ['Reports', 'Receivables aging'], ['Reports', 'Payables aging'], ['Reports', 'Trial balance'], ['Reports', 'Income statement'], ['Reports', 'Balance sheet'],
  ['Reports', 'General ledger'], ['Reports', 'Sales tax'],
  ['Administration', 'Audit trail'], ['Administration', 'Health'], ['Administration', 'Import & export'], ['Administration', 'Overview'],
];

test('no screen writes an ISO date when the company reads dates DD/MM/YYYY', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Dates Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findByText('Dashboard', { selector: 'span' });

  // data on every list, dated in May 2026
  const accounts = await api<any[]>('GET', '/api/accounts');
  const id = (c: string) => accounts.find((a) => a.code === c).id;
  const settings = await api<any>('GET', '/api/settings');
  await api('PUT', '/api/settings', { ...settings, dateFormat: 'DD/MM/YYYY' });
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const inv = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '500', revenueAccountId: id('4000'), taxRateId: null }] });
  await api('POST', `/api/invoices/${inv.id}/post`);
  await api('POST', '/api/payments', { customerId: cust.id, date: '2026-05-20', method: 'check', accountId: id('1000'), amount: '200', allocations: [{ invoiceId: inv.id, amount: '200' }] });
  const vend = await api<any>('POST', '/api/vendors', { name: 'Bolt Supplies' });
  const bill = await api<any>('POST', '/api/bills', { vendorId: vend.id, billDate: '2026-05-10', vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '200', accountId: id('6100') }] });
  await api('POST', `/api/bills/${bill.id}/post`);
  const cm = await api<any>('POST', '/api/credit-memos', { customerId: cust.id, date: '2026-05-25', lines: [{ description: 'Credit', quantity: '1', unitPrice: '30', revenueAccountId: id('4000'), taxRateId: null }] });
  await api('POST', `/api/credit-memos/${cm.id}/post`);
  const vc = await api<any>('POST', '/api/vendor-credits', { vendorId: vend.id, date: '2026-05-26', vendorRef: 'C-1', lines: [{ description: 'Credit', quantity: '1', unitPrice: '20', accountId: id('6100') }] });
  await api('POST', `/api/vendor-credits/${vc.id}/post`);
  const draft = await api<any>('POST', '/api/entries', { date: '2026-05-12', memo: 'Opening', lines: [{ accountId: id('1000'), debit: '50', credit: '0' }, { accountId: id('3000'), debit: '0', credit: '50' }] });
  await api('POST', `/api/entries/${draft.id}/post`);
  cleanup(); // a fresh start of the screens: they read the company's settings when they open
  render(<><App /><Toaster /><StepUpHost /></>);
  await screen.findAllByTitle('Dashboard');

  const leaks: string[] = [];
  for (const [group, item] of SCREENS) {
    if (group === 'Administration') {
      await user.click((await screen.findAllByTitle('Administration'))[0]);
      if (item !== 'Overview') await user.click((await within(document.querySelector('main')!).findAllByText(item))[0]);
    } else if (group !== 'Dashboard') {
      for (let k = 0; k < 2 && !screen.queryByRole('group', { name: group }); k++) { await user.click((await screen.findAllByTitle(group))[0]); await new Promise((r) => setTimeout(r, 50)); }
      await user.click(within(await screen.findByRole('group', { name: group })).getByText(item));
    } else await user.click((await screen.findAllByTitle('Dashboard'))[0]);
    await new Promise((r) => setTimeout(r, 400));
    const found = (document.body.textContent ?? '').match(ISO);
    if (item === 'Invoices') { assert.ok(/01\/05\/2026/.test(document.body.textContent ?? ''), 'the invoice date is written the company\'s way'); await user.click(screen.getAllByText('INV-0001')[0]); await new Promise((r) => setTimeout(r, 400)); const inside = (document.body.textContent ?? '').match(ISO); if (inside) leaks.push(`Invoice detail: ${[...new Set(inside)].join(', ')}`); }
    if (found) leaks.push(`${group} / ${item}: ${[...new Set(found)].join(', ')}`);
  }
  assert.deepEqual(leaks, []);
});
