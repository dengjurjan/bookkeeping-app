// Payments and refunds move money through a bank or cash account (KP-7): an account whose cash flow class is "cash", the same marker the cash flow
// report, the dashboard and the bank importer use. Proved here in the engine (plain-language refusals), in the database on its own, and that a file
// which already paid from another asset account keeps working: the rule is for new payments only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';

function books() {
  const db = openDb(':memory:');
  const svc = createService(db, { today: () => '2026-06-15' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const vendor = svc.createVendor({ name: 'Bolt Supplies' });
  const customer = svc.createCustomer({ name: 'Acme Ltd' });
  const bill = (amount: string, ref: string) =>
    svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: '2026-05-01', vendorRef: ref, lines: [{ description: 'Goods', quantity: '1', unitPrice: amount, accountId: acct('6100') }] }).id) as any;
  const invoice = (amount: string) =>
    svc.postInvoice(svc.createInvoiceDraft({ customerId: customer.id, issueDate: '2026-05-01', lines: [{ description: 'Work', quantity: '1', unitPrice: amount, revenueAccountId: acct('4000'), taxRateId: null }] }).id) as any;
  return { db, svc, acct, vendor, customer, bill, invoice };
}
const issues = (fn: () => unknown) => { try { fn(); return ['no error']; } catch (e: any) { return (e.issues ?? []).map((i: any) => `${i.path}: ${i.message}`).concat(e.code ?? e.message); } };

test('a bill payment can only be paid from a bank or cash account, and the refusal says how to fix it', () => {
  const { svc, acct, vendor, bill } = books();
  const b = bill('100', 'B-1');
  const pay = (accountId: string) => svc.recordBillPayment({ vendorId: vendor.id, date: '2026-06-01', method: 'check', accountId, amount: '40', allocations: [{ billId: b.id, amount: '40' }] });
  for (const code of ['1200', '1300', '1500']) {
    const out = issues(() => pay(acct(code)));
    assert.match(out[0], /^accountId: .*must be a bank or cash account/, `refused ${code}: ${out}`);
    assert.match(out[0], /cash flow/i, 'says where to change it');
  }
  assert.equal(pay(acct('1000')).status, 'posted');
  const other = svc.createAccount({ code: '1010', name: 'Business Savings', type: 'asset', cashFlow: 'cash' }).id as string;
  assert.equal(pay(other).status, 'posted', 'any asset account marked cash works, not only the starter one');
});

test('the same holds for customer payments and for refunds on both sides', () => {
  const { svc, acct, vendor, customer, bill, invoice } = books();
  const inv = invoice('200'); const b = bill('100', 'B-2');
  assert.match(issues(() => svc.recordPayment({ customerId: customer.id, date: '2026-06-01', method: 'check', accountId: acct('1200'), amount: '50', allocations: [{ invoiceId: inv.id, amount: '50' }] }))[0], /must be a bank or cash account/);
  const p = svc.recordPayment({ customerId: customer.id, date: '2026-06-01', method: 'check', accountId: acct('1000'), amount: '300', allocations: [{ invoiceId: inv.id, amount: '200' }] }) as any;
  assert.match(issues(() => svc.createRefund({ customerId: customer.id, date: '2026-06-02', sourceKind: 'payment', sourceId: p.id, amount: '10', accountId: acct('1200'), method: 'check' }))[0], /must be a bank or cash account/);
  const bp = svc.recordBillPayment({ vendorId: vendor.id, date: '2026-06-01', method: 'check', accountId: acct('1000'), amount: '150', allocations: [{ billId: b.id, amount: '100' }] }) as any;
  assert.match(issues(() => svc.createVendorRefund({ vendorId: vendor.id, date: '2026-06-02', sourceKind: 'prepayment', sourceId: bp.id, amount: '5', accountId: acct('1200'), method: 'check' }))[0], /must be a bank or cash account/);
  svc.createRefund({ customerId: customer.id, date: '2026-06-02', sourceKind: 'payment', sourceId: p.id, amount: '10', accountId: acct('1000'), method: 'check' });
  svc.createVendorRefund({ vendorId: vendor.id, date: '2026-06-02', sourceKind: 'prepayment', sourceId: bp.id, amount: '5', accountId: acct('1000'), method: 'check' });
});

test('the database refuses the same on its own, for new payments, draft edits and refunds', () => {
  const { svc, db, acct, vendor, customer } = books();
  const ins = (table: string, id: string, owner: string, account: string) => db.prepare(`INSERT INTO ${table}(id, ${owner === 'v' ? 'vendor_id' : 'customer_id'}, date, method, account_id, amount, status, created_by, created_at) VALUES (?, ?, '2026-06-01', 'check', ?, 1000000, 'draft', 'user-owner', 'now')`).run(id, owner === 'v' ? vendor.id : customer.id, account);
  assert.throws(() => ins('bill_payments', 'x1', 'v', acct('1200')), /bank or cash account/);
  assert.throws(() => ins('payments', 'x2', 'c', acct('1200')), /bank or cash account/);
  ins('bill_payments', 'ok1', 'v', acct('1000'));
  ins('payments', 'ok2', 'c', acct('1000'));
  assert.throws(() => db.prepare("UPDATE bill_payments SET account_id = ? WHERE id = 'ok1'").run(acct('1200')), /bank or cash account/);
  assert.throws(() => db.prepare("UPDATE payments SET account_id = ? WHERE id = 'ok2'").run(acct('1200')), /bank or cash account/);
  void svc;
});

test('a file that already paid from another asset account keeps working: only new payments are held to the rule', () => {
  const { svc, db, acct, vendor, bill } = books();
  const b = bill('100', 'B-3');
  // the migration only adds triggers on new rows and drafts (it has no data statements), so nothing already stored is looked at. An old payment is
  // made here by marking the account as cash for a moment, as a company might have done before it reclassified the account.
  svc.setCashFlow(acct('1200'), { cashFlow: 'cash' });
  const old = svc.recordBillPayment({ vendorId: vendor.id, date: '2026-06-01', method: 'check', accountId: acct('1200'), amount: '40', allocations: [{ billId: b.id, amount: '40' }] }) as any;
  svc.setCashFlow(acct('1200'), { cashFlow: 'operating' });
  assert.equal((svc.getBillPayment(old.id) as any).accountName.startsWith('1200'), true, 'the old payment still reads');
  assert.match(issues(() => svc.recordBillPayment({ vendorId: vendor.id, date: '2026-06-02', method: 'check', accountId: acct('1200'), amount: '10', allocations: [{ billId: b.id, amount: '10' }] }))[0], /bank or cash/, 'but a new one from it is refused');
  assert.equal(svc.checkBooks().ok, true);
  svc.voidPurchase('bill_payment', old.id, { reason: 'Entered by mistake' });
  assert.equal((svc.getBillPayment(old.id) as any).status, 'voided', 'an old payment can still be voided');
  assert.equal(svc.checkBooks().ok, true);
  assert.ok((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'trigger' AND name LIKE '%cash_account%'").get() as any).n >= 6, 'the rule is in the database');
});
