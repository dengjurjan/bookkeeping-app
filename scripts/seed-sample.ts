// Builds a realistic sample company file ("Northwind Trading Co") so the whole app can be tried with something in it.
// Every record goes through the same engine functions the screens use, so the sample obeys every rule, and the finished file
// must pass "Check my books" (the script stops with an error if it does not).
//
//   npm run seed                      makes data/northwind-trading-co.books (never overwrites an existing file)
//   npm run seed -- --dir some/folder  makes it in another folder
//
// The same numbers come out every time. The story: a small trading company's first year, January to early December 2026.
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createWorkspace } from '../packages/engine/src/workspace.ts';

const here = dirname(fileURLToPath(import.meta.url));
const dirArg = process.argv.indexOf('--dir');
const dir = resolve(dirArg > 0 ? process.argv[dirArg + 1] : join(here, '..', 'data'));
const NAME = 'Northwind Trading Co';
const FILE = 'northwind-trading-co.books';
if (existsSync(join(dir, FILE))) { console.error(`${join(dir, FILE)} already exists. Nothing was changed.`); process.exit(1); }
mkdirSync(dir, { recursive: true });

const ws = createWorkspace({ dataDir: dir });
ws.create({ name: NAME });
const engine = ws.service!;
// Every call is made as the file's owner, which is who sets up a company.
const svc = new Proxy(engine, { get: (t, k) => { const v = (t as any)[k]; return typeof v === 'function' && k !== 'as' ? (...args: unknown[]) => t.as('user-owner', () => v(...args)) : v; } });
const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;

let seed = 20260101;
const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const pick = <T,>(xs: T[]) => xs[rnd(xs.length)];
const pad = (n: number) => String(n).padStart(2, '0');
const day = (m: number, d: number) => `2026-${pad(m)}-${pad(Math.min(d, [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][m - 1]))}`;
const money = (v: number) => v.toFixed(2);

// ---- the basics
const tax = svc.createTaxRate({ name: 'State sales tax', ratePercent: '8.25', accountId: acct('2100') });
const customers = ['Acme Hardware', 'Bolt & Co', 'Cedar Cafe', 'Delta Builders', 'Evergreen School', 'Fjord Marine', 'Granite Works', 'Harbor Clinic'].map((name, i) =>
  svc.createCustomer({ name, email: `accounts@${name.split(/\W/)[0].toLowerCase()}.example`, termsDays: [15, 30, 30, 45, 30, 30, 60, 30][i], address: `${100 + i * 17} Market Street` }));
const vendors = ['Paper Mill Inc', 'City Power & Light', 'Landlord Properties LLC', 'Print Shop', 'Freight Partners', 'Office Depot Supply'].map((name, i) =>
  svc.createVendor({ name, termsDays: [30, 15, 5, 30, 30, 30][i] }));
const [paper, power, landlord, printer, freight, depot] = vendors;

const revenueLine = (description: string, amount: string, o: { taxed?: boolean; account?: string } = {}) =>
  ({ description, quantity: '1', unitPrice: amount, revenueAccountId: acct(o.account ?? '4000'), taxRateId: o.taxed ? tax.id : null });
const invoice = (customer: { id: string }, date: string, lines: ReturnType<typeof revenueLine>[], ref = '') =>
  svc.postInvoice(svc.createInvoiceDraft({ customerId: customer.id, issueDate: date, reference: ref, lines }).id) as { id: string; total: string; label: string };
const pay = (customer: { id: string }, date: string, amount: string, allocations: { invoiceId: string; amount: string }[], method = 'check') =>
  svc.recordPayment({ customerId: customer.id, date, method, accountId: acct('1000'), amount, allocations, reference: method === 'check' ? `#${1000 + rnd(900)}` : '' }) as { id: string };
let billNo = 0;
const bill = (vendor: { id: string }, date: string, description: string, amount: string, account: string) =>
  svc.postBill(svc.createBillDraft({ vendorId: vendor.id, billDate: date, vendorRef: `V${++billNo}`, lines: [{ description, quantity: '1', unitPrice: amount, accountId: acct(account) }] }).id) as { id: string };
const payBill = (vendor: { id: string }, date: string, amount: string, billId: string) =>
  svc.recordBillPayment({ vendorId: vendor.id, date, method: 'transfer', accountId: acct('1000'), amount, allocations: [{ billId, amount }] }) as { id: string };
const entry = (date: string, memo: string, debit: string, credit: string, amount: string) =>
  svc.postEntry(svc.createDraft({ date, memo, lines: [{ accountId: acct(debit), debit: amount, credit: '0', memo: '' }, { accountId: acct(credit), debit: '0', credit: amount, memo: '' }] }).id);

// ---- starting money
entry(day(1, 2), 'Owner invests to start the business', '1000', '3000', '25000');
entry(day(1, 5), 'Bank loan received', '1000', '2500', '10000');
entry(day(1, 9), 'Delivery van purchased', '1500', '1000', '8400');

// ---- twelve months of trading, month by month
const openInvoices: { c: (typeof customers)[number]; inv: { id: string; total: string }; due: number; month: number }[] = [];
const services = ['Wholesale order', 'Installation service', 'Monthly supply contract', 'Consulting hours', 'Equipment rental'];
for (let m = 1; m <= 11; m++) {
  // fixed costs
  const rent = bill(landlord, day(m, 1), `Rent for ${m}/2026`, '1800', '6000');
  payBill(landlord, day(m, 4), '1800', rent.id);
  const util = bill(power, day(m, 12), 'Electricity and water', money(210 + rnd(90)), '6200');
  if (m < 11) payBill(power, day(m, 26), svc.getBill(util.id).total, util.id);
  if (m % 2 === 1) bill(paper, day(m, 8), 'Packaging stock', money(380 + rnd(260)), '5000');
  if (m % 3 === 0) bill(printer, day(m, 15), 'Catalogues and flyers', money(150 + rnd(120)), '6600');
  if (m % 4 === 2) bill(depot, day(m, 18), 'Office supplies', money(60 + rnd(90)), '6100');
  bill(freight, day(m, 20), 'Freight and delivery', money(120 + rnd(200)), '5000');
  entry(day(m, 28), `Depreciation for ${m}/2026`, '6900', '1500', '140');
  if (m % 2 === 0) entry(day(m, 29), "Owner's draw", '3200', '1000', '600');
  // sales
  const count = 3 + rnd(4);
  for (let i = 0; i < count; i++) {
    const c = pick(customers);
    const d = day(m, 2 + rnd(24));
    const lines = [revenueLine(pick(services), money(150 + rnd(2200)), { taxed: rnd(3) > 0 })];
    if (rnd(3) === 0) lines.push(revenueLine('Delivery', money(25 + rnd(60)), { account: '4100' }));
    const inv = invoice(c, d, lines, rnd(2) ? `PO-${3000 + rnd(6000)}` : '');
    openInvoices.push({ c, inv, due: Number(c.termsDays), month: m });
  }
}

// ---- customers pay: most on time, some late, some in parts, a few not at all
const total = (inv: { id: string }) => svc.getInvoice(inv.id) as any;
const paidLog: string[] = [];
openInvoices.forEach((o, i) => {
  const full = BigInt(Math.round(Number(total(o.inv).total) * 100));
  const how = rnd(10);
  if (o.month >= 11 || how === 0) return;                        // recent or never paid: stays open
  const payDate = (() => { const m = Math.min(12, o.month + 1 + (how > 7 ? 1 : 0)); return m > 11 ? day(11, 28) : day(m, 5 + rnd(20)); })();
  if (how === 1 || how === 2) {                                   // half now, the rest a month later
    const half = (full / 2n); const rest = full - half;
    pay(o.c, payDate, money(Number(half) / 100), [{ invoiceId: o.inv.id, amount: money(Number(half) / 100) }]);
    if (o.month < 9) pay(o.c, day(Math.min(11, o.month + 3), 10), money(Number(rest) / 100), [{ invoiceId: o.inv.id, amount: money(Number(rest) / 100) }], 'transfer');
  } else {
    pay(o.c, payDate, money(Number(full) / 100), [{ invoiceId: o.inv.id, amount: money(Number(full) / 100) }], pick(['check', 'transfer', 'card']));
  }
  paidLog.push(String(i));
});

// ---- the unusual things a real year throws up
const delta = customers[3];
const deposit = pay(delta, day(6, 3), '1500', []);                                        // money in advance, held as a deposit
const depInv = invoice(delta, day(7, 14), [revenueLine('Site equipment hire', '2400', { taxed: true })], 'JOB-77');
svc.applyCredit('deposit', deposit.id, { invoiceId: depInv.id, amount: '1500', date: day(7, 14) });
const evergreen = customers[4];
const faulty = invoice(evergreen, day(8, 6), [revenueLine('Classroom supply order', '900', { taxed: true })], 'PO-5521');
const cm = svc.postCreditMemo(svc.createCreditMemoDraft({ customerId: evergreen.id, date: day(8, 20), relatedInvoiceId: faulty.id, lines: [revenueLine('Damaged goods returned', '200', { taxed: true })] }).id) as { id: string };
svc.applyCredit('credit_memo', cm.id, { invoiceId: faulty.id, amount: money(Number((svc.getCreditMemo(cm.id) as any).total)), date: day(8, 22) });
const refunded = invoice(customers[5], day(9, 2), [revenueLine('Marine supplies', '640')], 'PO-9001');
const refundPay = pay(customers[5], day(9, 9), '640', [{ invoiceId: refunded.id, amount: '640' }]);
void refundPay;
const writeoff = invoice(customers[6], day(2, 10), [revenueLine('Fabrication job', '420')], 'FAB-1');
svc.writeOffInvoice(writeoff.id, { amount: '420', date: day(10, 31), reason: 'Customer closed down; unreachable' });
const mistake = invoice(customers[0], day(10, 8), [revenueLine('Entered twice by mistake', '310', { taxed: true })]);
svc.voidDocument('invoice', mistake.id, { date: day(10, 9), reason: 'Entered twice' });
// a vendor credit, a prepayment, and a refund of part of it
const vcr = svc.postVendorCredit(svc.createVendorCreditDraft({ vendorId: paper.id, date: day(5, 20), vendorRef: 'CN-88', lines: [{ description: 'Returned damaged pallets', quantity: '1', unitPrice: '120', accountId: acct('5000') }] }).id) as { id: string };
const openPaper = (svc.openBills(paper.id) as any[])[0];
if (openPaper) svc.applyPurchaseCredit('vendor_credit', vcr.id, { billId: openPaper.id, amount: '120', date: day(5, 22) });
const prepay = svc.recordBillPayment({ vendorId: printer.id, date: day(9, 1), method: 'transfer', accountId: acct('1000'), amount: '500', allocations: [] }) as { id: string };
const printerBill = bill(printer, day(10, 3), 'Annual report printing', '320', '6600');
svc.applyPurchaseCredit('prepayment', prepay.id, { billId: printerBill.id, amount: '320', date: day(10, 3) });
svc.createVendorRefund({ vendorId: printer.id, date: day(10, 20), sourceKind: 'prepayment', sourceId: prepay.id, amount: '60', accountId: acct('1000'), method: 'check' });

// ---- documents, recurring and drafts
const rentTemplate = svc.createRecurring({ kind: 'bill', name: 'Warehouse rent', frequency: 'monthly', startDate: day(12, 1), mode: 'draft',
  payload: { vendorId: landlord.id, vendorRef: 'RENT-{month}', memo: 'Rent {month}', lines: [{ description: 'Rent {month}', quantity: '1', unitPrice: '1800', accountId: acct('6000') }] } }) as { id: string };
void rentTemplate; // due on 1 December: the Recurring tab shows it waiting
svc.createInvoiceDraft({ customerId: customers[1].id, issueDate: day(12, 4), reference: 'DRAFT-QUOTE', lines: [revenueLine('Quote awaiting approval', '1250', { taxed: true })] });
svc.createDraft({ date: day(12, 3), memo: 'Draft: accrue year-end bonus (not posted)', lines: [{ accountId: acct('6300'), debit: '2000', credit: '0', memo: '' }, { accountId: acct('2200'), debit: '0', credit: '2000', memo: '' }] });
const PDF = Buffer.from('%PDF-1.4\n% sample purchase order\n%%EOF\n').toString('base64');
const delivered = (svc.listInvoices({ status: 'all' }) as any[]).find((i) => i.reference === 'JOB-77');
if (delivered) svc.addAttachment({ parentKind: 'invoice', parentId: delivered.id, filename: 'signed-job-77.pdf', contentBase64: PDF });
svc.addAttachment({ parentKind: 'vendor', parentId: landlord.id, filename: 'lease-agreement.pdf', contentBase64: PDF });

// ---- the books are closed through September, as an accountant would
for (let m = 1; m <= 9; m++) svc.closePeriod(`2026-${pad(m)}`);

// ---- it must be healthy, or the sample is worthless
const check = svc.checkBooks();
const failed = check.checks.filter((c) => !c.ok);
if (failed.length) { console.error('The sample company failed its own health check:', failed); process.exit(2); }
const is = svc.incomeStatement({ from: '2026-01-01', to: '2026-12-31' }) as any;
const aging = svc.arAging() as any;
console.log(`Created ${join(dir, FILE)}`);
console.log(`  ${customers.length} customers, ${vendors.length} vendors, ${(svc.listInvoices({ status: 'all' }) as any[]).length} invoices, ${(svc.listBills({ status: 'all' }) as any[]).length} bills`);
console.log(`  revenue ${is.totalRevenue}, expenses ${is.totalExpenses}, net income ${is.netIncome}; customers owe ${aging.totals.owed}`);
console.log(`  health check: ${check.checks.length} of ${check.checks.length} OK. Open it from the Company screen ("Open or create another company").`);
ws.close();
