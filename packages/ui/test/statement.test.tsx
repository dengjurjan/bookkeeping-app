// A customer's statement on screen: open it from the customer, read what is open, move the date back.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { api } from '../src/api.ts';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });

test('the statement shows the open invoices and follows the date', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Statement Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findAllByTitle('Dashboard');
  const accounts = await api<any[]>('GET', '/api/accounts');
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const inv = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '500', revenueAccountId: accounts.find((a) => a.code === '4000').id, taxRateId: null }] });
  await api('POST', `/api/invoices/${inv.id}/post`);

  await user.click((await screen.findAllByTitle('Sales'))[0]);
  await user.click(within(await screen.findByRole('group', { name: 'Sales' })).getByText('Customers'));
  await user.click(await screen.findByText('Acme Ltd'));
  await user.click(await screen.findByText('Statement', { selector: 'button' }));
  const dialog = await screen.findByRole('dialog', { name: 'Statement for Acme Ltd' });
  await waitFor(() => { if (!within(dialog).queryByText('INV-0001')) throw new Error('the invoice is not listed'); }, { timeout: 8000 });
  assert.ok(within(dialog).getByText('Amount due'));
  assert.ok(within(dialog).getAllByText(/500/).length > 0);
  const input = within(dialog).getByLabelText('Statement as of date') as HTMLInputElement;
  await user.clear(input); await user.type(input, '04/30/2026'); await user.tab();
  await waitFor(() => { if (!within(dialog).queryByText('No open invoices on this day.')) throw new Error('the earlier day still lists the invoice'); }, { timeout: 8000 });
});
