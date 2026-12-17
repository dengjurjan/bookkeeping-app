// Emailing on screen: a posted invoice and a statement offer an Email dialog that starts from the customer's address and, with no mailbox ready, says so and cannot save.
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

test('the Email dialog starts from the customer, says plainly when no mailbox is ready, and saves nothing', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Email Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findAllByTitle('Dashboard', {}, { timeout: 10000 });
  const accounts = await api<any[]>('GET', '/api/accounts');
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd', email: 'pay@acme.com' });
  const draft = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '200', revenueAccountId: accounts.find((a) => a.code === '4000').id, taxRateId: null }] });
  await api('POST', `/api/invoices/${draft.id}/post`, {});

  await user.click((await screen.findAllByTitle('Sales'))[0]);
  await user.click(within(await screen.findByRole('group', { name: 'Sales' })).getByText('Invoices'));
  await user.click(await screen.findByText('INV-0001', { selector: 'td, span' }));
  await user.click(await screen.findByText('Email…', { selector: 'button' }));
  const to = await screen.findByLabelText('To') as HTMLInputElement;
  await waitFor(() => { if (to.value !== 'pay@acme.com') throw new Error('the address is not filled in yet'); }, { timeout: 8000 });
  assert.match((screen.getByLabelText('Subject') as HTMLInputElement).value, /INV-0001/);
  await shown(/No mailbox is ready/);
  assert.equal((screen.getByText('Save draft email', { selector: 'button' }) as HTMLButtonElement).disabled, true);
  await user.click(screen.getAllByText('Cancel', { selector: 'button' }).pop()!);
  await waitFor(() => { if (screen.queryByLabelText('To')) throw new Error('the dialog is still open'); });
});
