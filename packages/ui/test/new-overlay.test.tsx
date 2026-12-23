// The "New" menu makes things in an overlay over the page the person is on, and a Journal entry opened in the slide-out stays open after Save.
// Real screens, real engine. Each test checks the page is left as it was (search text, scroll, an open panel, the menu's current page) and the engine's state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../src/api.ts';
import { start, shown, btn, type Flow } from './flow.tsx';

const newMenu = async (w: Flow, label: string) => { await w.user.click((await screen.findAllByTitle('New'))[0]!); await w.user.click(await screen.findByRole('menuitem', { name: label })); };
const search = (what: string) => screen.getByLabelText(`Search ${what}`) as HTMLInputElement;
const panel = (name: string | RegExp) => screen.queryByRole('complementary', { name });
const main = () => document.querySelector('main') as HTMLElement;
/** The page the person is on: the heading of the screen in the main area (not the overlay's hidden screen). */
const here = () => [...document.querySelectorAll('main h1')].find((h) => !h.closest('.newhost'))?.textContent ?? '';
const lines = (a: string, b: string, n: string) => [{ accountId: a, debit: n, credit: '0', memo: '' }, { accountId: b, debit: '0', credit: n, memo: '' }];

/** What the person sees of the page they were on, taken before and compared after. */
const snapshot = (what: string) => ({ at: here(), q: search(what).value, scroll: main().scrollTop });

test('New > Invoice from the Customers page: the page, its search, scroll and open customer panel stay; the invoice is made in the engine', async (t) => {
  const w = await start(t, { name: 'Overlay Co' });
  const c = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  await api('POST', '/api/customers', { name: 'Zed Co' });
  await w.go('Sales', 'Customers');
  await screen.findByText('Zed Co', { selector: 'td' });
  await w.user.type(search('customers'), 'Acme');
  main().scrollTop = 137;
  await w.user.click(await screen.findByText('Acme Ltd', { selector: 'td' }));
  await waitFor(() => { if (!panel(/Acme Ltd/)) throw new Error('customer panel not open'); });
  const before = snapshot('customers');
  assert.equal(before.q, 'Acme');

  await newMenu(w, 'Invoice');
  await screen.findByText('New invoice');
  assert.deepEqual(snapshot('customers'), before, 'opening New changes nothing behind it');
  assert.ok(panel(/Acme Ltd/), 'the open panel is still there');
  await w.pick('Customer', 'Acme Ltd');
  await w.user.type(screen.getAllByPlaceholderText('Description')[0]!, 'Retainer');
  await w.user.type(screen.getAllByPlaceholderText('0.00')[0]!, '100');
  await waitFor(() => { if ((btn('Save draft')).disabled) throw new Error('not ready'); });
  await w.user.click(btn('Save draft'));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/invoices?status=draft')).length !== 1) throw new Error('no draft yet'); });
  const [inv] = await api<any[]>('GET', '/api/invoices?status=draft');
  assert.equal(inv.customerId ?? c.id, c.id);
  assert.equal(inv.total, '100');
  await waitFor(() => { if (screen.queryByText('New invoice')) throw new Error('the dialog is still open'); });
  // the draft is opened in a panel over the page (as an invoice is anywhere); closing it with Escape leaves the page as it was, customer panel included
  await waitFor(() => { if (!panel(/Draft - Acme Ltd/)) throw new Error('the new draft is not shown'); });
  await w.user.keyboard('{Escape}');
  await waitFor(() => { if (panel(/Draft - Acme Ltd/)) throw new Error('the draft panel is still open'); });
  assert.ok(panel(/Acme Ltd/), 'Escape closed only the top panel: the customer panel behind it stays');
  assert.deepEqual(snapshot('customers'), before);
  assert.deepEqual(w.seenErrors, []);
});

test('New > Customer from the Journal page: the search text, the open entry panel and the page stay; the customer is made', async (t) => {
  const w = await start(t, { name: 'Overlay Co' });
  await api('POST', '/api/entries', { date: '2026-05-05', memo: 'Printer paper', lines: lines(w.acct('6100'), w.acct('1000'), '25') });
  await api('POST', '/api/entries', { date: '2026-05-06', memo: 'Stamps', lines: lines(w.acct('6100'), w.acct('1000'), '5') });
  await w.go('Accounting', 'Journal');
  await screen.findByText('Stamps', { selector: 'td' });
  await w.user.type(search('journal entries'), 'printer');
  await w.user.click(await screen.findByText('Printer paper', { selector: 'td' }));
  await waitFor(() => { if (!panel(/Printer paper/)) throw new Error('entry panel not open'); });
  const before = snapshot('journal entries');

  await newMenu(w, 'Customer');
  const dlg = await screen.findByRole('dialog', { name: 'New customer' });
  await w.user.type(within(dlg).getByPlaceholderText('Name'), 'Zed Co');
  await w.user.click(within(dlg).getByText('Create customer', { selector: 'button' }));
  await waitFor(async () => { if (!(await api<any[]>('GET', '/api/customers')).some((x) => x.name === 'Zed Co')) throw new Error('not made'); });
  await waitFor(() => { if (!panel(/Zed Co/)) throw new Error('the new customer is not shown'); });
  await w.user.keyboard('{Escape}');
  await waitFor(() => { if (panel(/Zed Co/)) throw new Error('still open'); });
  assert.ok(panel(/Printer paper/), 'the entry panel the person had open is still open');
  assert.deepEqual(snapshot('journal entries'), before);
  assert.deepEqual(w.seenErrors, []);
});

test('New > Journal entry from the Customers page leaves the page; the entry is saved and the Journal list picks it up', async (t) => {
  const w = await start(t, { name: 'Overlay Co' });
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await w.go('Sales', 'Customers');
  await screen.findByText('Acme Ltd', { selector: 'td' });
  await w.user.type(search('customers'), 'acme');
  const before = snapshot('customers');
  await newMenu(w, 'Journal entry');
  const dlg = await screen.findByRole('dialog', { name: 'New journal entry' });
  await w.user.click(within(dlg).getAllByRole('combobox')[0]!); await w.user.click(await screen.findByRole('option', { name: /^6100 · / }));
  await w.user.click(within(dlg).getAllByRole('combobox')[1]!); await w.user.click(await screen.findByRole('option', { name: /^1000 · / }));
  const money = within(dlg).getAllByPlaceholderText('0.00');
  await w.user.type(money[0]!, '40'); await w.user.type(money[3]!, '40');
  await waitFor(() => { if ((btn('Save draft')).disabled) throw new Error('not ready'); });
  await w.user.click(btn('Save draft'));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/entries?status=draft')).length !== 1) throw new Error('not saved'); });
  await waitFor(() => { if (screen.queryByRole('dialog')) throw new Error('the dialog is still open'); });
  assert.deepEqual(snapshot('customers'), before);
  await w.go('Accounting', 'Journal');
  await screen.findByText(/40\.00/, { selector: 'td' });
});

test('New > Account from the Invoices page, and Cancel or Escape on a New dialog make nothing and leave the page alone', async (t) => {
  const w = await start(t, { name: 'Overlay Co' });
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await w.go('Sales', 'Invoices');
  await screen.findByText('Invoices', { selector: '.sronly' });
  await w.user.type(search('invoices'), 'zzz');
  const before = snapshot('invoices');
  const vendorsBefore = (await api<any[]>('GET', '/api/vendors')).length;
  // Escape and Cancel on a creation dialog: nothing is made, the page is as it was (a creation dialog is not closed by Escape, so typed work is never lost by accident)
  await newMenu(w, 'Vendor');
  let dlg = await screen.findByRole('dialog', { name: 'New vendor' });
  await w.user.type(within(dlg).getByPlaceholderText('Name'), 'Never made Ltd');
  await w.user.keyboard('{Escape}');
  assert.ok(screen.queryByRole('dialog', { name: 'New vendor' }), 'Escape does not throw away what was typed');
  assert.equal(within(screen.getByRole('dialog', { name: 'New vendor' })).getByPlaceholderText<HTMLInputElement>('Name').value, 'Never made Ltd');
  await w.user.click(within(dlg).getByText('Cancel', { selector: 'button' }));
  await waitFor(() => { if (screen.queryByRole('dialog')) throw new Error('still open'); });
  assert.equal((await api<any[]>('GET', '/api/vendors')).length, vendorsBefore, 'Cancel made nothing');
  assert.deepEqual(snapshot('invoices'), before);
  // an account, made over the same page
  await newMenu(w, 'Account');
  dlg = await screen.findByRole('dialog', { name: 'New account' });
  const accountsBefore = (await api<any[]>('GET', '/api/accounts')).length;
  // a code that exists is warned about as it is typed, the same as in the bank import's Add account, and the button stays off
  const code = within(dlg).getByPlaceholderText<HTMLInputElement>('####-####');
  await w.user.type(code, '610');
  assert.equal(code.getAttribute('aria-invalid'), null, 'a code that is free is not warned about');
  await w.user.type(code, '0');
  await waitFor(() => { if (code.getAttribute('aria-invalid') !== 'true') throw new Error('no warning for a code in use'); });
  const why = document.getElementById(code.getAttribute('aria-describedby') ?? '')?.textContent ?? '';
  assert.match(why, /Code 6100 is already used by another account/);
  await w.user.type(within(dlg).getByPlaceholderText('Name'), 'Duplicate');
  await w.user.click(within(dlg).getAllByRole('combobox')[0]!);
  await w.user.click(await screen.findByRole('option', { name: /expense/i }));
  assert.equal(within(dlg).getByText('Create account', { selector: 'button' }).hasAttribute('disabled'), true);
  assert.ok(screen.getByRole('dialog', { name: 'New account' }), 'the dialog stays so the person can correct it');
  assert.equal((await api<any[]>('GET', '/api/accounts')).length, accountsBefore, 'nothing was made');
  w.seenErrors.length = 0;
  await w.user.clear(within(dlg).getByPlaceholderText('####-####'));
  await w.user.clear(within(dlg).getByPlaceholderText('Name'));
  await w.user.type(within(dlg).getByPlaceholderText('####-####'), '7777');
  await w.user.type(within(dlg).getByPlaceholderText('Name'), 'Overlay expense');
  await w.user.click(within(dlg).getAllByRole('combobox')[0]!);
  await w.user.click(await screen.findByRole('option', { name: /expense/i }));
  await w.user.click(within(dlg).getByText('Create account', { selector: 'button' }));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/accounts')).length !== accountsBefore + 1) throw new Error('not made'); });
  await waitFor(() => { if (screen.queryByRole('dialog')) throw new Error('still open'); });
  assert.deepEqual(snapshot('invoices'), before);
  assert.deepEqual(w.seenErrors, []);
});

test('a journal entry opened in the slide-out stays open after Save draft and after Post, shows the saved values and keeps the search; only closing closes it', async (t) => {
  const w = await start(t, { name: 'Overlay Co' });
  const d1 = await api<any>('POST', '/api/entries', { date: '2026-05-05', memo: 'Printer paper', lines: lines(w.acct('6100'), w.acct('1000'), '25') });
  await api('POST', '/api/entries', { date: '2026-05-06', memo: 'Stamps', lines: lines(w.acct('6100'), w.acct('1000'), '5') });
  await w.go('Accounting', 'Journal');
  await screen.findByText('Stamps', { selector: 'td' });
  await w.user.type(search('journal entries'), 'paper');
  await w.user.click(await screen.findByText('Printer paper', { selector: 'td' }));
  await waitFor(() => { if (!panel(/Printer paper/)) throw new Error('not open'); });
  const memo = () => within(panel(/Draft/)!).getAllByPlaceholderText<HTMLInputElement>('Memo (optional)')[0]!;
  // first Save draft
  await w.user.clear(memo()); await w.user.type(memo(), 'Printer paper and toner');
  await waitFor(() => { if (btn('Save draft').disabled) throw new Error('not ready'); });
  await w.user.click(btn('Save draft'));
  await waitFor(async () => { if ((await api<any>('GET', `/api/entries/${d1.id}`)).memo !== 'Printer paper and toner') throw new Error('not saved'); });
  await waitFor(() => { if (!within(document.querySelector('table')!).queryByText('Printer paper and toner', { selector: 'td' })) throw new Error('the list was not refreshed'); });
  assert.ok(panel(/Printer paper and toner/), 'the panel is still open, with the saved memo as its title');
  assert.equal(memo().value, 'Printer paper and toner');
  assert.equal(search('journal entries').value, 'paper', 'the search is kept');
  // a second save works (the panel took the new revision, so the engine does not call it out of date)
  await w.user.clear(memo()); await w.user.type(memo(), 'Paper, toner, tape');
  await waitFor(() => { if (btn('Save draft').disabled) throw new Error('not ready'); });
  await w.user.click(btn('Save draft'));
  await waitFor(async () => { if ((await api<any>('GET', `/api/entries/${d1.id}`)).memo !== 'Paper, toner, tape') throw new Error('second save not made'); });
  await waitFor(() => { if (!panel(/Paper, toner, tape/)) throw new Error('panel title not updated'); });
  assert.deepEqual(w.seenErrors, []);
  // Post entry: the panel stays and now shows the posted entry
  await waitFor(() => { if (btn('Post entry').disabled) throw new Error('not ready to post'); });
  await w.user.click(btn('Post entry'));
  await waitFor(async () => { if ((await api<any>('GET', `/api/entries/${d1.id}`)).status !== 'posted') throw new Error('not posted'); });
  await waitFor(() => { if (!panel(/Posted - Paper, toner, tape/)) throw new Error('the panel does not show the posted entry'); });
  await screen.findByText('Correct this entry', { selector: 'button' });
  assert.equal(search('journal entries').value, 'paper');
  // only the person closes it
  await w.user.click(within(panel(/Posted/)!).getByRole('button', { name: 'Close' }));
  await waitFor(() => { if (panel(/Posted/)) throw new Error('still open'); });
  assert.equal(search('journal entries').value, 'paper', 'the search is kept after closing');
  assert.deepEqual(w.seenErrors, []);
});

test('Reversing a posted entry from its slide-out keeps the panel open, showing that it was reversed; Delete draft is the one action that closes it (the entry is gone)', async (t) => {
  const w = await start(t, { name: 'Overlay Co' });
  const e1 = await api<any>('POST', '/api/entries', { date: '2026-05-05', memo: 'Rent', lines: lines(w.acct('6100'), w.acct('1000'), '25') });
  await api('POST', `/api/entries/${e1.id}/post`);
  const e2 = await api<any>('POST', '/api/entries', { date: '2026-05-07', memo: 'Scratch', lines: lines(w.acct('6100'), w.acct('1000'), '3') });
  await w.go('Accounting', 'Journal');
  await w.user.click(await screen.findByText('Rent', { selector: 'td' }));
  await w.user.click(await screen.findByText('Correct this entry', { selector: 'button' }));
  const rd = await screen.findByRole('dialog');
  await waitFor(() => { if ((within(rd).getByText('Reverse only', { selector: 'button' }) as HTMLButtonElement).disabled) throw new Error('still checking'); });
  await w.user.click(within(rd).getByText('Reverse only', { selector: 'button' }));
  await waitFor(() => { if (!document.querySelector('dialog.confirm[open]')) throw new Error('no confirmation'); });
  await w.user.click(within(document.querySelector('dialog.confirm[open]') as HTMLElement).getByText('Reverse', { selector: 'button' }));
  await waitFor(async () => { if (!(await api<any[]>('GET', '/api/entries')).some((x) => x.reversalOf === e1.id)) throw new Error('no reversal'); });
  await waitFor(() => { if (!within(panel(/Posted - Rent/)!).queryByText(/This entry was reversed by entry/)) throw new Error('the open entry does not say it was reversed'); });
  await w.user.keyboard('{Escape}');
  await waitFor(() => { if (panel(/Rent/)) throw new Error('Escape did not close it'); });
  // deleting a draft: the record is gone, so the panel closes
  await w.user.click(await screen.findByText('Scratch', { selector: 'td' }));
  await w.user.click(await screen.findByText('Delete draft', { selector: 'button' }));
  await waitFor(() => { if (!document.querySelector('dialog.confirm[open]')) throw new Error('no confirmation'); });
  await w.user.click(within(document.querySelector('dialog.confirm[open]') as HTMLElement).getByText(/^(Delete|OK|Yes)/, { selector: 'button' }));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/entries')).some((x) => x.id === e2.id)) throw new Error('not deleted'); });
  await waitFor(() => { if (panel(/Scratch/)) throw new Error('still open'); });
  void userEvent; void shown;
});

test('every entry of the New menu opens its form in a dialog over the current page, and Cancel closes it with nothing made and the page unchanged', async (t) => {
  const w = await start(t, { name: 'Overlay Co' });
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await api('POST', '/api/vendors', { name: 'Paper Ltd' });
  await w.go('Sales', 'Customers');
  await screen.findByText('Acme Ltd', { selector: 'td' });
  const at = here(); assert.ok(at, 'the menu shows where the person is');
  const counts = async () => JSON.stringify(await Promise.all(['customers', 'vendors', 'invoices', 'bills', 'payments', 'bill-payments', 'credit-memos', 'vendor-credits', 'entries', 'accounts', 'recurring'].map(async (p) => (await api<any[]>('GET', `/api/${p}`).catch(() => [])).length)));
  const before = await counts();
  for (const label of ['Bill', 'Vendor', 'Vendor payment', 'Vendor credit', 'Journal entry', 'Account', 'Recurring template', 'Invoice', 'Customer', 'Payment received', 'Credit memo']) {
    await newMenu(w, label);
    const dlg = await screen.findByRole('dialog');
    assert.equal(here(), at, `${label}: the page did not change`);
    await w.user.click(within(dlg).getByText('Cancel', { selector: 'button' }));
    await waitFor(() => { if (screen.queryByRole('dialog')) throw new Error(`${label}: the dialog is still open`); });
    assert.equal(here(), at, `${label}: still on the same page after Cancel`);
  }
  assert.equal(await counts(), before, 'Cancel made nothing');
  assert.deepEqual(w.seenErrors, []);
});
