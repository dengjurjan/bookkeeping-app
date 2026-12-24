// Reports through the real screens and engine: the dates typed on the income statement and the balance sheet change the figures to the engine's own for those dates,
// an account opens to the entries that come to its figure, and the export screen asks the engine for exactly the dates and basis chosen (the cash basis goes only
// to the two reports that have it) and hands over a real CSV, PDF and Excel file named for the report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, type Flow } from './flow.tsx';

const typeDate = async (w: Flow, input: HTMLElement, mdy: string) => { await w.user.clear(input); await w.user.type(input, mdy); await w.user.tab(); };
const rowOf = (text: string) => [...document.querySelectorAll('tr')].find((tr) => (tr.textContent ?? '').includes(text)) as HTMLElement | undefined;
const rowHas = (label: string, amount: string) => waitFor(() => { const r = rowOf(label); if (!r || !(r.textContent ?? '').includes(amount)) throw new Error(`"${label}" does not show ${amount}: ${r?.textContent}`); });
const openReport = async (w: Flow, title: string) => {
  if (!screen.queryByText('All reports')) await w.user.click(await screen.findByTitle('Reports'));
  await w.user.click(await screen.findByText('All reports'));
  await w.user.click(await screen.findByText(title, { selector: 'b' }));
};

async function books(t: any) {
  const w = await start(t, { name: 'Reports Co' });
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const vend = await api<any>('POST', '/api/vendors', { name: 'Bolt Supplies' });
  const line = (price: string) => ({ description: 'Service', quantity: '1', unitPrice: price, revenueAccountId: w.acct('4000'), taxRateId: null });
  for (const [date, price] of [['2026-04-10', '300'], ['2026-05-10', '500']] as const) {
    const i = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: date, lines: [line(price)] });
    await api('POST', `/api/invoices/${i.id}/post`);
  }
  const b = await api<any>('POST', '/api/bills', { vendorId: vend.id, billDate: '2026-05-12', vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '120', accountId: w.acct('6100') }] });
  await api('POST', `/api/bills/${b.id}/post`);
  await w.reload();
  return w;
}

test('the income statement and balance sheet follow the dates typed, with the engine\'s figures; an account opens to entries that come to its figure', async (t) => {
  const w = await books(t);
  await openReport(w, 'Income statement');
  for (const name of [/Revenue$/, /Expenses$/]) await w.user.click(await screen.findByRole('button', { name })); // both sections start closed
  const [from, to] = await waitFor(() => { const i = screen.getAllByPlaceholderText('MM/DD/YYYY'); if (i.length < 2) throw new Error('no dates'); return i; });
  // May only: 500 revenue, 120 expenses, 380 net
  await typeDate(w, from, '05/01/2026'); await typeDate(w, to, '05/31/2026');
  const may = await api<any>('GET', '/api/reports/income-statement?from=2026-05-01&to=2026-05-31');
  assert.equal(may.totalRevenue, '500'); assert.equal(may.netIncome, '380');
  await rowHas('Total revenue', '500.00'); await rowHas('Total expenses', '120.00'); await rowHas('Net income', '380.00');
  // April only: 300 revenue, no expenses
  await typeDate(w, from, '04/01/2026'); await typeDate(w, to, '04/30/2026');
  await rowHas('Total revenue', '300.00'); await rowHas('Net income', '300.00');
  assert.ok(!(rowOf('Net income')!.textContent ?? '').includes('380'), 'the May figure is gone');
  // both months, and the revenue account opens to the two invoices that come to its figure
  await typeDate(w, from, '04/01/2026'); await typeDate(w, to, '05/31/2026');
  await rowHas('Total revenue', '800.00');
  await w.user.click(await screen.findByRole('button', { name: /Sales Revenue/ }));
  const matches = await screen.findByText('matches');
  assert.match(matches.parentElement!.textContent ?? '', /come to .*800/);
  assert.equal(screen.queryAllByText('differs').length, 0);
  assert.ok(screen.getAllByText(/INV-0001|Invoice INV-0001|INV-0002/).length > 0 || document.querySelector('.inline-ledger tbody tr'), 'the entries are listed');
  // accrual shows no "Not GAAP"; cash basis does, and bridges to the accrual net income
  assert.equal(screen.queryAllByText('Not GAAP').length, 0);
  await w.user.click(await screen.findByRole('tab', { name: 'Cash basis' }));
  await screen.findByText('Not GAAP');
  const cash = await api<any>('GET', '/api/reports/income-statement?from=2026-04-01&to=2026-05-31&basis=cash');
  await screen.findByText('What changed from the accrual figures');
  assert.equal(cash.basis, 'cash');
  await rowHas('Net income', String(Number(cash.netIncome).toFixed(2)));

  // balance sheet as of a date: April 30 has April's invoice only
  await openReport(w, 'Balance sheet');
  const asOf = await waitFor(() => screen.getAllByPlaceholderText('MM/DD/YYYY')[0]!);
  await typeDate(w, asOf, '04/30/2026');
  const bs = await api<any>('GET', '/api/reports/balance-sheet?asOf=2026-04-30');
  assert.equal(bs.balanced, true);
  const ar = bs.assets.find((a: any) => /Receivable/i.test(a.name));
  assert.equal(ar.amount, '300');
  await w.user.click(await screen.findByRole('button', { name: /Assets$/ })); // every section starts closed
  await rowHas(ar.name, '300.00');
  assert.deepEqual(w.seenErrors, []);
});

test('the export screen asks for the dates and basis chosen, the cash basis goes only to the reports that have it, and the files that come down are real', async (t) => {
  const w = await books(t);
  const asked: string[] = [];
  const real = globalThis.fetch;
  globalThis.fetch = ((i: any, o?: any) => { if (String(i).includes('/api/export/')) asked.push(String(i)); return real(i, o); }) as typeof fetch;
  t.after(() => { globalThis.fetch = real; });
  await w.user.click((await screen.findAllByTitle('Administration'))[0]!);
  await w.user.click(await screen.findByText('Import & export', { selector: 'b' }));
  await w.user.click(await screen.findByRole('tab', { name: 'Reports' }));
  const [from, to] = await waitFor(() => { const i = screen.getAllByPlaceholderText('MM/DD/YYYY'); if (i.length < 2) throw new Error('no dates'); return i; });
  await typeDate(w, from, '05/01/2026'); await typeDate(w, to, '05/31/2026');
  await w.user.click(screen.getByRole('combobox')); await w.user.click(await screen.findByRole('option', { name: 'cash basis' }));
  const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer());
  const text = async (b: Blob) => Buffer.from(await bytes(b)).toString('utf8');
  const got = async (n: number) => waitFor(() => { if (w.downloads.length < n) throw new Error('no download yet'); });

  // CSV of the income statement: cash basis, the dates, and the engine's figures inside
  await w.user.click(screen.getByLabelText('Download Income statement'));
  await got(1);
  assert.ok(asked.some((u) => /csv\/income_statement\?.*from=2026-05-01/.test(u) && /to=2026-05-31/.test(u) && /basis=cash/.test(u)), asked.join('\n'));
  const csv = await text(w.downloads[0]!.blob);
  const cash = await api<any>('GET', '/api/reports/income-statement?from=2026-05-01&to=2026-05-31&basis=cash');
  assert.ok(csv.includes(cash.totalRevenue) || csv.includes(Number(cash.totalRevenue).toFixed(2)), `the CSV carries the engine's cash-basis figures: ${csv.slice(0, 200)}`);
  assert.equal(w.downloads[0]!.name, 'income_statement.csv');

  // the trial balance has no cash basis: the request carries the dates but no basis
  await w.user.click(screen.getByLabelText('Download Trial balance'));
  await got(2);
  const tb = asked.find((u) => /csv\/trial_balance/.test(u))!;
  assert.ok(tb && !/basis/.test(tb), tb);
  assert.ok((await text(w.downloads[1]!.blob)).length > 20);

  // PDF and Excel of the income statement
  await w.user.click(screen.getByLabelText('Download Income statement as PDF'));
  await got(3);
  assert.equal(Buffer.from((await bytes(w.downloads[2]!.blob)).slice(0, 5)).toString(), '%PDF-');
  assert.equal(w.downloads[2]!.name, 'income_statement.pdf');
  await w.user.click(screen.getByLabelText('Download Income statement as Excel'));
  await got(4);
  assert.deepEqual([...(await bytes(w.downloads[3]!.blob)).slice(0, 2)], [0x50, 0x4b]);
  assert.equal(w.downloads[3]!.name, 'income_statement.xlsx');
  assert.ok(asked.some((u) => /report\/income_statement\?format=pdf.*basis=cash/.test(u)), asked.join('\n'));
  assert.deepEqual(w.seenErrors, []);
  void within;
});
