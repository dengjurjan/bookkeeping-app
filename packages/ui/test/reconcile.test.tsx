// KP-12 part B on screen: Bank, Reconcile. A person starts a reconciliation, ticks lines, sees the difference, finishes only at zero, reads the report and
// undoes with a reason. Through the real screens and engine.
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

process.env.BOOKS_NO_AI = '1';
const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });
const gone = (text: string | RegExp) => waitFor(() => { if (screen.queryByText(text)) throw new Error(`"${String(text)}" is still on screen`); }, { timeout: 8000 });

const FILE = ['Date,Description,Amount,Balance', '2026-05-02,Opening deposit,1000.00,1000.00', '2026-05-09,SHELL OIL 5512,-80.50,919.50', '2026-05-20,BANK FEE,-12.00,907.50'].join('\n');
const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' };

async function start(t: any) {
  const e = await startEngine((ws) => { ws.create({ name: 'Recon Co', owner: ADMIN }); ws.close(); });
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
  const acct = (c: string) => accounts.find((a) => a.code === c).id as string;
  const move = async (date: string, amount: number, memo: string) => {
    const abs = String(Math.abs(amount));
    const d = await api<any>('POST', '/api/entries', { date, memo, lines: [{ accountId: acct('1000'), debit: amount > 0 ? abs : '0', credit: amount > 0 ? '0' : abs }, { accountId: acct(amount > 0 ? '3000' : '6700'), debit: amount > 0 ? '0' : abs, credit: amount > 0 ? abs : '0' }] });
    await api('POST', `/api/entries/${d.id}/post`, {});
    return d.id as string;
  };
  const openReconcile = async () => {
    await user.click((await screen.findAllByTitle('Accounting'))[0]);
    await user.click(within(await screen.findByRole('group', { name: 'Accounting' })).getByText('Bank'));
    await user.click(await screen.findByText('Reconcile', { selector: 'button' }));
    await shown('No reconciliations yet.');
  };
  return { user, acct, move, openReconcile };
}

test('start, tick, see the difference, finish only at zero, read the report, and undo with a reason', async (t) => {
  const { user, move, openReconcile } = await start(t);
  await move('2026-05-02', 1000, 'Opening deposit');
  await move('2026-05-09', -80.5, 'Shell fuel');
  await move('2026-05-20', -12, 'Bank fee');
  await openReconcile();
  await user.click(screen.getByText('Start reconciliation', { selector: 'button' }));
  const dialog = await screen.findByRole('dialog', { name: 'Start reconciliation' });
  await user.click(within(dialog).getByLabelText('Bank or cash account'));
  await user.click(await screen.findByRole('option', { name: /1000 Cash and Bank/ }));
  await user.type(await within(dialog).findByLabelText('Statement ending date'), '05/31/2026');
  await user.tab();
  await user.type(within(dialog).getByLabelText('Statement ending balance'), '907.50');
  assert.ok(within(dialog).getByLabelText('Opening balance (first time only)'), 'the first reconciliation of an account asks for an opening balance');
  await user.click(within(dialog).getByText('Start', { selector: 'button' }));
  await shown('Reconciliation started.');
  await shown('Difference');
  // nothing ticked: the difference is the whole statement balance and Finish is not offered
  const finish = () => screen.getByText('Finish…', { selector: 'button' }) as HTMLButtonElement;
  assert.equal(finish().disabled, true);
  const figures = screen.getByLabelText('Reconciliation figures');
  assert.equal(within(figures).getAllByText('907.50').length, 2, 'the difference starts as the whole statement balance');
  await user.click(screen.getByLabelText(/Cleared: .*Opening deposit/));
  await user.click(screen.getByLabelText(/Cleared: .*Shell fuel/));
  await waitFor(() => { if (!within(screen.getByLabelText('Reconciliation figures')).queryByText('919.50')) throw new Error('cleared figure not updated'); }, { timeout: 8000 });
  assert.equal(finish().disabled, true, 'a difference of 12.00 cannot be finished');
  await user.click(screen.getByLabelText(/Cleared: .*Bank fee/));
  await shown('Difference is zero');
  await waitFor(() => { if (finish().disabled) throw new Error('Finish is still disabled'); }, { timeout: 8000 });
  await user.click(finish());
  const fd = await screen.findByRole('dialog', { name: 'Finish reconciliation' });
  await user.click(within(fd).getByText('Finish reconciliation', { selector: 'button' }));
  await shown('Reconciliation finished.');
  await shown(/finished and frozen/);
  assert.equal((screen.getByLabelText(/Cleared: .*Bank fee/) as HTMLInputElement).disabled, true, 'a finished reconciliation cannot be edited');
  const recs = await api<any[]>('GET', '/api/reconciliations');
  assert.deepEqual([recs.length, recs[0].status, recs[0].difference], [1, 'finished', '0']);
  // the report
  await user.click(screen.getByText('Report', { selector: 'button' }));
  await shown('Bank reconciliation report');
  assert.ok(screen.getByText('Print', { selector: 'button' }));
  assert.ok(screen.getByText('Export CSV', { selector: 'button' }));
  assert.ok(screen.getByText('Total cleared'));
  await user.click(screen.getByText('← Back', { selector: 'button' }));
  // undo needs a reason
  await user.click(await screen.findByText('Undo…', { selector: 'button' }));
  const undo = await screen.findByRole('dialog', { name: 'Undo reconciliation' });
  assert.equal((within(undo).getByText('Undo reconciliation', { selector: 'button' }) as HTMLButtonElement).disabled, true);
  await user.type(within(undo).getByPlaceholderText('Reason'), 'Wrong statement chosen');
  await user.click(within(undo).getByText('Undo reconciliation', { selector: 'button' }));
  await shown('Reconciliation undone.');
  const after = await api<any[]>('GET', '/api/reconciliations');
  assert.deepEqual([after[0].status, after[0].undoReason], ['undone', 'Wrong statement chosen']);
});

test('a statement line of the same amount is suggested, the suggested lines are ticked only when the person presses the button', async (t) => {
  const { user, acct, move, openReconcile } = await start(t);
  await api('POST', '/api/bank/statements', { accountId: acct('1000'), filename: 'may.csv', csv: FILE, mapping: MAP, openingBalance: '0.00' });
  await move('2026-05-02', 1000, 'Opening deposit');
  await move('2026-05-09', -80.5, 'Shell fuel');
  await move('2026-05-18', -33, 'Not on the statement');
  await openReconcile();
  await user.click(screen.getByText('Start reconciliation', { selector: 'button' }));
  const dialog = await screen.findByRole('dialog', { name: 'Start reconciliation' });
  await user.click(within(dialog).getByLabelText('Bank or cash account'));
  await user.click(await screen.findByRole('option', { name: /1000 Cash and Bank/ }));
  // the statement's closing balance and last date are what the boxes start with
  await waitFor(() => { const v = (within(dialog).getByLabelText('Statement ending balance') as HTMLInputElement).value; if (v !== '907.5') throw new Error(`not filled yet: "${v}" ${JSON.stringify(dialog.textContent)}`); }, { timeout: 8000 });
  assert.equal((within(dialog).getByLabelText('Statement ending date') as HTMLInputElement).value.length > 0, true);
  await user.click(within(dialog).getByText('Start', { selector: 'button' }));
  await shown('Reconciliation started.');
  const suggestedButton = await screen.findByText(/Tick 2 suggested/, { selector: 'button' });
  const before = await api<any[]>('GET', '/api/reconciliations');
  assert.equal(before[0].clearedCount, 0, 'nothing is ticked by itself');
  await user.click(suggestedButton);
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/reconciliations'))[0].clearedCount !== 2) throw new Error('not ticked yet'); }, { timeout: 8000 });
  assert.equal((screen.getByLabelText(/Cleared: .*Not on the statement/) as HTMLInputElement).checked, false);
  // the difference is the 12.00 fee and the 33.00 line that the statement does not show: it cannot be finished
  await gone(/Tick 2 suggested/);
  assert.equal((screen.getByText('Finish…', { selector: 'button' }) as HTMLButtonElement).disabled, true);
});

test('a reconciliation can be discarded, and a refusal from the engine is shown in plain words', async (t) => {
  const { user, move, openReconcile } = await start(t);
  await move('2026-05-02', 100, 'Deposit');
  await openReconcile();
  await user.click(screen.getByText('Start reconciliation', { selector: 'button' }));
  const dialog = await screen.findByRole('dialog', { name: 'Start reconciliation' });
  await user.click(within(dialog).getByLabelText('Bank or cash account'));
  await user.click(await screen.findByRole('option', { name: /1000 Cash and Bank/ }));
  await user.type(await within(dialog).findByLabelText('Statement ending date'), '01/01/2099');
  await user.tab();
  await user.type(within(dialog).getByLabelText('Statement ending balance'), '100');
  await user.click(within(dialog).getByText('Start', { selector: 'button' }));
  await shown(/in the future/);
  await user.clear(within(dialog).getByLabelText('Statement ending date'));
  await user.type(within(dialog).getByLabelText('Statement ending date'), '05/31/2026');
  await user.tab();
  await user.click(within(dialog).getByText('Start', { selector: 'button' }));
  await shown('Reconciliation started.');
  await user.click(await screen.findByText('Discard', { selector: 'button' }));
  await user.click(await screen.findByText('Discard', { selector: 'dialog button, [role="dialog"] button' }));
  await shown('Reconciliation discarded.');
  assert.equal((await api<any[]>('GET', '/api/reconciliations')).length, 0);
});
