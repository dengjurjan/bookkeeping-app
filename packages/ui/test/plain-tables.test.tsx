// Every list in the app is a DataTable (one look, sortable headers, the same empty message). A raw <table> is allowed only where the table is not a list,
// and each file that still has one is named here with how many and why. A new raw <table> fails this test until it is either a DataTable or named here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

const PLAIN: Record<string, { count: number; why: string }> = {
  'DataTable.tsx': { count: 2, why: 'the shared component itself' },
  'Allowance.tsx': { count: 1, why: 'a calculation with a totals row' },
  'App.tsx': { count: 7, why: 'reports and ledgers with subtotals and totals rows, the cash-basis bridge, and the sales tax rates editor (inline editing)' },
  'Bank.tsx': { count: 4, why: 'input grids (new accounts, the account chosen per line), the CSV column mapper (columns depend on the file) and the import summary (key and value)' },
  'BillDrop.tsx': { count: 1, why: 'the result log of a drop: several lines of text per file, not a list to sort' },
  'Company.tsx': { count: 1, why: 'key and value: the open company\u2019s name, file and folder' },
  'Dashboard.tsx': { count: 1, why: 'the text version of a chart, in the chart\u2019s own order' },
  'HandPosted.tsx': { count: 3, why: 'a picker of entries to clear, an editor of who owns each amount, and the before and after proof' },
  'Productivity.tsx': { count: 2, why: 'the template line editor, and a viewer of an uploaded file whose columns come from the file' },
  'Purchases.tsx': { count: 6, why: 'bill line editor, apply-to editors, the check detail (key and value) and proof tables with totals rows' },
  'Reconcile.tsx': { count: 2, why: 'the report: a key and value summary, and lines with a total row' },
  'Reports2.tsx': { count: 6, why: 'reports with sections, totals and proof rows' },
  'Sales.tsx': { count: 7, why: 'invoice line editor, apply-to editors, the customer statement and proof tables with totals rows' },
  'TaxYear.tsx': { count: 2, why: 'the entries of a tax year with a total row, and the combined figures by tax category (a column for each company)' },
  'Mail.tsx': { count: 5, why: 'NOT MIGRATED YET, by choice: the mail intake queues have their own sticky-header layout (mailtable)' },
  'TaxReturn.tsx': { count: 9, why: 'NOT MIGRATED YET, by choice: tax return screens, whose own tests cannot gate a change here' },
};

test('a raw <table> is only in the files named here, as many as named, each with its reason', () => {
  const src = new URL('../src/', import.meta.url);
  const found: Record<string, number> = {};
  for (const f of readdirSync(src).filter((x) => x.endsWith('.tsx'))) {
    const n = (readFileSync(new URL(f, src), 'utf8').match(/<table[\s>]/g) ?? []).length;
    if (n > 0) found[f] = n;
  }
  const expected = Object.fromEntries(Object.entries(PLAIN).map(([f, p]) => [f, p.count]));
  assert.deepEqual(found, expected, 'a list belongs in a DataTable; if this one is not a list, name it in PLAIN with the reason');
  for (const [f, p] of Object.entries(PLAIN)) assert.ok(p.why.length > 20, `${f} needs a reason`);
});
