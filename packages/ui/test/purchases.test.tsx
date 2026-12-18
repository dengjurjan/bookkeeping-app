// Purchases through the real screens and engine, as a bookkeeper: a bill is made and posted from the New dialog, a vendor payment is recorded against it (the form
// says why it cannot be saved while its figures disagree), a paid bill cannot be voided and the dialog shows the engine's reason, and a vendor credit and a
// prepayment are applied and unapplied from their own screens, which must follow each step by themselves. Each step is checked on screen and in the engine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, btn, enabled, type Flow } from './flow.tsx';

const bill = async (id: string) => api<any>('GET', `/api/bills/${id}`);
const newMenu = async (w: Flow, label: string) => { await w.user.click((await screen.findAllByTitle('New'))[0]!); await w.user.click(await screen.findByRole('menuitem', { name: label })); };
const line = (w: Flow, price: string) => ({ description: 'Goods', quantity: '1', unitPrice: price, accountId: w.acct('6100') });

test('a bill is posted from the New dialog, part-paid with the form explaining a mismatch, and once paid it cannot be voided: the dialog shows the engine\'s reason', async (t) => {
  const w = await start(t, { name: 'Purchases Co' });
  await api('POST', '/api/vendors', { name: 'Bolt Supplies' });
  await w.addUser('kim', 'bookkeeper');
  await w.asUser('kim');

  await newMenu(w, 'Bill');
  await screen.findByText('New bill');
  assert.ok(btn('Post bill').disabled, 'nothing to post yet');
  assert.ok(btn('Post bill').title.length > 0, 'and the button says why');
  await w.pick('Vendor', 'Bolt Supplies');
  await w.user.type(screen.getAllByPlaceholderText('Description')[0]!, 'Bolts');
  await w.user.type(screen.getAllByPlaceholderText('0.00')[0]!, '300');
  const accountBox = screen.getAllByRole('combobox').find((c) => /Choose/.test((c as HTMLInputElement).placeholder ?? '') && !/Vendor/.test(c.getAttribute('aria-label') ?? ''))!;
  await w.user.click(accountBox);
  await w.user.click(await screen.findByRole('option', { name: /^6100 · / }));
  await enabled(btn('Post bill'));
  await w.user.click(btn('Post bill'));
  await shown('Balance due');
  const [posted] = await api<any[]>('GET', '/api/bills?status=all');
  assert.equal(posted.status, 'posted');
  assert.equal(posted.total, '300');
  assert.equal(posted.balance, '300');
  assert.equal(posted.label, 'BILL-0001');

  // paying: 100 received against 300 ticked is not allowed, and the form says what the engine said
  await w.user.click(btn('Pay'));
  await shown('New vendor payment');
  const dlg = w.dialog();
  const amountBox = await waitFor(() => { const el = within(dlg).getAllByPlaceholderText('0.00')[0] as HTMLInputElement; if (el.value !== '300') throw new Error('not prefilled'); return el; });
  await w.user.clear(amountBox); await w.user.type(amountBox, '100');
  const save = within(dlg).getByText('Record payment', { selector: 'button' }) as HTMLButtonElement;
  await waitFor(() => { if (!save.disabled) throw new Error('still offered'); if (!save.title) throw new Error('no reason yet'); });
  assert.ok(within(dlg).getAllByText(save.title).length > 0, 'the reason is on screen as text');
  assert.equal((await api<any[]>('GET', '/api/bill-payments')).length, 0, 'nothing was saved');
  const allocBox = within(dlg).getAllByPlaceholderText('0.00')[1] as HTMLInputElement;
  await w.user.clear(allocBox); await w.user.type(allocBox, '100');
  await enabled(save, 'Record payment');
  await w.user.click(save);
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/bill-payments')).length !== 1) throw new Error('not recorded'); });
  assert.equal((await bill(posted.id)).balance, '200');
  assert.equal((await api<any[]>('GET', '/api/bill-payments'))[0].amount, '100');

  // a bill with a payment on it cannot be voided: the engine says so up front, the dialog shows it, and Void stays off
  await w.go('Purchases', 'Bills');
  await w.user.click(await screen.findByText('BILL-0001', { selector: 'td, span' }));
  await screen.findByRole('button', { name: 'Void' });
  const check = await api<any>('POST', `/api/bills/${posted.id}/void-check`, { date: (await bill(posted.id)).billDate });
  assert.equal(check.ok, false);
  await w.user.click(screen.getByRole('button', { name: 'Void' }));
  const vd = await waitFor(() => { const d = w.dialog(); if (!d || !/Void bill/.test(d.textContent ?? '')) throw new Error('no void dialog'); return d; });
  await w.user.type(within(vd).getByPlaceholderText('At least 3 characters'), 'Entered twice');
  const why = check.message.split(/\d{4}-\d{2}-\d{2}/)[0].trim();
  assert.ok(why.length > 10, check.message);
  await waitFor(() => { if (!(vd.textContent ?? '').includes(why)) throw new Error(`the engine's reason is not shown: ${why}`); });
  assert.ok((within(vd).getByText('Void bill', { selector: 'button' }) as HTMLButtonElement).disabled, 'Void is off while the engine refuses');
  assert.equal((await bill(posted.id)).status, 'posted');
  assert.deepEqual(w.seenErrors, [], 'no error showed on any step');
});

test('a bill with nothing paid is voided with a reason; a vendor credit and a prepayment are applied and unapplied, and the screens follow without the change feed', async (t) => {
  const w = await start(t, { name: 'Credits Co' });
  const vend = await api<any>('POST', '/api/vendors', { name: 'Bolt Supplies' });
  const b1 = await api<any>('POST', '/api/bills', { vendorId: vend.id, billDate: '2026-05-01', vendorRef: 'V-1', lines: [line(w, '500')] });
  await api('POST', `/api/bills/${b1.id}/post`);
  const b2 = await api<any>('POST', '/api/bills', { vendorId: vend.id, billDate: '2026-05-02', vendorRef: 'V-2', lines: [line(w, '40')] });
  await api('POST', `/api/bills/${b2.id}/post`);
  const vc = await api<any>('POST', '/api/vendor-credits', { vendorId: vend.id, date: '2026-05-05', vendorRef: 'C-1', lines: [line(w, '120')] });
  await api('POST', `/api/vendor-credits/${vc.id}/post`);
  const pre = await api<any>('POST', '/api/bill-payments', { vendorId: vend.id, date: '2026-05-06', method: 'check', accountId: w.acct('1000'), amount: '70', allocations: [] });
  assert.equal(pre.remainder, '70');
  await w.addUser('kim', 'bookkeeper');
  await w.asUser('kim');
  w.liveOff(); // the screens must read again by themselves

  // void bill 2: the reason is needed
  await w.go('Purchases', 'Bills');
  await w.user.click(await screen.findByText('BILL-0002', { selector: 'td, span' }));
  await screen.findByRole('button', { name: 'Void' });
  await w.user.click(screen.getByRole('button', { name: 'Void' }));
  const vd = await waitFor(() => { const d = w.dialog(); if (!d || !/Void bill/.test(d.textContent ?? '')) throw new Error('no void dialog'); return d; });
  const voidBtn = within(vd).getByText('Void bill', { selector: 'button' }) as HTMLButtonElement;
  assert.ok(voidBtn.disabled, 'no reason yet');
  await w.user.type(within(vd).getByPlaceholderText('At least 3 characters'), 'Wrong vendor');
  await enabled(voidBtn, 'Void bill');
  await w.user.click(voidBtn);
  await waitFor(async () => { if ((await bill(b2.id)).status !== 'voided') throw new Error('not voided'); });
  await shown(/This bill was voided: Wrong vendor/);

  // the vendor credit is applied to bill 1 from its own screen
  await w.go('Purchases', 'Vendor credits');
  await w.user.click(await screen.findByText('Bolt Supplies', { selector: 'td' }));
  await screen.findByText('Apply', { selector: 'button' });
  await enabled(btn('Apply'));
  await w.user.click(btn('Apply'));
  await waitFor(() => { if (!w.dialog()) throw new Error('no dialog'); });
  await w.user.click(within(w.dialog()).getAllByRole('combobox')[0]!);
  await w.user.click(await screen.findByRole('option', { name: /BILL-0001/ }));
  const go = within(w.dialog()).getByText('Apply', { selector: 'button' }) as HTMLButtonElement;
  await enabled(go, 'Apply');
  await w.user.click(go);
  await waitFor(async () => { if ((await bill(b1.id)).balance !== '380') throw new Error('not applied'); });
  assert.equal((await api<any>('GET', `/api/vendor-credits/${vc.id}`)).remainder, '0');
  await screen.findByRole('button', { name: 'Unapply' }); // the credit's own screen shows what it was applied to
  w.answer.value = 'Wrong bill';
  await w.user.click(screen.getByRole('button', { name: 'Unapply' }));
  await waitFor(async () => { if ((await bill(b1.id)).balance !== '500') throw new Error('not unapplied'); });
  assert.equal((await api<any>('GET', `/api/vendor-credits/${vc.id}`)).remainder, '120');
  await waitFor(() => { if (!screen.queryByText('no longer counts')) throw new Error('the credit screen still shows the application as live'); });

  // the prepayment is applied from the bill payment's own screen
  await w.go('Purchases', 'Bill payments');
  await w.user.click(await screen.findByText('Bolt Supplies', { selector: 'td' }));
  await screen.findByText('Prepayment', { selector: 'button' });
  await enabled(btn('Prepayment'));
  await w.user.click(btn('Prepayment'));
  await waitFor(() => { if (!w.dialog()) throw new Error('no dialog'); });
  await w.user.click(within(w.dialog()).getAllByRole('combobox')[0]!);
  await w.user.click(await screen.findByRole('option', { name: /BILL-0001/ }));
  const go2 = within(w.dialog()).getByText('Apply', { selector: 'button' }) as HTMLButtonElement;
  await enabled(go2, 'Apply');
  await w.user.click(go2);
  await waitFor(async () => { if ((await bill(b1.id)).balance !== '430') throw new Error('prepayment not applied'); });
  await screen.findByRole('button', { name: 'Unapply' });
  assert.deepEqual(w.seenErrors, [], 'no error showed on any step');
});
