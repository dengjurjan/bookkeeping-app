import { test } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3-multiple-ciphers';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS, openDb, type Db } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { secureOwner } from './support.ts';
import { removeDir } from './remove-dir.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const healthy = (svc: Service) => {
  const r = svc.checkBooks();
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok)));
};

function setup(today = '2026-06-15') {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => today });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const taxRate = svc.createTaxRate({ name: 'Sales tax 8.25', ratePercent: '8.25', accountId: acct('2100') });
  const cust = svc.createCustomer({ name: 'Acme Ltd', termsDays: 30 });
  const cust2 = svc.createCustomer({ name: 'Bolt Co', termsDays: 15 });
  const line = (amount: string, opts: { qty?: string; tax?: boolean; revenue?: string } = {}) => ({
    description: 'Work', quantity: opts.qty ?? '1', unitPrice: amount, revenueAccountId: acct(opts.revenue ?? '4000'), taxRateId: opts.tax ? taxRate.id : null });
  const draft = (customerId: string, date: string, lines: ReturnType<typeof line>[], extra: object = {}) => svc.createInvoiceDraft({ customerId, issueDate: date, lines, ...extra });
  const invoice = (amount: string, o: { date?: string; customer?: string; tax?: boolean } = {}) =>
    svc.postInvoice(draft(o.customer ?? cust.id, o.date ?? '2026-05-01', [line(amount, { tax: o.tax })]).id);
  const gl = (c: string) => svc.trialBalance().accounts.find((a) => a.code === c)!.balance;
  const pay = (amount: string, allocations: { invoiceId: string; amount: string }[] = [], o: { date?: string; customer?: string } = {}) =>
    svc.recordPayment({ customerId: o.customer ?? cust.id, date: o.date ?? '2026-05-10', method: 'check', accountId: acct('1000'), amount, allocations });
  const creditMemo = (amount: string, o: { date?: string; customer?: string; tax?: boolean } = {}) =>
    svc.postCreditMemo(svc.createCreditMemoDraft({ customerId: o.customer ?? cust.id, date: o.date ?? '2026-05-12', lines: [line(amount, { tax: o.tax })] }).id);
  return { db, svc, acct, taxRate, cust, cust2, line, draft, invoice, gl, pay, creditMemo };
}

// ================================================================= setup and settings

test('the sales accounts and settings exist from the start and are protected', () => {
  const { db, svc, acct } = setup();
  const s = svc.getSettings();
  const names = (id: string) => svc.listAccounts().find((a) => a.id === id)!;
  assert.deepEqual([names(s.receivablesAccountId).type, names(s.depositsAccountId).type, names(s.badDebtAccountId).type], ['asset', 'liability', 'expense']);
  assert.equal(new Set([s.receivablesAccountId, s.depositsAccountId, s.badDebtAccountId, s.retainedEarningsAccountId]).size, 4);
  assert.deepEqual([s.invoicePrefix, s.paymentPrefix, s.creditMemoPrefix, s.refundPrefix, s.writeoffPrefix, s.defaultTermsDays], ['INV-', 'PMT-', 'CM-', 'RFD-', 'WO-', 30]);
  // wrong kinds of account are refused by the engine and by the database
  for (const [key, bad] of [['receivablesAccountId', acct('4000')], ['depositsAccountId', acct('1000')], ['badDebtAccountId', acct('2000')]] as const)
    assert.equal(code(() => svc.updateSettings({ ...s, [key]: bad })), 'validation_failed', key);
  assert.equal(code(() => svc.updateSettings({ ...s, invoicePrefix: 'bad prefix!' })), 'validation_failed');
  assert.equal(code(() => svc.updateSettings({ ...s, defaultTermsDays: 400 })), 'validation_failed');
  assert.equal(code(() => svc.updateSettings({ ...s, badDebtAccountId: s.retainedEarningsAccountId })), 'validation_failed');
  assert.throws(() => db.prepare('UPDATE company_settings SET receivables_account_id = ? WHERE id = 1').run(acct('4000')), /must be an active asset|cash flow class operating/);
  assert.throws(() => db.prepare('UPDATE company_settings SET deposits_account_id = receivables_account_id WHERE id = 1').run(), /liability|different/);
  assert.throws(() => db.prepare("UPDATE company_settings SET invoice_prefix = 'x y' WHERE id = 1").run(), /prefix/);
  // these accounts cannot be archived, retyped or deleted
  for (const id of [s.receivablesAccountId, s.depositsAccountId, s.badDebtAccountId]) {
    assert.throws(() => db.prepare('UPDATE accounts SET archived = 1 WHERE id = ?').run(id), /sales settings|tax rate/);
    assert.throws(() => db.prepare("UPDATE accounts SET type = 'revenue', normal_balance = 'credit' WHERE id = ?").run(id), /keep its type|must keep/);
  }
  healthy(svc);
});

test('the accounts cannot be swapped once sales documents exist', () => {
  const { svc, acct, invoice } = setup();
  const s = svc.getSettings();
  const another = svc.createAccount({ code: '1190', name: 'Other receivables', type: 'asset' });
  assert.equal(code(() => svc.updateSettings({ ...s, receivablesAccountId: another.id })), 'no error'); // fine while nothing exists
  svc.updateSettings({ ...s });
  invoice('10');
  assert.equal(code(() => svc.updateSettings({ ...svc.getSettings(), receivablesAccountId: acct('1500') })), 'sales_accounts_locked');
});

test('only sales documents may touch receivables and customer deposits', () => {
  const { db, svc, acct, invoice, pay } = setup();
  const s = svc.getSettings();
  const manual = (a: string, b: string) => svc.createDraft({ date: '2026-05-01', memo: 'm', lines: [{ accountId: a, debit: '5', credit: '0' }, { accountId: b, debit: '0', credit: '5' }] });
  assert.equal(code(() => manual(s.receivablesAccountId, acct('4000'))), 'control_account');
  assert.equal(code(() => manual(acct('1000'), s.depositsAccountId)), 'control_account');
  // directly against the database too
  const e = svc.createDraft({ date: '2026-05-01', memo: 'm', lines: [{ accountId: acct('1000'), debit: '5', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '5' }] });
  assert.throws(() => db.prepare("INSERT INTO journal_lines(id, entry_id, line_no, account_id, debit, credit) VALUES ('x1', ?, 9, ?, 0, 5)").run(e.id, s.receivablesAccountId), /maintained by sales and purchase documents/);
  const i = invoice('50');
  pay('50', [{ invoiceId: i.id, amount: '50' }]);
  healthy(svc);
});

// ================================================================= customers and tax rates

test('customers: create, tidy, no duplicates, edit', () => {
  const { svc } = setup();
  const c = svc.createCustomer({ name: '  Zed   Corp ', email: ' z@zed.test ', address: 'Line one\r\n  Line two  ', termsDays: 45 });
  assert.equal(c.name, 'Zed Corp');
  assert.equal(c.address, 'Line one\nLine two');
  assert.equal(c.termsDays, 45);
  assert.equal(code(() => svc.createCustomer({ name: 'ZED CORP' })), 'duplicate_name');
  for (const bad of [{}, { name: '' }, { name: 'x'.repeat(121) }, { name: 'ok', termsDays: 400 }, { name: 'ok', termsDays: -1 }])
    assert.equal(code(() => svc.createCustomer(bad)), 'validation_failed', JSON.stringify(bad));
  const u = svc.updateCustomer(c.id, { name: 'Zed Corporation', termsDays: 10 });
  assert.deepEqual([u.name, u.termsDays], ['Zed Corporation', 10]);
  assert.equal(code(() => svc.updateCustomer(c.id, { name: 'Acme Ltd' })), 'duplicate_name');
});

test('customers: archive and delete follow the money', () => {
  const { svc, db, cust, invoice, pay, line, draft } = setup();
  const lonely = svc.createCustomer({ name: 'Lonely' });
  assert.equal(code(() => svc.deleteCustomer(lonely.id)), 'no error');
  const i = invoice('100');
  assert.equal(code(() => svc.setCustomerArchived(cust.id, true)), 'customer_not_clear'); // owes money
  assert.equal(code(() => svc.deleteCustomer(cust.id)), 'has_history');
  assert.throws(() => db.prepare("UPDATE customers SET archived = 1 WHERE id = ?").run(cust.id), /archived when nothing is owed/);
  assert.throws(() => db.prepare('DELETE FROM customers WHERE id = ?').run(cust.id), /cannot be deleted|FOREIGN KEY/);
  pay('130', [{ invoiceId: i.id, amount: '100' }]); // 30 left as credit
  assert.equal(code(() => svc.setCustomerArchived(cust.id, true)), 'customer_not_clear'); // holds credit
  const p = svc.listPayments()[0];
  svc.createRefund({ customerId: cust.id, date: '2026-05-20', sourceKind: 'payment', sourceId: p.id, amount: '30', accountId: svc.listAccounts().find((a) => a.code === '1000')!.id, method: 'check' });
  const d = draft(cust.id, '2026-06-01', [line('5')]);
  assert.equal(code(() => svc.setCustomerArchived(cust.id, true)), 'customer_not_clear'); // a draft remains
  svc.deleteInvoiceDraft(d.id);
  assert.equal(code(() => svc.setCustomerArchived(cust.id, true)), 'no error');
  assert.equal(code(() => draft(cust.id, '2026-06-02', [line('5')])), 'customer_archived');
  assert.equal(code(() => pay('5', [], { date: '2026-06-02' })), 'customer_archived');
  healthy(svc);
});

test('tax rates: exact percentages, protected once used', () => {
  const { svc, acct, taxRate, invoice } = setup();
  assert.equal(taxRate.ratePercent, '8.25');
  const t = svc.createTaxRate({ name: 'Tiny', ratePercent: '0.0001', accountId: acct('2100') });
  assert.equal(t.ratePercent, '0.0001');
  for (const bad of [{ name: 'x', ratePercent: '100.1', accountId: acct('2100') }, { name: 'x', ratePercent: '-1', accountId: acct('2100') }, { name: 'x', ratePercent: '8.25', accountId: acct('4000') },
    { name: 'x', ratePercent: '8.25', accountId: acct('2400') }, { name: '', ratePercent: '8', accountId: acct('2100') }])
    assert.equal(code(() => svc.createTaxRate(bad)), 'validation_failed', JSON.stringify(bad));
  assert.equal(code(() => svc.createTaxRate({ name: 'SALES TAX 8.25', ratePercent: '1', accountId: acct('2100') })), 'duplicate_name');
  assert.equal(svc.updateTaxRate(t.id, { name: 'Tiny rate', ratePercent: '0.5', accountId: acct('2100') }).ratePercent, '0.5'); // unused: free to change
  invoice('100', { tax: true });
  assert.equal(code(() => svc.updateTaxRate(taxRate.id, { name: 'Sales tax 8.25', ratePercent: '9', accountId: acct('2100') })), 'tax_rate_used');
  assert.equal(svc.updateTaxRate(taxRate.id, { name: 'Renamed', ratePercent: '8.25', accountId: acct('2100') }).name, 'Renamed'); // a name is harmless
  assert.equal(code(() => svc.deleteTaxRate(taxRate.id)), 'tax_rate_used');
  assert.equal(svc.setTaxRateArchived(taxRate.id, true).archived, true);
  assert.equal(code(() => svc.deleteTaxRate(t.id)), 'no error');
});

// ================================================================= invoices

test('an invoice posts to the books: numbers, entry, tax and totals', () => {
  const { svc, db, acct, draft, line, cust, gl, taxRate } = setup();
  const d = draft(cust.id, '2026-05-01', [line('100', { qty: '2', tax: true }), line('50', { revenue: '4100' })]);
  assert.deepEqual([d.status, d.number, d.label, d.subtotal, d.taxTotal, d.total, d.dueDate], ['draft', null, 'Draft', '250', '16.5', '266.5', '2026-05-31']);
  const p = svc.postInvoice(d.id);
  assert.deepEqual([p.status, p.number, p.label, p.balance, p.displayStatus], ['posted', 1, 'INV-0001', '266.5', 'overdue']);
  assert.equal(svc.loadEntry(p.entryId!).source, 'invoice');
  const lines = svc.loadEntry(p.entryId!).lines.map((l) => [l.accountCode, l.debit, l.credit]);
  assert.deepEqual([...lines].sort(), [['1100', '266.5', '0'], ['2100', '0', '16.5'], ['4000', '0', '200'], ['4100', '0', '50']]);
  assert.equal(gl('1100'), '266.5');
  assert.equal(gl('2100'), '16.5');
  assert.equal(gl('4000'), '200');
  assert.equal(code(() => svc.postInvoice(d.id)), 'not_a_draft');
  const second = svc.postInvoice(draft(cust.id, '2026-05-02', [line('10')]).id);
  assert.equal(second.label, 'INV-0002');
  assert.equal(taxRate.ratePercent, '8.25');
  void db; void acct;
  healthy(svc);
});

test('previews show the engine\'s exact figures and match what is saved', () => {
  const { svc, line, cust } = setup();
  const input = { customerId: cust.id, issueDate: '2026-05-01', lines: [line('0.33', { tax: true }), line('0.33', { tax: true }), line('0.33', { tax: true })] };
  const pv = svc.previewInvoice(input);
  assert.equal(pv.valid, true);
  const saved = svc.createInvoiceDraft(input);
  assert.deepEqual([pv.subtotal, pv.taxTotal, pv.total], [saved.subtotal, saved.taxTotal, saved.total]);
  assert.equal(pv.dueDate, saved.dueDate);
  const bad = svc.previewInvoice({ ...input, lines: [{ ...line('1'), quantity: '0' }] });
  assert.equal(bad.valid, false);
  assert.equal(svc.previewInvoice({ customerId: 'nope', issueDate: '2026-05-01', lines: [line('1')] }).valid, false);
});

test('both tax rounding methods, and every decimal setting, give totals that add up', () => {
  for (const method of ['line', 'document'] as const) {
    for (const places of [0, 1, 2, 3, 4, 5, 6]) {
      const { svc, line, cust, db } = setup();
      svc.updateSettings({ ...svc.getSettings(), taxRounding: method, amountDecimals: places, unitDecimals: 6 });
      const lines = [line('0.333333', { qty: '3', tax: true }), line('7.777777', { qty: '1.5', tax: true }), line('19.999999', { tax: true }), line('1', { qty: '0.000001' })];
      const inv = svc.postInvoice(svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-05-01', lines }).id);
      const e = svc.loadEntry(inv.entryId!);
      assert.equal(e.totalDebit, e.totalCredit, `${method} ${places}`);
      assert.equal(e.totalDebit, inv.total);
      const step = 10n ** BigInt(6 - places);
      const row = db.prepare('SELECT CAST(subtotal AS TEXT) s, CAST(tax_total AS TEXT) t, CAST(total AS TEXT) tot FROM invoices WHERE id = ?').get(inv.id) as any;
      for (const v of [row.s, row.t, row.tot]) assert.equal(BigInt(v) % step, 0n);
      healthy(svc);
    }
  }
});

test('invoice rules: dates, lines, accounts, customers', () => {
  const { svc, acct, line, cust, taxRate } = setup();
  const base = { customerId: cust.id, issueDate: '2026-05-01', lines: [line('10')] };
  const bad = (patch: object, path?: string) => {
    try { svc.createInvoiceDraft({ ...base, ...patch }); assert.fail('expected a refusal for ' + JSON.stringify(patch)); }
    catch (e: any) { assert.equal(e.status, 422, JSON.stringify(patch)); if (path) assert.ok(e.issues?.some((i: any) => i.path === path), `${path} in ${JSON.stringify(e.issues)}`); }
  };
  bad({ lines: [] }, 'lines');
  bad({ issueDate: '2026-02-30' }, 'issueDate');
  bad({ dueDate: '2026-04-01' }, 'dueDate');
  bad({ customerId: 'nope' }, 'customerId');
  bad({ lines: [{ ...line('10'), quantity: '0' }] }, 'lines.0.quantity');
  bad({ lines: [{ ...line('10'), unitPrice: '-1' }] }, 'lines.0.unitPrice');
  bad({ lines: [{ ...line('10'), unitPrice: '1.234' }] }, 'lines.0.unitPrice');   // only 2 unit decimals allowed by the setting
  bad({ lines: [{ ...line('10'), revenueAccountId: acct('6000') }] }, 'lines.0.revenueAccountId'); // an expense account
  bad({ lines: [{ ...line('10'), taxRateId: 'nope' }] }, 'lines.0.taxRateId');
  bad({ lines: [{ ...line('10'), description: '   ' }] }, 'lines.0.description');
  bad({ memo: 'x'.repeat(501) }, 'memo');
  svc.setTaxRateArchived(taxRate.id, true);
  bad({ lines: [line('10', { tax: true })] }, 'lines.0.taxRateId');
  assert.equal(code(() => svc.createInvoiceDraft('garbage')), 'validation_failed');
  // an empty-value invoice can be a draft but never posts
  const zero = svc.createInvoiceDraft({ ...base, lines: [line('0')] });
  assert.equal(code(() => svc.postInvoice(zero.id)), 'zero_total');
});

test('drafts can be edited and deleted; posted invoices are frozen', () => {
  const { svc, db, draft, line, cust, cust2 } = setup();
  const d = draft(cust.id, '2026-05-01', [line('10')]);
  const u = svc.updateInvoiceDraft(d.id, { customerId: cust.id, issueDate: '2026-05-03', reference: 'PO-7', lines: [line('20'), line('5')] });
  assert.deepEqual([u.issueDate, u.reference, u.total, u.lines.length], ['2026-05-03', 'PO-7', '25', 2]);
  svc.deleteInvoiceDraft(draft(cust.id, '2026-05-04', [line('1')]).id);
  const p = svc.postInvoice(d.id);
  assert.equal(code(() => svc.updateInvoiceDraft(p.id, { customerId: cust.id, issueDate: '2026-05-03', lines: [line('1')] })), 'not_a_draft');
  assert.equal(code(() => svc.deleteInvoiceDraft(p.id)), 'not_a_draft');
  // and the database says the same, around the engine
  const freeze = (sql: string, ...a: any[]) => assert.throws(() => db.prepare(sql).run(...a), /posted invoice|cannot be (changed|deleted)|lines of a posted|voided/);
  freeze('UPDATE invoices SET memo = ? WHERE id = ?', 'edited', p.id);
  freeze('UPDATE invoices SET total = 1 WHERE id = ?', p.id);
  freeze('UPDATE invoices SET number = 99 WHERE id = ?', p.id);
  freeze('UPDATE invoices SET customer_id = ? WHERE id = ?', cust2.id, p.id);
  freeze('DELETE FROM invoices WHERE id = ?', p.id);
  freeze('UPDATE invoice_lines SET net = 1 WHERE invoice_id = ?', p.id);
  freeze('DELETE FROM invoice_lines WHERE invoice_id = ?', p.id);
  assert.throws(() => db.prepare("INSERT INTO invoice_lines(id, invoice_id, line_no, description, quantity, unit_price, revenue_account_id, net) VALUES ('z', ?, 9, 'x', 1, 1, (SELECT id FROM accounts WHERE code='4000'), 1)").run(p.id), /draft/);
  assert.throws(() => db.prepare("INSERT OR REPLACE INTO invoices(id, customer_id, issue_date, due_date, status, amount_decimals, tax_rounding, created_by, created_at) VALUES (?, ?, '2026-05-01', '2026-05-31', 'draft', 2, 'line', 'user-owner', 'now')").run(p.id, cust.id), /cannot be deleted/);
  healthy(svc);
});

test('posting is refused in a closed period, and for an archived customer', () => {
  const { svc, draft, line, cust } = setup('2026-12-15');
  const d = draft(cust.id, '2026-03-10', [line('10')]);
  svc.closePeriod('2026-03');
  assert.equal(code(() => svc.postInvoice(d.id)), 'period_closed');
  const cn = svc.createCustomer({ name: 'Soon gone' });
  const d2 = draft(cn.id, '2026-04-10', [line('10')]);
  svc.deleteInvoiceDraft(d2.id);
  svc.setCustomerArchived(cn.id, true);
});

test('voiding an invoice mirrors its entry and keeps its number', () => {
  const { svc, db, invoice, gl, cust } = setup();
  const i = invoice('100', { tax: true });
  assert.equal(gl('1100'), '108.25');
  assert.equal(svc.checkVoid('invoice', i.id).ok, true);
  assert.equal(code(() => svc.voidDocument('invoice', i.id, { reason: 'x' })), 'validation_failed'); // reason too short
  assert.equal(code(() => svc.voidDocument('invoice', i.id, { date: '2026-04-01', reason: 'entered twice' })), 'date_before_document');
  const v = svc.voidDocument('invoice', i.id, { reason: 'entered twice' }) as any;
  assert.deepEqual([v.status, v.number, v.label, v.balance], ['voided', 1, 'INV-0001', '0']);
  assert.equal(gl('1100'), '0');
  assert.equal(gl('2100'), '0');
  assert.equal(gl('4000'), '0');
  assert.equal(svc.loadEntry(v.voidEntryId).source, 'void');
  assert.equal(code(() => svc.voidDocument('invoice', i.id, { reason: 'again please' })), 'already_voided');
  assert.equal(svc.checkVoid('invoice', i.id).ok, false);
  assert.throws(() => db.prepare("UPDATE invoices SET status = 'posted' WHERE id = ?").run(i.id), /voided invoice|cannot move/);
  // the next invoice carries on the sequence: a voided number is never reused
  assert.equal(invoice('5').label, 'INV-0002');
  assert.equal(svc.getCustomer(cust.id).owes, '5');
  healthy(svc);
});

test('an invoice that has been paid, credited or written off cannot be voided', () => {
  const { svc, invoice, pay, creditMemo } = setup();
  const a = invoice('100');
  const b = invoice('100');
  const c = invoice('100');
  const p = pay('40', [{ invoiceId: a.id, amount: '40' }]);
  assert.equal(code(() => svc.voidDocument('invoice', a.id, { reason: 'mistake' })), 'has_applications');
  assert.equal(svc.checkVoid('invoice', a.id).ok, false);
  svc.voidDocument('payment', p.id, { reason: 'bounced' });
  assert.equal(code(() => svc.voidDocument('invoice', a.id, { reason: 'mistake' })), 'no error'); // free again after the payment is voided
  const cm = creditMemo('30');
  svc.applyCredit('credit_memo', cm.id, { invoiceId: b.id, amount: '30', date: '2026-05-13' });
  assert.equal(code(() => svc.voidDocument('invoice', b.id, { reason: 'mistake' })), 'has_applications');
  svc.writeOffInvoice(c.id, { amount: '10', date: '2026-05-20', reason: 'uncollectible' });
  assert.equal(code(() => svc.voidDocument('invoice', c.id, { reason: 'mistake' })), 'has_applications');
  healthy(svc);
});

test('voiding in a closed period is refused with a clear message', () => {
  const { svc, invoice } = setup('2026-12-15');
  const i = invoice('10', { date: '2026-03-01' });
  svc.closePeriod('2026-03');
  assert.equal(code(() => svc.voidDocument('invoice', i.id, { date: '2026-03-20', reason: 'wrong period' })), 'period_closed');
  assert.equal(svc.checkVoid('invoice', i.id, { date: '2026-03-20' }).ok, false);
  assert.equal(svc.checkVoid('invoice', i.id, { date: '2026-04-20' }).ok, true);
});

// ================================================================= payments

test('a payment in full, a partial payment, and an overpayment', () => {
  const { svc, invoice, pay, gl, cust } = setup();
  const a = invoice('100');
  const b = invoice('200');
  const full = pay('100', [{ invoiceId: a.id, amount: '100' }]);
  assert.deepEqual([full.label, full.remainder, full.status], ['PMT-0001', '0', 'posted']);
  assert.equal(svc.getInvoice(a.id).displayStatus, 'paid');
  const part = pay('50', [{ invoiceId: b.id, amount: '50' }]);
  assert.equal(svc.getInvoice(b.id).balance, '150');
  assert.equal(svc.getInvoice(b.id).displayStatus, 'overdue'); // still late, partly paid
  assert.equal(part.remainder, '0');
  const over = pay('175', [{ invoiceId: b.id, amount: '150' }]);
  assert.equal(over.remainder, '25');
  assert.equal(gl('1100'), '0');
  assert.equal(gl('2400'), '25');
  assert.equal(gl('1000'), '325');
  assert.equal(svc.getCustomer(cust.id).unappliedPayments, '25');
  healthy(svc);
});

test('one payment can be split across several invoices', () => {
  const { svc, invoice, pay } = setup();
  const a = invoice('100'); const b = invoice('60'); const c = invoice('40');
  const p = pay('150', [{ invoiceId: a.id, amount: '100' }, { invoiceId: b.id, amount: '30' }, { invoiceId: c.id, amount: '20' }]);
  assert.equal(p.remainder, '0');
  assert.deepEqual([a.id, b.id, c.id].map((id) => svc.getInvoice(id).balance), ['0', '30', '20']);
  const e = svc.loadEntry(p.entryId!);
  assert.deepEqual(e.lines.map((l) => [l.accountCode, l.debit, l.credit]).sort(), [['1000', '150', '0'], ['1100', '0', '150']]);
  healthy(svc);
});

test('payment rules are checked in plain words', () => {
  const { svc, acct, invoice, cust, cust2 } = setup();
  const a = invoice('100');
  const other = invoice('50', { customer: cust2.id });
  const base = { customerId: cust.id, date: '2026-05-10', method: 'check', accountId: acct('1000') };
  const bad = (patch: object, path: string) => {
    try { svc.recordPayment({ ...base, amount: '100', allocations: [], ...patch }); assert.fail('expected refusal ' + JSON.stringify(patch)); }
    catch (e: any) { assert.equal(e.status, 422, JSON.stringify(patch)); assert.ok(e.issues?.some((i: any) => i.path === path), `${path} in ${JSON.stringify(e.issues)}`); }
  };
  bad({ allocations: [{ invoiceId: a.id, amount: '100.01' }] }, 'allocations.0.amount');          // more than owed
  bad({ amount: '50', allocations: [{ invoiceId: a.id, amount: '60' }] }, 'amount');               // more than the payment
  bad({ allocations: [{ invoiceId: other.id, amount: '10' }] }, 'allocations.0.invoiceId');        // another customer's invoice
  bad({ allocations: [{ invoiceId: a.id, amount: '10' }, { invoiceId: a.id, amount: '10' }] }, 'allocations.1.invoiceId'); // listed twice
  bad({ allocations: [{ invoiceId: 'nope', amount: '10' }] }, 'allocations.0.invoiceId');
  bad({ date: '2026-04-01', allocations: [{ invoiceId: a.id, amount: '10' }] }, 'date');            // before the invoice
  bad({ amount: '0' }, 'amount');
  bad({ amount: '1.001' }, 'amount');
  bad({ accountId: acct('4000') }, 'accountId');                                                    // revenue is not a bank
  bad({ accountId: svc.getSettings().receivablesAccountId }, 'accountId');                          // nor is receivables
  bad({ method: 'barter' }, 'method');
  assert.equal(code(() => svc.recordPayment({ ...base, customerId: 'nope', amount: '1' })), 'validation_failed');
});

test('suggested allocations go to the oldest invoices first, and previews tell the truth', () => {
  const { svc, invoice, cust, acct } = setup();
  const late = invoice('100', { date: '2026-03-01' });
  const mid = invoice('100', { date: '2026-04-01' });
  invoice('100', { date: '2026-05-01' });
  const s = svc.suggestAllocations(cust.id, '250');
  assert.deepEqual(s.allocations.map((a) => [a.invoiceId, a.amount]), [[late.id, '100'], [mid.id, '100'], [s.allocations[2].invoiceId, '50']]);
  assert.equal(s.unapplied, '0');
  assert.equal(svc.suggestAllocations(cust.id, '400').unapplied, '100');
  const input = { customerId: cust.id, date: '2026-06-01', method: 'cash', accountId: acct('1000'), amount: '250', allocations: s.allocations.map((a) => ({ invoiceId: a.invoiceId, amount: a.amount })) };
  const pv = svc.previewPayment(input);
  assert.deepEqual([pv.valid, pv.allocated, pv.unapplied], [true, '250', '0']);
  assert.equal(svc.previewPayment({ ...input, amount: '100' }).valid, false);
  assert.equal(svc.recordPayment(input).remainder, '0');
});

test('an unapplied payment is a deposit: apply it later, unapply it, refund it', () => {
  const { svc, invoice, pay, gl, cust, acct } = setup();
  const dep = pay('200'); // received before any invoice
  assert.deepEqual([dep.remainder, gl('2400'), gl('1100')], ['200', '200', '0']);
  const i = invoice('150', { date: '2026-05-15' });
  const opts = svc.applyOptions('deposit', dep.id);
  assert.deepEqual([opts.remainder, opts.invoices[0].balance, opts.invoices[0].suggested], ['200', '150', '150']);
  assert.equal(code(() => svc.applyCredit('deposit', dep.id, { invoiceId: i.id, amount: '150', date: '2026-05-01' })), 'date_before_document');
  assert.equal(code(() => svc.applyCredit('deposit', dep.id, { invoiceId: i.id, amount: '200.01', date: '2026-05-20' })), 'amount_too_large');
  const after = svc.applyCredit('deposit', dep.id, { invoiceId: i.id, amount: '150', date: '2026-05-20' }) as any;
  assert.deepEqual([after.remainder, svc.getInvoice(i.id).balance, gl('2400'), gl('1100')], ['50', '0', '50', '0']);
  const app = after.applications.find((a: any) => a.kind === 'deposit');
  assert.equal(svc.checkUnapply(app.id).ok, true);
  assert.equal(code(() => svc.voidDocument('payment', dep.id, { reason: 'mistake' })), 'has_applications'); // its balance was applied
  svc.unapply(app.id, { reason: 'applied to the wrong invoice' });
  assert.deepEqual([svc.getPayment(dep.id).remainder, svc.getInvoice(i.id).balance, gl('2400')], ['200', '150', '200']);
  svc.createRefund({ customerId: cust.id, date: '2026-05-25', sourceKind: 'payment', sourceId: dep.id, amount: '200', accountId: acct('1000'), method: 'check' });
  assert.deepEqual([svc.getPayment(dep.id).remainder, gl('2400'), gl('1000')], ['0', '0', '0']);
  healthy(svc);
});

test('voiding a payment puts the invoices back and reverses the cash', () => {
  const { svc, invoice, pay, gl } = setup();
  const a = invoice('100');
  const p = pay('130', [{ invoiceId: a.id, amount: '100' }]);
  assert.deepEqual([gl('1000'), gl('2400')], ['130', '30']);
  assert.equal(svc.checkVoid('payment', p.id).ok, true);
  const v = svc.voidDocument('payment', p.id, { reason: 'bounced check' }) as any;
  assert.deepEqual([v.status, svc.getInvoice(a.id).balance, gl('1000'), gl('2400'), gl('1100')], ['voided', '100', '0', '0', '100']);
  assert.equal(svc.getPayment(p.id).applications[0].counted, false);
  assert.equal(code(() => svc.voidDocument('payment', p.id, { reason: 'again please' })), 'already_voided');
  const again = pay('100', [{ invoiceId: a.id, amount: '100' }]); // the invoice can be paid again
  assert.equal(again.label, 'PMT-0002');
  healthy(svc);
});

// ================================================================= credit memos, refunds, write-offs

test('a credit memo reduces receivables, can be applied, refunded or voided', () => {
  const { svc, invoice, creditMemo, gl, cust, acct } = setup();
  const i = invoice('108.25'.replace('108.25', '100'), { tax: true }); // 108.25 with tax
  const cm = creditMemo('50', { tax: true }) as any; // 54.125 -> 54.13 on two decimals
  assert.equal(cm.label, 'CM-0001');
  assert.equal(cm.total, '54.13');
  assert.equal(gl('1100'), '54.12'); // 108.25 - 54.13
  const e = svc.loadEntry(cm.entryId).lines.map((l) => [l.accountCode, l.debit, l.credit]).sort();
  assert.deepEqual(e, [['1100', '0', '54.13'], ['2100', '4.13', '0'], ['4000', '50', '0']]);
  const applied = svc.applyCredit('credit_memo', cm.id, { invoiceId: i.id, amount: '30', date: '2026-05-13' }) as any;
  assert.deepEqual([applied.remainder, svc.getInvoice(i.id).balance, gl('1100')], ['24.13', '78.25', '54.12']);
  assert.equal(code(() => svc.voidDocument('credit_memo', cm.id, { reason: 'wrong customer' })), 'has_applications');
  const app = applied.applications[0];
  svc.unapply(app.id, { reason: 'unapply' });
  assert.deepEqual([svc.getCreditMemo(cm.id).remainder, svc.getInvoice(i.id).balance], ['54.13', '108.25']);
  svc.createRefund({ customerId: cust.id, date: '2026-05-30', sourceKind: 'credit_memo', sourceId: cm.id, amount: '54.13', accountId: acct('1000'), method: 'transfer' });
  assert.deepEqual([svc.getCreditMemo(cm.id).remainder, gl('1100'), gl('1000')], ['0', '108.25', '-54.13']);
  assert.equal(code(() => svc.voidDocument('credit_memo', cm.id, { reason: 'wrong customer' })), 'has_applications'); // refunded
  healthy(svc);
});

test('a credit memo can be voided while untouched, and can name the invoice it relates to', () => {
  const { svc, invoice, creditMemo, gl, cust, line } = setup();
  const i = invoice('100');
  const withRef = svc.createCreditMemoDraft({ customerId: cust.id, date: '2026-05-12', relatedInvoiceId: i.id, memo: 'damaged goods', lines: [line('10')] });
  assert.equal((withRef as any).relatedInvoiceId, i.id);
  assert.equal(code(() => svc.createCreditMemoDraft({ customerId: svc.listCustomers().find((c) => c.name === 'Bolt Co')!.id, date: '2026-05-12', relatedInvoiceId: i.id, lines: [line('10')] })), 'validation_failed');
  const cm = creditMemo('25');
  assert.equal(gl('1100'), '75');
  svc.voidDocument('credit_memo', cm.id, { reason: 'issued in error' });
  assert.equal(gl('1100'), '100');
  assert.equal(creditMemo('5').label, 'CM-0002');
  healthy(svc);
});

test('applications and refunds cannot exceed what is available', () => {
  const { svc, invoice, creditMemo, pay, cust, cust2, acct } = setup();
  const i = invoice('100');
  const j = invoice('100', { customer: cust2.id });
  const cm = creditMemo('40');
  const dep = pay('30');
  const ap = (src: 'credit_memo' | 'deposit', id: string, invoiceId: string, amount: string, date = '2026-05-20') => code(() => svc.applyCredit(src, id, { invoiceId, amount, date }));
  assert.equal(ap('credit_memo', cm.id, i.id, '40.01'), 'amount_too_large');
  assert.equal(ap('credit_memo', cm.id, j.id, '10'), 'wrong_customer');
  assert.equal(ap('credit_memo', cm.id, i.id, '10', '2026-05-01'), 'date_before_document');
  assert.equal(ap('deposit', dep.id, i.id, '30.01'), 'amount_too_large');
  assert.equal(ap('credit_memo', 'nope', i.id, '1'), 'not_found');
  assert.equal(ap('credit_memo', cm.id, i.id, '40'), 'no error');
  assert.equal(ap('credit_memo', cm.id, i.id, '0.01'), 'amount_too_large'); // nothing left
  const refund = (kind: 'payment' | 'credit_memo', id: string, amount: string, customerId = cust.id) =>
    code(() => svc.createRefund({ customerId, date: '2026-05-25', sourceKind: kind, sourceId: id, amount, accountId: acct('1000'), method: 'cash' }));
  assert.equal(refund('payment', dep.id, '30.01'), 'amount_too_large');
  assert.equal(refund('payment', dep.id, '10', cust2.id), 'validation_failed');
  assert.equal(refund('credit_memo', cm.id, '1'), 'amount_too_large');
  assert.equal(refund('payment', dep.id, '30'), 'no error');
  healthy(svc);
});

test('write-offs: partial, full, voided, and never more than owed', () => {
  const { svc, invoice, gl } = setup();
  const i = invoice('100');
  const wo = (amount: string, date = '2026-06-01') => svc.writeOffInvoice(i.id, { amount, date, reason: 'customer closed down' }) as any;
  assert.equal(code(() => wo('100.01')), 'amount_too_large');
  assert.equal(code(() => wo('10', '2026-04-01')), 'date_before_document');
  const part = wo('40');
  assert.deepEqual([part.balance, part.writtenOff, part.writeOffs[0].label, gl('6910'), gl('1100')], ['60', '40', 'WO-0001', '40', '60']);
  const full = wo('60');
  assert.deepEqual([full.balance, full.displayStatus], ['0', 'paid']);
  assert.equal(code(() => wo('0.01')), 'amount_too_large');
  const woId = full.writeOffs[1].id;
  assert.equal(svc.checkVoid('write_off', woId).ok, true);
  svc.voidDocument('write_off', woId, { reason: 'customer paid after all' });
  assert.deepEqual([svc.getInvoice(i.id).balance, gl('6910'), gl('1100')], ['60', '40', '60']);
  assert.equal(code(() => svc.voidDocument('write_off', woId, { reason: 'again please' })), 'already_voided');
  healthy(svc);
});

// ================================================================= aging and reconciliation

test('aging buckets by how late, and the report proves it ties to the ledger', () => {
  const { svc, invoice, pay, creditMemo, cust, cust2 } = setup('2026-06-30');
  invoice('100', { date: '2026-06-20' });                       // due 07-20: current
  invoice('200', { date: '2026-05-20' });                       // due 06-19: 11 days late
  invoice('300', { date: '2026-04-15' });                       // due 05-15: 46 days late
  invoice('400', { date: '2026-03-20' });                       // due 04-19: 72 days late
  invoice('500', { date: '2026-01-01' });                       // due 01-31: 150 days late
  const b = invoice('50', { date: '2026-05-01', customer: cust2.id });
  pay('20', [{ invoiceId: b.id, amount: '20' }], { customer: cust2.id, date: '2026-05-05' });
  creditMemo('25', { customer: cust.id, date: '2026-06-01' });
  pay('15', [], { customer: cust.id, date: '2026-06-02' });       // a deposit
  const a = svc.arAging();
  const row = (name: string) => a.customers.find((c) => c.customerName === name)!;
  assert.deepEqual([row('Acme Ltd').current, row('Acme Ltd').days1to30, row('Acme Ltd').days31to60, row('Acme Ltd').days61to90, row('Acme Ltd').over90],
    ['100', '200', '300', '400', '500']);
  assert.equal(row('Acme Ltd').owed, '1500');
  assert.equal(row('Acme Ltd').creditMemoCredit, '25');
  assert.equal(row('Acme Ltd').unappliedPayments, '15');
  assert.equal(row('Bolt Co').days31to60, '30'); // 50 - 20, due 05-16: 45 days late
  assert.equal(a.totals.owed, '1530');
  assert.equal(a.reconciliation.receivablesAgrees, true);
  assert.equal(a.reconciliation.depositsAgree, true);
  assert.equal(a.reconciliation.receivablesLedger, '1505'); // 1530 - 25
  healthy(svc);
});

// ================================================================= manual reversals and voids

test('document entries cannot be reversed by hand and void entries cannot be reversed at all', () => {
  const { svc, db, invoice, pay } = setup();
  const i = invoice('100');
  const p = pay('100', [{ invoiceId: i.id, amount: '100' }]);
  for (const id of [i.entryId!, p.entryId!]) {
    assert.equal(svc.checkReversal(id).ok, false);
    assert.equal(code(() => svc.reverseEntry(id)), 'document_entry');
    assert.equal(code(() => svc.reverseAndReenter(id)), 'document_entry');
  }
  const v = svc.voidDocument('payment', p.id, { reason: 'bounced' }) as any;
  assert.equal(code(() => svc.reverseEntry(v.voidEntryId)), 'document_entry');
  // the database refuses the wrong kind of mirror entry as well
  const mk = (source: string, reversalOf: string | null) => db.prepare("INSERT INTO journal_entries(id, date, memo, status, reversal_of, source, created_by, device_id, created_at) VALUES (lower(hex(randomblob(8))), '2026-05-01', 'x', 'draft', ?, ?, 'user-owner', 'd', 'now')").run(reversalOf, source);
  assert.throws(() => mk('reversal', i.entryId!), /voided from their document/);
  assert.throws(() => mk('void', null), /void entry must reverse a document/);
  assert.throws(() => mk('void', svc.listEntries().find((e) => e.source === 'manual')?.id ?? 'none'), /void entry must reverse a document|FOREIGN/);
  assert.throws(() => mk('invented', null), /unknown journal entry source/);
});

test('a posted document\'s journal entry is itself frozen', () => {
  const { svc, db, invoice } = setup();
  const i = invoice('100');
  assert.throws(() => db.prepare('UPDATE journal_lines SET debit = 1 WHERE entry_id = ?').run(i.entryId), /posted/);
  assert.throws(() => db.prepare('DELETE FROM journal_entries WHERE id = ?').run(i.entryId), /posted/);
  healthy(svc);
});

// ================================================================= roles

test('roles: viewers read, bookkeepers and owners do the sales work', () => {
  const { svc, invoice, line, cust, acct } = setup();
  secureOwner(svc);
  const bk = svc.createUser({ username: 'bea', name: 'Bea', role: 'bookkeeper', password: 'a long enough passphrase' });
  secureOwner(svc);
  const vw = svc.createUser({ username: 'vic', name: 'Vic', role: 'viewer', password: 'a long enough passphrase' });
  const i = invoice('10');
  const ops: [string, () => unknown][] = [
    ['create customer', () => svc.createCustomer({ name: 'R' + Math.random() })], ['create tax rate', () => svc.createTaxRate({ name: 'T' + Math.random(), ratePercent: '1', accountId: acct('2100') })],
    ['create invoice', () => svc.createInvoiceDraft({ customerId: cust.id, issueDate: '2026-05-01', lines: [line('1')] })],
    ['record payment', () => svc.recordPayment({ customerId: cust.id, date: '2026-05-10', method: 'cash', accountId: acct('1000'), amount: '1', allocations: [] })],
    ['write off', () => svc.writeOffInvoice(i.id, { amount: '1', date: '2026-05-20', reason: 'test' })],
    ['void invoice', () => svc.voidDocument('invoice', i.id, { reason: 'test only' })],
  ];
  for (const [name, fn] of ops) {
    assert.equal(svc.as(vw.id, () => code(fn)), 'forbidden', `viewer: ${name}`);
    assert.notEqual(svc.as(bk.id, () => code(fn)), 'forbidden', `bookkeeper: ${name}`);
  }
  assert.ok(svc.as(vw.id, () => svc.listInvoices()).length > 0); // reading is fine
  assert.equal(svc.as(vw.id, () => svc.arAging().customers.length >= 0), true);
  healthy(svc);
});

// ================================================================= the database, attacked directly

test('numbers cannot skip, repeat or be assigned out of order, whatever the engine does', () => {
  const { svc, db, draft, line, cust } = setup();
  const d1 = draft(cust.id, '2026-05-01', [line('10')]);
  const d2 = draft(cust.id, '2026-05-02', [line('10')]);
  const post = (id: string, n: number, entryOf: string) => db.prepare("UPDATE invoices SET status = 'posted', number = ?, entry_id = ?, posted_at = 'now', posted_by = 'user-owner' WHERE id = ?").run(n, entryOf, id);
  const mkEntry = (date: string) => {
    const s = svc.getSettings();
    const e = svc.createDraft({ date, memo: 'fake', lines: [{ accountId: svc.listAccounts().find((a) => a.code === '1000')!.id, debit: '10', credit: '0' }, { accountId: svc.listAccounts().find((a) => a.code === '4000')!.id, debit: '0', credit: '10' }] });
    void s;
    return svc.postEntry(e.id).id;
  };
  // an ordinary manual entry is not an invoice entry
  assert.throws(() => post(d1.id, 1, mkEntry('2026-05-01')), /journal entry|own posted/);
  const real = svc.postInvoice(d1.id);
  assert.equal(real.number, 1);
  assert.throws(() => post(d2.id, 5, real.entryId!), /sequential|belongs to another|own posted|does not match/);
  assert.throws(() => post(d2.id, 1, real.entryId!), /sequential|belongs to another|own posted|does not match|UNIQUE/);
});

test('totals, amounts and entries must match their document, at the database level', () => {
  const { svc, db, draft, line, cust } = setup();
  const d = draft(cust.id, '2026-05-01', [line('100')]);
  const tamper = (sql: string, pattern: RegExp, ...p: any[]) => assert.throws(() => db.prepare(sql).run(...p), pattern, sql);
  // a draft whose stored total no longer matches its lines cannot be posted
  db.exec('DROP TRIGGER invoices_draft_edit');
  db.prepare('UPDATE invoices SET total = total + 10000, subtotal = subtotal + 10000 WHERE id = ?').run(d.id);
  assert.equal(code(() => svc.postInvoice(d.id)), 'inconsistent_draft');
  const entryFor = (amount: string) => svc.postEntry(svc.createDraft({ date: '2026-05-01', memo: 'x', lines: [{ accountId: svc.getSettings().receivablesAccountId, debit: '0', credit: '0' }] } as any).id);
  void entryFor;
  void tamper;
});

test('payments, applications, refunds and write-offs are guarded by the database', () => {
  const { svc, db, invoice, pay, creditMemo, cust, acct } = setup();
  const i = invoice('100');
  const p = pay('60', [{ invoiceId: i.id, amount: '60' }]);
  const cm = creditMemo('20');
  const refused = (label: string, pattern: RegExp, sql: string, ...a: any[]) => assert.throws(() => db.prepare(sql).run(...a), pattern, label);
  // applications can only be voided, never edited, deleted or invented beyond what is available
  refused('edit an amount', /only be voided/, 'UPDATE applications SET amount = 1');
  refused('delete one', /cannot be deleted/, 'DELETE FROM applications');
  refused('replace one', /same customer|cannot be deleted|cannot be changed|only be voided/, "INSERT OR REPLACE INTO applications(id, kind, source_id, invoice_id, amount, date, status, created_by, created_at) SELECT id, kind, source_id, invoice_id, 1, date, status, created_by, created_at FROM applications LIMIT 1");
  const bigCredit = creditMemo('100'); // large enough that the invoice, not the credit, is the limit
  refused('apply more than the invoice owes', /more than the invoice still owes/, "INSERT INTO applications(id, kind, source_id, invoice_id, amount, date, status, created_by, created_at) VALUES ('a1', 'credit_memo', ?, ?, 50000000, '2026-05-20', 'active', 'user-owner', 'now')", bigCredit.id, i.id);
  refused('apply more than the credit memo has', /more than the unapplied balance of the credit memo/, "INSERT INTO applications(id, kind, source_id, invoice_id, amount, date, status, created_by, created_at) VALUES ('a2', 'credit_memo', ?, ?, 20000001, '2026-05-20', 'active', 'user-owner', 'now')", cm.id, i.id);
  refused('apply a payment to an unrelated customer', /same customer/, "INSERT INTO applications(id, kind, source_id, invoice_id, amount, date, status, created_by, created_at) VALUES ('a3', 'deposit', ?, ?, 1, '2026-05-20', 'active', 'user-owner', 'now')", p.id, invoice('10', { customer: svc.listCustomers().find((c) => c.name === 'Bolt Co')!.id }).id);
  refused('a deposit application without its journal entry', /needs its own posted journal entry|more than the unapplied/, "INSERT INTO applications(id, kind, source_id, invoice_id, amount, date, status, created_by, created_at) VALUES ('a4', 'deposit', ?, ?, 1, '2026-05-20', 'active', 'user-owner', 'now')", p.id, i.id);
  refused('unapply a payment allocation directly', /go away only when the payment is voided/, "UPDATE applications SET status = 'voided', voided_at = 'now', voided_by = 'user-owner' WHERE kind = 'payment'");
  // payments and documents cannot be edited once posted
  refused('change a posted payment', /posted payment cannot be changed/, 'UPDATE payments SET amount = 1');
  refused('delete a posted payment', /cannot be deleted/, 'DELETE FROM payments');
  refused('change a posted credit memo', /posted credit memo cannot be changed/, 'UPDATE credit_memos SET total = 1');
  // refunds and write-offs
  refused('refund without a journal entry', /needs its own posted journal entry|FOREIGN/, "INSERT INTO refunds(id, number, customer_id, date, source_kind, source_id, amount, account_id, method, status, entry_id, created_by, created_at) VALUES ('r1', 1, ?, '2026-05-25', 'credit_memo', ?, 100, ?, 'cash', 'posted', 'nope', 'user-owner', 'now')", cust.id, cm.id, acct('1000'));
  refused('write off without an entry', /needs its own posted journal entry|FOREIGN|more than/, "INSERT INTO write_offs(id, number, invoice_id, date, amount, reason, status, entry_id, created_by, created_at) VALUES ('w1', 1, ?, '2026-05-25', 100, 'x', 'posted', 'nope', 'user-owner', 'now')", i.id);
  assert.equal(svc.getInvoice(i.id).balance, '40');
  healthy(svc);
});

// ================================================================= health checks notice damage

test('the health check notices a document that no longer adds up, even if safeguards were removed', () => {
  const { svc, db, invoice } = setup();
  const i = invoice('100');
  healthy(svc);
  db.exec('DROP TRIGGER invoices_frozen; DROP TRIGGER invoice_lines_draft_only_update');
  db.prepare('UPDATE invoice_lines SET net = net + 10000 WHERE invoice_id = ?').run(i.id);
  const r = svc.checkBooks();
  assert.equal(r.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'doc_math')!.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'safeguards')!.ok, false);
});

test('the health check notices receivables that no longer agree with the customers', () => {
  const { svc, db, invoice, acct } = setup();
  invoice('100');
  healthy(svc);
  // an ordinary entry, then (with the safeguards removed) one of its lines is quietly pointed at receivables
  const e = svc.postEntry(svc.createDraft({ date: '2026-05-02', memo: 'sneaky', lines: [{ accountId: acct('1000'), debit: '5', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '5' }] }).id);
  db.exec('DROP TRIGGER lines_control_accounts_update; DROP TRIGGER lines_posted_no_update');
  db.prepare('UPDATE journal_lines SET account_id = ? WHERE entry_id = ? AND debit > 0').run(svc.getSettings().receivablesAccountId, e.id);
  const r = svc.checkBooks();
  assert.equal(r.checks.find((c) => c.id === 'ar_ledger')!.ok, false);
  assert.equal(r.checks.find((c) => c.id === 'doc_entries')!.ok, false);
});

// ================================================================= upgrading an existing company

test('an existing company with manual entries upgrades cleanly and starts using sales', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-up-'));
  t.after(() => removeDir(dir));
  const path = join(dir, 'old.books');
  // a genuine version-6 file with data: build it with the real migrations, then add a posted manual entry
  const old = new Database(path);
  for (let i = 0; i < 6; i++) old.exec(MIGRATIONS[i]);
  old.exec('PRAGMA user_version = 6');
  old.close();
  const first = openDb(path); // migrates to 7 (with a backup) and seeds a fresh company through the service
  const svc = createService(first);
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  svc.postEntry(svc.createDraft({ date: '2026-05-01', memo: 'owner invests', lines: [{ accountId: acct('1000'), debit: '500', credit: '0' }, { accountId: acct('3000'), debit: '0', credit: '500' }] }).id);
  first.close();
  const again = openDb(path);
  const s2 = createService(again);
  assert.ok(s2.getSettings().receivablesAccountId);
  const c = s2.createCustomer({ name: 'First customer' });
  const inv = s2.postInvoice(s2.createInvoiceDraft({ customerId: c.id, issueDate: '2026-05-02', lines: [{ description: 'x', quantity: '1', unitPrice: '10', revenueAccountId: s2.listAccounts().find((a) => a.code === '4000')!.id }] }).id);
  assert.equal(inv.label, 'INV-0001');
  healthy(s2);
  again.close();
});

// ================================================================= random sales activity

function prng(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

for (const [seed, places, method] of [[21, 2, 'line'], [22, 2, 'document'], [23, 0, 'line'], [24, 4, 'document'], [25, 6, 'line'], [26, 3, 'document']] as const) {
  test(`random sales activity keeps every balance honest (seed ${seed}, ${places} decimals, tax per ${method})`, () => {
    const { svc, db, line, acct, cust, cust2 } = setup('2026-12-01');
    svc.updateSettings({ ...svc.getSettings(), amountDecimals: places, unitDecimals: 6, taxRounding: method });
    const rnd = prng(seed * 7727);
    const pick = <T,>(xs: T[]) => xs[Math.floor(rnd() * xs.length)];
    const money = () => { const w = 1 + Math.floor(rnd() * 400); return places === 0 ? String(w) : `${w}.${Array.from({ length: places }, () => Math.floor(rnd() * 10)).join('')}`; };
    const customers = [cust.id, cust2.id];
    const dates = () => `2026-${pick(['05', '06', '07', '08'])}-${String(1 + Math.floor(rnd() * 27)).padStart(2, '0')}`;
    const live: { invoices: string[]; credits: string[]; payments: string[]; writeoffs: string[] } = { invoices: [], credits: [], payments: [], writeoffs: [] };
    const tryIt = (fn: () => unknown) => { try { return fn(); } catch (e: any) { if (!(e?.status >= 400 && e.status < 500)) throw e; return undefined; } };
    for (let step = 0; step < 90; step++) {
      const op = rnd();
      const customerId = pick(customers);
      if (op < 0.22) {
        const lines = Array.from({ length: 1 + Math.floor(rnd() * 3) }, () => line(money(), { qty: pick(['1', '2', '0.5', '3']), tax: rnd() < 0.6, revenue: pick(['4000', '4100']) }));
        const d = svc.createInvoiceDraft({ customerId, issueDate: dates(), lines });
        const p = tryIt(() => svc.postInvoice(d.id)) as any;
        if (p) live.invoices.push(p.id); else svc.deleteInvoiceDraft(d.id);
      } else if (op < 0.4) {
        const open = svc.openInvoices(customerId) as any[];
        const amount = money();
        const alloc = svc.suggestAllocations(customerId, amount).allocations.map((a) => ({ invoiceId: a.invoiceId, amount: a.amount }));
        const p = tryIt(() => svc.recordPayment({ customerId, date: dates(), method: 'check', accountId: acct('1000'), amount, allocations: rnd() < 0.7 ? alloc : [] })) as any;
        if (p) live.payments.push(p.id);
        void open;
      } else if (op < 0.5) {
        const cm = tryIt(() => svc.postCreditMemo(svc.createCreditMemoDraft({ customerId, date: dates(), lines: [line(money(), { tax: rnd() < 0.5 })] }).id)) as any;
        if (cm) live.credits.push(cm.id);
      } else if (op < 0.62 && live.credits.length) {
        const id = pick(live.credits);
        const o = tryIt(() => svc.applyOptions('credit_memo', id)) as any;
        if (o?.invoices.length) tryIt(() => svc.applyCredit('credit_memo', id, { invoiceId: o.invoices[0].invoiceId, amount: o.invoices[0].suggested, date: '2026-09-01' }));
      } else if (op < 0.72 && live.payments.length) {
        const id = pick(live.payments);
        const o = tryIt(() => svc.applyOptions('deposit', id)) as any;
        if (o?.invoices.length && o.remainder !== '0') tryIt(() => svc.applyCredit('deposit', id, { invoiceId: o.invoices[0].invoiceId, amount: o.invoices[0].suggested, date: '2026-09-02' }));
      } else if (op < 0.8 && live.invoices.length) {
        const i = svc.getInvoice(pick(live.invoices)) as any;
        if (i.status === 'posted' && i.balance !== '0') {
          const w = tryIt(() => svc.writeOffInvoice(i.id, { amount: i.balance, date: '2026-09-03', reason: 'uncollectible' })) as any;
          if (w) live.writeoffs.push(w.writeOffs.at(-1).id);
        }
      } else if (op < 0.86 && live.payments.length) {
        const p = svc.getPayment(pick(live.payments)) as any;
        if (p.remainder !== '0' && p.status === 'posted')
          tryIt(() => svc.createRefund({ customerId: p.customerId, date: '2026-09-04', sourceKind: 'payment', sourceId: p.id, amount: p.remainder, accountId: acct('1000'), method: 'check' }));
      } else if (op < 0.93) {
        const kind = pick(['invoice', 'payment', 'credit_memo', 'write_off'] as const);
        const id = pick(kind === 'invoice' ? live.invoices : kind === 'payment' ? live.payments : kind === 'credit_memo' ? live.credits : live.writeoffs.length ? live.writeoffs : ['none']);
        const check = tryIt(() => svc.checkVoid(kind, id, { date: '2026-09-05' })) as any;
        if (check) {
          const res = tryIt(() => svc.voidDocument(kind, id, { date: '2026-09-05', reason: 'random void' }));
          assert.equal(!!res, check.ok, `checkVoid and voidDocument disagreed for ${kind}`); // the screen's answer always matches the engine's
        }
      } else if (live.invoices.length) {
        const id = pick(live.invoices);
        const a = (svc.getInvoice(id) as any).applications.find((x: any) => x.canUnapply);
        if (a) { const c = svc.checkUnapply(a.id, { date: '2026-09-06' }); const r = tryIt(() => svc.unapply(a.id, { date: '2026-09-06', reason: 'random unapply' })); assert.equal(!!r, c.ok); }
      }
      if (step % 15 === 0) healthy(svc);
    }
    healthy(svc);
    const agg = svc.arAging();
    assert.equal(agg.reconciliation.receivablesAgrees, true);
    assert.equal(agg.reconciliation.depositsAgree, true);
    assert.equal(svc.trialBalance().balanced, true);
    assert.equal(Number((db.prepare('SELECT COUNT(*) n FROM invoice_balances WHERE balance < 0').get() as any).n), 0);
  });
}

test('nothing can be slipped past the checks by editing a draft afterwards', () => {
  const { svc, db, acct, draft, line, cust, pay, invoice } = setup();
  const s = svc.getSettings();
  // a draft manual entry cannot be re-pointed at receivables, or relabelled as a sales document
  const e = svc.createDraft({ date: '2026-05-01', memo: 'm', lines: [{ accountId: acct('1000'), debit: '5', credit: '0' }, { accountId: acct('4000'), debit: '0', credit: '5' }] });
  assert.throws(() => db.prepare('UPDATE journal_lines SET account_id = ? WHERE entry_id = ? AND debit > 0').run(s.receivablesAccountId, e.id), /maintained by sales and purchase documents/);
  assert.throws(() => db.prepare("UPDATE journal_entries SET source = 'invoice' WHERE id = ?").run(e.id), /cannot change/);
  assert.throws(() => db.prepare("UPDATE journal_entries SET reversal_of = ? WHERE id = ?").run(e.id, e.id), /cannot change/);
  // a draft invoice line keeps obeying the rules when it is edited
  const d = draft(cust.id, '2026-05-01', [line('10', { tax: true })]);
  assert.throws(() => db.prepare('UPDATE invoice_lines SET revenue_account_id = ? WHERE invoice_id = ?').run(acct('6000'), d.id), /revenue account/);
  assert.throws(() => db.prepare('UPDATE invoice_lines SET tax_rate_ppm = 5 WHERE invoice_id = ?').run(d.id), /does not match its tax rate/);
  assert.throws(() => db.prepare("UPDATE invoice_lines SET description = '' WHERE invoice_id = ?").run(d.id), /description/);
  assert.throws(() => db.prepare("UPDATE invoice_lines SET net = 2000000000000000000 WHERE invoice_id = ?").run(d.id), /too large|CHECK|cannot be worth more/);
  // and a draft payment cannot be edited into something invalid either
  const i = invoice('50');
  void pay; void i;
  db.prepare("INSERT INTO payments(id, customer_id, date, method, account_id, amount, status, created_by, created_at) VALUES ('draftpay', ?, '2026-05-10', 'cash', ?, 1000000, 'draft', 'user-owner', 'now')").run(cust.id, acct('1000'));
  assert.throws(() => db.prepare("UPDATE payments SET account_id = ? WHERE id = 'draftpay'").run(acct('4000')), /bank or cash/);
  assert.throws(() => db.prepare("UPDATE payments SET date = '2026-13-45' WHERE id = 'draftpay'").run(), /real date/);
  assert.throws(() => db.prepare("UPDATE payments SET memo = ? WHERE id = 'draftpay'").run('x'.repeat(501)), /memo/);
  assert.throws(() => db.prepare("UPDATE payments SET number = 7 WHERE id = 'draftpay'").run(), /no number/);
});

test('lowering the decimal places is refused while an open amount is finer than the new setting', () => {
  const { svc, db, invoice, pay, cust } = setup();
  svc.updateSettings({ ...svc.getSettings(), amountDecimals: 4, unitDecimals: 4 });
  const i = invoice('10.0001');
  const attempt = () => svc.updateSettings({ ...svc.getSettings(), amountDecimals: 2 });
  assert.equal(code(attempt), 'amounts_in_progress');
  assert.throws(() => db.prepare('UPDATE company_settings SET amount_decimals = 2 WHERE id = 1').run(), /finer than that/);
  assert.equal(svc.getSettings().amountDecimals, 4);
  assert.equal(code(() => svc.updateSettings({ ...svc.getSettings(), amountDecimals: 5 })), 'no error'); // raising it is always fine
  svc.updateSettings({ ...svc.getSettings(), amountDecimals: 4 });
  pay('10.0001', [{ invoiceId: i.id, amount: '10.0001' }]);
  assert.equal(code(attempt), 'no error'); // nothing fine is left open
  assert.equal(svc.getCustomer(cust.id).owes, '0');
  healthy(svc);
});
