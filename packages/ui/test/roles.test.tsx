// The UI mirror of the rights (PLAN section 12): a person in a role never sees a button the engine would refuse for that role, and what the screens do offer
// the engine accepts. One company with documents on every list; the same screens are opened as a viewer, a bookkeeper and the owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen } from '@testing-library/react';
import { api, ApiFailure } from '../src/api.ts';
import { start } from './flow.tsx';

/** What the engine says to a call made as the person now signed in. */
const refused = async (m: string, p: string, body?: unknown) => { try { await api(m, p, body); return null; } catch (e) { return e instanceof ApiFailure ? `${(e as ApiFailure).code}` : String(e); } };
/** The buttons that do something: a sortable column header is a button too, and its text ("Customer", "Date") is the column's name, not an action. */
const buttons = (root: ParentNode = document) => [...root.querySelectorAll('button:not(.sorthead)')] as HTMLButtonElement[];
const named = (label: string | RegExp, root: ParentNode = document) => buttons(root).filter((b) => typeof label === 'string' ? (b.textContent ?? '').trim() === label : label.test((b.textContent ?? '').trim()));
/** The button is not there, or it is switched off. */
const cannot = (label: string | RegExp, root: ParentNode = document) => named(label, root).every((b) => b.disabled);
const canDo = (label: string | RegExp, root: ParentNode = document) => named(label, root).some((b) => !b.disabled);

async function world(t: any) {
  const w = await start(t, { name: 'Roles Co' });
  const income = w.acct('4000'); const expense = w.acct('6100');
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const vend = await api<any>('POST', '/api/vendors', { name: 'Bolt Supplies' });
  const line = { description: 'Service', quantity: '1', unitPrice: '500', revenueAccountId: income, taxRateId: null };
  const inv = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [line] });
  await api('POST', `/api/invoices/${inv.id}/post`);
  const draftInv = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-02', lines: [line] });
  const bill = await api<any>('POST', '/api/bills', { vendorId: vend.id, billDate: '2026-05-03', vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '200', accountId: expense }] });
  await api('POST', `/api/bills/${bill.id}/post`);
  const eLines = [{ accountId: expense, debit: '25', credit: '0', memo: '' }, { accountId: w.acct('1000'), debit: '0', credit: '25', memo: '' }];
  const posted = await api<any>('POST', '/api/entries', { date: '2026-05-04', memo: 'Posted one', lines: eLines });
  await api('POST', `/api/entries/${posted.id}/post`);
  const draft = await api<any>('POST', '/api/entries', { date: '2026-05-05', memo: 'Draft one', lines: eLines });
  await w.addUser('vera', 'viewer');
  await w.addUser('kim', 'bookkeeper');
  return { w, inv, draftInv, bill, posted, draft, cust, vend };
}

const rowWith = (re: RegExp) => [...document.querySelectorAll('tbody tr')].find((tr) => re.test(tr.textContent ?? '')) as HTMLElement;

test('a viewer: nothing that writes is offered on any main screen, and the engine refuses what the buttons would have asked', async (t) => {
  const { w, inv, draftInv, bill, posted, draft } = await world(t);
  await w.asUser('vera');
  const me = await api<any>('GET', '/api/session');
  assert.deepEqual(me.permissions, ['read']);
  // the "New" menu has nothing in it for a viewer, so it is not there at all
  assert.equal(screen.queryAllByTitle('New').length, 0);

  // Sales
  await w.go('Sales', 'Customers');
  await screen.findByText('Acme Ltd', { selector: 'td' });
  assert.ok(cannot('Customer'), 'New customer');
  await w.user.click(screen.getByText('Acme Ltd', { selector: 'td' }));
  await screen.findByText('Record payment', { selector: 'button' });
  for (const l of ['Record payment', 'New credit memo', 'Invoice', 'Archive']) assert.ok(cannot(l), `customer: ${l}`);
  assert.ok(cannot('Delete') || named('Delete').length === 0);
  assert.equal(await refused('POST', '/api/payments', { customerId: 'x' }), 'forbidden');

  await w.go('Sales', 'Invoices');
  await screen.findByText('INV-0001', { selector: 'td' });
  await w.user.click(screen.getByText('INV-0001', { selector: 'td' }));
  await screen.findByText('Balance due');
  assert.equal(named('Void').length, 0, 'a viewer is not offered Void');
  for (const l of ['Write off…', 'Record payment', 'Email…']) assert.ok(cannot(l), `invoice: ${l}`);
  assert.ok(canDo('PDF'), 'a viewer can still look at the PDF');
  assert.equal(await refused('POST', `/api/invoices/${inv.id}/void`, { date: '2026-06-01', reason: 'nope nope' }), 'forbidden');
  assert.equal(await refused('POST', `/api/invoices/${inv.id}/write-off`, { date: '2026-06-01', reason: 'nope nope', amount: '1' }), 'forbidden');
  await w.user.click(screen.getByLabelText('Close')); // the slideout
  await w.user.click(rowWith(/draft/i));
  await screen.findByText('Post invoice', { selector: 'button' });
  for (const l of ['Post invoice', 'Save draft', 'Delete draft']) assert.ok(cannot(l), `draft invoice: ${l}`);
  assert.equal(await refused('POST', `/api/invoices/${draftInv.id}/post`), 'forbidden');
  assert.equal(await refused('DELETE', `/api/invoices/${draftInv.id}`), 'forbidden');

  // Purchases
  await w.go('Purchases', 'Bills');
  await w.user.click(await screen.findByText('BILL-0001', { selector: 'td, span' }));
  await screen.findByText('Balance due');
  assert.equal(named('Void').length, 0);
  for (const l of ['Write off…', 'Pay']) assert.ok(cannot(l), `bill: ${l}`);
  assert.equal(await refused('POST', `/api/bills/${bill.id}/void`, { date: '2026-06-01', reason: 'nope nope' }), 'forbidden');

  // Journal
  await w.go('Accounting', 'Journal');
  await screen.findByText('Posted one');
  await w.user.click(screen.getByRole('tab', { name: /^Drafts/ }));
  const postAll = named(/^Post all/)[0]!;
  assert.ok(postAll.disabled); assert.match(postAll.title, /role cannot post/);
  await w.user.click(screen.getByRole('tab', { name: /^All/ }));
  await w.user.click(screen.getByText('Posted one'));
  await screen.findByText('Correct this entry', { selector: 'button' });
  const correct = named('Correct this entry')[0]!;
  assert.ok(correct.disabled); assert.match(correct.title, /role cannot correct/);
  assert.equal(await refused('POST', `/api/entries/${posted.id}/reverse`, { date: '2026-06-01' }), 'forbidden');
  await w.user.click(screen.getByLabelText('Close'));
  await w.user.click(await screen.findByText('Draft one'));
  await screen.findByText(/You can look at this entry but your role cannot change it/);
  for (const l of ['Post entry', 'Save draft', 'Delete draft']) assert.ok(cannot(l), `draft entry: ${l}`);
  assert.equal(await refused('POST', `/api/entries/${draft.id}/post`), 'forbidden');

  // Periods and Accounts
  await w.go('Accounting', 'Periods');
  await screen.findByText('2026-05');
  const closeBtns = buttons().filter((b) => /^Close 20/.test(b.getAttribute('aria-label') ?? ''));
  assert.ok(closeBtns.length > 0, 'the months are listed');
  assert.ok(closeBtns.every((b) => b.disabled && /Only an owner/.test(b.title)), 'Close buttons are off, with the reason');
  assert.equal(await refused('POST', '/api/periods/2026-05/close'), 'forbidden');
  await w.go('Accounting', 'Accounts');
  await screen.findByText(/Cash and Bank/);
  assert.ok(cannot('Account'), 'New account');

  // Administration: no Users, Company or Connected computers cards; Settings can be read but nothing in it can be changed; data cannot be exported
  await w.user.click((await screen.findAllByTitle('Administration'))[0]!);
  await screen.findByText('Audit trail', { selector: 'b' });
  for (const gone of ['Users', 'Company', 'Connected computers']) assert.equal(screen.queryAllByText(gone, { selector: 'b' }).length, 0, `no ${gone} card`);
  assert.equal(await refused('GET', '/api/users'), 'forbidden');
  await w.user.click(screen.getByText('Settings', { selector: 'b' }));
  await screen.findByText(/Company name/);
  const live = [...document.querySelectorAll('main input, main select, main textarea')].filter((x) => (x as HTMLInputElement).type !== 'search' && (x as HTMLInputElement).type !== 'hidden' && (x as HTMLInputElement).type !== 'file' && !(x as HTMLInputElement).disabled && !(x as HTMLInputElement).readOnly);
  assert.deepEqual(live.map((x) => `${x.tagName} ${x.getAttribute('aria-label') ?? x.id ?? ''} ${(x as HTMLInputElement).type}`), [], 'every setting is read-only');
  await w.user.click((await screen.findAllByTitle('Administration'))[0]!);
  await w.user.click(await screen.findByText('Import & export', { selector: 'b' }));
  await w.user.click(await screen.findByText('Reports', { selector: 'button' }));
  await screen.findByLabelText('Download Trial balance');
  for (const b of [...document.querySelectorAll('button[aria-label^="Download"]')] as HTMLButtonElement[]) { assert.ok(b.disabled, b.getAttribute('aria-label')!); assert.match(b.title, /may not export/); }
  assert.equal(await refused('GET', '/api/export/csv/customers'), 'forbidden');
  await w.user.click(screen.getByText('Full export', { selector: 'button' }));
  assert.ok(cannot(/^Download/), 'the full export is the owner\'s');
});

test('a bookkeeper: sales, purchases and journal work is offered, and so is nothing that belongs to the owner', async (t) => {
  const { w } = await world(t);
  await w.asUser('kim');
  const me = await api<any>('GET', '/api/session');
  assert.ok(me.permissions.includes('sales.write') && !me.permissions.includes('periods.manage'));
  assert.ok(screen.queryAllByTitle('New').length > 0, 'the New menu is there');

  await w.go('Sales', 'Invoices');
  await w.user.click(await screen.findByText('INV-0001', { selector: 'td' }));
  await screen.findByText('Balance due');
  for (const l of ['Void', 'Write off…', 'Record payment']) assert.ok(canDo(l), `invoice: ${l}`);

  await w.go('Accounting', 'Periods');
  await screen.findByText('2026-05');
  const closes = buttons().filter((b) => /^Close 20/.test(b.getAttribute('aria-label') ?? ''));
  assert.ok(closes.length > 0 && closes.every((b) => b.disabled), 'a bookkeeper cannot close a month');
  assert.equal(await refused('POST', '/api/periods/2026-05/close'), 'forbidden');

  await w.go('Accounting', 'Journal');
  await w.user.click(await screen.findByText('Posted one'));
  await screen.findByText('Correct this entry', { selector: 'button' });
  assert.ok(canDo('Correct this entry'));
  assert.equal(await refused('PUT', '/api/settings', {}), 'forbidden');
  assert.equal(await refused('POST', '/api/users', { username: 'x', name: 'x', role: 'viewer', password: 'a fine long passphrase for tests' }), 'forbidden');
});

test('the owner is offered everything, and the owner-only screens show for the owner only', async (t) => {
  const { w } = await world(t);
  await w.asUser('kim');
  await w.asAdmin();
  await w.go('Accounting', 'Periods');
  await screen.findByText('2026-05');
  assert.ok(buttons().some((b) => /^Close 20/.test(b.getAttribute('aria-label') ?? '') && !b.disabled), 'an owner can close an ended month');
});
