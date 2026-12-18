// Bank-only payment accounts and check printing, through the real screens and engine (KP-7): the "Paid from" list holds bank and cash accounts only,
// "Print check…" asks for the first check number, opens the PDF, asks again before a second print, and a voided payment shows its check as void.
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

async function start(t: any) {
  const e = await startEngine((ws) => { ws.create({ name: 'Check Co', owner: ADMIN }); ws.close(); });
  const opened: string[] = [];
  const realOpen = window.open; const realCreate = URL.createObjectURL;
  (window as any).open = (u: string) => { opened.push(u); return null; };
  (URL as any).createObjectURL = () => 'blob:check';
  t.after(async () => { window.open = realOpen; URL.createObjectURL = realCreate; cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findAllByTitle('Dashboard', {}, { timeout: 10000 });
  // the screens read the account list once; after the test changes accounts through the engine, a fresh start of the screens reads it again
  const restart = async () => { cleanup(); render(<><App /><Toaster /><StepUpHost /></>); await screen.findAllByTitle('Dashboard', {}, { timeout: 10000 }); };
  return { user, opened, restart };
}

test('the "Paid from" list offers bank and cash accounts only', async (t) => {
  const { user, restart } = await start(t);
  const accounts = await api<any[]>('GET', '/api/accounts');
  await api('POST', '/api/accounts', { code: '1010', name: 'Business Savings', type: 'asset', cashFlow: 'cash' });
  await api('POST', '/api/vendors', { name: 'Bolt Supplies' });
  await restart();
  assert.ok(accounts.find((a) => a.code === '1200'), 'Inventory exists but is not a bank account');
  await user.click((await screen.findAllByTitle('Purchases'))[0]);
  await user.click(within(await screen.findByRole('group', { name: 'Purchases' })).getByText('Vendors'));
  await user.click(await screen.findByText('Bolt Supplies', { selector: 'td' }));
  await user.click(await screen.findByText('Pay', { selector: 'button' }));
  const paidFrom = await waitFor(() => {
    const el = screen.getAllByRole('combobox').find((c) => /^1000 · /.test((c as HTMLInputElement).value));
    if (!el) throw new Error('the Paid from list is not there yet');
    return el;
  }, { timeout: 8000 });
  await user.click(paidFrom);
  const names = (await screen.findAllByRole('option')).map((o) => o.textContent);
  assert.deepEqual(names, ['1000 · Cash and Bank', '1010 · Business Savings']);
});

test('the same on the sales side: "Deposited into" offers bank and cash accounts only', async (t) => {
  const { user, restart } = await start(t);
  await api('POST', '/api/accounts', { code: '1010', name: 'Business Savings', type: 'asset', cashFlow: 'cash' });
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await restart();
  await user.click((await screen.findAllByTitle('Sales'))[0]);
  await user.click(within(await screen.findByRole('group', { name: 'Sales' })).getByText('Customers'));
  await user.click(await screen.findByText('Acme Ltd', { selector: 'td' }));
  await user.click(await screen.findByText('Record payment', { selector: 'button' }));
  const into = await waitFor(() => {
    const el = screen.getAllByRole('combobox').find((c) => /^1000 · /.test((c as HTMLInputElement).value));
    if (!el) throw new Error('the Deposited into list is not there yet');
    return el;
  }, { timeout: 8000 });
  await user.click(into);
  assert.deepEqual((await screen.findAllByRole('option')).map((o) => o.textContent), ['1000 · Cash and Bank', '1010 · Business Savings']);
});

test('with no bank account at all the form says so and cannot record', async (t) => {
  const { user, restart } = await start(t);
  const accounts = await api<any[]>('GET', '/api/accounts');
  await api('PUT', `/api/accounts/${accounts.find((a) => a.code === '1000').id}/cash-flow`, { cashFlow: 'operating' });
  await api('POST', '/api/vendors', { name: 'Bolt Supplies' });
  await restart();
  await user.click((await screen.findAllByTitle('Purchases'))[0]);
  await user.click(within(await screen.findByRole('group', { name: 'Purchases' })).getByText('Vendors'));
  await user.click(await screen.findByText('Bolt Supplies', { selector: 'td' }));
  await user.click(await screen.findByText('Pay', { selector: 'button' }));
  await shown(/There is no bank or cash account yet/);
  assert.equal((screen.getByText('Record payment', { selector: 'button' }) as HTMLButtonElement).disabled, true);
});

test('a check is printed from its payment: first number asked for, second print confirmed, voided payment shows the void check', async (t) => {
  const { user, opened } = await start(t);
  const accounts = await api<any[]>('GET', '/api/accounts');
  const vendor = await api<any>('POST', '/api/vendors', { name: 'Bolt Supplies' });
  const draft = await api<any>('POST', '/api/bills', { vendorId: vendor.id, billDate: '2026-05-01', vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '1234.56', accountId: accounts.find((a) => a.code === '6100').id }] });
  await api('POST', `/api/bills/${draft.id}/post`, {});
  const pay = await api<any>('POST', '/api/bill-payments', { vendorId: vendor.id, date: '2026-06-10', method: 'check', accountId: accounts.find((a) => a.code === '1000').id, amount: '1234.56', allocations: [{ billId: draft.id, amount: '1234.56' }] });
  const other = await api<any>('POST', '/api/bill-payments', { vendorId: vendor.id, date: '2026-06-10', method: 'transfer', accountId: accounts.find((a) => a.code === '1000').id, amount: '5', allocations: [] });

  await user.click((await screen.findAllByTitle('Purchases'))[0]);
  await user.click(within(await screen.findByRole('group', { name: 'Purchases' })).getByText('Bill payments'));
  await user.click(await screen.findByText(pay.label, { selector: 'td' }));
  await user.click(await screen.findByText('Print check…', { selector: 'button' }));
  await shown('One thousand two hundred thirty-four and 56/100');
  await shown(/Enter the number of the first check in your stock/);
  const go = () => screen.getByText('Print check', { selector: 'button.primary' }) as HTMLButtonElement;
  assert.equal(go().disabled, true, 'a first print needs a number');
  await user.type(screen.getByLabelText('Check number'), '1001');
  await waitFor(() => { if (go().disabled) throw new Error('still off'); });
  await user.click(go());
  await waitFor(() => { if (opened.length !== 1) throw new Error('the check did not open'); }, { timeout: 8000 });
  assert.equal(opened[0], 'blob:check');
  assert.equal((await api<any>('GET', `/api/bill-payments/${pay.id}/check`)).check.number, 1001);
  await shown(/check 1001/);

  // printing it a second time says what it means, and works only when asked for
  await user.click(await screen.findByText('Print check…', { selector: 'button' }));
  await shown(/Check number 1001 was already printed/);
  await user.click(screen.getByText('Print again', { selector: 'button.primary' }));
  await waitFor(() => { if (opened.length !== 2) throw new Error('the second print did not open'); }, { timeout: 8000 });
  assert.equal((await api<any>('GET', `/api/bill-payments/${pay.id}/check`)).check.timesPrinted, 2);

  // a payment made another way offers no check
  await user.click(await screen.findByLabelText('Close'));
  await user.click(await screen.findByText(other.label, { selector: 'td' }));
  await shown(/transfer/);
  assert.equal(screen.queryAllByText('Print check…', { selector: 'button' }).length, 0);
  await user.click(await screen.findByLabelText('Close'));

  // voiding the payment keeps the number, as void
  await api('POST', `/api/bill-payments/${pay.id}/void`, { date: '2026-06-12', reason: 'Wrong vendor' });
  await user.click(await screen.findByText(pay.label, { selector: 'td' }));
  await shown(/Check number 1001 was printed for it. It is now void/);
  assert.equal(screen.queryAllByText('Print check…', { selector: 'button' }).length, 0);
});
