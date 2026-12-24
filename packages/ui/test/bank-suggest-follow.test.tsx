// MI-116 on screen: "Add" is offered on every suggested line, and changing the account of one line gives the same account to the other
// undecided lines of the same merchant, by local matching only (no request, no model), marked so the person sees what moved.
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

const ROWS = [
  '2026-05-02,Opening deposit,1000.00,1000.00',
  '2026-05-03,ZORBA FOODS 1101 AUSTIN TX,-10.00,990.00',
  '2026-05-04,SQ *ZORBA FOODS 2202,-11.00,979.00',
  '2026-05-05,AplPay ZORBA FOODS #33,-12.00,967.00',
  '2026-05-06,ZORBA FOODS REFUND 44,13.00,980.00',
  '2026-05-07,PLUMTREE WIDGETS 5512,-20.00,960.00',
  '2026-05-08,TST* PLUMTREE WIDGETS #9,-21.00,939.00',
  '2026-05-09,KELP CAFE 0007,-30.00,909.00',
  '2026-05-10,CHECK 1042,-40.00,869.00',
];
const FILE = ['Date,Description,Amount,Balance', ...ROWS].join('\n');
const MAP = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2, positiveIs: 'in' }, balanceColumn: 3, numberStyle: 'us' };

async function start(t: any, file = FILE) {
  const e = await startEngine((ws) => { ws.create({ name: 'Follow Co', owner: ADMIN }); ws.close(); });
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
  await api('POST', '/api/bank/statements', { accountId: acct('1000'), filename: 'may.csv', csv: file, mapping: MAP, openingBalance: '0.00' });
  await user.click((await screen.findAllByTitle('Accounting'))[0]);
  await user.click(within(await screen.findByRole('group', { name: 'Accounting' })).getByText('Bank'));
  await user.click(await screen.findByText('Lines', { selector: 'button.btn' }));
  await user.click(await screen.findByText('Suggest entries', { selector: 'button' }));
  await screen.findAllByLabelText(/^Account for /, {}, { timeout: 15000 });
  return { user, acct, accounts };
}
const box = (re: RegExp) => screen.getByLabelText(re) as HTMLElement;
const val = (re: RegExp) => (box(re) as HTMLInputElement).value;
async function setAccount(user: any, re: RegExp, optionName: RegExp) {
  await user.click(box(re));
  await user.click(await screen.findByRole('option', { name: optionName }));
}
const rowOf = (re: RegExp) => { const r = box(re).closest('tr') as HTMLElement; return { textContent: `${val(re)} | ${r.textContent}` }; };

test('Add account is offered on every suggested line, and the new account is a choice on all of them', async (t) => {
  const { user } = await start(t);
  const adds = screen.getAllByLabelText(/^Add an account for /);
  assert.equal(adds.length, screen.getAllByLabelText(/^Account for /).length, 'one on each line, sure or not');
  assert.ok(adds.length >= ROWS.length - 1);
  await user.click(screen.getByLabelText(/Add an account for .*KELP CAFE/));
  const d = await screen.findByRole('dialog', { name: 'Add account' });
  await user.type(within(d).getByPlaceholderText('Name'), 'Cafes and snacks');
  await user.click(within(d).getByText('Add account', { selector: 'button' }));
  await waitFor(() => { if (!/Cafes and snacks/.test(rowOf(/Account for .*KELP CAFE/).textContent ?? '')) throw new Error('the line did not take the new account'); });
  // it is a choice on another line too
  await user.click(box(/Account for .*CHECK 1042/));
  assert.ok(await screen.findByRole('option', { name: /New: .* Cafes and snacks/ }));
});

test('changing one line gives the account to similar undecided lines, marks them, leaves other merchants and hand-set lines alone, and cascades', async (t) => {
  const { user } = await start(t);
  const calls: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((i: any, init?: any) => { calls.push(String(i)); return real(i, init); }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  const kelpBefore = rowOf(/Account for .*KELP CAFE/).textContent;
  const plumBefore = rowOf(/Account for .*PLUMTREE WIDGETS 5512/).textContent;
  // set one Zorba line by hand first: it must keep its own account later
  await setAccount(user, /Account for .*AplPay ZORBA FOODS #33/, /6700 /);
  const handRow = rowOf(/Account for .*AplPay ZORBA FOODS #33/).textContent!;
  const hand = val(/Account for .*AplPay ZORBA FOODS #33/);
  assert.match(hand, /^6700 /);
  calls.length = 0;
  // now change another Zorba line
  await setAccount(user, /Account for .*ZORBA FOODS 1101/, /6800 Travel/);
  const target = rowOf(/Account for .*ZORBA FOODS 1101/);
  await waitFor(() => { if (!/Follows your change to/.test(rowOf(/Account for .*SQ \*ZORBA FOODS 2202/).textContent ?? '')) throw new Error('the similar line did not follow'); });
  assert.deepEqual(calls, [], 'no request of any kind was made: the matching is local');
  assert.ok(!/Follows your change/.test(target.textContent ?? ''), 'the line the person changed is not marked');
  assert.ok(!/Follows your change/.test(rowOf(/Account for .*AplPay ZORBA FOODS #33/).textContent ?? ''), 'a line set by hand is untouched');
  assert.equal(val(/Account for .*AplPay ZORBA FOODS #33/), hand);
  assert.equal(val(/Account for .*SQ \*ZORBA FOODS 2202/), val(/Account for .*ZORBA FOODS 1101/), 'the similar line has the new account');
  assert.match(val(/Account for .*ZORBA FOODS 1101/), /^6800 /);
  assert.ok(!/Follows your change/.test(rowOf(/Account for .*ZORBA FOODS REFUND/).textContent ?? ''), 'money the other way is not the same');
  assert.equal(rowOf(/Account for .*KELP CAFE/).textContent, kelpBefore, 'another merchant is untouched');
  assert.equal(rowOf(/Account for .*PLUMTREE WIDGETS 5512/).textContent, plumBefore);
  // a second change, on a followed line, cascades for its own merchant and does not undo the hand-set line
  await setAccount(user, /Account for .*PLUMTREE WIDGETS 5512/, /6800 Travel/);
  await waitFor(() => { if (!/Follows your change to/.test(rowOf(/Account for .*TST\* PLUMTREE WIDGETS #9/).textContent ?? '')) throw new Error('plumtree did not follow'); });
  assert.ok(/Follows your change/.test(rowOf(/Account for .*SQ \*ZORBA FOODS 2202/).textContent ?? ''), 'the earlier follower keeps its mark');
  assert.ok(!/Follows your change/.test(rowOf(/Account for .*PLUMTREE WIDGETS 5512/).textContent ?? ''));
  // changing a follower by hand takes its mark off and is its own choice
  await setAccount(user, /Account for .*SQ \*ZORBA FOODS 2202/, /6700 /);
  await waitFor(() => { if (/Follows your change/.test(rowOf(/Account for .*SQ \*ZORBA FOODS 2202/).textContent ?? '')) throw new Error('still marked'); });
  assert.deepEqual(calls, [], 'still no request');
  // nothing was decided or posted
  assert.equal((await api<any[]>('GET', '/api/entries')).length, 0);
});

test('Add account on one line also moves its similar lines', async (t) => {
  const { user } = await start(t);
  await user.click(screen.getByLabelText(/Add an account for .*PLUMTREE WIDGETS 5512/));
  const d = await screen.findByRole('dialog', { name: 'Add account' });
  await user.type(within(d).getByPlaceholderText('Name'), 'Widget supplies');
  await user.click(within(d).getByText('Add account', { selector: 'button' }));
  await waitFor(() => { if (!/Follows your change to Widget supplies/.test(rowOf(/Account for .*TST\* PLUMTREE WIDGETS #9/).textContent ?? '')) throw new Error('the similar line did not follow'); });
  assert.ok(!/Widget supplies/.test(rowOf(/Account for .*KELP CAFE/).textContent ?? ''));
});

test('a few thousand lines are re-matched at once, with no waiting', async (t) => {
  const many = ['Date,Description,Amount,Balance', '2026-05-02,Opening deposit,100000.00,100000.00'];
  for (let i = 0; i < 40; i++) many.push(`2026-05-03,${i % 2 ? 'SQ *' : ''}ZORBA FOODS ${1000 + i},-1.00,${99999 - i}.00`);
  const { user } = await start(t, many.join('\n'));
  const first = screen.getAllByLabelText(/^Account for .*ZORBA FOODS 1000/)[0]!;
  const t0 = performance.now();
  await user.click(first);
  await user.click(await screen.findByRole('option', { name: /6800 Travel/ }));
  await waitFor(() => { if (screen.getAllByText(/Follows your change to/).length < 39) throw new Error('not all followed'); });
  assert.ok(performance.now() - t0 < 8000);
});
