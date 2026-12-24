// The journal and the periods through the real screens and engine, as the owner: an entry is made and posted from the New dialog (it says why it cannot be posted
// while it is out of balance), corrected by a reversal, a month with a draft cannot be closed, a closed month refuses a new entry on the screen with the reason, and
// reopening needs a reason that reaches the audit trail. The year-end close shows the engine's blockers and offers nothing while there are any.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, btn, enabled, type Flow } from './flow.tsx';

const newMenu = async (w: Flow, label: string) => { await w.user.click((await screen.findAllByTitle('New'))[0]!); await w.user.click(await screen.findByRole('menuitem', { name: label })); };
const typeDate = async (w: Flow, input: HTMLElement, mdy: string) => { await w.user.clear(input); await w.user.type(input, mdy); await w.user.tab(); };
const entries = () => api<any[]>('GET', '/api/entries');
const confirmDialog = () => document.querySelector('dialog.confirm[open]') as HTMLElement;

/** Fill the open New journal entry dialog: one debit and one credit line. */
async function fillEntry(w: Flow, dlg: HTMLElement, mdy: string, debit: string, credit: string) {
  await typeDate(w, within(dlg).getAllByPlaceholderText('MM/DD/YYYY')[0]!, mdy);
  await w.user.click(within(dlg).getAllByRole('combobox')[0]!); await w.user.click(await screen.findByRole('option', { name: /^6100 · / }));
  await w.user.click(within(dlg).getAllByRole('combobox')[1]!); await w.user.click(await screen.findByRole('option', { name: /^1000 · / }));
  const money = within(dlg).getAllByPlaceholderText('0.00');
  await w.user.type(money[0]!, debit);
  await w.user.type(money[3]!, credit);
}

test('a journal entry is made from the New dialog and is refused while out of balance, posted, then corrected by a reversal', async (t) => {
  const w = await start(t, { name: 'Journal Co' });
  await newMenu(w, 'Journal entry');
  await screen.findByText('New journal entry');
  const dlg = w.dialog();
  assert.ok(btn('Post entry').disabled, 'an empty entry cannot be posted');
  await fillEntry(w, dlg, '05/04/2026', '25', '20');
  await shown(/Out of balance by 5\.00/);
  assert.ok(btn('Post entry').disabled, 'out of balance cannot be posted');
  await waitFor(() => { if (!btn('Post entry').title) throw new Error('no reason'); });
  assert.match(btn('Post entry').title, /equal/);
  assert.equal((await entries()).length, 0, 'nothing saved');
  // fix the credit
  const credit = within(dlg).getAllByPlaceholderText('0.00')[3] as HTMLInputElement;
  await w.user.clear(credit); await w.user.type(credit, '25');
  await shown('Balanced');
  await enabled(btn('Post entry'));
  await w.user.click(btn('Post entry'));
  await waitFor(async () => { if ((await entries()).length !== 1) throw new Error('not saved'); });
  const [e1] = await entries();
  assert.equal(e1.status, 'posted'); assert.equal(e1.date, '2026-05-04'); assert.equal(e1.totalDebit, '25');
  await waitFor(() => { if (w.dialog()) throw new Error('the dialog is still open'); });

  // the entry is on the Journal screen; Correct → Reverse only
  await w.go('Accounting', 'Journal');
  await w.user.click(await screen.findByText('05/04/2026', { selector: 'td' }));
  await screen.findByText('Correct this entry', { selector: 'button' });
  await w.user.click(btn('Correct this entry'));
  await shown('Reverse only');
  const rd = w.dialog();
  await waitFor(() => { if ((within(rd).getByText('Reverse only', { selector: 'button' }) as HTMLButtonElement).disabled) throw new Error('still checking'); });
  assert.equal((within(rd).getAllByPlaceholderText('MM/DD/YYYY')[0] as HTMLInputElement).value, '05/04/2026', 'the correction starts on the date of the entry it corrects');
  await typeDate(w, within(rd).getAllByPlaceholderText('MM/DD/YYYY')[0]!, '05/20/2026');
  await waitFor(() => { if ((within(rd).getByText('Reverse only', { selector: 'button' }) as HTMLButtonElement).disabled) throw new Error('not offered again'); });
  await w.user.click(within(rd).getByText('Reverse only', { selector: 'button' }));
  await waitFor(() => { if (!confirmDialog()) throw new Error('no confirmation'); });
  await w.user.click(within(confirmDialog()).getByText('Reverse', { selector: 'button' }));
  await waitFor(async () => { if ((await entries()).length !== 2) throw new Error('no reversal'); });
  const all = await entries();
  const rev = all.find((e) => e.reversalOf)!;
  assert.equal(rev.reversalOf, e1.id); assert.equal(rev.date, '2026-05-20'); assert.equal(rev.status, 'posted');
  assert.equal(all.find((e) => e.id === e1.id).reversedBy, rev.number);
  // the panel stays open after the reversal (it closes only when the person closes it): the entry in it says it was reversed, and so does the list
  // the list holds the reversed entry inside its reversal, closed until the chevron is pressed (the open panel covers the list, so it is reached by its label)
  const chevron = await screen.findByLabelText(/^Expand reversal/);
  await w.user.click(chevron);
  assert.ok((await screen.findAllByText(/reversed by/)).length >= 2, 'the open entry and the list both say it was reversed');
  await shown('reversal');
  assert.deepEqual(w.seenErrors, []);
});

test('a month with a draft cannot be closed; a closed month refuses a new entry on the screen; reopening needs a reason that reaches the audit trail', async (t) => {
  const w = await start(t, { name: 'Periods Co' });
  const lines = [{ accountId: w.acct('6100'), debit: '25', credit: '0', memo: '' }, { accountId: w.acct('1000'), debit: '0', credit: '25', memo: '' }];
  const draft = await api<any>('POST', '/api/entries', { date: '2026-05-05', memo: 'Draft in May', lines });
  await w.go('Accounting', 'Periods');
  await screen.findByText('2026-05');
  const closeBtn = () => document.querySelector('button[aria-label="Close 2026-05"]') as HTMLButtonElement;
  // 1: the draft stops the close, and the button says so
  await waitFor(() => { if (!closeBtn()?.disabled) throw new Error('still offered with a draft in the month'); });
  assert.match(closeBtn().title, /1 draft entry dated here must be posted or deleted first/);
  assert.equal((await api<any>('POST', '/api/periods/2026-05/close').catch((e) => e)).code, 'has_drafts', 'the engine refuses the same thing');
  // 2: once it is posted the button works, after a confirmation
  await api('POST', `/api/entries/${draft.id}/post`);
  await w.reload();
  await w.go('Accounting', 'Periods');
  await screen.findByText('2026-05');
  await waitFor(() => { if (closeBtn().disabled) throw new Error('still switched off'); });
  await w.user.click(closeBtn()); // nobody else is working here, so there is nothing to confirm with others
  await waitFor(async () => { if ((await api<any>('GET', '/api/periods?fy=2026')).periods.find((p: any) => p.key === '2026-05').status !== 'closed') throw new Error('not closed'); });
  await waitFor(() => { if (!screen.queryByText('Reopen…', { selector: 'button' })) throw new Error('the row does not show the month closed'); });

  // 3: a new entry dated in the closed month: the screen warns, offers no Post, and the engine agrees
  await newMenu(w, 'Journal entry');
  await screen.findByText('New journal entry');
  const dlg = w.dialog();
  await fillEntry(w, dlg, '05/20/2026', '10', '10');
  await screen.findAllByText(/This date is in a closed period/);
  await waitFor(() => { if (!btn('Post entry').disabled) throw new Error('Post is still offered'); });
  assert.match(btn('Post entry').title, /closed period/);
  const before = (await entries()).length;
  assert.equal((await api<any>('POST', '/api/entries', { date: '2026-05-20', memo: '', lines }).then(async (d) => api<any>('POST', `/api/entries/${d.id}/post`)).catch((e) => e)).code, 'period_closed');
  assert.equal((await entries()).filter((e) => e.status === 'posted').length, 1, `the engine posted nothing in the closed month (${before} entries before)`);
  await w.user.click(within(dlg).getByText('Cancel', { selector: 'button' }));
  // the draft the engine saved just above is not left behind in the closed month
  for (const d of (await entries()).filter((e) => e.status === 'draft')) await api('DELETE', `/api/entries/${d.id}`);

  // 4: reopen needs a reason, and it is written down
  await w.go('Accounting', 'Periods');
  await screen.findByText('Reopen…', { selector: 'button' });
  await w.user.click(btn('Reopen…'));
  const rd = await waitFor(() => { const d = w.dialog(); if (!d || !/Reopen 2026-05/.test(d.textContent ?? '')) throw new Error('no reason dialog'); return d; });
  assert.ok((within(rd).getByText('Reopen', { selector: 'button' }) as HTMLButtonElement).disabled, 'no reason, no reopen');
  await w.user.type(within(rd).getByPlaceholderText('Reason'), 'Late bank fee found');
  await enabled(within(rd).getByText('Reopen', { selector: 'button' }) as HTMLButtonElement, 'Reopen');
  await w.user.click(within(rd).getByText('Reopen', { selector: 'button' }));
  await waitFor(async () => { const p = (await api<any>('GET', '/api/periods?fy=2026')).periods.find((x: any) => x.key === '2026-05'); if (p.status !== 'open') throw new Error('not reopened'); if (p.reopenReason !== 'Late bank fee found') throw new Error('reason not kept'); });
  const trail = await api<any[]>('GET', '/api/audit');
  assert.ok(trail.some((a) => /reopen/i.test(JSON.stringify(a)) && /Late bank fee found/.test(JSON.stringify(a))), 'the audit trail has the reason');
  await shown(/reopened/);
  assert.deepEqual(w.seenErrors, []);
});

test('the year-end close shows the engine\'s blockers and offers no close while there are any', async (t) => {
  const w = await start(t, { name: 'Year Co' });
  await w.go('Accounting', 'Periods');
  await screen.findByText('Year-end close…', { selector: 'button' });
  const years = await api<any[]>('GET', '/api/fiscal-years');
  assert.ok(years.length > 0, JSON.stringify(years));
  const y = years.find((x) => x.blockers.length > 0);
  assert.ok(y, 'a year with a blocker exists (months not yet closed)');
  const card = (await screen.findByText('Fiscal years', { selector: 'b' })).closest('.card') as HTMLElement;
  const row = [...card.querySelectorAll('tbody tr')].find((tr) => (tr.textContent ?? '').includes(y.label))!;
  await w.user.click(within(row as HTMLElement).getByText('Year-end close…', { selector: 'button' }));
  for (const b of y.blockers) await shown(b.message);
  const closeYear = await screen.findByText(new RegExp(`^Close fiscal year ${y.label}`), { selector: 'button' }) as HTMLButtonElement;
  assert.ok(closeYear.disabled, 'no close while there are blockers');
  assert.equal((await api<any>('POST', `/api/fiscal-years/${y.startYear}/close`).catch((e) => e)).code, 'cannot_close_year', 'the engine refuses the same');
  assert.equal((await api<any[]>('GET', '/api/fiscal-years')).find((x) => x.startYear === y.startYear).closed, false);
});
