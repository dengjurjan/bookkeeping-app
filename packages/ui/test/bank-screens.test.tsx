// MI-113: the bank screens the earlier tests left out, through the real screens and the real engine: the import wizard (a file whose balances do not add up is
// refused and nothing is kept; a good one is imported and posts nothing), and the decisions on a line (match to a payment, make a draft entry, ignore with a
// reason, undo). A viewer is offered none of them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, btn, type Flow } from './flow.tsx';

process.env.BOOKS_NO_AI = '1';
const CSV = ['Date,Description,Amount,Balance', '2026-05-02,Opening deposit,1000.00,1000.00', '2026-05-09,SHELL OIL 5512,-80.50,919.50', '2026-05-20,BANK FEE,-12.00,907.50'].join('\n');
const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' };
const newMenu = async (w: Flow, label: string) => { await w.user.click((await screen.findAllByTitle('New'))[0]!); await w.user.click(await screen.findByRole('menuitem', { name: label })); };
const openBank = async (w: Flow) => { await w.go('Accounting', 'Bank'); };
const lines = async (id?: string) => (await api<any>('GET', `/api/bank/lines${id ? `?statementId=${id}` : ''}`)).lines as any[];
const csvFile = (name: string, text: string) => new File([text], name, { type: 'text/csv' });

test('the import wizard: a closing balance that does not match is refused and nothing is kept; the right one imports the lines and posts nothing', async (t) => {
  const w = await start(t);
  await newMenu(w, 'Bank statement import');
  await shown('Import a statement');
  // nothing chosen: the first Next says what is missing, and no request is made
  await w.user.click(btn('Next: preview'));
  await shown(/Some fields need attention before the statement can be previewed/);
  await w.pick('Account', /^1000 /);
  await w.user.upload(document.querySelector('input[type=file]') as HTMLInputElement, csvFile('may.csv', CSV));
  await screen.findByText('How to read the file');
  await w.user.type(await screen.findByLabelText('Opening balance'), '0.00');
  await w.user.type(screen.getByLabelText('Closing balance'), '999.00');
  await w.user.click(btn('Next: preview'));
  await shown(/This file cannot be imported yet/);
  assert.equal((await api<any[]>('GET', '/api/bank/statements')).length, 0, 'a refused file keeps nothing');
  assert.equal(btn('Next: import').disabled, true);
  // the right closing balance
  await w.user.click(btn('Back: file'));
  const closing = await screen.findByLabelText('Closing balance');
  await w.user.clear(closing); await w.user.type(closing, '907.50');
  await w.user.click(btn('Next: preview'));
  // the checks pass, so the wizard goes on by itself to the last step: the figures to compare, and the import
  await shown(/It adds up: opening balance plus the lines equals the closing balance/);
  assert.equal((await api<any[]>('GET', '/api/bank/statements')).length, 0, 'the preview saves nothing');
  await shown(/Ready to import/);
  assert.equal(btn('Import the statement').disabled, true, 'the person must say the figures match their statement');
  await w.user.click(screen.getByLabelText(/The opening balance, closing balance and period match my statement/));
  await w.user.click(btn('Import the statement'));
  await screen.findByRole('heading', { name: 'Lines of may.csv' });
  const st = (await api<any[]>('GET', '/api/bank/statements'))[0];
  assert.deepEqual([st.filename, st.lineCount], ['may.csv', 3]);
  assert.deepEqual((await lines(st.id)).map((l) => [l.amount, l.state]).sort(), [['-12', 'new'], ['-80.5', 'new'], ['1000', 'new']]);
  assert.equal((await api<any[]>('GET', '/api/entries')).length, 0, 'importing posts nothing');
  // the same file again: the engine names the overlap and the screen shows the skip choice
  await w.user.click(btn('← Back'));
  await newMenu(w, 'Bank statement import');
  await w.pick('Account', /^1000 /);
  await w.user.upload(document.querySelector('input[type=file]') as HTMLInputElement, csvFile('may-again.csv', CSV));
  await w.user.type(await screen.findByLabelText('Opening balance'), '0.00'); await w.user.type(screen.getByLabelText('Closing balance'), '907.50');
  await w.user.click(btn('Next: preview'));
  await shown(/This file cannot be imported yet/);
  assert.ok(screen.getByText(/Skip lines already imported from an overlapping statement/));
  assert.equal((await api<any[]>('GET', '/api/bank/statements')).length, 1);
});

test('decisions on a line: match to a payment, a draft entry, ignore with a reason, and undo; each shows and the engine holds it', async (t) => {
  const w = await start(t);
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const i = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: '2026-05-01', lines: [{ description: 'Service', quantity: '1', unitPrice: '1000', revenueAccountId: w.acct('4000'), taxRateId: null }] });
  await api('POST', `/api/invoices/${i.id}/post`);
  const pay = await api<any>('POST', '/api/payments', { customerId: cust.id, date: '2026-05-02', method: 'check', accountId: w.acct('1000'), amount: '1000', allocations: [{ invoiceId: i.id, amount: '1000' }] });
  const st = await api<any>('POST', '/api/bank/statements', { accountId: w.acct('1000'), filename: 'may.csv', csv: CSV, mapping: MAP, openingBalance: '0.00' });
  await w.reload();
  await openBank(w);
  await w.user.click(await screen.findByText('Lines', { selector: 'button.btn' }));
  await screen.findByRole('heading', { name: 'Lines of may.csv' });
  await screen.findByText('Opening deposit');
  const row = (text: string) => screen.getByText(text).closest('tr') as HTMLElement;
  // match the deposit to the payment already recorded
  await w.user.click(within(row('Opening deposit')).getByText('Match', { selector: 'button' }));
  const panel = (await screen.findByText(/Posted customer payments/)).closest('div')!.parentElement as HTMLElement;
  await w.user.click(await within(panel).findByText('Match', { selector: 'button' }));
  await waitFor(async () => { if ((await lines(st.id)).find((l) => l.amount === '1000').state === 'new') throw new Error('not matched'); });
  assert.equal((await lines(st.id)).find((l) => l.amount === '1000').state, 'matched');
  assert.equal((await api<any[]>('GET', '/api/entries')).filter((e) => e.status === 'draft').length, 0, 'matching makes no entry');
  // a draft entry for the fuel line, against an expense account
  await w.user.click(within(row('SHELL OIL 5512')).getByText('Make entry', { selector: 'button' }));
  const make = await screen.findByText('Make the draft', { selector: 'button' });
  assert.equal((make as HTMLButtonElement).disabled, true, 'no account, no draft');
  await w.user.click(screen.getByRole('combobox'));
  await w.user.click(await screen.findByRole('option', { name: /^6700 / }));
  await w.user.click(make);
  await shown(/Entry #|Draft|Entry \(draft\)/);
  const fuel = (await lines(st.id)).find((l) => l.amount === '-80.5');
  assert.equal(fuel.state, 'drafted');
  const drafts = (await api<any[]>('GET', '/api/entries')).filter((e) => e.status === 'draft');
  assert.equal(drafts.length, 1, 'one draft, not posted');
  // ignore the fee, only with a reason
  await w.user.click(within(row('BANK FEE')).getByText('Ignore', { selector: 'button' }));
  const ignore = await screen.findByText('Ignore', { selector: 'button.primary' });
  assert.equal((ignore as HTMLButtonElement).disabled, true);
  await w.user.type(screen.getByPlaceholderText('Reason'), 'bank error, refunded next month');
  await w.user.click(ignore);
  await waitFor(async () => { if ((await lines(st.id)).find((l) => l.amount === '-12').state !== 'ignored') throw new Error('not ignored'); });
  assert.match(JSON.stringify((await lines(st.id)).find((l) => l.amount === '-12')), /bank error, refunded next month/);
  // undo the ignore: the line waits again
  await w.user.click(within(row('BANK FEE')).getByLabelText('Undo'));
  await waitFor(async () => { if ((await lines(st.id)).find((l) => l.amount === '-12').state !== 'new') throw new Error('not undone'); });
  assert.equal(pay.status, 'posted');
  assert.deepEqual(w.seenErrors, []);
});

test('a viewer on Bank: no import, no decisions, and the engine refuses the same', async (t) => {
  const w = await start(t);
  const st = await api<any>('POST', '/api/bank/statements', { accountId: w.acct('1000'), filename: 'may.csv', csv: CSV, mapping: MAP, openingBalance: '0.00' });
  await w.addUser('vera', 'viewer');
  await w.asUser('vera');
  await openBank(w);
  await w.user.click(await screen.findByText('Lines', { selector: 'button.btn' }));
  await screen.findByRole('heading', { name: 'Lines of may.csv' });
  await screen.findByText('Opening deposit');
  for (const label of ['Match', 'Make entry', 'Ignore']) for (const b of screen.getAllByText(label, { selector: 'button' })) assert.equal((b as HTMLButtonElement).disabled, true, `${label} is switched off`);
  const first = (await lines(st.id))[0];
  const code = await api('POST', `/api/bank/lines/${first.id}/ignore`, { reason: 'trying it out' }).catch((e) => e.code);
  assert.equal(code, 'forbidden');
  assert.equal((await lines(st.id))[0].state, 'new');
});

test('a card file with a transaction date and a clearing date is read by the clearing date, which is the one a statement follows (synthetic rows)', async (t) => {
  const w = await start(t);
  const CARD = ['Transaction Date,Clearing Date,Description,Merchant,Category,Type,Amount (USD),Purchased By',
    '05/30/2026,06/01/2026,TEST SHOP,Test Shop,Shopping,Purchase,12.34,Test Person',
    '06/02/2026,06/03/2026,TEST CAFE,Test Cafe,Food,Purchase,5.00,Test Person',
    '06/10/2026,06/10/2026,PAYMENT,Test Bank,Payment,Payment,-17.34,Test Person'].join('\n');
  await newMenu(w, 'Bank statement import');
  await shown('Import a statement');
  await w.pick('Account', /^2300 /);
  await w.user.upload(document.querySelector('input[type=file]') as HTMLInputElement, csvFile('card.csv', CARD));
  await screen.findByText('How to read the file');
  const dateField = (await screen.findByText('Date', { selector: 'label' })).parentElement as HTMLElement;
  const box = within(dateField).getByRole('combobox') as HTMLElement;
  assert.match(box.textContent || (box as HTMLInputElement).value || box.getAttribute('aria-label') || box.outerHTML, /Column 2 · Clearing Date/, 'the clearing date column is chosen, not the first date column');
});

test('a Venmo file is read by itself: a funding line for the card-paid payment, the balances filled in, and it adds up', async (t) => {
  const w = await start(t);
  await newMenu(w, 'Bank statement import');
  await w.pick('Account', /^1000 /);
  const venmo = [',ID,Datetime,Type,Status,Note,From,To,Amount (total),Funding Source,Destination,Beginning Balance,Ending Balance', ',,,,,,,,,,,$0.00,',
    ',1,2026-01-03T10:00:00,Payment,Complete,Lunch,Pat Sample,Lee Example,- $12.50,Sample Card,,,', ',,,,,,,,,,,,$0.00'].join('\n');
  await w.user.upload(document.querySelector('input[type=file]') as HTMLInputElement, csvFile('venmo.csv', venmo));
  await shown(/a funding line was added for the one payment/);
  await w.user.click(btn('Next: preview'));
  await shown(/It adds up: opening balance plus the lines equals the closing balance/);
});
