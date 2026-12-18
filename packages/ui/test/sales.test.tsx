// Sales through the real screens and engine, as a bookkeeper: an invoice is made and posted from the New dialog, a payment is recorded against it (the form says
// why it cannot be saved while the figures disagree), the rest is written off and the write-off voided, the payment is voided with a reason, a credit memo is
// applied, and an invoice that has a credit memo applied is refused its void with the engine's reason. Each step is checked on screen and in the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, btn, enabled, type Flow } from './flow.tsx';

const inv = async (id: string) => api<any>('GET', `/api/invoices/${id}`);
const newMenu = async (w: Flow, label: string) => { await w.user.click((await screen.findAllByTitle('New'))[0]!); await w.user.click(await screen.findByRole('menuitem', { name: label })); };

test('an invoice is posted from the New dialog, part-paid, written off, and the write-off and the payment are voided; each step shows and changes the books', async (t) => {
  const w = await start(t, { name: 'Sales Co' });
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  await w.addUser('kim', 'bookkeeper');
  await w.asUser('kim');

  // --- create and post
  await newMenu(w, 'Invoice');
  await screen.findByText('New invoice');
  assert.ok((btn('Post invoice')).disabled, 'nothing to post yet');
  assert.ok(btn('Post invoice').title.length > 0, 'and the button says why');
  await w.pick('Customer', 'Acme Ltd');
  assert.ok(btn('Post invoice').disabled, 'a customer alone is not an invoice');
  await w.user.type(screen.getAllByPlaceholderText('Description')[0]!, 'Retainer');
  await w.user.type(screen.getAllByPlaceholderText('0.00')[0]!, '500');
  await enabled(btn('Post invoice'));
  await w.user.click(btn('Post invoice'));
  await shown('Balance due');
  const [posted] = (await api<any[]>('GET', '/api/invoices?status=all'));
  assert.equal(posted.label, 'INV-0001');
  assert.equal(posted.total, '500');
  assert.equal(posted.balance, '500');
  assert.equal((await api<any>('GET', `/api/customers/${cust.id}`)).owes, '500', 'the customer owes it');
  assert.ok(screen.getAllByText('500.00').length > 0, 'the amount is on screen');

  // --- a payment smaller than what was ticked is not allowed to be saved, and the form says what the engine said
  await w.user.click(btn('Record payment'));
  await shown('New payment received');
  const dlg = w.dialog();
  const amountBox = await waitFor(() => { const el = within(dlg).getAllByPlaceholderText('0.00')[0] as HTMLInputElement; if (el.value !== '500') throw new Error('not prefilled'); return el; });
  await w.user.clear(amountBox); await w.user.type(amountBox, '200');
  const save = within(dlg).getByText('Record payment', { selector: 'button' }) as HTMLButtonElement;
  await waitFor(() => { if (!save.disabled) throw new Error('still offered'); if (!save.title) throw new Error('no reason shown yet'); });
  assert.ok(within(dlg).getAllByText(save.title).length > 0, 'the reason is on screen as text, not only in a tooltip');
  assert.equal((await api<any[]>('GET', '/api/payments')).length, 0, 'nothing was saved');
  const allocBox = within(dlg).getAllByPlaceholderText('0.00')[1] as HTMLInputElement;
  await w.user.clear(allocBox); await w.user.type(allocBox, '200');
  await enabled(save, 'Record payment');
  await w.user.click(save);
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/payments')).length !== 1) throw new Error('not recorded'); });
  const pay = (await api<any[]>('GET', '/api/payments'))[0];
  assert.equal(pay.amount, '200');
  assert.equal((await inv(posted.id)).balance, '300');
  assert.equal((await api<any>('GET', `/api/customers/${cust.id}`)).owes, '300');
  await shown(/Posted - Acme Ltd/);

  // --- write off the rest: the reason is needed, then the invoice is settled and the write-off is listed
  await w.go('Sales', 'Invoices');
  await w.user.click(await screen.findByText('INV-0001', { selector: 'td' }));
  await screen.findByText('Write off…', { selector: 'button' });
  await w.user.click(btn('Write off…'));
  await shown('Write off the balance');
  assert.ok((btn('Write off')).disabled, 'no reason, no write-off');
  await w.user.type(screen.getByPlaceholderText('Reason'), 'Customer closed down');
  await enabled(btn('Write off'));
  await w.user.click(btn('Write off'));
  await waitFor(async () => { if ((await inv(posted.id)).balance !== '0') throw new Error('balance not cleared'); });
  const after = await inv(posted.id);
  assert.equal(after.writtenOff, '300');
  assert.equal(after.writeOffs.length, 1);
  await screen.findAllByText('Written off');
  assert.equal(document.querySelectorAll('button').length > 0 && ![...document.querySelectorAll('button')].some((b) => b.textContent === 'Write off…' && !(b as HTMLButtonElement).disabled), true, 'nothing left to write off, so the button is gone');
  // void the write-off (asks for a reason)
  w.answer.value = 'Customer paid after all';
  const wo = within(await screen.findByText('Written off', { selector: 'b' }).then((b) => b.closest('.card') as HTMLElement));
  await w.user.click(wo.getByRole('button', { name: 'Void' }));
  await waitFor(async () => { if ((await inv(posted.id)).balance !== '300') throw new Error('write-off not voided'); });
  assert.ok(w.prompts.some((p) => /write-off/.test(p)));
  assert.equal((await inv(posted.id)).writtenOff, '0');

  // --- void the payment: reason needed
  await w.go('Sales', 'Payments');
  await w.user.click(await screen.findByText('PMT-0001', { selector: 'td' }));
  await screen.findByText('Applied to');
  await w.user.click(screen.getByRole('button', { name: 'Void' }));
  const vd = await waitFor(() => { const d = w.dialog(); if (!d || !/Void payment/.test(d.textContent ?? '')) throw new Error('no void dialog'); return d; });
  const voidBtn = within(vd).getByText('Void payment', { selector: 'button' }) as HTMLButtonElement;
  assert.ok(voidBtn.disabled, 'no reason yet');
  await w.user.type(within(vd).getByPlaceholderText('At least 3 characters'), 'Bounced');
  await enabled(voidBtn, 'Void payment');
  await w.user.click(voidBtn);
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/payments'))[0].status !== 'voided') throw new Error('not voided'); });
  await waitFor(() => { if (w.dialog()) throw new Error(`the void dialog stays open: ${w.dialog().textContent}`); });
  assert.equal((await inv(posted.id)).balance, '500', 'the invoice still owes the whole amount');
  await shown(/This payment was voided: Bounced/);
});

test('a credit memo is applied to an invoice from its own screen; the invoice then cannot be voided and the screen shows the engine\'s reason', async (t) => {
  const w = await start(t, { name: 'Credit Co' });
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const line = { description: 'Service', quantity: '1', unitPrice: '500', revenueAccountId: w.acct('4000'), taxRateId: null };
  const i = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [line] });
  await api('POST', `/api/invoices/${i.id}/post`);
  const cm = await api<any>('POST', '/api/credit-memos', { customerId: cust.id, date: '2026-05-05', lines: [{ ...line, unitPrice: '120' }] });
  await api('POST', `/api/credit-memos/${cm.id}/post`);
  await w.addUser('kim', 'bookkeeper');
  await w.asUser('kim');

  await w.go('Sales', 'Credit memos');
  await w.user.click(await screen.findByText('CM-0001', { selector: 'td' }));
  await screen.findByText('Apply', { selector: 'button' });
  await enabled(btn('Apply'));
  await w.user.click(btn('Apply'));
  await shown('120 available to apply.');
  const apply = within(w.dialog()).getByText('Apply', { selector: 'button' }) as HTMLButtonElement;
  assert.ok(apply.disabled, 'no invoice chosen');
  await w.user.click(within(w.dialog()).getAllByRole('combobox')[0]!);
  await w.user.click(await screen.findByRole('option', { name: /INV-0001/ }));
  await waitFor(() => { if ((within(w.dialog()).getAllByPlaceholderText('0.00')[0] as HTMLInputElement).value !== '120') throw new Error('the engine\'s suggested amount is not filled in'); });
  await enabled(apply, 'Apply');
  await w.user.click(apply);
  await waitFor(async () => { if ((await inv(i.id)).balance !== '380') throw new Error('not applied'); });
  assert.equal((await api<any>('GET', `/api/credit-memos/${cm.id}`)).remainder, '0');
  await waitFor(() => { if (screen.queryByText('120 available to apply.')) throw new Error('the dialog is still open'); });

  // the invoice has a credit memo on it, so the engine says no to a void; the dialog shows why and keeps Void switched off
  await w.go('Sales', 'Invoices');
  await w.user.click(await screen.findByText('INV-0001', { selector: 'td' }));
  await screen.findByRole('button', { name: 'Void' });
  const check = await api<any>('POST', `/api/invoices/${i.id}/void-check`, { date: '2026-06-01' });
  assert.equal(check.ok, false, 'the engine refuses this void');
  await w.user.click(screen.getByRole('button', { name: 'Void' }));
  const vd = await waitFor(() => { const d = w.dialog(); if (!d || !/Void invoice/.test(d.textContent ?? '')) throw new Error('no void dialog'); return d; });
  await w.user.type(within(vd).getByPlaceholderText('At least 3 characters'), 'Entered twice');
  const why = check.message.split(/\d{4}-\d{2}-\d{2}/)[0].trim();
  assert.ok(why.length > 10, `the engine gave a reason: ${check.message}`);
  await waitFor(() => { if (!(vd.textContent ?? '').includes(why)) throw new Error(`the engine's reason is not shown: ${why}`); });
  assert.ok((within(vd).getByText('Void invoice', { selector: 'button' }) as HTMLButtonElement).disabled, 'Void is off while the engine refuses');
  assert.equal((await inv(i.id)).status, 'posted');
});

test('a payment kept as credit is applied later from its own screen and unapplied again, with the screen following each step', async (t) => {
  const w = await start(t, { name: 'Deposit Co' });
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const i = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '500', revenueAccountId: w.acct('4000'), taxRateId: null }] });
  await api('POST', `/api/invoices/${i.id}/post`);
  const p = await api<any>('POST', '/api/payments', { customerId: cust.id, date: '2026-05-10', method: 'check', accountId: w.acct('1000'), amount: '300', allocations: [] });
  assert.equal(p.remainder, '300');
  await w.addUser('kim', 'bookkeeper');
  await w.asUser('kim');
  w.liveOff(); // the screens must read again by themselves
  await w.go('Sales', 'Payments');
  await w.user.click(await screen.findByText('PMT-0001', { selector: 'td' }));
  await screen.findByText('Unapplied credit');
  await enabled(btn('Apply'));
  await w.user.click(btn('Apply'));
  await shown('300 available to apply.');
  await w.user.click(within(w.dialog()).getAllByRole('combobox')[0]!);
  await w.user.click(await screen.findByRole('option', { name: /INV-0001/ }));
  const go = within(w.dialog()).getByText('Apply', { selector: 'button' }) as HTMLButtonElement;
  await enabled(go, 'Apply');
  await w.user.click(go);
  await waitFor(async () => { if ((await inv(i.id)).balance !== '200') throw new Error('not applied'); });
  assert.equal((await api<any>('GET', `/api/payments/${p.id}`)).remainder, '0');
  // the payment's own screen follows: the Applied table appears with the Unapply button
  await screen.findByRole('button', { name: 'Unapply' });
  assert.ok(!/call stack/i.test(document.body.textContent ?? ''), 'no error on the screen after Apply');
  w.answer.value = 'Applied to the wrong invoice';
  await w.user.click(screen.getByRole('button', { name: 'Unapply' }));
  await waitFor(async () => { if ((await inv(i.id)).balance !== '500') throw new Error('not unapplied'); });
  assert.equal((await api<any>('GET', `/api/payments/${p.id}`)).remainder, '300');
  await waitFor(() => { if (!screen.queryByText('no longer counts')) throw new Error('the screen still shows the application as live'); });
  assert.ok(!/call stack|Unexpected/i.test(document.body.textContent ?? ''), 'no error banner');
  assert.deepEqual(w.seenErrors, [], 'no error showed, not even for a moment');
});
