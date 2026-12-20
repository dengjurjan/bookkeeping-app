// MI-113: recurring documents through the real screens and engine (the automatic timer card has its own test): a template is made from the New dialog (refused without a
// customer, in words on the field), then saved; "Run now" and "Run what is due" create the invoice as a draft (or post it, as set) and move the next date on; pause and
// resume; a template that has made documents cannot be deleted; a viewer is offered no way to make or run one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, btn, type Flow } from './flow.tsx';

const open = async (w: Flow) => {
  await w.user.click((await screen.findAllByTitle('Accounting'))[0]!);
  await w.user.click(within(await screen.findByRole('group', { name: 'Accounting' })).getByText(/^Recurring/));
};
const choose = async (w: Flow, root: HTMLElement, nth: number, option: RegExp | string) => {
  await w.user.click(within(root).getAllByRole('combobox')[nth]!);
  await w.user.click(await screen.findByRole('option', { name: option }));
};
const list = () => api<any[]>('GET', '/api/recurring');

test('a template is made from the New dialog, refused without a customer, then run: a draft invoice is created, the next date moves, and the template can then no longer be deleted', async (t) => {
  const w = await start(t);
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await w.reload();
  await open(w);
  await shown('No templates yet.');
  await w.user.click((await screen.findAllByTitle('New'))[0]!);
  await w.user.click(await screen.findByRole('menuitem', { name: 'Recurring template' }));
  const dlg = await screen.findByRole('dialog');
  await w.user.type(within(dlg).getByPlaceholderText('Name'), 'Monthly retainer');
  // no customer chosen: the engine's answer is shown, nothing is kept
  await w.user.type(within(dlg).getAllByPlaceholderText('Description')[0]!, 'Retainer');
  await w.user.type(within(dlg).getAllByPlaceholderText('0.00')[0]!, '100');
  await w.user.click(within(dlg).getByText('Create template', { selector: 'button' }));
  await waitFor(() => { if (!w.seenErrors.length) throw new Error('no refusal shown'); });
  assert.equal((await list()).length, 0, 'a refused template is not kept');
  // customer and revenue account chosen
  await choose(w, dlg, 3, 'Acme Ltd');
  await choose(w, dlg, 4, /^4000 /);
  await w.user.click(within(dlg).getByText('Create template', { selector: 'button' }));
  // New made it over the Recurring page and the dialog went away: the person is still on the list, which now shows the template; opening it is their own step
  await waitFor(() => { if (screen.queryByRole('dialog')) throw new Error('the dialog is still open'); });
  await w.user.click(await screen.findByText('Monthly retainer', { selector: 'td' }));
  await screen.findByRole('heading', { name: 'Monthly retainer' });
  let tpl = (await list())[0];
  assert.deepEqual([tpl.name, tpl.kind, tpl.frequency, tpl.mode, tpl.status], ['Monthly retainer', 'invoice', 'monthly', 'draft', 'active']);
  assert.equal(tpl.hasRuns, false);
  assert.equal((await api<any[]>('GET', '/api/invoices?status=draft')).length, 0, 'saving a template creates nothing');
  // run it from the template
  await w.user.click(await screen.findByText(/^Run now \(1\)$/, { selector: 'button' }));
  await shown(/Created 1\./);
  const drafts = await api<any[]>('GET', '/api/invoices?status=draft');
  assert.equal(drafts.length, 1);
  assert.equal(drafts[0].customerName ?? 'Acme Ltd', 'Acme Ltd');
  tpl = (await list())[0];
  assert.equal(tpl.hasRuns, true);
  assert.ok(tpl.nextDate > new Date().toISOString().slice(0, 10), 'the next date moved on');
  await screen.findByText('What it has created');
  within(screen.getByText('What it has created').closest('.card') as HTMLElement).getByText('drafted');
  assert.equal(screen.queryByLabelText('Delete'), null, 'a template that has made documents is not offered Delete');
  assert.equal(await api('DELETE', `/api/recurring/${tpl.id}`).catch((e) => e.code !== undefined), true, 'the engine refuses the delete too');
  assert.equal((await list()).length, 1);
  // pause and resume
  await w.user.click(btn('Pause'));
  await waitFor(async () => { if ((await list())[0].active) throw new Error('still active'); });
  await w.user.click(await screen.findByText('Resume', { selector: 'button' }));
  await waitFor(async () => { if (!(await list())[0].active) throw new Error('not resumed'); });
});

test('Run what is due from the list posts what is set to post and the screen follows without the change feed; with nothing due the button is off', async (t) => {
  const w = await start(t);
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const line = { description: 'Retainer', quantity: '1', unitPrice: '100', revenueAccountId: w.acct('4000'), taxRateId: null };
  await api('POST', '/api/recurring', { kind: 'invoice', name: 'Posts itself', frequency: 'monthly', startDate: '2026-12-01', mode: 'post', payload: { customerId: cust.id, lines: [line] } });
  await api('POST', '/api/recurring', { kind: 'invoice', name: 'Future one', frequency: 'monthly', startDate: '2027-06-01', mode: 'draft', payload: { customerId: cust.id, lines: [line] } });
  await w.reload();
  w.liveOff();
  await open(w);
  await shown(/1 due/);
  const row = (await screen.findByText('Posts itself')).closest('tr')!;
  within(row).getByText('posts it');
  assert.equal(within(screen.getByText('Future one').closest('tr')!).getByText('saves a draft').tagName, 'TD');
  await w.user.click(btn('Run what is due'));
  await shown(/Created 1: Posts itself/);
  await shown('Nothing is due');
  const posted = (await api<any[]>('GET', '/api/invoices?status=all')).filter((i) => i.status === 'posted');
  assert.equal(posted.length, 1, 'set to post, so it posted');
  assert.equal((await api<any[]>('GET', '/api/invoices?status=all')).filter((i) => i.status === 'draft').length, 0);
  assert.equal((btn('Run what is due') as HTMLButtonElement).disabled, true);
  assert.deepEqual(w.seenErrors, []);
});

test('a viewer is offered no way to make or run a template, and the engine refuses the same', async (t) => {
  const w = await start(t);
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const line = { description: 'Retainer', quantity: '1', unitPrice: '100', revenueAccountId: w.acct('4000'), taxRateId: null };
  const tpl = await api<any>('POST', '/api/recurring', { kind: 'invoice', name: 'Due one', frequency: 'monthly', startDate: '2026-12-01', mode: 'draft', payload: { customerId: cust.id, lines: [line] } });
  await w.addUser('vera', 'viewer');
  await w.asUser('vera');
  await open(w);
  await screen.findByText('Due one');
  assert.equal((btn('Run what is due') as HTMLButtonElement).disabled, true);
  assert.equal((await screen.findByText('Switch on…', { selector: 'button' }) as HTMLButtonElement).disabled, true, 'only an owner switches the automatic run on');
  assert.equal(await api('POST', `/api/recurring/${tpl.id}/run`, {}).catch((e) => e.code), 'forbidden');
  assert.equal(await api('PUT', '/api/recurring/timer', { enabled: true }).catch((e) => e.code), 'forbidden');
  assert.equal((await api<any[]>('GET', '/api/invoices?status=draft')).length, 0);
});
