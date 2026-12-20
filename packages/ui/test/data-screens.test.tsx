// MI-113: the Import & export screen, beyond the cases already tested: every record export and every report export button (CSV, PDF, Excel) brings down a real file
// with the engine's content; the CSV import of the chart of accounts and of journal entries lists problems by row, keeps nothing until the file is clean, and a file
// changed after its check must be checked again; a person who may not write is not let import.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, type Flow } from './flow.tsx';

const toData = async (w: Flow) => {
  await w.user.click((await screen.findAllByTitle('Administration'))[0]!);
  await w.user.click(await screen.findByText('Import & export', { selector: 'b' }));
};
const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer());
const text = async (b: Blob) => Buffer.from(await bytes(b)).toString('utf8');
const got = (w: Flow, n: number) => waitFor(() => { if (w.downloads.length < n) throw new Error(`only ${w.downloads.length} downloads, wanted ${n}`); }, { timeout: 15000 });

test('every record export brings down its own CSV with the engine\'s rows; every report brings down a CSV, a PDF and an Excel file', async (t) => {
  const w = await start(t);
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await api('POST', '/api/vendors', { name: 'Bolt Supplies' });
  await toData(w);
  const names = (await api<{ records: string[]; reports: string[] }>('GET', '/api/export'));
  await screen.findByRole('tab', { name: 'Records' });
  const buttons = await waitFor(() => { const b = document.querySelectorAll('button[aria-label^="Download"]'); if (b.length !== names.records.length) throw new Error('not all records are listed'); return [...b] as HTMLButtonElement[]; });
  assert.ok(buttons.every((b) => !b.disabled));
  let n = 0;
  for (const b of buttons) { await w.user.click(b); await got(w, ++n); }
  assert.deepEqual(w.downloads.map((d) => d.name), names.records.map((r) => `${r}.csv`));
  const csvOf = (file: string) => w.downloads.find((d) => d.name === file)!.blob;
  assert.match(await text(csvOf('customers.csv')), /Acme Ltd/);
  assert.match(await text(csvOf('vendors.csv')), /Bolt Supplies/);
  assert.match(await text(csvOf('accounts.csv')), /4000/);
  for (const d of w.downloads) assert.ok((await text(d.blob)).split('\n')[0]!.includes(','), `${d.name} has a header row`);

  // the reports: all of them as CSV, PDF and Excel
  w.downloads.length = 0;
  await w.user.click(screen.getByRole('tab', { name: 'Reports' }));
  const label = (r: string) => ({ trial_balance: 'Trial balance', income_statement: 'Income statement', balance_sheet: 'Balance sheet', cash_flow: 'Cash flow', sales_tax: 'Sales tax', ar_aging: 'Receivables aging', ap_aging: 'Payables aging' } as Record<string, string>)[r]!;
  await screen.findByLabelText('Download Trial balance');
  n = 0;
  for (const r of names.reports) {
    await w.user.click(screen.getByLabelText(`Download ${label(r)}`)); await got(w, ++n);
    await w.user.click(screen.getByLabelText(`Download ${label(r)} as PDF`)); await got(w, ++n);
    await w.user.click(screen.getByLabelText(`Download ${label(r)} as Excel`)); await got(w, ++n);
  }
  assert.equal(w.downloads.length, names.reports.length * 3);
  for (const r of names.reports) {
    const mine = w.downloads.filter((d) => d.name.startsWith(r + '.'));
    assert.deepEqual(mine.map((d) => d.name), [`${r}.csv`, `${r}.pdf`, `${r}.xlsx`]);
    assert.equal(Buffer.from((await bytes(mine[1]!.blob)).slice(0, 5)).toString(), '%PDF-', `${r} PDF`);
    assert.deepEqual([...(await bytes(mine[2]!.blob)).slice(0, 2)], [0x50, 0x4b], `${r} Excel`);
    assert.ok((await text(mine[0]!.blob)).length > 10, `${r} CSV has content`);
  }
  assert.deepEqual(w.seenErrors, []);
});

test('CSV import of the chart and of journal entries: problems are listed by row and nothing is kept; the clean file imports; a changed file must be checked again', async (t) => {
  const w = await start(t);
  await toData(w);
  await w.user.click(await screen.findByRole('tab', { name: 'Import from CSV' }));
  const choose = async (label: string) => { await w.user.click(await screen.findByRole('combobox')); await w.user.click(await screen.findByRole('option', { name: label })); };
  const upload = async (name: string, csv: string) => { await w.user.upload(document.querySelector('input[type=file]') as HTMLInputElement, new File([csv], name, { type: 'text/csv' })); };
  const check = async () => w.user.click(await screen.findByText('Check the file', { selector: 'button' }));
  const importBtn = () => screen.getByText(/^Import/, { selector: 'button.primary' }) as HTMLButtonElement;

  await choose('Chart of accounts');
  await upload('accounts.csv', 'code,name,type\r\n1010,Savings,asset\r\n1000,Duplicate of cash,asset\r\n1020,Odd,wizard\r\n');
  await shown(/accounts\.csv · 3 rows/);
  await check();
  await shown(/2 problems found\. Nothing was imported\./);
  assert.equal(importBtn().disabled, true);
  const table = screen.getAllByRole('table').find((x) => /Problem/.test(x.textContent ?? ''))!;
  assert.deepEqual([...table.querySelectorAll('tbody tr')].map((r) => r.querySelector('td')!.textContent), ['3', '4'], 'problems are named by file row (header is row 1)');
  assert.ok(!(await api<any[]>('GET', '/api/accounts')).some((a) => a.code === '1010'), 'a file with a problem keeps nothing');

  await upload('accounts.csv', 'code,name,type\r\n1010,Savings,asset\r\n1020,Reserve,asset\r\n');
  await check();
  await shown(/All 2 rows are fine \(2 would be created\)/);
  assert.ok(!(await api<any[]>('GET', '/api/accounts')).some((a) => a.code === '1010'), 'checking changes nothing');
  // choosing another file after the check: the old check no longer counts
  await upload('accounts2.csv', 'code,name,type\r\n1010,Savings,asset\r\n1030,Third,asset\r\n');
  await waitFor(() => { if (!screen.queryByText(/accounts2\.csv · 2 rows/)) throw new Error('not chosen'); });
  assert.equal(screen.queryByText(/All 2 rows are fine/), null, 'the old result is taken away');
  assert.equal(importBtn().disabled, true, 'a changed file must be checked again');
  await check(); await shown(/All 2 rows are fine/);
  await w.user.click(screen.getByText('Preview', { selector: 'button' }));
  const dlg = await screen.findByRole('dialog');
  within(dlg).getByText('Preview of accounts2.csv'); within(dlg).getByText('Third');
  assert.match(dlg.textContent ?? '', /2 rows, 3 columns\. Nothing is imported from here\./);
  await w.user.click(within(dlg).getByText('Close', { selector: 'button' }));
  await w.user.click(importBtn());
  await shown('Imported 2 rows.');
  assert.deepEqual((await api<any[]>('GET', '/api/accounts')).filter((a) => ['1010', '1030'].includes(a.code)).map((a) => a.name).sort(), ['Savings', 'Third']);

  // journal entries arrive as drafts, and an entry that does not balance is a problem on its rows
  await choose('Journal entries (as drafts)');
  await upload('journal.csv', 'entry,date,memo,account,debit,credit\r\n1,2026-05-01,Opening,1010,500,\r\n1,2026-05-01,Opening,3000,,400\r\n');
  await check();
  await shown(/1 problem found\. Nothing was imported\./);
  assert.equal((await api<any[]>('GET', '/api/entries')).length, 0);
  await upload('journal.csv', 'entry,date,memo,account,debit,credit\r\n1,2026-05-01,Opening,1010,500,\r\n1,2026-05-01,Opening,3000,,500\r\n');
  await check(); await shown(/All 2 rows are fine/);
  await w.user.click(importBtn());
  await shown(/Imported 2 rows\./);
  const entries = await api<any[]>('GET', '/api/entries');
  assert.deepEqual(entries.map((e) => [e.memo, e.status]), [['Opening', 'draft']], 'entries come in as drafts, nothing is posted');
  assert.deepEqual(w.seenErrors, ['2 problems found. Nothing was imported.', '1 problem found. Nothing was imported.'], 'only the two refused files were ever flagged');
});

test('a viewer may look at what a file would do but is not let to import it: the engine refuses', async (t) => {
  const w = await start(t);
  await w.addUser('vera', 'viewer');
  await w.asUser('vera');
  await toData(w);
  await w.user.click(await screen.findByRole('tab', { name: 'Import from CSV' }));
  await w.user.upload(document.querySelector('input[type=file]') as HTMLInputElement, new File(['name,email\r\nZed Ltd,z@example.test\r\n'], 'c.csv', { type: 'text/csv' }));
  await w.user.click(await screen.findByText('Check the file', { selector: 'button' }));
  await shown(/All 1 rows are fine|problem/);
  const imp = screen.queryByText(/^Import/, { selector: 'button.primary' }) as HTMLButtonElement | null;
  assert.ok(!imp || imp.disabled, 'a viewer is not offered a working Import button');
  assert.equal(await api('POST', '/api/import/customers/run', { csv: 'name\r\nZed Ltd\r\n' }).catch((e) => e.code), 'forbidden');
  assert.equal((await api<any[]>('GET', '/api/customers')).length, 0);
  void within;
});
