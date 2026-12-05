// A random-activity harness for the whole engine. It does what a careless, hurried, sometimes wrong user might: posts, pays, overpays, voids,
// backdates into closed periods, applies credit to the wrong thing, reverses, imports, attaches, and changes settings, all in random order.
//
// Two things must hold, always:
//  1. The books stay healthy: every "Check my books" check passes, the trial balance balances, and the statements tie to the ledger.
//  2. A mistake is refused by the ENGINE in plain language (an ApiError). If the database had to be the one to say no, the engine
//     was missing a pre-check; that is reported as a "leak" even though the books stayed safe.
import { openDb } from '../src/db.ts';
import { ApiError } from '../src/errors.ts';
import { createService, type Service } from '../src/service.ts';

export type FuzzResult = { seed: number; places: number; ops: number; done: number; refused: Record<string, number>; leaks: { op: string; message: string }[]; failure: string | null };

export function fuzz(o: { seed: number; ops: number; places: number; checkEvery?: number }): FuzzResult {
  let s = o.seed * 2654435761 % 2147483647 || 1;
  const rnd = (n: number) => { s = (s * 48271) % 2147483647; return s % n; };
  const pick = <T,>(xs: T[]): T => xs[rnd(xs.length)];
  const chance = (p: number) => rnd(1000) < p * 1000;
  const TODAY = '2026-12-15';
  const db = openDb(':memory:');
  const svc: Service = createService(db, { today: () => TODAY });
  const places = o.places;
  svc.updateSettings({ ...svc.getSettings(), amountDecimals: places, unitDecimals: places, taxRounding: chance(0.5) ? 'line' : 'document' });
  const acct = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const num = (cents: number) => {
    const v = Math.max(0, Math.round(cents));
    if (places === 0) return String(Math.max(1, Math.round(v / 100)));
    const whole = Math.trunc(v / 100);
    const text = `${whole}.${String(v % 100).padStart(2, '0')}`;
    const want = String(whole).length + 1 + places;
    return text.padEnd(want, '0').slice(0, want);
  };
  const amt = () => num(100 + rnd(300000));
  const date = (lo = 1, hi = 12) => `2026-${String(lo + rnd(hi - lo + 1)).padStart(2, '0')}-${String(1 + rnd(28)).padStart(2, '0')}`;
  const rates = [svc.createTaxRate({ name: 'Rate A', ratePercent: '8.25', accountId: acct('2100') }), svc.createTaxRate({ name: 'Rate B', ratePercent: '19', accountId: acct('2100') })];
  const customers = Array.from({ length: 4 }, (_, i) => svc.createCustomer({ name: `Customer ${i}`, termsDays: pick([0, 15, 30, 60]) }));
  const vendors = Array.from({ length: 3 }, (_, i) => svc.createVendor({ name: `Vendor ${i}`, termsDays: pick([0, 30]) }));
  const revAccts = ['4000', '4100', '4900'].map(acct);
  const expAccts = ['5000', '6000', '6100', '6200', '1500', '1300'].map(acct);
  const result: FuzzResult = { seed: o.seed, places, ops: o.ops, done: 0, refused: {}, leaks: [], failure: null };
  const log: string[] = [];
  let billN = 0;

  const A = (arr: any[]) => (arr.length ? pick(arr) : null);
  const closedMonths = () => (svc.listPeriods() as any).periods.filter((p: any) => p.status === 'closed').map((p: any) => p.key as string);

  const invLines = () => Array.from({ length: 1 + rnd(3) }, () => ({ description: 'item', quantity: chance(0.3) ? num(100 + rnd(900)) : '1', unitPrice: amt(), revenueAccountId: pick(revAccts), taxRateId: chance(0.6) ? pick(rates).id : null }));
  const billLines = () => Array.from({ length: 1 + rnd(2) }, () => ({ description: 'cost', quantity: '1', unitPrice: amt(), accountId: pick(expAccts) }));
  const partial = (balance: string) => { const cents = Math.round(Number(balance) * 100); const take = chance(0.5) ? cents : Math.max(1, 1 + rnd(Math.max(1, cents))); return num(take); };

  const OPS: [string, number, () => void][] = [
    ['invoice', 10, () => {
      const c = pick(customers); const d = svc.createInvoiceDraft({ customerId: c.id, issueDate: chance(0.1) ? date(1, 3) : date(), lines: invLines() }) as any;
      if (chance(0.15)) { svc.updateInvoiceDraft(d.id, { customerId: c.id, issueDate: date(), lines: invLines() }); }
      if (chance(0.1)) { svc.deleteInvoiceDraft(d.id); return; }
      if (chance(0.85)) svc.postInvoice(d.id);
    }],
    ['payment', 10, () => {
      const inv = A(svc.listInvoices({ status: 'open' }) as any[]); if (!inv) return;
      const bal = inv.balance; const a1 = partial(bal);
      const extra = chance(0.2) ? num(Math.round(Number(a1) * 100) + rnd(5000)) : a1;
      svc.recordPayment({ customerId: inv.customerId, date: date(), method: pick(['cash', 'check', 'card', 'transfer']), accountId: acct('1000'), amount: extra, allocations: [{ invoiceId: inv.id, amount: chance(0.1) ? num(Math.round(Number(bal) * 100) + 100) : a1 }] });
    }],
    ['deposit', 3, () => { svc.recordPayment({ customerId: pick(customers).id, date: date(), method: 'transfer', accountId: acct('1000'), amount: amt(), allocations: [] }); }],
    ['apply-deposit', 4, () => {
      const p = A((svc.listPayments() as any[]).filter((x) => x.status === 'posted' && Number(x.remainder) > 0)); if (!p) return;
      const o2 = svc.applyOptions('deposit', p.id) as any; const t = A(o2.invoices); if (!t) return;
      svc.applyCredit('deposit', p.id, { invoiceId: t.invoiceId, amount: chance(0.1) ? num(Math.round(Number(o2.remainder) * 100) + 500) : t.suggested, date: date(chance(0.2) ? 1 : 6) });
    }],
    ['credit-memo', 4, () => {
      const c = pick(customers); const cm = svc.postCreditMemo((svc.createCreditMemoDraft({ customerId: c.id, date: date(), lines: invLines().slice(0, 1) }) as any).id) as any;
      const t = A((svc.listInvoices({ status: 'open' }) as any[]).filter((i) => i.customerId === c.id));
      if (t && chance(0.6)) svc.applyCredit('credit_memo', cm.id, { invoiceId: t.id, amount: partial(String(Math.min(Number(t.balance), Number(cm.total)))), date: date() });
      else if (chance(0.5)) svc.createRefund({ customerId: c.id, date: date(), sourceKind: 'credit_memo', sourceId: cm.id, amount: partial(cm.total), accountId: acct('1000'), method: 'check' });
    }],
    ['write-off', 2, () => { const inv = A(svc.listInvoices({ status: 'open' }) as any[]); if (inv) svc.writeOffInvoice(inv.id, { amount: partial(inv.balance), date: date(), reason: 'uncollectible' }); }],
    ['void-sales', 4, () => {
      const kind = pick(['invoice', 'payment', 'credit_memo'] as const);
      const rows = (kind === 'invoice' ? svc.listInvoices({ status: 'all' }) : kind === 'payment' ? svc.listPayments() : svc.listCreditMemos({ status: 'all' })) as any[];
      const r = A(rows.filter((x) => x.status === 'posted')); if (r) svc.voidDocument(kind, r.id, { date: date(), reason: 'fuzz void' });
    }],
    ['unapply', 2, () => {
      const inv = A((svc.listInvoices({ status: 'all' }) as any[]).filter((i) => i.status === 'posted')); if (!inv) return;
      const full = svc.getInvoice(inv.id) as any; const ap = A((full.applications ?? []).filter((x: any) => x.canUnapply)); if (ap) svc.unapply(ap.id, { reason: 'fuzz unapply' });
    }],
    ['bill', 8, () => {
      const v = pick(vendors); const d = svc.createBillDraft({ vendorId: v.id, billDate: date(), vendorRef: chance(0.1) && billN ? `F${rnd(billN) + 1}` : `F${++billN}`, lines: billLines() }) as any;
      if (chance(0.85)) svc.postBill(d.id);
    }],
    ['bill-payment', 8, () => {
      const b = A(svc.listBills({ status: 'open' }) as any[]); if (!b) return;
      const a = partial(b.balance);
      svc.recordBillPayment({ vendorId: b.vendorId, date: date(), method: 'check', accountId: acct('1000'), amount: chance(0.2) ? num(Math.round(Number(a) * 100) + rnd(4000)) : a, allocations: [{ billId: b.id, amount: a }] });
    }],
    ['vendor-credit', 3, () => {
      const v = pick(vendors); const vc = svc.postVendorCredit((svc.createVendorCreditDraft({ vendorId: v.id, date: date(), vendorRef: `C${++billN}`, lines: billLines().slice(0, 1) }) as any).id) as any;
      const b = A((svc.listBills({ status: 'open' }) as any[]).filter((x) => x.vendorId === v.id));
      if (b && chance(0.6)) svc.applyPurchaseCredit('vendor_credit', vc.id, { billId: b.id, amount: partial(String(Math.min(Number(b.balance), Number(vc.total)))), date: date() });
      else if (chance(0.5)) svc.createVendorRefund({ vendorId: v.id, date: date(), sourceKind: 'vendor_credit', sourceId: vc.id, amount: partial(vc.total), accountId: acct('1000'), method: 'check' });
    }],
    ['prepayment', 3, () => {
      const v = pick(vendors); const p = svc.recordBillPayment({ vendorId: v.id, date: date(), method: 'transfer', accountId: acct('1000'), amount: amt(), allocations: [] }) as any;
      const b = A((svc.listBills({ status: 'open' }) as any[]).filter((x) => x.vendorId === v.id));
      if (b && chance(0.6)) svc.applyPurchaseCredit('prepayment', p.id, { billId: b.id, amount: partial(String(Math.min(Number(b.balance), Number(p.remainder)))), date: date() });
      else if (chance(0.4)) svc.createVendorRefund({ vendorId: v.id, date: date(), sourceKind: 'prepayment', sourceId: p.id, amount: partial(p.remainder), accountId: acct('1000'), method: 'check' });
    }],
    ['void-purchase', 3, () => {
      const kind = pick(['bill', 'bill_payment', 'vendor_credit'] as const);
      const rows = (kind === 'bill' ? svc.listBills({ status: 'all' }) : kind === 'bill_payment' ? svc.listBillPayments() : svc.listVendorCredits({ status: 'all' })) as any[];
      const r = A(rows.filter((x) => x.status === 'posted')); if (r) svc.voidPurchase(kind, r.id, { date: date(), reason: 'fuzz void' });
    }],
    ['entry', 8, () => {
      const accts = [acct('1000'), acct('6000'), acct('6100'), acct('3000'), acct('4000'), acct('2200'), acct('2500')];
      const a = amt(); const lines = [{ accountId: pick(accts), debit: a, credit: '0', memo: '' }, { accountId: pick(accts), debit: '0', credit: chance(0.05) ? amt() : a, memo: '' }];
      const e = svc.createDraft({ date: date(), memo: 'fuzz', lines }) as any; if (chance(0.9)) svc.postEntry(e.id);
    }],
    ['reverse', 2, () => { const e = A((svc.listEntries('posted') as any[]).filter((x) => x.source === 'manual' && !x.reversalOf && x.reversedBy === null)); if (e) svc.reverseEntry(e.id, { date: date() }); }],
    ['close-period', 2, () => { svc.closePeriod(`2026-${String(1 + rnd(11)).padStart(2, '0')}`); }],
    ['reopen-period', 1, () => { const c = A(closedMonths()); if (c) svc.reopenPeriod(c, { reason: 'fuzz reopen' }); }],
    ['recurring', 1, () => {
      const t = svc.createRecurring({ kind: 'bill', name: `T${rnd(1e6)}`, frequency: pick(['weekly', 'monthly', 'quarterly']), startDate: date(1, 9), mode: pick(['draft', 'post']), payload: { vendorId: pick(vendors).id, vendorRef: 'R-{date}-' + rnd(1e6), lines: billLines().slice(0, 1) } }) as any;
      if (chance(0.7)) svc.runRecurring(t.id);
    }],
    ['attach', 2, () => {
      const inv = A(svc.listInvoices({ status: 'all' }) as any[]); if (!inv) return;
      const body = Buffer.from(`%PDF-1.4\n% ${rnd(1e9)}\n%%EOF`).toString('base64');
      const a = svc.addAttachment({ parentKind: 'invoice', parentId: inv.id, filename: 'x.pdf', contentBase64: body }) as any; if (chance(0.5)) svc.deleteAttachment(a.id);
    }],
    ['import', 1, () => { svc.runImport('customers', `name\r\nImported ${rnd(1e6)}\r\n${chance(0.3) ? 'Customer 0\r\n' : ''}`); }],
    ['settings', 1, () => {
      const st = svc.getSettings();
      svc.updateSettings({ ...st, taxRounding: chance(0.5) ? 'line' : 'document', amountDecimals: chance(0.5) ? Math.min(6, st.amountDecimals + 1) : st.amountDecimals - (chance(0.3) ? 1 : 0), unitDecimals: st.unitDecimals });
    }],
    ['reports', 4, () => {
      const cf = svc.cashFlow({ from: '2026-01-01', to: '2026-12-31' }) as any; const eq = svc.equityStatement({ from: '2026-03-01', to: '2026-09-30' }) as any; const tx = svc.salesTaxSummary({ from: '2026-01-01', to: '2026-12-31' }) as any;
      if (!cf.agrees) throw new Error('cash flow does not tie'); if (!eq.agrees) throw new Error('equity statement does not tie'); if (!tx.agrees) throw new Error('sales tax does not tie');
      const cash = svc.incomeStatement({ from: '2026-01-01', to: '2026-12-31', basis: 'cash' }) as any; svc.incomeStatement({ from: '2026-01-01', to: '2026-12-31' }); void cash;
      const tb = svc.trialBalance({}) as any; if (!tb.balanced) throw new Error('trial balance is out of balance');
      svc.arAging(); svc.apAging();
    }],
  ];
  const total = OPS.reduce((a, [, w]) => a + w, 0);
  const choose = () => { let r = rnd(total); for (const op of OPS) { if (r < op[1]) return op; r -= op[1]; } return OPS[0]; };

  const verify = (when: string) => {
    const r = svc.checkBooks();
    if (!r.ok) return `${when}: ${r.checks.filter((c) => !c.ok).map((c) => `${c.id} (${c.detail})`).join('; ')}`;
    return null;
  };
  for (let i = 0; i < o.ops; i++) {
    const [name, , run] = choose();
    log.push(name);
    try { run(); result.done++; } catch (e) {
      if (e instanceof ApiError) result.refused[e.code] = (result.refused[e.code] ?? 0) + 1;
      else result.leaks.push({ op: name, message: e instanceof Error ? e.message : String(e) });
      if (!(e instanceof ApiError) && /does not tie|out of balance/.test(String((e as Error)?.message))) { result.failure = `after op ${i} (${name}): ${(e as Error).message}`; break; }
    }
    if ((i + 1) % (o.checkEvery ?? 20) === 0) { const f = verify(`after op ${i + 1} (${name})`); if (f) { result.failure = `${f}\nlast ops: ${log.slice(-8).join(', ')}`; break; } }
  }
  if (!result.failure) { const f = verify('at the end'); if (f) result.failure = f; }
  try { db.close(); } catch { /* ignore */ }
  return result;
}
