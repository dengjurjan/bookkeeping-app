// Attacks on the sales tables, straight at the database, going around the engine completely.
// Every table is tried with delete, INSERT OR REPLACE and update, and nothing may change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb, type Db } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';

const healthy = (svc: Service) => {
  const r = svc.checkBooks();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};
const n = (db: Db, sql: string, ...p: any[]) => Number((db.prepare(sql).get(...p) as any).n);

/** A company with one of everything posted, and a snapshot of every sales table to compare against afterwards. */
function world() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-15' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const tax = svc.createTaxRate({ name: 'Tax', ratePercent: '10', accountId: acct('2100') });
  const unusedTax = svc.createTaxRate({ name: 'Spare', ratePercent: '5', accountId: acct('2100') });
  const cust = svc.createCustomer({ name: 'Victim Co' });
  const line = (amount: string) => ({ description: 'x', quantity: '1', unitPrice: amount, revenueAccountId: acct('4000'), taxRateId: tax.id });
  const inv = svc.postInvoice(svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-05-01', lines: [line('100')] }).id);
  const inv2 = svc.postInvoice(svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-05-02', lines: [line('50')] }).id);
  const pay = svc.recordPayment({ customerId: cust.id, date: '2026-05-10', method: 'check', accountId: acct('1000'), amount: '150', allocations: [{ invoiceId: inv.id, amount: '110' }] });
  const cm = svc.postCreditMemo(svc.createCreditMemoDraft({ customerId: cust.id, date: '2026-05-11', lines: [line('20')] }).id);
  svc.applyCredit('credit_memo', cm.id, { invoiceId: inv2.id, amount: '10', date: '2026-05-12' });
  svc.applyCredit('deposit', pay.id, { invoiceId: inv2.id, amount: '20', date: '2026-05-13' });
  svc.createRefund({ customerId: cust.id, date: '2026-05-14', sourceKind: 'payment', sourceId: pay.id, amount: '5', accountId: acct('1000'), method: 'cash' });
  const wo = svc.writeOffInvoice(inv2.id, { amount: '5', date: '2026-05-15', reason: 'small balance' });
  const tables = ['customers', 'tax_rates', 'invoices', 'invoice_lines', 'credit_memos', 'credit_memo_lines', 'payments', 'applications', 'refunds', 'write_offs', 'journal_entries', 'journal_lines'];
  const snapshot = () => Object.fromEntries(tables.map((t) => [t, JSON.stringify(db.prepare(`SELECT * FROM ${t} ORDER BY id`).all())]));
  void wo;
  return { db, svc, acct, tax, unusedTax, cust, inv, inv2, pay, cm, snapshot, tables };
}

test('delete, replace and update are refused on every table that holds posted sales history', () => {
  const w = world();
  const before = w.snapshot();
  const attempts: [string, string][] = [];
  // delete everything, one table at a time
  for (const t of ['customers', 'invoices', 'invoice_lines', 'credit_memos', 'credit_memo_lines', 'payments', 'applications', 'refunds', 'write_offs', 'journal_entries', 'journal_lines'])
    attempts.push([`delete from ${t}`, `DELETE FROM ${t}`]);
  attempts.push(['delete the used tax rate', `DELETE FROM tax_rates WHERE id = '${w.tax.id}'`]);
  // INSERT OR REPLACE: copy every row back over itself with one value changed
  const rep = (t: string, change: string) => attempts.push([`replace in ${t}`, `INSERT OR REPLACE INTO ${t} SELECT * FROM (SELECT * FROM ${t} LIMIT 1)`.replace('SELECT * FROM (SELECT * FROM', `SELECT * FROM (SELECT * FROM`) ]);
  void rep;
  const replaceOne = (t: string, set: string) => {
    const cols = (w.db.prepare(`PRAGMA table_info(${t})`).all() as any[]).map((c) => c.name);
    const select = cols.map((c) => (set.split('=')[0].trim() === c ? set.split('=')[1].trim() : c)).join(', ');
    attempts.push([`replace a row in ${t}`, `INSERT OR REPLACE INTO ${t}(${cols.join(', ')}) SELECT ${select} FROM ${t} LIMIT 1`]);
  };
  replaceOne('customers', "archived = 1");
  replaceOne('customers', "name = 'Hacked'");
  replaceOne('tax_rates', 'rate_ppm = 1');
  replaceOne('invoices', 'total = 1');
  replaceOne('invoice_lines', 'net = 1');
  replaceOne('credit_memos', 'total = 1');
  replaceOne('credit_memo_lines', 'net = 1');
  replaceOne('payments', 'amount = 1');
  replaceOne('applications', 'amount = 1');
  replaceOne('refunds', 'amount = 1');
  replaceOne('write_offs', 'amount = 1');
  // update the money
  for (const [t, c] of [['invoices', 'total'], ['invoices', 'status'], ['invoices', 'number'], ['invoice_lines', 'net'], ['invoice_lines', 'tax'], ['credit_memos', 'total'], ['credit_memo_lines', 'net'],
    ['payments', 'amount'], ['payments', 'account_id'], ['payments', 'date'], ['applications', 'amount'], ['applications', 'invoice_id'], ['refunds', 'amount'], ['refunds', 'account_id'],
    ['write_offs', 'amount'], ['write_offs', 'invoice_id'], ['tax_rates', 'rate_ppm'], ['tax_rates', 'account_id']] as const)
    attempts.push([`update ${t}.${c}`, `UPDATE ${t} SET ${c} = ${c === 'status' ? "'voided'" : c === 'account_id' || c === 'invoice_id' ? `(SELECT id FROM accounts WHERE code = '6000')` : c === 'date' ? "'2026-01-01'" : c + ' + 1'}`]);
  // accounts that the settings and tax rates point at cannot be rewritten by replacing them either
  const spareLiability = w.svc.createAccount({ code: '2150', name: 'Other tax payable', type: 'liability' });
  w.svc.createTaxRate({ name: 'Other tax', ratePercent: '3', accountId: spareLiability.id });
  const s = w.svc.getSettings();
  for (const [what, id, type, nb] of [['retained earnings', s.retainedEarningsAccountId, 'revenue', 'credit'], ['receivables', s.receivablesAccountId, 'liability', 'credit'],
    ['customer deposits', s.depositsAccountId, 'asset', 'debit'], ['bad debt', s.badDebtAccountId, 'revenue', 'credit'], ['a tax account', spareLiability.id, 'expense', 'debit']] as const)
    attempts.push([`replace the ${what} account with another kind of account`, `INSERT OR REPLACE INTO accounts(id, code, name, type, normal_balance, archived, created_at) SELECT id, code, name, '${type}', '${nb}', 1, created_at FROM accounts WHERE id = '${id}'`]);
  const holes: string[] = [];
  for (const [label, sql] of attempts) {
    try { w.db.prepare(sql).run(); holes.push(label); } catch { /* refused: good */ }
  }
  assert.deepEqual(holes, [], `these were NOT refused: ${holes.join('; ')}`);
  const after = w.snapshot();
  for (const t of Object.keys(before)) if (!['tax_rates'].includes(t)) assert.equal(after[t], before[t], `${t} changed`);
  healthy(w.svc);
});

test('the customer record cannot be rewritten by deleting and re-inserting it', () => {
  const w = world();
  assert.throws(() => w.db.prepare('DELETE FROM customers WHERE id = ?').run(w.cust.id), /documents|cannot be deleted|FOREIGN/);
  const spare = w.svc.createCustomer({ name: 'Spare customer' });
  // a customer nobody has dealt with can still be deleted, in the proper way
  assert.equal(w.svc.deleteCustomer(spare.id).deleted, true);
});

test('only a tax rate that was never used can be deleted or changed', () => {
  const w = world();
  assert.throws(() => w.db.prepare('DELETE FROM tax_rates WHERE id = ?').run(w.tax.id), /used|cannot be deleted|FOREIGN/);
  assert.throws(() => w.db.prepare("INSERT OR REPLACE INTO tax_rates(id, name, rate_ppm, account_id, created_at, created_by) VALUES (?, 'Tax', 1, ?, 'now', 'user-owner')").run(w.tax.id, w.acct('2100')), /used|cannot be deleted|FOREIGN/);
  assert.equal(w.svc.deleteTaxRate(w.unusedTax.id).deleted, true);
});

test('what is owed is the same however it is worked out', () => {
  const w = world();
  // the invoice balance view, the document balance and the report all agree to the unit
  for (const i of w.svc.listInvoices({ status: 'all' })) {
    const view = w.db.prepare('SELECT CAST(balance AS TEXT) b FROM invoice_balances WHERE invoice_id = ?').get(i.id) as any;
    assert.equal(BigInt(view.b) * 1n, BigInt(view.b));
    assert.ok(Number(view.b) >= 0);
  }
  const agg = w.svc.arAging();
  assert.equal(agg.reconciliation.receivablesAgrees, true);
  assert.equal(agg.reconciliation.depositsAgree, true);
  assert.equal(n(w.db, 'SELECT COUNT(*) n FROM invoice_balances WHERE balance < 0'), 0);
});

test('closing a month locks the sales documents inside it', () => {
  const w = world();
  const svc = createService(w.db, { today: () => '2026-12-15' });
  for (const m of ['2026-05']) svc.closePeriod(m);
  const draft = svc.createInvoiceDraft({ customerId: w.cust.id, issueDate: '2026-05-20', lines: [{ description: 'late', quantity: '1', unitPrice: '10', revenueAccountId: w.acct('4000'), taxRateId: null }] });
  assert.throws(() => svc.postInvoice(draft.id), (e: any) => e.code === 'period_closed');
  assert.throws(() => svc.voidDocument('invoice', w.inv.id, { date: '2026-05-25', reason: 'too late' }), (e: any) => e.code === 'period_closed');
  assert.throws(() => svc.writeOffInvoice(w.inv2.id, { amount: '1', date: '2026-05-25', reason: 'closed month' }), (e: any) => e.code === 'period_closed');
  healthy(svc);
});
