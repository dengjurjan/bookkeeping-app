// MI-113: the reports the earlier tests left out, through the real screens: trial balance, general ledger, cash flow, equity statement, sales tax and the tax year. Each
// screen must show every non-zero figure the engine reports for the same query (formatted as the company writes numbers), and the drill-downs and refusals work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, type Flow } from './flow.tsx';

const openReport = async (w: Flow, title: string) => {
  if (!screen.queryByText('All reports')) await w.user.click(await screen.findByTitle('Reports'));
  await w.user.click(await screen.findByText('All reports'));
  await w.user.click(await screen.findByText(title, { selector: 'b' }));
};
const money = (v: string) => { const n = Number(v); const [i, f] = Math.abs(n).toFixed(2).split('.'); return `${n < 0 ? '-' : ''}${i!.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${f}`; };
/** every non-zero amount-looking string in what the engine answered */
const amounts = (x: unknown, out = new Set<string>()): Set<string> => {
  if (typeof x === 'string') { if (/^-?\d+(\.\d+)?$/.test(x) && Number(x) !== 0 && x.length < 14 && /[.]|^-?\d{1,9}$/.test(x)) out.add(money(x)); }
  else if (Array.isArray(x)) x.forEach((v) => amounts(v, out));
  else if (x && typeof x === 'object') Object.entries(x).forEach(([k, v]) => { if (!/[cC]ode$|[pP]ercent|id$|Id$|number|^seq|version|decimals|rev$|at$/i.test(k)) amounts(v, out); });
  return out;
};
const showsAll = async (what: string, data: unknown, skip: string[] = []) => {
  const want = [...amounts(data)].filter((a) => !skip.includes(a));
  assert.ok(want.length > 0, `${what}: the engine reported something`);
  await waitFor(() => { const t = document.body.textContent ?? ''; const miss = want.filter((a) => !t.includes(a)); if (miss.length) throw new Error(`${what} does not show ${miss.join(', ')}`); });
};

async function books(t: any, y = '2026') {
  const w = await start(t, { name: 'More Reports Co' });
  const rate = await api<any>('POST', '/api/tax-rates', { name: 'State tax', ratePercent: '10', accountId: (await api<any[]>('GET', '/api/accounts')).find((a) => a.type === 'liability' && !a.isControl).id });
  const cust = await api<any>('POST', '/api/customers', { name: 'Acme Ltd' });
  const vend = await api<any>('POST', '/api/vendors', { name: 'Bolt Supplies' });
  const line = (price: string, taxRateId: string | null) => ({ description: 'Service', quantity: '1', unitPrice: price, revenueAccountId: w.acct('4000'), taxRateId });
  const i1 = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: `${y}-03-10`, lines: [line('300', rate.id)] });
  await api('POST', `/api/invoices/${i1.id}/post`);
  const i2 = await api<any>('POST', '/api/invoices', { customerId: cust.id, issueDate: `${y}-04-10`, lines: [line('500', null)] });
  await api('POST', `/api/invoices/${i2.id}/post`);
  await api('POST', '/api/payments', { customerId: cust.id, date: `${y}-04-20`, method: 'check', accountId: w.acct('1000'), amount: '330', allocations: [{ invoiceId: i1.id, amount: '330' }] });
  const b = await api<any>('POST', '/api/bills', { vendorId: vend.id, billDate: `${y}-03-12`, vendorRef: 'V-1', lines: [{ description: 'Goods', quantity: '1', unitPrice: '120', accountId: w.acct('6100') }] });
  await api('POST', `/api/bills/${b.id}/post`);
  await w.reload();
  return w;
}

test('trial balance, general ledger, cash flow, equity statement and sales tax show the engine\'s figures; the trial balance opens an account to its entries', async (t) => {
  const w = await books(t);
  // trial balance
  await openReport(w, 'Trial balance');
  const tb = await api<any>('GET', '/api/reports/trial-balance');
  await showsAll('trial balance', tb);
  await shown('balanced');
  await w.user.click(await screen.findByRole('button', { name: /Sales Revenue/ }));
  const led = await waitFor(() => { const c = document.querySelector('.inline-ledger table, .inline-ledger'); if (!c) throw new Error('no ledger'); return c as HTMLElement; });
  await waitFor(() => { if (!/300\.00/.test(led.textContent ?? '') || !/500\.00/.test(led.textContent ?? '')) throw new Error('the two invoices are not in the ledger yet'); });
  // general ledger
  await openReport(w, 'General ledger');
  await w.pick('Account', /^1000 /);
  const gl = await api<any>('GET', `/api/reports/general-ledger?accountId=${w.acct('1000')}`);
  await showsAll('general ledger', gl.accounts[0].lines.map((l: any) => [l.debit, l.credit, l.balance]));
  await shown('Totals and closing balance');
  // cash flow, equity statement and sales tax: the engine's figures for the screen's own default period
  await openReport(w, 'Cash flow');
  await shown('Cash flow statement');
  for (const name of [/Operating activities$/, /Investing activities$/, /Financing activities$/]) await w.user.click(await screen.findByRole('button', { name })); // every section starts closed
  await showsAll('cash flow', await api<any>('GET', '/api/reports/cash-flow'));
  await openReport(w, 'Equity statement');
  await shown("Statement of owner's equity");
  await showsAll('equity statement', await api<any>('GET', '/api/reports/equity-statement'));
  await openReport(w, 'Sales tax');
  await shown('Sales tax summary');
  const st = await api<any>('GET', '/api/reports/sales-tax');
  await showsAll('sales tax', st);
  assert.match(document.body.textContent ?? '', /State tax/);
  assert.deepEqual(w.seenErrors, []);
});

test('the tax year report: figures by tax category for the year, the account opens to its entries, and the company\'s Profit and Loss downloads as a spreadsheet', async (t) => {
  const w = await books(t, '2025');
  await openReport(w, 'Tax year');
  await shown('included');
  const rep = await api<any>('POST', '/api/tax/report', { year: 2025, signIns: {} });
  const co = rep.companies[0];
  assert.equal(co.status, 'ok');
  assert.ok(co.report.groups.length > 0, 'the engine put the income and the expense into tax categories');
  await showsAll('tax year', co.report.groups.map((g: any) => [g.total, g.categories.map((c: any) => c.total)]));
  await w.user.click(screen.getAllByRole('button', { expanded: false }).find((b) => /^▸/.test(b.textContent ?? '') && /income|receipts|sales/i.test(b.textContent ?? ''))!);
  const acct = await waitFor(() => { const b = screen.getAllByRole('button', { expanded: false }).find((x) => /4000/.test(x.textContent ?? '')); if (!b) throw new Error('no account row'); return b; });
  await w.user.click(acct);
  await waitFor(() => { if (!/These entries come to/.test(document.body.textContent ?? '')) throw new Error('no entries'); });
  await w.user.click(screen.getByLabelText(/Profit and Loss for More Reports Co as a spreadsheet/));
  await waitFor(() => { if (!w.downloads.length) throw new Error('no download'); });
  assert.equal(w.downloads[0]!.name, 'profit-and-loss-More-Reports-Co-2025.csv');
  const csv = await w.downloads[0]!.blob.text();
  assert.match(csv, /4000|Sales Revenue/);
  assert.deepEqual(w.seenErrors, []);
  void within;
});
