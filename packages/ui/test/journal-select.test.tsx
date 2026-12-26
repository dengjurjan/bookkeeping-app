// Selecting drafts on the Journal like files (click, Ctrl-click, Shift-click) and changing the account on all of them at once. Only drafts can be selected;
// each draft is saved with the editor's own call, so the engine's rules still apply to every one.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, btn, enabled, type Flow } from './flow.tsx';

const entries = () => api<any[]>('GET', '/api/entries');
const draft = (w: Flow, date: string, memo: string, debit: string) => api('POST', '/api/entries', { date, memo, lines: [{ accountId: w.acct('6100'), debit: '10', credit: '0', memo: '' }, { accountId: w.acct(debit), debit: '0', credit: '10', memo: '' }] });
const row = (memo: string) => screen.getByText(memo, { selector: 'td' }).closest('tr') as HTMLElement;
const ctrlClick = async (w: Flow, el: HTMLElement) => { await w.user.keyboard('{Control>}'); await w.user.click(el); await w.user.keyboard('{/Control}'); };
const selected = () => [...document.querySelectorAll('tr.selected td:nth-child(3)')].map((c) => c.textContent);

test('drafts are selected with click, Ctrl-click and Shift-click, posted entries are skipped, and the account changes on all of them', async (t) => {
  const w = await start(t, { name: 'Select Co' });
  for (const [d, m] of [['2026-05-01', 'one'], ['2026-05-02', 'two'], ['2026-05-03', 'three'], ['2026-05-04', 'four'], ['2026-05-05', 'five']] as const) await draft(w, d, m, '1000');
  const four = (await entries()).find((e) => e.memo === 'four');
  await api('POST', `/api/entries/${four.id}/post`);
  await w.go('Accounting', 'Journal');
  await shown('five');

  assert.ok(btn(/Change account/).disabled, 'nothing is selected yet');
  // a plain click selects that one draft; Ctrl-click adds another; both leave the slideout closed
  await w.user.click(row('one'));
  assert.deepEqual(selected(), ['one']);
  await ctrlClick(w, row('three'));
  assert.deepEqual(selected().sort(), ['one', 'three']);
  // a posted entry cannot be selected: Ctrl-click does nothing, and a range steps over it
  await ctrlClick(w, row('four'));
  assert.deepEqual(selected().sort(), ['one', 'three']);
  await w.user.click(row('two'));
  await w.user.keyboard('{Shift>}');
  await w.user.click(row('five'));
  await w.user.keyboard('{/Shift}');
  const shownRange = selected().sort();
  assert.ok(!shownRange.includes('four'), 'the posted entry is not in the range');
  assert.equal(shownRange.length, 3, 'two, three and five');
  assert.match(btn(/Change account/).textContent!, /\(3\)/);

  // change 6100 to 6200 on those three
  await w.user.click(btn(/Change account/));
  const dlg = w.dialog();
  const [from, to] = within(dlg).getAllByRole('combobox');
  await w.user.click(from!); await w.user.click(await screen.findByRole('option', { name: /^6100 · / }));
  await w.user.click(to!); await w.user.click(await screen.findByRole('option', { name: /^6200 · / }));
  await w.user.click(within(dlg).getByText(/^Change 3 entries/, { selector: 'button' }));
  await waitFor(async () => { if ((await entries()).filter((e) => e.lines.some((l: any) => l.accountId === w.acct('6200'))).length !== 3) throw new Error('not changed'); }, { timeout: 8000 });
  const after = await entries();
  for (const memo of ['two', 'three', 'five']) assert.ok(after.find((e) => e.memo === memo).lines.some((l: any) => l.accountId === w.acct('6200')), `${memo} moved`);
  for (const memo of ['one', 'four']) assert.ok(after.find((e) => e.memo === memo).lines.every((l: any) => l.accountId !== w.acct('6200')), `${memo} untouched`);
  assert.equal(after.find((e) => e.memo === 'four').status, 'posted');
  assert.ok(after.filter((e) => e.status === 'draft').every((e) => e.lines.length === 2), 'still two lines each');
  await waitFor(() => { if (w.dialog()) throw new Error('the dialog is still open'); });
});

test('a draft the engine refuses stays as it was and is named, while the others change', async (t) => {
  const w = await start(t, { name: 'Refuse Co' });
  await draft(w, '2026-05-01', 'alpha', '1000');
  await draft(w, '2026-05-02', 'beta', '1000');
  await w.go('Accounting', 'Journal');
  await shown('beta');
  await w.user.click(row('alpha'));
  await ctrlClick(w, row('beta'));
  await w.user.click(btn(/Change account/));
  const dlg = w.dialog();
  const [from, to] = within(dlg).getAllByRole('combobox');
  await w.user.click(from!); await w.user.click(await screen.findByRole('option', { name: /^6100 · / }));
  await w.user.click(to!); await w.user.click(await screen.findByRole('option', { name: /^6200 · / }));
  // alpha is changed by someone else after the list was read: its save is refused, beta's goes through
  const alpha = (await entries()).find((e) => e.memo === 'alpha');
  await api('PUT', `/api/entries/${alpha.id}`, { date: alpha.date, memo: 'alpha edited', baseRev: alpha.rev, lines: alpha.lines.map((l: any) => ({ accountId: l.accountId, debit: l.debit, credit: l.credit, memo: l.memo })) });
  await w.user.click(within(dlg).getByText(/^Change 2 entries/, { selector: 'button' }));
  await shown(/1 could not be changed and stay as they were/);
  const after = await entries();
  assert.ok(after.find((e) => e.memo === 'alpha edited').lines.every((l: any) => l.accountId !== w.acct('6200')), 'alpha untouched');
  assert.ok(after.find((e) => e.memo === 'beta').lines.some((l: any) => l.accountId === w.acct('6200')), 'beta changed');
});

test('All, Drafts and Posted: All first, the other two filter the same list, the search works on each, and an empty tab says so', async (t) => {
  const w = await start(t, { name: 'Drafts Co' });
  for (const [d, m] of [['2026-05-01', 'alpha'], ['2026-05-02', 'bravo'], ['2026-05-03', 'charlie']] as const) await draft(w, d, m, '1000');
  const bravo = (await entries()).find((e) => e.memo === 'bravo');
  await api('POST', `/api/entries/${bravo.id}/post`);
  await w.go('Accounting', 'Journal');
  await shown('charlie');
  const memos = () => [...document.querySelectorAll('.scrolltable tbody tr td:nth-child(3)')].map((c) => c.textContent).sort();
  const tab = (name: string) => screen.getByRole('tab', { name });
  assert.equal(tab('All (3)').getAttribute('aria-selected'), 'true', 'All is the default');
  assert.deepEqual(memos(), ['alpha', 'bravo', 'charlie']);
  const postAll = () => screen.queryByText(/^Post all/, { selector: 'button' });
  assert.equal(postAll(), null, 'Post all belongs to the Drafts tab');
  await w.user.click(tab('Drafts (2)'));
  assert.deepEqual(memos(), ['alpha', 'charlie']);
  assert.ok(postAll());
  await w.user.click(tab('Posted (1)'));
  assert.equal(postAll(), null);
  assert.deepEqual(memos(), ['bravo']);
  await w.user.type(screen.getByLabelText('Search journal entries'), 'bra');
  assert.deepEqual(memos(), ['bravo']);
  for (const n of ['All (1)', 'Drafts (0)', 'Posted (1)']) assert.ok(tab(n), `the tabs count what is left: ${n}`);
  await w.user.clear(screen.getByLabelText('Search journal entries'));
  for (const e of (await entries()).filter((x) => x.status === 'draft')) await api('POST', `/api/entries/${e.id}/post`);
  await w.go('Accounting', 'Periods'); await w.go('Accounting', 'Journal');
  await shown('charlie');
  await w.user.click(tab('Drafts (0)'));
  await shown('No drafts waiting.');
  await w.user.click(tab('Posted (3)'));
  assert.deepEqual(memos(), ['alpha', 'bravo', 'charlie']);
});

test('Post all posts only the drafts the search leaves', async (t) => {
  const w = await start(t, { name: 'Narrow Co' });
  for (const [d, m] of [['2026-05-01', 'alpha'], ['2026-05-02', 'bravo'], ['2026-05-03', 'bravissimo']] as const) await draft(w, d, m, '1000');
  await w.go('Accounting', 'Journal');
  await shown('alpha');
  await w.user.click(screen.getByRole('tab', { name: 'Drafts (3)' }));
  await w.user.type(screen.getByLabelText('Search journal entries'), 'brav');
  await w.user.click(await waitFor(() => screen.getByText('Post all (2)', { selector: 'button' })));
  await shown(/1 other draft is hidden by your search or filters and will not be posted/);
  await w.user.click(within(screen.getByRole('dialog')).getByRole('button', { name: /^(OK|Yes|Post|Confirm)/ }));
  await waitFor(async () => assert.deepEqual((await entries()).filter((e) => e.status === 'draft').map((e) => e.memo), ['alpha']));
});
