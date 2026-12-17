// Tax-inclusive prices on screen: the switch is kept on a draft, the totals follow it, and a posted invoice says so.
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
const bodyHas = (text: string) => waitFor(() => { if (!document.body.textContent?.includes(text)) throw new Error(`"${text}" is not on screen`); }, { timeout: 8000 });

test('prices-include-tax is kept on a draft, the totals follow the switch, and a posted invoice says so', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Inclusive Co', owner: ADMIN }); ws.close(); });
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
  const vat = await api<any>('POST', '/api/tax-rates', { name: 'VAT 20', ratePercent: '20', accountId: accounts.find((a) => a.code === '2100').id });
  const line = { description: 'Service', quantity: '1', unitPrice: '120', revenueAccountId: accounts.find((a) => a.code === '4000').id, taxRateId: vat.id };
  const draft = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', pricesIncludeTax: true, lines: [line] });
  assert.deepEqual([draft.pricesIncludeTax, draft.subtotal, draft.taxTotal, draft.total], [true, '100', '20', '120']);

  await user.click((await screen.findAllByTitle('Sales'))[0]);
  await user.click(within(await screen.findByRole('group', { name: 'Sales' })).getByText('Invoices'));
  await user.click(await screen.findByText('Draft', { selector: 'td, span' }));
  const box = await screen.findByLabelText('Prices include tax') as HTMLInputElement;
  assert.equal(box.checked, true, 'the draft keeps its setting');
  await bodyHas('120');
  await user.click(box);
  assert.equal(box.checked, false);
  await bodyHas('144');
  await user.click(box);
  await bodyHas('120');
  // posted: the setting is read back
  const posted = await api<any>('POST', `/api/invoices/${draft.id}/post`, {});
  assert.equal(posted.pricesIncludeTax, true);
  const again = await api<any>('GET', `/api/invoices/${draft.id}`);
  assert.equal(again.pricesIncludeTax, true);
});
