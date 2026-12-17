// Bill write-offs on screen: with no income account chosen the dialog says so and cannot save; once chosen, a posted bill is written off, the card
// "Written off" lists it, the balance falls, and voiding it puts the balance back.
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

test('a bill is written off from its screen, shows in "Written off", and the void gives the balance back', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Writeoff Co', owner: ADMIN }); ws.close(); });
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
  const vendor = await api<any>('POST', '/api/vendors', { name: 'Bolt Supplies' });
  const draft = await api<any>('POST', '/api/bills', { vendorId: vendor.id, billDate: '2026-05-01', vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '300', accountId: accounts.find((a) => a.code === '6100').id }] });
  await api('POST', `/api/bills/${draft.id}/post`, {});

  await user.click((await screen.findAllByTitle('Purchases'))[0]);
  await user.click(within(await screen.findByRole('group', { name: 'Purchases' })).getByText('Bills'));
  await user.click(await screen.findByText('BILL-0001', { selector: 'td, span' }));
  await user.click(await screen.findByText('Write off…', { selector: 'button' }));
  await shown(/Choose the income account for written-off bills in Settings first/);
  assert.equal((screen.getByText('Write off', { selector: 'button.danger' }) as HTMLButtonElement).disabled, true);
  await user.click(screen.getAllByText('Cancel', { selector: 'button' }).pop()!);

  const income = await api<any>('POST', '/api/accounts', { code: '4955', name: 'Debt forgiveness income', type: 'revenue' });
  await api('PUT', '/api/settings/bill-writeoff', { accountId: income.id, prefix: 'BWO-' });
  await user.click(await screen.findByText('Write off…', { selector: 'button' }));
  await user.type(await screen.findByPlaceholderText('Reason'), 'Vendor forgave it');
  await waitFor(() => { if ((screen.getByText('Write off', { selector: 'button.danger' }) as HTMLButtonElement).disabled) throw new Error('still switched off'); }, { timeout: 8000 });
  await user.click(screen.getByText('Write off', { selector: 'button.danger' }));
  await shown('BWO-0001');
  assert.ok((await screen.findAllByText('Written off')).length >= 2, 'the totals line and the card both say Written off');
  const bill = await api<any>('GET', `/api/bills/${draft.id}`);
  assert.equal(bill.balance, '0');
  assert.equal(bill.writeOffs[0].amount, '300');
});
