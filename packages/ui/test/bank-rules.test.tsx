// KP-12 part A on screen: a line whose entry was reversed is flagged and can be released; matching rules are made, ordered and used by the
// suggestions, and say which rule fired. Through the real screens and engine.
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
  const e = await startEngine((ws) => { ws.create({ name: 'Rules Co', owner: ADMIN }); ws.close(); });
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
  const statement = await api<any>('POST', '/api/bank/statements', { accountId: acct('1000'), filename: 'may.csv', csv: FILE, mapping: MAP, openingBalance: '0.00' });
  const restart = async () => { cleanup(); render(<><App /><Toaster /><StepUpHost /></>); await screen.findAllByTitle('Dashboard', {}, { timeout: 10000 }); };
  const openBank = async () => {
    await user.click((await screen.findAllByTitle('Accounting'))[0]);
    await user.click(within(await screen.findByRole('group', { name: 'Accounting' })).getByText('Bank'));
  };
  return { user, acct, statement, restart, openBank };
}

test('a line whose entry was reversed shows on the dashboard and on the line, and Release puts it back to waiting', async (t) => {
  const { user, acct, statement, restart } = await start(t);
  const lines = (await api<any>('GET', `/api/bank/lines?statementId=${statement.id}`)).lines;
  const fee = lines.find((l: any) => l.amount === '-12');
  const drafted = await api<any>('POST', `/api/bank/lines/${fee.id}/code`, { accountId: acct('6700') });
  await api('POST', `/api/entries/${drafted.entry.id}/post`, {});
  await api('POST', `/api/entries/${drafted.entry.id}/reverse`, {});
  await restart();
  await shown(/bank line whose entry was reversed/);
  await user.click(screen.getAllByText('Open bank', { selector: 'button' })[0]!);
  await shown('BANK FEE');
  await shown('Entry reversed');
  assert.ok(screen.getByText('Release line', { selector: 'button' }));
  assert.equal(screen.queryAllByText('Undo', { selector: 'button' }).length, 0, 'a flagged line offers Release, which is its own clear action, not Undo');
  await user.click(screen.getByText('Release line', { selector: 'button' }));
  await shown('Released.');
  await gone('Entry reversed');
  const after = (await api<any>('GET', `/api/bank/lines?statementId=${statement.id}`)).lines.find((l: any) => l.id === fee.id);
  assert.equal(after.state, 'new');
  assert.equal(after.entry, null);
  assert.ok((await screen.findAllByText('Make entry', { selector: 'button' })).length >= 1);
});

test('a matching rule is added, listed, and the suggestions say it fired; nothing is made until the person applies', async (t) => {
  const { user, statement, openBank } = await start(t);
  await openBank();
  await user.click(await screen.findByText('Matching rules', { selector: 'button' }));
  await shown(/No rules yet/);
  await user.click(screen.getByText('New rule', { selector: 'button' }));
  const dialog = await screen.findByRole('dialog', { name: 'New matching rule' });
  await user.type(within(dialog).getByLabelText('Name'), 'Fuel stops');
  await user.type(within(dialog).getByLabelText('Text'), 'shell oil');
  assert.equal((within(dialog).getByText('Add rule', { selector: 'button' }) as HTMLButtonElement).disabled, true, 'an account must be chosen');
  await user.click(within(dialog).getByLabelText('Account to suggest'));
  await user.click(await screen.findByRole('option', { name: /6700 Bank Fees/ }));
  await user.click(within(dialog).getByText('Add rule', { selector: 'button' }));
  await shown('Rule added.');
  await shown('Fuel stops');
  await shown(/When the description contains “shell oil”/);
  // the engine holds it
  const rules = await api<any[]>('GET', '/api/bank/rules');
  assert.equal(rules.length, 1);
  // a pattern typed as text is only text
  await user.click(screen.getByText('New rule', { selector: 'button' }));
  const d2 = await screen.findByRole('dialog', { name: 'New matching rule' });
  await user.type(within(d2).getByLabelText('Name'), 'Everything');
  await user.type(within(d2).getByLabelText('Text'), '.*');
  await user.click(within(d2).getByLabelText('Account to suggest'));
  await user.click(await screen.findByRole('option', { name: /6800 Travel/ }));
  await user.click(within(d2).getByText('Add rule', { selector: 'button' }));
  await shown('Everything');
  // order: the second goes above the first
  await user.click(screen.getByLabelText('Move Everything up'));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/bank/rules'))[0].name !== 'Everything') throw new Error('not moved yet'); }, { timeout: 8000 });
  await waitFor(() => { if ((screen.getByLabelText('Move Everything up') as HTMLButtonElement).disabled === false) throw new Error('the list has not been redrawn'); }, { timeout: 8000 });
  await user.click(screen.getByLabelText('Move Everything down'));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/bank/rules'))[0].name !== 'Fuel stops') throw new Error('not moved back yet'); }, { timeout: 8000 });
  // back to the statements, open the lines, ask for suggestions
  await user.click(screen.getByText('← Back', { selector: 'button' }));
  await user.click(await screen.findByText('Lines', { selector: 'button.btn' }));
  await user.click(await screen.findByText('Suggest entries', { selector: 'button' }));
  await shown(/Your rule “Fuel stops”/);
  assert.ok(screen.getAllByText('Rule').length >= 1);
  const before = (await api<any>('GET', `/api/bank/lines?statementId=${statement.id}`)).lines.filter((l: any) => l.state !== 'new');
  assert.equal(before.length, 0, 'suggesting decided nothing');
  assert.equal((await api<any[]>('GET', '/api/entries')).length, 0, 'and made no entry');
});

test('a rule can be turned off and deleted, and a rule whose account was archived says it cannot suggest', async (t) => {
  const { user, acct, openBank } = await start(t);
  await api('POST', '/api/accounts', { code: '6999', name: 'Old costs', type: 'expense' });
  const old = (await api<any[]>('GET', '/api/accounts')).find((a) => a.code === '6999');
  await api('POST', '/api/bank/rules', { name: 'Old rule', matchKind: 'contains', text: 'old shop', direction: 'any', accountId: old.id });
  await api('POST', '/api/bank/rules', { name: 'Fees', matchKind: 'starts_with', text: 'bank fee', direction: 'out', accountId: acct('6700') });
  await api('POST', `/api/accounts/${old.id}/archive`, {});
  await openBank();
  await user.click(await screen.findByText('Matching rules', { selector: 'button' }));
  await shown('Old rule');
  await shown('Cannot suggest');
  await user.click(screen.getByLabelText('Turn Fees off'));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/bank/rules')).find((r) => r.name === 'Fees').active) throw new Error('still on'); }, { timeout: 8000 });
  await shown('Off');
  await user.click(screen.getByLabelText('Delete Old rule'));
  await user.click(within(await screen.findByRole('dialog')).getByText('Delete', { selector: 'button' }));
  await gone('Old rule');
  assert.equal((await api<any[]>('GET', '/api/bank/rules')).length, 1);
});
