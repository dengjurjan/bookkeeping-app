// MI-113: the Settings tabs beyond the read-only case, through the real screens and the real engine: each setting saves when it is left and the engine holds it; a
// refused value is shown in the engine's words and nothing is kept; the six special accounts must differ; tax rates are added, edited, archived and deleted; the AI
// tab offers nothing that sends anything out before a person connects a service. A settings change made by someone else is not undone by this screen.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, gone, btn, type Flow } from './flow.tsx';

process.env.BOOKS_NO_AI = '1';
const settings = () => api<any>('GET', '/api/settings');
const openSettings = async (w: Flow, tab?: string) => {
  await w.user.click((await screen.findAllByTitle('Administration'))[0]!);
  await w.user.click(await screen.findByText('Settings', { selector: 'b' }));
  if (tab) await w.user.click(await screen.findByRole('tab', { name: tab }));
};
const type = async (w: Flow, label: string, value: string) => { const f = await screen.findByLabelText(label) as HTMLInputElement; await w.user.clear(f); await w.user.type(f, value); await w.user.tab(); };

test('Company, Numbers and dates, Documents: each setting saves when it is left, the engine holds it, a refused value is shown in words and kept nowhere', async (t) => {
  const w = await start(t);
  // the version this build is, beside Administration
  assert.match((await screen.findAllByTitle('Administration'))[0]!.textContent!, /^Administrationv\d+\.\d+\.\d+$/);
  await openSettings(w);
  await type(w, 'Company name', 'Renamed Co');
  await shown('Company name saved.');
  await type(w, 'Currency', 'eur');
  await shown('Currency saved.');
  let s = await settings();
  assert.deepEqual([s.name, s.currency], ['Renamed Co', 'EUR']);
  // a currency that is not three letters is refused and shown; the engine keeps the old one
  await type(w, 'Currency', 'EU');
  await waitFor(() => { if (!w.seenErrors.some((x) => /Currency was not saved/.test(x))) throw new Error('no refusal shown'); });
  assert.equal((await settings()).currency, 'EUR');
  w.seenErrors.length = 0;
  // numbers and dates
  await w.user.click(await screen.findByRole('tab', { name: 'Numbers and dates' }));
  await w.pick('Number format', '1.234,56');
  await shown('Number format saved.');
  await w.pick('Decimal places for amounts', '3');
  await shown('Decimal places for amounts saved.');
  await w.pick('Tax rounding', 'Round once per document');
  await shown('Tax rounding saved.');
  await w.pick('Date format', 'DD/MM/YYYY');
  await shown('Date format saved.');
  s = await settings();
  assert.deepEqual([s.numberFormat, s.amountDecimals, s.taxRounding, s.dateFormat], ['eu', 3, 'document', 'DD/MM/YYYY']);
  assert.match(document.body.textContent ?? '', /1\.234\.567,891/, 'the preview follows the settings');
  // documents
  await w.user.click(screen.getByRole('tab', { name: 'Documents' }));
  await type(w, 'Invoice number prefix', 'FAC-');
  await shown('Invoice number prefix saved.');
  await type(w, 'Default payment terms', '45');
  await shown('Default payment terms saved.');
  s = await settings();
  assert.deepEqual([s.invoicePrefix, s.defaultTermsDays], ['FAC-', 45]);
  // the new prefix is what the next invoice gets
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const d = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'x', quantity: '1', unitPrice: '10', revenueAccountId: w.acct('4000'), taxRateId: null }] });
  const posted = await api<any>('POST', `/api/invoices/${d.id}/post`);
  assert.match(String(posted.label ?? posted.number ?? (await api<any>('GET', `/api/invoices/${d.id}`)).label), /^FAC-/);
  assert.ok(w.seenErrors.every((x) => /Currency was not saved/.test(x)), JSON.stringify(w.seenErrors));
});

test('Special accounts: another account is chosen and saved on its own; the engine refuses an account that clashes with another role', async (t) => {
  const w = await start(t);
  const before = await settings();
  await openSettings(w, 'Special accounts');
  await shown(/All six must be different accounts/);
  const ar = before.receivablesAccountId;
  // Bad debt expense: pick another expense account (allowed)
  const other = (await api<any[]>('GET', '/api/accounts')).find((a) => a.type === 'expense' && a.id !== before.badDebtAccountId && !a.archived);
  await w.pick('Bad debt expense account', new RegExp(`^${other.code} `));
  await shown('Bad debt expense account saved.');
  assert.equal((await settings()).badDebtAccountId, other.id);
  assert.equal((await settings()).receivablesAccountId, ar, 'nothing else moved');
  // the receivables account cannot be made the same as the deposits account (the list only offers asset accounts, so the clash is tried through the engine, as another screen would)
  const clash = await api('PUT', '/api/settings', { ...(await settings()), depositsAccountId: ar, baseRev: (await settings()).rev }).then(() => 'accepted', (e) => e.message as string);
  assert.notEqual(clash, 'accepted', 'the engine refuses a clash');
  assert.equal((await settings()).depositsAccountId, before.depositsAccountId);
});

test('Tax rates: added, edited, archived, restored and deleted from the screen; the engine holds each step; a rate that is not a number is refused in words', async (t) => {
  const w = await start(t);
  await openSettings(w, 'Tax rates');
  await shown('Sales tax rates');
  await w.user.type(await screen.findByPlaceholderText('Name', { selector: 'input' }).catch(() => screen.getAllByPlaceholderText('Name')[0]!), 'State tax');
  await w.user.type(screen.getAllByPlaceholderText('0.00')[0]!, 'lots');
  await w.user.click(btn('Add rate'));
  await waitFor(() => { if (!w.seenErrors.length) throw new Error('no refusal shown'); });
  assert.equal((await api<any[]>('GET', '/api/tax-rates')).length, 0, 'a refused rate is not kept');
  const rate = screen.getAllByPlaceholderText('0.00')[0]!;
  await w.user.clear(rate); await w.user.type(rate, '6.5');
  await w.user.click(btn('Add rate'));
  await shown('State tax');
  let r = (await api<any[]>('GET', '/api/tax-rates'))[0];
  assert.deepEqual([r.name, r.ratePercent, r.archived], ['State tax', '6.5', false]);
  // edit the name
  await w.user.click(screen.getByLabelText('Edit'));
  const name = screen.getAllByPlaceholderText('Name')[0]!;
  await w.user.clear(name); await w.user.type(name, 'State sales tax');
  await w.user.click(btn('Save'));
  await shown('State sales tax');
  assert.equal((await api<any[]>('GET', '/api/tax-rates'))[0].name, 'State sales tax');
  // archive, restore
  await w.user.click(btn('Archive'));
  await waitFor(async () => { if (!(await api<any[]>('GET', '/api/tax-rates'))[0].archived) throw new Error('not archived'); });
  await shown('archived');
  await w.user.click(btn('Restore'));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/tax-rates'))[0].archived) throw new Error('not restored'); });
  // delete (asks first)
  await w.user.click(screen.getByLabelText('Delete'));
  await w.user.click(await screen.findByText('Delete', { selector: 'dialog button.danger, dialog button.primary, [role=dialog] button.primary' }).catch(() => within(document.querySelector('dialog[open]') as HTMLElement).getByText(/^Delete$/, { selector: 'button' })));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/tax-rates')).length) throw new Error('not deleted'); });
  await gone('State sales tax');
});

test('AI tab: nothing is connected or sent by default; a viewer can read every tab but change nothing', async (t) => {
  const w = await start(t);
  await openSettings(w, 'AI');
  await shown(/Apple Intelligence/);
  const s = await settings();
  assert.ok(!s.aiRemote || s.aiRemote === 'none', 'no outside service is chosen');
  await w.addUser('vera', 'viewer');
  await w.asUser('vera');
  await openSettings(w);
  for (const tab of ['Company', 'Numbers and dates', 'Special accounts', 'Documents', 'Tax rates', 'AI']) {
    await w.user.click(await screen.findByRole('tab', { name: tab }));
    await waitFor(() => { if (document.querySelector('[role=tabpanel]')?.querySelector('input:not([disabled]):not([type=file]):not([type=checkbox]), select:not([disabled])') && tab !== 'Tax rates' && tab !== 'AI') throw new Error(`${tab} offers an editable field to a viewer`); });
  }
  assert.equal(await api('PUT', '/api/settings', { ...(await settings()), name: 'Hacked', baseRev: (await settings()).rev }).catch((e) => e.code), 'forbidden');
  assert.notEqual((await settings()).name, 'Hacked');
  void within;
});

test('a change saved by someone else meanwhile is not undone: this screen says so, keeps their value, and loads it on request', async (t) => {
  const w = await start(t);
  w.liveOff();
  await openSettings(w);
  await screen.findByLabelText('Company name');
  const cur = await settings();
  await api('PUT', '/api/settings', { ...cur, name: 'Their name', baseRev: cur.rev });
  await type(w, 'Currency', 'GBP');
  await screen.findByText('Load their version', { selector: 'button' });
  const s = await settings();
  assert.deepEqual([s.name, s.currency], ['Their name', cur.currency], 'neither their name nor the old currency was overwritten');
  await w.user.click(btn('Load their version'));
  await waitFor(() => { if ((screen.getByLabelText('Company name') as HTMLInputElement).value !== 'Their name') throw new Error('not loaded'); });
  await gone('Load their version');
});

test('when the settings cannot be read again (the engine fails to answer), the screen says so with Try again instead of crashing, and recovers when the engine is back', async (t) => {
  const w = await start(t);
  const real = globalThis.fetch;
  let down = false;
  globalThis.fetch = ((input: any, init?: any) => (down && String(input).startsWith('/api/settings') ? Promise.reject(new TypeError('connection lost')) : real(input, init))) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  down = true;
  await api('POST', '/api/customers', { name: 'Trigger Ltd' }); // a change by someone: every screen reads settings and accounts again
  await screen.findByText('Try again', { selector: 'button' }, { timeout: 15000 });
  assert.equal(document.querySelector('.banner.err') !== null, true);
  down = false;
  await w.user.click(btn('Try again'));
  await screen.findAllByTitle('Dashboard');
  assert.equal(screen.queryByText('Try again'), null);
});
