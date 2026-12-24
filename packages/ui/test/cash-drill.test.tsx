// KP-8 leftovers (MI-100): on the cash basis a figure opens to the entries behind it (each payment's share), and they come to the figure;
// a report that has no cash basis says "Accrual basis only" on its screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { api } from '../src/api.ts';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });

test('the cash-basis income statement and balance sheet open to the entries behind a figure, and the reports without a cash basis say so', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Cash Drill Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findByText('Dashboard', { selector: 'span' });

  const accounts = await api<any[]>('GET', '/api/accounts');
  const id = (c: string) => accounts.find((a) => a.code === c).id;
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const inv = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '500', revenueAccountId: id('4000'), taxRateId: null }] });
  await api('POST', `/api/invoices/${inv.id}/post`);
  await api('POST', '/api/payments', { customerId: cust.id, date: '2026-05-20', method: 'check', accountId: id('1000'), amount: '200', allocations: [{ invoiceId: inv.id, amount: '200' }] });
  cleanup();
  render(<><App /><Toaster /><StepUpHost /></>);
  await screen.findAllByTitle('Dashboard');

  const open = async (title: string) => {
    if (!screen.queryByText('All reports')) await user.click(await screen.findByTitle('Reports'));
    await user.click(await screen.findByText('All reports'));
    await user.click(await screen.findByText(title, { selector: 'b' }));
  };
  // income statement, cash basis: Sales Revenue shows 200 (the paid share), and its entries are the payment, not the invoice
  await open('Income statement');
  await user.click(await screen.findByRole('button', { name: /Revenue$/ })); // the section starts closed
  await user.click(await screen.findByRole('tab', { name: 'Cash basis' }));
  await user.click(await screen.findByRole('button', { name: /Sales Revenue/ }));
  await shown(/payment PMT-0001 received/);
  const matches = await screen.findByText('matches');
  assert.match(matches.parentElement!.textContent ?? '', /come to .*200/);
  assert.equal(screen.queryAllByText('differs').length, 0, 'no figure differs from its entries');
  assert.ok(screen.queryAllByText('cash basis', { selector: '.chip' }).length > 0);

  // balance sheet, cash basis: the bank account opens to its entries, which come to its figure
  await open('Balance sheet');
  await user.click(await screen.findByRole('tab', { name: 'Cash basis' }));
  await user.click(await screen.findByRole('button', { name: /Assets$/ })); // the section starts closed
  await user.click(await screen.findByRole('button', { name: /Cash and Bank/ }));
  await waitFor(() => { if (!screen.queryByText('matches')) throw new Error('the entries have not come'); }, { timeout: 8000 });

  // the reports that have no cash basis say so
  for (const [card, heading] of [['Trial balance', 'Trial balance'], ['General ledger', 'General ledger'], ['Cash flow', 'Cash flow statement'], ['Sales tax', 'Sales tax summary'], ['Receivables aging', 'Receivables aging'], ['Payables aging', 'Payables aging']]) {
    await open(card);
    await waitFor(() => {
      const head = screen.queryAllByText(heading, { selector: 'b' }).find((b) => b.parentElement?.className.includes('row'));
      if (!head) throw new Error(`${heading} is not on screen`);
      if (!/Accrual basis only/.test(head.parentElement!.textContent ?? '')) throw new Error(`${heading} does not say accrual basis only`);
    }, { timeout: 8000 });
  }
});
