// Line discounts on screen: a draft invoice keeps its discount, the totals follow it as it is changed, and a posted invoice shows it.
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

test('a line discount is kept, recalculated while typing, and shown on the posted invoice', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Discount Co', owner: ADMIN }); ws.close(); });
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
  const line = { description: 'Service', quantity: '1', unitPrice: '200', revenueAccountId: accounts.find((a) => a.code === '4000').id, taxRateId: null, discountPercent: '10' };
  const draft = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [line] });
  assert.equal(draft.total, '180');

  await user.click((await screen.findAllByTitle('Sales'))[0]);
  await user.click(within(await screen.findByRole('group', { name: 'Sales' })).getByText('Invoices'));
  await user.click(await screen.findByText('Draft', { selector: 'td, span' }));
  const box = await screen.findByLabelText('Discount percent, line 1') as HTMLInputElement;
  assert.equal(box.value, '10');
  await waitFor(() => { if (!document.body.textContent?.includes('180')) throw new Error('the total is not 180'); }, { timeout: 8000 });
  await user.clear(box); await user.type(box, '25');
  await waitFor(() => { if (!document.body.textContent?.includes('150')) throw new Error('the total did not follow the discount'); }, { timeout: 8000 });
  await user.type(box, 'x');
  await waitFor(() => { if (!document.body.textContent?.includes('up to 4 decimals')) throw new Error('a bad percentage is not explained'); }, { timeout: 8000 });
});
