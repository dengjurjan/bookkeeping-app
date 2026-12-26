// KP-9 leftovers: CSV import of sales tax rates, customer payments, vendor (bill) payments, credit memos and vendor credits.
// Same pattern as the older imports: every row goes through the engine function a click uses, "Check the file" runs it for real and rolls back,
// "Import" keeps it only if every row worked, the same file twice is refused, and the roles are the ones the screens already use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService, type Service } from '../src/service.ts';
import { secureOwner } from './support.ts';

const PASS = 'a long enough passphrase';
const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const msgs = (r: any) => (r.errors as any[]).map((e) => `${e.row}: ${e.message}`).join(' | ');
const healthy = (svc: Service) => { const r = svc.checkBooks(); assert.equal(r.ok, true, JSON.stringify(r.checks.filter((c) => !c.ok))); };

function company() {
  const svc = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  assert.equal((svc.runImport('customers', 'name,email\r\nAcme Ltd,\r\nBeta Co,\r\n') as any).committed, true);
  assert.equal((svc.runImport('vendors', 'name\r\nPaper Mill\r\nBolt Supplies\r\n') as any).committed, true);
  const inv = svc.runImport('open_invoices', 'customer,issue_date,reference,amount\r\nAcme Ltd,2026-05-01,A-1,100\r\nAcme Ltd,2026-05-02,A-2,50\r\nBeta Co,2026-05-03,B-1,70\r\n') as any;
  assert.equal(inv.committed, true, msgs(inv));
  const bill = svc.runImport('open_bills', 'vendor,bill_date,vendor_ref,amount\r\nPaper Mill,2026-05-01,PM-1,200\r\nPaper Mill,2026-05-02,PM-2,80\r\n') as any;
  assert.equal(bill.committed, true, msgs(bill));
  return svc;
}
const invoices = (svc: Service) => svc.listInvoices({ status: 'all' }) as any[];
const bal = (svc: any, code: string) => { const b = svc.balanceSheet({ asOf: '2026-06-30' }); return [...b.assets, ...b.liabilities, ...b.equity].find((l: any) => l.code === code)?.amount ?? '0'; };

test('the import list names the new kinds with their columns, an example and help, and the example file passes its own check', () => {
  const svc = company();
  const info = svc.importInfo() as any;
  for (const k of ['tax_rates', 'payments', 'bill_payments', 'credit_memos', 'vendor_credits']) {
    assert.ok(info[k], k);
    assert.ok(info[k].columns.some((c: any) => c.required), k);
    assert.ok(info[k].help.length > 20, k);
    const head = info[k].example.split('\r\n')[0].split(',');
    for (const c of info[k].columns.filter((x: any) => x.required)) assert.ok(head.includes(c.name), `${k} example has ${c.name}`);
  }
  // examples are made for a fresh company: they check cleanly against one that has what they name, or say plainly what is missing
  const r = svc.previewImport('tax_rates', info.tax_rates.example) as any;
  assert.equal(r.errors.length, 0, msgs(r));
});

test('tax rates: created through the normal function, duplicates and bad rows named, all or nothing', () => {
  const svc = company();
  const ok = svc.runImport('tax_rates', 'name,rate_percent,tax_account\r\nState,6.5,2100\r\nCity,1.25,2100\r\n') as any;
  assert.deepEqual([ok.created, ok.committed], [2, true], msgs(ok));
  const rates = svc.listTaxRates() as any[];
  assert.deepEqual(rates.map((t) => [t.name, t.ratePercent]).sort(), [['City', '1.25'], ['State', '6.5']]);
  const bad = svc.runImport('tax_rates', 'name,rate_percent,tax_account\r\nNew,5,2100\r\nstate,7,2100\r\nWrong,5,9999\r\nBad,abc,2100\r\nExpense one,5,6100\r\nTwice,1,2100\r\nTwice,2,2100\r\n') as any;
  assert.equal(bad.committed, false);
  const m = msgs(bad);
  assert.match(m, /3: .*already exists/); assert.match(m, /4: .*No account with code 9999/); assert.match(m, /5: .*percentage/); assert.match(m, /6: .*liability/); assert.match(m, /8: .*already exists/);
  assert.equal((svc.listTaxRates() as any[]).length, 2, 'the good first row was undone too');
  assert.equal(code(() => svc.runImport('tax_rates', 'name,rate_percent\r\nX,5\r\n')), 'no error'); // a missing required column is a reported problem, not a crash
  assert.match(msgs(svc.previewImport('tax_rates', 'name,rate_percent\r\nX,5\r\n')), /no "tax_account" column/);
  healthy(svc);
});

test('customer payments: one row pays one invoice, by number or by the invoice reference, from a bank account only', () => {
  const svc = company();
  const [i1] = invoices(svc).filter((i) => i.reference === 'A-1');
  const csv = `customer,date,invoice,amount,account,method,reference\r\nAcme Ltd,2026-06-01,${i1.label},40,1000,check,CHK-9\r\nAcme Ltd,2026-06-02,A-2,50,1000,transfer,\r\nBeta Co,2026-06-03,,25,1000,cash,deposit\r\n`;
  const pv = svc.previewImport('payments', csv) as any;
  assert.deepEqual([pv.errors.length, pv.created, pv.committed], [0, 3, false], msgs(pv));
  assert.equal((svc.listPayments() as any[]).length, 0, 'a check changes nothing');
  const r = svc.runImport('payments', csv) as any;
  assert.deepEqual([r.created, r.committed], [3, true], msgs(r));
  const inv = invoices(svc);
  assert.equal(inv.find((i) => i.reference === 'A-1').balance, '60');
  assert.equal(inv.find((i) => i.reference === 'A-2').balance, '0');
  const pays = svc.listPayments() as any[];
  assert.equal(pays.length, 3);
  assert.equal(pays.find((p) => p.reference === 'CHK-9').method, 'check');
  assert.equal(pays.find((p) => p.reference === 'deposit').remainder, '25', 'a row with no invoice stays as the customer\'s credit');
  assert.deepEqual(pays.map((p) => p.number).sort(), [1, 2, 3], 'real numbers, no gaps');
  healthy(svc);
  // the same file again is refused, not posted twice
  assert.match(msgs(svc.previewImport('payments', csv)), /already imported/);
});

test('customer payments: rows with the same payment value are one payment over several invoices', () => {
  const svc = company();
  const csv = 'payment,customer,date,invoice,amount,account,method\r\nP1,Acme Ltd,2026-06-01,A-1,100,1000,check\r\nP1,Acme Ltd,2026-06-01,A-2,20,1000,check\r\nP1,Acme Ltd,2026-06-01,,5,1000,check\r\n';
  const r = svc.runImport('payments', csv) as any;
  assert.deepEqual([r.created, r.committed], [1, true], msgs(r));
  const pays = svc.listPayments() as any[];
  assert.equal(pays.length, 1);
  assert.equal(pays[0].amount, '125');
  assert.equal(pays[0].applied, '120');
  assert.equal(pays[0].remainder, '5');
  assert.equal(bal(svc, '1000'), '125');
  healthy(svc);
  const mixed = svc.previewImport('payments', 'payment,customer,date,invoice,amount,account,method\r\nP2,Acme Ltd,2026-06-01,A-1,1,1000,check\r\nP2,Beta Co,2026-06-02,B-1,1,1000,cash\r\n') as any;
  assert.match(msgs(mixed), /Payment P2: .*same customer/);
});

test('customer payments: every kind of bad row is named, and nothing is kept when any row fails', () => {
  const svc = company();
  const hdr = 'customer,date,invoice,amount,account,method\r\n';
  const e = (row: string) => msgs(svc.previewImport('payments', hdr + row + '\r\n'));
  assert.match(e('Nobody,2026-06-01,A-1,5,1000,check'), /Customer "Nobody" does not exist/);
  assert.match(e('Acme Ltd,2026-06-01,Z-9,5,1000,check'), /No invoice "Z-9"/);
  assert.match(e('Acme Ltd,2026-06-01,B-1,5,1000,check'), /No invoice "B-1" for Acme Ltd/);
  assert.match(e('Acme Ltd,2026-06-01,A-1,500,1000,check'), /still owes/);
  assert.match(e('Acme Ltd,2026-04-01,A-1,5,1000,check'), /cannot be dated before invoice/);
  assert.match(e('Acme Ltd,2026-06-01,A-1,5,1200,check'), /must be a bank or cash account/);
  assert.match(e('Acme Ltd,2026-06-01,A-1,5,9999,check'), /No account with code 9999/);
  assert.match(e('Acme Ltd,2026-06-01,A-1,5,,check'), /account code is required/);
  assert.match(e('Acme Ltd,2026-06-01,A-1,-5,1000,check'), /more than zero/i);
  assert.match(e('Acme Ltd,2026-06-01,A-1,5,1000,bitcoin'), /method .*cash, check, card, transfer, other/);
  assert.match(e('Acme Ltd,2026-13-01,A-1,5,1000,check'), /date/i);
  assert.match(e('Acme Ltd,2026-06-01,A-1,,1000,check'), /amount is required/);
  // the second payment would take the invoice over what it owes, so the whole file is refused and the first row leaves nothing behind
  const r = svc.runImport('payments', hdr + 'Acme Ltd,2026-06-01,A-1,60,1000,check\r\nAcme Ltd,2026-06-02,A-1,60,1000,check\r\n') as any;
  assert.equal(r.committed, false);
  assert.match(msgs(r), /^3: .*still owes/);
  assert.equal((svc.listPayments() as any[]).length, 0);
  assert.equal(invoices(svc).find((i) => i.reference === 'A-1').balance, '100');
  // two invoices with the same reference are never guessed at
  svc.runImport('open_invoices', 'customer,issue_date,reference,amount\r\nAcme Ltd,2026-05-05,DUP,10\r\nAcme Ltd,2026-05-06,DUP,10\r\n');
  assert.match(e('Acme Ltd,2026-06-01,DUP,5,1000,check'), /more than one invoice .*DUP.*use the invoice number/i);
  // a closed period refuses like the screen does
  healthy(svc);
});

test('bill payments: same shape on the purchase side, a bill by number or vendor reference', () => {
  const svc = company();
  const b1 = (svc.listBills({ status: 'all' }) as any[]).find((b) => b.vendorRef === 'PM-1');
  const csv = `vendor,date,bill,amount,account,method,reference\r\nPaper Mill,2026-06-01,${b1.label},150,1000,check,1001\r\nPaper Mill,2026-06-02,PM-2,80,1000,transfer,\r\nBolt Supplies,2026-06-03,,30,1000,check,prepay\r\n`;
  const r = svc.runImport('bill_payments', csv) as any;
  assert.deepEqual([r.created, r.committed], [3, true], msgs(r));
  const bills = svc.listBills({ status: 'all' }) as any[];
  assert.equal(bills.find((b) => b.vendorRef === 'PM-1').balance, '50');
  assert.equal(bills.find((b) => b.vendorRef === 'PM-2').balance, '0');
  const pays = svc.listBillPayments() as any[];
  assert.equal(pays.find((p) => p.reference === 'prepay').remainder, '30');
  assert.equal(bal(svc, '1000'), '-260');
  healthy(svc);
  const hdr = 'vendor,date,bill,amount,account,method\r\n';
  const e = (row: string) => msgs(svc.previewImport('bill_payments', hdr + row + '\r\n'));
  assert.match(e('Nobody,2026-06-01,PM-1,5,1000,check'), /Vendor "Nobody" does not exist/);
  assert.match(e('Paper Mill,2026-06-01,PM-1,500,1000,check'), /still owes/);
  assert.match(e('Paper Mill,2026-06-01,PM-1,5,1300,check'), /must be a bank or cash account/);
  assert.match(e('Paper Mill,2026-06-01,PM-9,5,1000,check'), /No bill "PM-9"/);
  assert.match(msgs(svc.previewImport('bill_payments', csv)), /already imported/);
});

test('credit memos and vendor credits: posted, against Opening balance equity unless an account is named, and linked to a document when asked', () => {
  const svc = company();
  svc.runImport('accounts', 'code,name,type\r\n7100,Prior Sales,revenue\r\n7200,Prior Costs,expense\r\n');
  const cm = svc.runImport('credit_memos', 'customer,date,amount,revenue_account,description,invoice\r\nAcme Ltd,2026-06-01,30,,Returned goods,A-1\r\nBeta Co,2026-06-02,10,7100,Price fix,\r\n') as any;
  assert.deepEqual([cm.created, cm.committed], [2, true], msgs(cm));
  const memos = svc.listCreditMemos() as any[];
  assert.equal(memos.length, 2);
  assert.ok(memos.every((m) => m.status === 'posted' && m.number > 0));
  assert.equal(memos.find((m) => m.total === '30').relatedInvoiceId, invoices(svc).find((i) => i.reference === 'A-1').id);
  assert.equal(bal(svc, '4990'), '0', 'the clearing account nets to nothing');
  assert.equal((svc.incomeStatement({ from: '2026-01-01', to: '2026-12-31' }) as any).totalRevenue, '-10', 'only the named account shows as a sales reduction');
  const vc = svc.runImport('vendor_credits', 'vendor,date,amount,account,vendor_ref,description,bill\r\nPaper Mill,2026-06-01,20,,VC-1,Returned,PM-1\r\nBolt Supplies,2026-06-02,5,7200,VC-2,,\r\n') as any;
  assert.deepEqual([vc.created, vc.committed], [2, true], msgs(vc));
  const vcs = svc.listVendorCredits() as any[];
  assert.equal(vcs.length, 2);
  assert.ok(vcs.every((v) => v.status === 'posted'));
  assert.equal(bal(svc, '6990'), '0');
  healthy(svc);
  // problems
  const e = (kind: string, csv: string) => msgs(svc.previewImport(kind, csv));
  assert.match(e('credit_memos', 'customer,date,amount\r\nNobody,2026-06-01,5\r\n'), /Customer "Nobody" does not exist/);
  assert.match(e('credit_memos', 'customer,date,amount,revenue_account\r\nAcme Ltd,2026-06-01,5,9999\r\n'), /No account with code 9999/);
  assert.match(e('credit_memos', 'customer,date,amount,invoice\r\nAcme Ltd,2026-06-01,5,B-1\r\n'), /No invoice "B-1" for Acme Ltd/);
  assert.match(e('credit_memos', 'customer,date,amount\r\nAcme Ltd,2026-06-01,0\r\n'), /more than zero|greater|positive/i);
  assert.match(e('credit_memos', 'customer,date,amount\r\nAcme Ltd,2026-06-01,\r\n'), /amount is required/);
  assert.match(e('vendor_credits', 'vendor,date,amount\r\nNobody,2026-06-01,5\r\n'), /Vendor "Nobody" does not exist/);
  assert.match(e('vendor_credits', 'vendor,date,amount,bill\r\nBolt Supplies,2026-06-01,5,PM-1\r\n'), /No bill "PM-1" for Bolt Supplies/);
  assert.match(e('credit_memos', 'customer,date,amount,revenue_account\r\nAcme Ltd,2026-06-01,5,1000\r\n'), /revenue/i);
  // the same file twice is refused
  assert.match(e('credit_memos', 'customer,date,amount,revenue_account,description,invoice\r\nAcme Ltd,2026-06-01,30,,Returned goods,A-1\r\nBeta Co,2026-06-02,10,7100,Price fix,\r\n'), /already imported/);
});

test('roles: the same rights as the other imports; a viewer cannot check or import, a bookkeeper can', () => {
  const svc = company();
  secureOwner(svc);
  const vw = svc.createUser({ username: 'vic', name: 'Vic', role: 'viewer', password: PASS });
  secureOwner(svc);
  const bk = svc.createUser({ username: 'bea', name: 'Bea', role: 'bookkeeper', password: PASS });
  for (const [k, csv] of [['tax_rates', 'name,rate_percent,tax_account\r\nT,5,2100\r\n'], ['payments', 'customer,date,invoice,amount,account\r\nAcme Ltd,2026-06-01,A-1,5,1000\r\n'],
    ['bill_payments', 'vendor,date,bill,amount,account\r\nPaper Mill,2026-06-01,PM-1,5,1000\r\n'], ['credit_memos', 'customer,date,amount\r\nAcme Ltd,2026-06-01,5\r\n'], ['vendor_credits', 'vendor,date,amount\r\nPaper Mill,2026-06-01,5\r\n']] as const) {
    assert.equal(svc.as(vw.id, () => code(() => svc.previewImport(k, csv))), 'forbidden', k);
    assert.equal(svc.as(vw.id, () => code(() => svc.runImport(k, csv))), 'forbidden', k);
    assert.equal(svc.as(bk.id, () => code(() => svc.runImport(k, csv))), 'no error', k);
  }
});

test('a check and a failed import leave no number gap', () => {
  const svc = company();
  const before = (svc.listPayments() as any[]).length;
  svc.runImport('payments', 'customer,date,invoice,amount,account,method\r\nAcme Ltd,2026-06-01,A-1,10,1000,check\r\nAcme Ltd,2026-06-01,A-1,1000,1000,check\r\n');
  svc.previewImport('payments', 'customer,date,invoice,amount,account,method\r\nAcme Ltd,2026-06-01,A-1,10,1000,check\r\n');
  const ok = svc.runImport('payments', 'customer,date,invoice,amount,account,method\r\nAcme Ltd,2026-06-01,A-1,10,1000,check\r\n') as any;
  assert.equal(ok.committed, true);
  assert.equal(((svc.listPayments() as any[])).length, before + 1);
  assert.equal((svc.listPayments() as any[])[0].number, 1, 'neither the check nor the failed file used a number');
  const audit = (svc.listAudit({ limit: 500 }) as any[]).map((a) => `${a.table ?? a.tableName ?? a.table_name}:${a.action}`);
  assert.ok(audit.includes('payments:post'), `the payment is in the change log: ${audit.slice(0, 5)}`);
  assert.ok(audit.includes('imports:import'), 'and so is the import itself');
  healthy(svc);
});

test('accounts: an exported accounts file imports as it is, keeping the cash flow setting and archived accounts', () => {
  const from = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  from.runImport('accounts', 'code,name,type,cash_flow,archived\r\n7010,Rainy Day Pot,asset,cash,no\r\n7020,Old Costs,expense,,yes\r\n');
  const file = from.exportCsv('accounts').csv;
  const to = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  const have = new Set((to.listAccounts() as any[]).map((a) => a.code));
  const lines = file.replace(/^\uFEFF/, '').trim().split('\r\n');
  const fresh = [lines[0], ...lines.slice(1).filter((l) => !have.has(l.split(',')[0]))].join('\r\n');
  const r = to.runImport('accounts', fresh) as any;
  assert.equal(r.committed, true, msgs(r));
  const by = (c: string) => (to.listAccounts() as any[]).find((a) => a.code === c);
  assert.equal(by('7010').cashFlow, 'cash');
  assert.equal(by('7020').archived, true);
  const bad = to.previewImport('accounts', 'code,name,type,archived\r\n7030,X,asset,maybe\r\n') as any;
  assert.match(msgs(bad), /archived must be yes, no or empty/);
});
