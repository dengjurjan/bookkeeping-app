// KP-2 on screen: under the receivables aging a hand-posted balance is named; "Move onto customers" lists the hand entries, takes who owns it, shows
// the engine's before/after proof on a second step, and only then (the proof ties) moves it. The aging then agrees with the books, and the
// clearing can be voided from the same panel. A viewer sees the balance but cannot move it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ADMIN, startEngine } from './harness.tsx';
import { render, screen, waitFor, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { App } from '../src/App.tsx';
import { api } from '../src/api.ts';
import { appAdmin } from '../src/appAdmin.ts';
import { Toaster } from '../src/Toast.tsx';
import { StepUpHost } from '../src/StepUp.tsx';

const shown = (text: string | RegExp) => waitFor(() => { if (!screen.queryByText(text)) throw new Error(`"${String(text)}" is not on screen`); }, { timeout: 8000 });

/** What an old file holds: manual entries whose line sits on the receivables account (the safeguards are lifted for the statement and put back as they were). */
function handPost(db: any, amount: string) {
  const acct = (c: string) => db.prepare('SELECT id FROM accounts WHERE code = ?').get(c).id as string;
  const ar = db.prepare('SELECT receivables_account_id AS a FROM company_settings').get().a as string;
  const n = Number(amount) * 1_000_000;
  const id = `hand-${amount}`;
  db.prepare("INSERT INTO journal_entries(id, date, memo, status, source, created_by, device_id, created_at) VALUES (?, '2026-02-10', ?, 'draft', 'manual', 'user-owner', 'd', '2026-02-10T00:00:00.000Z')").run(id, `Old receivable ${amount}`);
  db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (?, ?, 1, ?, ?, 0, '')").run(`${id}a`, id, acct('1000'), n);
  db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit, memo) VALUES (?, ?, 2, ?, 0, ?, '')").run(`${id}b`, id, acct('4000'), n);
  db.prepare("UPDATE journal_entries SET status = 'posted', number = (SELECT COALESCE(MAX(number), 0) + 1 FROM journal_entries), posted_at = 'x', posted_by = 'user-owner' WHERE id = ?").run(id);
  const names = ['lines_control_accounts_update', 'lines_posted_no_update'];
  const sql = names.map((x) => db.prepare("SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = ?").get(x).sql as string);
  for (const x of names) db.exec(`DROP TRIGGER ${x}`);
  db.prepare('UPDATE journal_lines SET account_id = ? WHERE id = ?').run(ar, `${id}a`);
  for (const q of sql) db.exec(q);
}

/** Opens the company file the test made, as someone with the file could, to leave in it what an old file holds. */
async function withCompanyFile(dir: string, fn: (db: any) => void) {
  const find = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = join(d, n); return statSync(p).isDirectory() ? find(p) : n.endsWith('.books') ? [p] : []; });
  const file = find(dir)[0];
  const { openDb } = await import(/* @vite-ignore */ new URL('../../engine/src/db.ts', import.meta.url).pathname);
  const db = openDb(file);
  try { fn(db); } finally { db.close(); }
}

async function signIn(user: ReturnType<typeof userEvent.setup>) {
  await user.type(await screen.findByLabelText('Username'), ADMIN.username);
  await user.type(screen.getByLabelText('Password'), ADMIN.password);
  await user.click(screen.getByText('Sign in', { selector: 'button' }));
  await shown('Choose a company');
  await user.click(await screen.findByText('Open', { selector: 'button' }));
  await screen.findAllByTitle('Dashboard', {}, { timeout: 10000 });
}
async function openAging(user: ReturnType<typeof userEvent.setup>) {
  if (!screen.queryByText('All reports')) await user.click(await screen.findByTitle('Reports'));
  await user.click(await screen.findByText('All reports'));
  await user.click(await screen.findByText('Receivables aging', { selector: 'b' }));
  await shown('Proof that it ties to the books');
}

test('a hand-posted receivable is named under the aging, moved onto a customer after the proof ties, and voided again', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Hand Co', owner: ADMIN }); ws.close(); });
  await withCompanyFile(e.dir, (db) => { handPost(db, '1000'); handPost(db, '250'); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await signIn(user);
  const alice = await api<any>('POST', '/api/customers', { name: 'Alice Ltd' });
  await openAging(user);
  await shown(/is not owned by any customer/);
  await user.click(await screen.findByText('Move onto customers…', { selector: 'button' }));
  const dialog = await screen.findByRole('dialog', { name: 'Move onto customers' });
  const inDialog = within(dialog);
  // nothing is possible before the choices are made
  assert.equal((inDialog.getByText('Check before and after', { selector: 'button' }) as HTMLButtonElement).disabled, true);
  await user.click(inDialog.getByLabelText(/Choose entry \d+ Old receivable 1000/));
  await user.type(inDialog.getByLabelText('Reason'), 'Brought forward from the old books');
  await user.click(inDialog.getByRole('combobox', { name: 'customer 1' }));
  await user.click(await screen.findByRole('option', { name: 'Alice Ltd' }));
  await user.click(await inDialog.findByText('All', { selector: 'button' }));
  assert.equal((inDialog.getByLabelText('Amount 1') as HTMLInputElement).value, '1000');
  await waitFor(() => { if ((inDialog.getByText('Check before and after', { selector: 'button' }) as HTMLButtonElement).disabled) throw new Error('the engine has not said it is valid yet'); }, { timeout: 8000 });
  // an amount that does not match is refused in the engine's own words, and the second step stays shut
  await user.clear(inDialog.getByLabelText('Amount 1')); await user.type(inDialog.getByLabelText('Amount 1'), '900');
  await waitFor(() => { if (!inDialog.queryByText(/add up to 900 but the balance being moved is 1000/)) throw new Error('no plain message yet'); }, { timeout: 8000 });
  assert.equal((inDialog.getByText('Check before and after', { selector: 'button' }) as HTMLButtonElement).disabled, true);
  await user.clear(inDialog.getByLabelText('Amount 1')); await user.type(inDialog.getByLabelText('Amount 1'), '1000');
  await waitFor(() => { if ((inDialog.getByText('Check before and after', { selector: 'button' }) as HTMLButtonElement).disabled) throw new Error('not valid yet'); }, { timeout: 8000 });
  await user.click(inDialog.getByText('Check before and after', { selector: 'button' }));
  const proof = await screen.findByRole('table', { name: 'Before and after' });
  assert.ok(within(proof).getByText('Total assets')); assert.ok(within(proof).getByText(/Clearing account 4990/));
  assert.ok(await screen.findByText('ties', { selector: '.chip' }));
  await user.click(screen.getByText('Move the receivables balance', { selector: 'button' }));
  await shown(/was moved onto customers/);
  // the engine now agrees with the screen
  const customer = await api<any>('GET', `/api/customers/${alice.id}`);
  assert.equal(customer.owes, '1000');
  const clr = await api<any[]>('GET', '/api/control-clearings');
  assert.equal(clr.length, 1); assert.equal(clr[0].label, 'CLR-0001');
  // the panel lists it and offers the void
  await shown('CLR-0001');
  await user.click(await screen.findByText('Void…', { selector: 'button' }));
  await user.type(await screen.findByPlaceholderText('Reason'), 'Chose the wrong entries');
  await user.click(screen.getByText('Void', { selector: 'button.primary' }));
  await shown(/CLR-0001 voided/);
  const after = await api<any[]>('GET', '/api/control-clearings');
  assert.equal(after[0].status, 'voided');
  assert.equal((await api<any>('GET', `/api/customers/${alice.id}`)).owes, '0');
});

test('with nothing posted by hand the panel is not there, and the call says there is nothing to clear', async (t) => {
  const e = await startEngine((ws) => { ws.create({ name: 'Clean Co', owner: ADMIN }); ws.close(); });
  t.after(async () => { cleanup(); appAdmin.clear(); sessionStorage.clear(); await e.close(); });
  const user = userEvent.setup({ delay: null });
  render(<><App /><Toaster /><StepUpHost /></>);
  await signIn(user);
  const o = await api<any>('GET', '/api/control-clearings/options?side=receivable');
  assert.equal(o.unassigned, '0'); assert.equal(o.handLines.length, 0);
  await openAging(user);
  assert.ok(!screen.queryByText('Hand-posted balance'), 'no panel when nothing was posted by hand');
  // the rights sit in the engine (engine/test/control-clearing.test.ts); here the plain refusal of an empty request comes through the route
  await assert.rejects(() => api('POST', '/api/control-clearings', { side: 'receivable', date: '2026-01-01', mode: 'residual', expectedAmount: '0', reason: 'x', documents: [{ partyId: 'nobody', amount: '1' }] }), /./);
});
