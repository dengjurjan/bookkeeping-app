// The M6 reports: cash flow statement, owner's equity statement, sales tax summary, and the cash-basis income statement.
// Like every report they only read posted data, every figure is computed here (the screens only display it), and each report
// proves itself against the ledger: a statement that does not tie says so instead of looking right.
//
// Rules (also in PLAN.md section 11):
//  - Cash flow is the indirect method. Net income plus the movement of every other account, grouped by the account's cash flow class.
//    It must reconcile to the change in the cash accounts exactly.
//  - Equity statement: opening equity + net income + each equity account's own movements (contributions, drawings) = closing equity.
//  - Sales tax summary: tax per rate from the posted invoice and credit memo lines, a voided document counted at both its own date
//    and its void date, proven against the tax accounts in the ledger.
//  - Cash basis (income statement only): revenue and expense are recognised when money moves, in proportion to what each payment
//    settles. Manual entries count as they are posted. Money held as a customer deposit or vendor prepayment is not income or
//    expense until it is applied to a document. Write-offs have no effect until cash does.
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { accrualOnly } from './basis.ts';
import { allocate, formatDocNumber, parseAmount, toCanonical } from '../../shared/src/index.ts';

type Row = Record<string, any>;
/** One account's entries as a ledger shows them. Shared by the general ledger and the cash-basis drill-down. */
export type LedgerAccount = {
  accountId: string; code: string; name: string; type: string; normalBalance: string; openingBalance: string; closingBalance: string; activity: string; totalDebit: string; totalCredit: string;
  lines: { date: string; entryNumber: number; entryId: string | null; memo: string; lineMemo: string; source: string; debit: string; credit: string; balance: string }[];
};
export type Bal = { id: string; code: string; name: string; type: string; normal: string; archived: boolean; debit: bigint; credit: bigint; balance: bigint };
type Period = { from: string; to: string };

export type ReportsCtx = {
  db: Db;
  today: () => string;
  /** Posted activity per account (the base of every report). */
  balances: (f: { from?: string; to?: string; excludeClosing?: boolean; before?: string }) => Bal[];
  /** The query's dates, or this fiscal year to today. */
  period: (input: unknown) => Period;
  accrualIncome: (input: unknown) => {
    revenue: { accountId: string; code: string; name: string; amount: string }[]; expenses: { accountId: string; code: string; name: string; amount: string }[]; netIncome: string;
  };
};

/** The four accounts only documents may touch. They are always operating, whatever is stored. */
const CONTROL_SQL = `SELECT receivables_account_id AS id FROM company_settings UNION ALL SELECT deposits_account_id FROM company_settings
  UNION ALL SELECT payables_account_id FROM company_settings UNION ALL SELECT prepayments_account_id FROM company_settings`;

/** Entries whose revenue and expense the cash basis replaces with payment-time recognition. */
const ACCRUAL_DOC_SOURCES = ['invoice', 'credit_memo', 'bill', 'vendor_credit', 'write_off', 'bill_write_off'];
/** One ? for each value, so a list of values is bound, never written into the SQL text. */
const marks = (xs: readonly string[]) => xs.map(() => '?').join(',');

const dateOf = (ts: string | null | undefined) => (ts ? String(ts).slice(0, 10) : null);

/** The class a new account starts with. The same words the upgrade script used for existing accounts. */
export function defaultCashFlow(type: string, name: string): string | null {
  const n = name.toLowerCase();
  const has = (...w: string[]) => w.some((x) => n.includes(x));
  if (type === 'equity') return 'financing';
  if (type === 'asset') {
    if (has('cash', 'bank', 'checking', 'savings', 'petty')) return 'cash';
    if (has('accumulated')) return 'operating';
    if (has('equipment', 'property', 'vehicle', 'building', 'land', 'furniture', 'intangible', 'goodwill', 'investment')) return 'investing';
    return 'operating';
  }
  if (type === 'liability') return has('loan', 'mortgage', 'line of credit', 'long-term', 'long term', 'bond', 'notes payable') ? 'financing' : 'operating';
  return null;
}

export function createReports(ctx: ReportsCtx) {
  const { db, balances, period } = ctx;

  const classes = (): Map<string, string | null> => {
    const m = new Map<string, string | null>();
    for (const r of db.prepare('SELECT id, type, cash_flow FROM accounts').all() as Row[]) m.set(r.id, r.cash_flow ?? null);
    for (const r of db.prepare(CONTROL_SQL).all() as Row[]) if (r.id) m.set(r.id, 'operating');
    return m;
  };

  // ================================================================= cash flow
  type CfLine = { accountId: string | null; code: string; name: string; amount: string; kind: 'net_income' | 'change' };
  function cashFlow(input: unknown = {}) {
    accrualOnly((input as Row | null)?.basis, 'cash flow statement');
    const { from, to } = period(input);
    const cls = classes();
    const act = balances({ from, to, excludeClosing: true });
    const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
    const netIncome = sum(act.filter((r) => r.type === 'revenue').map((r) => r.balance)) - sum(act.filter((r) => r.type === 'expense').map((r) => r.balance));

    const section = (pick: (r: Bal, c: string | null) => boolean, sign: (r: Bal) => bigint) => {
      const lines: CfLine[] = [];
      let total = 0n;
      for (const r of act) {
        if (r.balance === 0n || !pick(r, cls.get(r.id) ?? null)) continue;
        const amount = sign(r) * r.balance;
        total += amount;
        lines.push({ accountId: r.id, code: r.code, name: r.name, amount: toCanonical(amount), kind: 'change' });
      }
      return { lines, total };
    };
    // an asset that grows takes cash; a liability or equity account that grows brings it
    const asAsset = (r: Bal) => (r.normal === 'debit' ? -1n : 1n);
    const operating = section((r, c) => (r.type === 'asset' || r.type === 'liability') && c === 'operating', asAsset);
    const investing = section((r, c) => r.type === 'asset' && c === 'investing', asAsset);
    const financing = section((r, c) => (r.type === 'liability' || r.type === 'equity') && c === 'financing', asAsset);
    const niLine: CfLine = { accountId: null, code: '', name: 'Net income', amount: toCanonical(netIncome), kind: 'net_income' };

    const cashRows = act.filter((r) => r.type === 'asset' && cls.get(r.id) === 'cash');
    const change = sum(cashRows.map((r) => r.balance));
    const cashIds = new Set(cashRows.map((r) => r.id));
    const bal = (rows: Bal[]) => sum(rows.filter((r) => cashIds.has(r.id)).map((r) => r.balance));
    const opening = bal(balances({ before: from }));
    const ledgerClosing = bal(balances({ to }));
    const operatingTotal = netIncome + operating.total;
    const computedChange = operatingTotal + investing.total + financing.total;
    return {
      from, to,
      operating: { lines: [niLine, ...operating.lines], total: toCanonical(operatingTotal) },
      investing: { lines: investing.lines, total: toCanonical(investing.total) },
      financing: { lines: financing.lines, total: toCanonical(financing.total) },
      netChange: toCanonical(computedChange), openingCash: toCanonical(opening), closingCash: toCanonical(opening + computedChange),
      ledgerClosingCash: toCanonical(ledgerClosing), agrees: computedChange === change && opening + computedChange === ledgerClosing,
      cashAccounts: db.prepare("SELECT id, code, name FROM accounts WHERE cash_flow = 'cash' AND type = 'asset' ORDER BY code").all() as Row[],
    };
  }

  // ================================================================= equity statement
  function equityStatement(input: unknown = {}) {
    const { from, to } = period(input);
    const sum = (xs: bigint[]) => xs.reduce((a, b) => a + b, 0n);
    const unclosed = (rows: Bal[]) => sum(rows.filter((r) => r.type === 'revenue').map((r) => r.balance)) - sum(rows.filter((r) => r.type === 'expense').map((r) => r.balance));
    const before = balances({ before: from });
    const act = balances({ from, to, excludeClosing: true });
    const end = balances({ to });
    const openingBy = new Map(before.filter((r) => r.type === 'equity').map((r) => [r.id, r.balance]));
    const unclosedOpening = unclosed(before);
    const cash = (input as Row | null)?.basis === 'cash';
    // cash basis: the earnings are the cash-basis earnings, and the unpaid items the cash basis leaves out are taken out of the opening and the closing equity
    const dayBefore = (d: string) => new Date(Date.parse(d + 'T00:00:00Z') - 86400000).toISOString().slice(0, 10);
    const timingOpening = cash ? cashAdjustment(dayBefore(from)).timing : 0n;
    const timingClosing = cash ? cashAdjustment(to).timing : 0n;
    const netIncome = cash ? parseAmount((cashIncome(input) as Row).netIncome) : unclosed(act);
    const accounts = act.filter((r) => r.type === 'equity').filter((r) => r.debit !== 0n || r.credit !== 0n || (openingBy.get(r.id) ?? 0n) !== 0n)
      .map((r) => ({ accountId: r.id, code: r.code, name: r.name, opening: toCanonical(openingBy.get(r.id) ?? 0n), increase: toCanonical(r.credit), decrease: toCanonical(r.debit), change: toCanonical(r.balance) }));
    const opening = sum([...openingBy.values()]) + unclosedOpening + timingOpening;
    const moves = sum(act.filter((r) => r.type === 'equity').map((r) => r.balance));
    const closing = opening + netIncome + moves;
    const ledgerClosing = sum(end.filter((r) => r.type === 'equity').map((r) => r.balance)) + unclosed(end) + timingClosing;
    return {
      basis: cash ? ('cash' as const) : ('accrual' as const), from, to, openingEquity: toCanonical(opening), unclosedOpening: toCanonical(unclosedOpening), accounts, netIncome: toCanonical(netIncome),
      otherChanges: toCanonical(moves), closingEquity: toCanonical(closing), ledgerClosingEquity: toCanonical(ledgerClosing), agrees: closing === ledgerClosing,
    };
  }

  // ================================================================= sales tax summary
  function salesTaxSummary(input: unknown = {}) {
    accrualOnly((input as Row | null)?.basis, 'sales tax summary');
    const { from, to } = period(input);
    type Acc = { sales: bigint; salesTax: bigint; credits: bigint; creditTax: bigint };
    const zero = (): Acc => ({ sales: 0n, salesTax: 0n, credits: 0n, creditTax: 0n });
    const byRate = new Map<string, Acc>();
    const inRange = (d: string | null) => !!d && d >= from && d <= to;
    const add = (rateId: string | null, kind: 'invoice' | 'credit', date: string | null, net: bigint, tax: bigint, sign: bigint) => {
      if (!inRange(date)) return;
      const k = rateId ?? '';
      const a = byRate.get(k) ?? zero();
      if (kind === 'invoice') { a.sales += sign * net; a.salesTax += sign * tax; } else { a.credits += sign * net; a.creditTax += sign * tax; }
      byRate.set(k, a);
    };
    for (const [lines, head, dateCol, kind] of [['invoice_lines', 'invoices', 'issue_date', 'invoice'], ['credit_memo_lines', 'credit_memos', 'date', 'credit']] as const) {
      const fk = head === 'invoices' ? 'invoice_id' : 'credit_memo_id';
      for (const r of db.prepare(
        `SELECT l.tax_rate_id AS rate_id, CAST(l.net AS TEXT) AS net, CAST(l.tax AS TEXT) AS tax, d.${dateCol} AS date, d.status,
                (SELECT date FROM journal_entries WHERE id = d.void_entry_id) AS void_date
         FROM ${lines} l JOIN ${head} d ON d.id = l.${fk} WHERE d.status IN ('posted','voided')`).all() as Row[]) {
        add(r.rate_id, kind, r.date, BigInt(r.net), BigInt(r.tax), 1n);
        if (r.status === 'voided') add(r.rate_id, kind, r.void_date, BigInt(r.net), BigInt(r.tax), -1n);
      }
    }
    const rates = new Map((db.prepare('SELECT t.id, t.name, t.rate_ppm, t.account_id, a.code, a.name AS account_name FROM tax_rates t JOIN accounts a ON a.id = t.account_id').all() as Row[]).map((r) => [r.id as string, r]));
    const rows = [...byRate.entries()].filter(([k]) => k !== '').map(([k, a]) => {
      const t = rates.get(k)!;
      return {
        rateId: k, name: t.name as string, ratePercent: String(Number(t.rate_ppm) / 10000), accountId: t.account_id as string, accountCode: t.code as string, accountName: t.account_name as string,
        taxableSales: toCanonical(a.sales), taxCharged: toCanonical(a.salesTax), creditNet: toCanonical(a.credits), creditTax: toCanonical(a.creditTax),
        netTaxable: toCanonical(a.sales - a.credits), netTax: toCanonical(a.salesTax - a.creditTax),
      };
    }).sort((x, y) => x.name.localeCompare(y.name));
    const un = byRate.get('') ?? zero();
    // proof against the ledger, account by account
    const accts = new Map<string, { code: string; name: string; report: bigint }>();
    for (const r of rows) {
      const cur = accts.get(r.accountId) ?? { code: r.accountCode, name: r.accountName, report: 0n };
      cur.report += parseAmount(r.netTax);
      accts.set(r.accountId, cur);
    }
    // tax accounts of rates not used in this period still matter: any posted document activity on them must be explained
    for (const t of rates.values()) if (!accts.has(t.account_id)) accts.set(t.account_id, { code: t.code, name: t.account_name, report: 0n });
    const reconciliation = [...accts.entries()].map(([id, a]) => {
      const q = (cond: string) => db.prepare(
        `SELECT CAST(COALESCE(SUM(l.credit),0) AS TEXT) AS c, CAST(COALESCE(SUM(l.debit),0) AS TEXT) AS d
         FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' LEFT JOIN journal_entries o ON o.id = e.reversal_of
         WHERE l.account_id = ? AND e.date >= ? AND e.date <= ? AND ${cond}`).get(id, from, to) as Row;
      const docs = q(`(e.source IN ('invoice','credit_memo') OR (e.source = 'void' AND o.source IN ('invoice','credit_memo')))`);
      const all = q('1 = 1');
      const ledger = BigInt(docs.c) - BigInt(docs.d);
      const other = (BigInt(all.c) - BigInt(all.d)) - ledger;
      return { accountId: id, code: a.code, name: a.name, reported: toCanonical(a.report), ledger: toCanonical(ledger), agrees: a.report === ledger, otherEntries: toCanonical(other) };
    }).sort((x, y) => x.code.localeCompare(y.code));
    const total = (k: 'taxableSales' | 'taxCharged' | 'creditNet' | 'creditTax' | 'netTaxable' | 'netTax') => toCanonical(rows.reduce((a, r) => a + parseAmount(r[k]), 0n));
    return {
      from, to, rates: rows,
      notTaxed: { sales: toCanonical(un.sales), creditNet: toCanonical(un.credits), net: toCanonical(un.sales - un.credits) },
      totals: { taxableSales: total('taxableSales'), taxCharged: total('taxCharged'), creditNet: total('creditNet'), creditTax: total('creditTax'), netTaxable: total('netTaxable'), netTax: total('netTax') },
      reconciliation, agrees: reconciliation.every((r) => r.agrees),
    };
  }

  // ================================================================= cash-basis income statement
  /** One money movement that settles (or takes back) part of a document. The entry and the words are what a drill-down shows. */
  type Ev = { date: string; delta: bigint; entryId?: string | null; note?: string };
  /** One share of revenue or expense recognised on the cash basis, with the entry that moved the money. The drill-down lists these. */
  type TraceRow = { accountId: string; date: string; amount: bigint; entryId: string | null; note: string };
  type Trace = { rows: TraceRow[]; doc: string };
  type Component = { accountId: string | null; weight: bigint };

  /**
   * What each payment settles, spread over the document's lines. The running total is spread each time (not each payment on its own)
   * so that a fully settled document recognises exactly its lines, with no rounding drift.
   */
  type TaxSplit = { into: Map<string, bigint>; accounts: { id: string; weight: bigint }[] };
  function recognise(components: Component[], total: bigint, events: Ev[], places: number, p: Period, sign: bigint, into: Map<string, bigint>, taxSplit?: TaxSplit, trace?: Trace) {
    if (components.length === 0 || components.reduce((a, c) => a + c.weight, 0n) === 0n) return;
    const sorted = [...events].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    const weights = components.map((c) => c.weight);
    let cum = 0n;
    let prev = components.map(() => 0n);
    let lastTax = 0n; // the tax part (the last component) recognised by the end of the period, split over its tax accounts below
    for (const ev of sorted) {
      cum += ev.delta;
      if (cum < 0n) cum = 0n;
      if (cum > total) cum = total;
      const step = 10n ** BigInt(6 - places);
      const parts = allocate(cum, weights, cum % step === 0n ? places : 6);
      if (ev.date >= p.from && ev.date <= p.to)
        components.forEach((c, i) => {
          if (!c.accountId) return;
          const share = sign * (parts[i] - prev[i]);
          into.set(c.accountId, (into.get(c.accountId) ?? 0n) + share);
          if (trace && share !== 0n) trace.rows.push({ accountId: c.accountId, date: ev.date, amount: share, entryId: ev.entryId ?? null, note: `${trace.doc}: ${ev.note ?? ''}` });
        });
      prev = parts;
      if (ev.date <= p.to) lastTax = parts[parts.length - 1]!;
    }
    if (taxSplit && lastTax > 0n && taxSplit.accounts.length > 0) {
      const step = 10n ** BigInt(6 - places);
      const split = allocate(lastTax, taxSplit.accounts.map((a) => a.weight), lastTax % step === 0n ? places : 6);
      taxSplit.accounts.forEach((a, i) => taxSplit.into.set(a.id, (taxSplit.into.get(a.id) ?? 0n) + sign * split[i]!));
    }
  }

  /** The tax of one document's lines, by the account its rate posts to. */
  function taxSplitOf(table: 'invoice_lines' | 'credit_memo_lines', fk: 'invoice_id' | 'credit_memo_id', id: string, into: Map<string, bigint>): TaxSplit {
    const by = new Map<string, bigint>();
    for (const r of db.prepare(`SELECT t.account_id AS acc, CAST(l.tax AS TEXT) AS tax FROM ${table} l JOIN tax_rates t ON t.id = l.tax_rate_id WHERE l.${fk} = ? AND l.tax <> 0`).all(id) as Row[])
      by.set(r.acc, (by.get(r.acc) ?? 0n) + BigInt(r.tax));
    return { into, accounts: [...by].map(([id2, weight]) => ({ id: id2, weight })) };
  }

  /** Revenue and expense per account recognised when money moves in the period (and, if asked, the tax collected per tax account, and each share traced to the entry that moved the money). */
  function recognition(p: Period, taxCollected?: Map<string, bigint>, rows?: TraceRow[]) {
    const rec = new Map<string, bigint>();
    const places = (n: number) => (Number.isInteger(n) && n >= 0 && n <= 6 ? n : 6);
    // the words of a drill-down line: document numbers as the company writes them (only looked up when a trace is wanted)
    const st = rows ? db.prepare('SELECT invoice_prefix, payment_prefix, credit_memo_prefix, refund_prefix, bill_prefix, bill_payment_prefix, vendor_credit_prefix, vendor_refund_prefix FROM company_settings WHERE id = 1').get() as Row : {};
    const numbers = (sql: string, prefix: string) => { const m = new Map<string, string>(); if (rows) for (const r of db.prepare(sql).all() as Row[]) m.set(r.id as string, formatDocNumber(prefix, r.number === null ? null : Number(r.number))); return m; };
    const invNo = numbers('SELECT id, number FROM invoices', st.invoice_prefix);
    const payNo = numbers('SELECT id, number FROM payments', st.payment_prefix);
    const cmNo = numbers('SELECT id, number FROM credit_memos', st.credit_memo_prefix);
    const rfdNo = numbers('SELECT id, number FROM refunds', st.refund_prefix);
    const billNo = numbers('SELECT id, number FROM bills', st.bill_prefix);
    const bpayNo = numbers('SELECT id, number FROM bill_payments', st.bill_payment_prefix);
    const vcNo = numbers('SELECT id, number FROM vendor_credits', st.vendor_credit_prefix);
    const vrfdNo = numbers('SELECT id, number FROM vendor_refunds', st.vendor_refund_prefix);
    const traceOf = (doc: string | undefined): Trace | undefined => (rows && doc ? { rows, doc } : undefined);

    // sales: payments and applied deposits settle an invoice; refunds of a credit memo undo some revenue
    const payInfo = new Map((db.prepare("SELECT p.id, p.entry_id AS entry, p.void_entry_id AS void_entry, (SELECT date FROM journal_entries WHERE id = p.void_entry_id) AS d FROM payments p WHERE p.status = 'voided'").all() as Row[]).map((r) => [r.id as string, r]));
    const payEntry = new Map((db.prepare('SELECT id, entry_id FROM payments').all() as Row[]).map((r) => [r.id as string, r.entry_id as string | null]));
    const invEvents = new Map<string, Ev[]>();
    for (const a of db.prepare("SELECT invoice_id, kind, source_id, CAST(amount AS TEXT) AS amount, date, status, voided_at, entry_id, void_entry_id FROM applications WHERE kind IN ('payment','deposit')").all() as Row[]) {
      const list = invEvents.get(a.invoice_id) ?? [];
      const amt = BigInt(a.amount);
      const what = `${a.kind === 'deposit' ? 'deposit from payment' : 'payment'} ${payNo.get(a.source_id) ?? ''}`.trim();
      list.push({ date: a.date, delta: amt, entryId: a.entry_id ?? payEntry.get(a.source_id) ?? null, note: a.kind === 'deposit' ? `${what} applied` : `${what} received` });
      const pv = payInfo.get(a.source_id);
      const undone = a.status === 'voided' ? dateOf(a.voided_at) : (pv?.d as string | undefined) ?? null;
      if (undone) list.push({ date: undone < a.date ? a.date : undone, delta: -amt, entryId: (a.status === 'voided' ? a.void_entry_id : pv?.void_entry) ?? null, note: `${what} taken back (${a.status === 'voided' ? 'unapplied' : 'payment voided'})` });
      invEvents.set(a.invoice_id, list);
    }
    for (const inv of db.prepare("SELECT id, amount_decimals, CAST(total AS TEXT) AS total FROM invoices WHERE status IN ('posted','voided')").all() as Row[]) {
      const ev = invEvents.get(inv.id);
      if (!ev) continue;
      const lines = db.prepare('SELECT revenue_account_id AS acc, CAST(net AS TEXT) AS net, CAST(tax AS TEXT) AS tax FROM invoice_lines WHERE invoice_id = ? ORDER BY line_no').all(inv.id) as Row[];
      const comps: Component[] = [...lines.map((l) => ({ accountId: l.acc as string | null, weight: BigInt(l.net) })), { accountId: null, weight: lines.reduce((a, l) => a + BigInt(l.tax), 0n) }];
      recognise(comps, BigInt(inv.total), ev, places(Number(inv.amount_decimals)), p, 1n, rec, taxCollected && taxSplitOf('invoice_lines', 'invoice_id', inv.id, taxCollected), traceOf(`invoice ${invNo.get(inv.id) ?? ''}`));
    }
    const cmEvents = new Map<string, Ev[]>();
    for (const r of db.prepare(`SELECT id, source_id, CAST(amount AS TEXT) AS amount, date, status, entry_id, void_entry_id, (SELECT date FROM journal_entries WHERE id = r.void_entry_id) AS void_date FROM refunds r WHERE source_kind = 'credit_memo'`).all() as Row[]) {
      const list = cmEvents.get(r.source_id) ?? [];
      list.push({ date: r.date, delta: BigInt(r.amount), entryId: r.entry_id, note: `refund ${rfdNo.get(r.id) ?? ''}`.trim() });
      if (r.status === 'voided' && r.void_date) list.push({ date: r.void_date < r.date ? r.date : r.void_date, delta: -BigInt(r.amount), entryId: r.void_entry_id, note: `refund ${rfdNo.get(r.id) ?? ''} voided`.trim() });
      cmEvents.set(r.source_id, list);
    }
    for (const cm of db.prepare("SELECT id, amount_decimals, CAST(total AS TEXT) AS total FROM credit_memos WHERE status IN ('posted','voided')").all() as Row[]) {
      const ev = cmEvents.get(cm.id);
      if (!ev) continue;
      const lines = db.prepare('SELECT revenue_account_id AS acc, CAST(net AS TEXT) AS net, CAST(tax AS TEXT) AS tax FROM credit_memo_lines WHERE credit_memo_id = ? ORDER BY line_no').all(cm.id) as Row[];
      const comps: Component[] = [...lines.map((l) => ({ accountId: l.acc as string | null, weight: BigInt(l.net) })), { accountId: null, weight: lines.reduce((a, l) => a + BigInt(l.tax), 0n) }];
      recognise(comps, BigInt(cm.total), ev, places(Number(cm.amount_decimals)), p, -1n, rec, taxCollected && taxSplitOf('credit_memo_lines', 'credit_memo_id', cm.id, taxCollected), traceOf(`credit memo ${cmNo.get(cm.id) ?? ''}`));
    }

    // purchases: payments and applied prepayments settle a bill; refunds of a vendor credit undo some expense
    const bpInfo = new Map((db.prepare("SELECT p.id, p.entry_id AS entry, p.void_entry_id AS void_entry, (SELECT date FROM journal_entries WHERE id = p.void_entry_id) AS d FROM bill_payments p WHERE p.status = 'voided'").all() as Row[]).map((r) => [r.id as string, r]));
    const bpEntry = new Map((db.prepare('SELECT id, entry_id FROM bill_payments').all() as Row[]).map((r) => [r.id as string, r.entry_id as string | null]));
    const billEvents = new Map<string, Ev[]>();
    for (const a of db.prepare("SELECT bill_id, kind, source_id, CAST(amount AS TEXT) AS amount, date, status, voided_at, entry_id, void_entry_id FROM bill_applications WHERE kind IN ('payment','prepayment')").all() as Row[]) {
      const list = billEvents.get(a.bill_id) ?? [];
      const amt = BigInt(a.amount);
      const what = `${a.kind === 'prepayment' ? 'prepayment from payment' : 'payment'} ${bpayNo.get(a.source_id) ?? ''}`.trim();
      list.push({ date: a.date, delta: amt, entryId: a.entry_id ?? bpEntry.get(a.source_id) ?? null, note: a.kind === 'prepayment' ? `${what} applied` : `${what} made` });
      const pv = bpInfo.get(a.source_id);
      const undone = a.status === 'voided' ? dateOf(a.voided_at) : (pv?.d as string | undefined) ?? null;
      if (undone) list.push({ date: undone < a.date ? a.date : undone, delta: -amt, entryId: (a.status === 'voided' ? a.void_entry_id : pv?.void_entry) ?? null, note: `${what} taken back (${a.status === 'voided' ? 'unapplied' : 'payment voided'})` });
      billEvents.set(a.bill_id, list);
    }
    for (const b of db.prepare("SELECT id, amount_decimals, CAST(total AS TEXT) AS total FROM bills WHERE status IN ('posted','voided')").all() as Row[]) {
      const ev = billEvents.get(b.id);
      if (!ev) continue;
      const lines = db.prepare('SELECT account_id AS acc, CAST(net AS TEXT) AS net FROM bill_lines WHERE bill_id = ? ORDER BY line_no').all(b.id) as Row[];
      recognise(lines.map((l) => ({ accountId: l.acc as string, weight: BigInt(l.net) })), BigInt(b.total), ev, places(Number(b.amount_decimals)), p, 1n, rec, undefined, traceOf(`bill ${billNo.get(b.id) ?? ''}`));
    }
    const vcEvents = new Map<string, Ev[]>();
    for (const r of db.prepare("SELECT id, source_id, CAST(amount AS TEXT) AS amount, date, status, entry_id, void_entry_id, (SELECT date FROM journal_entries WHERE id = r.void_entry_id) AS void_date FROM vendor_refunds r WHERE source_kind = 'vendor_credit'").all() as Row[]) {
      const list = vcEvents.get(r.source_id) ?? [];
      list.push({ date: r.date, delta: BigInt(r.amount), entryId: r.entry_id, note: `vendor refund ${vrfdNo.get(r.id) ?? ''}`.trim() });
      if (r.status === 'voided' && r.void_date) list.push({ date: r.void_date < r.date ? r.date : r.void_date, delta: -BigInt(r.amount), entryId: r.void_entry_id, note: `vendor refund ${vrfdNo.get(r.id) ?? ''} voided`.trim() });
      vcEvents.set(r.source_id, list);
    }
    for (const c of db.prepare("SELECT id, amount_decimals, CAST(total AS TEXT) AS total FROM vendor_credits WHERE status IN ('posted','voided')").all() as Row[]) {
      const ev = vcEvents.get(c.id);
      if (!ev) continue;
      const lines = db.prepare('SELECT account_id AS acc, CAST(net AS TEXT) AS net FROM vendor_credit_lines WHERE vendor_credit_id = ? ORDER BY line_no').all(c.id) as Row[];
      recognise(lines.map((l) => ({ accountId: l.acc as string, weight: BigInt(l.net) })), BigInt(c.total), ev, places(Number(c.amount_decimals)), p, -1n, rec, undefined, traceOf(`vendor credit ${vcNo.get(c.id) ?? ''}`));
    }
    return rec;
  }

  /** The SQL that keeps, out of the posted entries, what the cash basis counts as posted (manual entries and the like): never what payments recognise instead. */
  const CASH_BASE_FILTER = `AND e.source <> 'year_end_close'
         AND NOT (e.source IN (${marks(ACCRUAL_DOC_SOURCES)}) OR (e.source = 'void' AND o.source IN (${marks(ACCRUAL_DOC_SOURCES)})))
         AND NOT EXISTS (SELECT 1 FROM allowance_adjustments x WHERE x.entry_id = e.id OR x.entry_id = e.reversal_of)`; // the last line: an estimate of bad debts is not a cash event

  /**
   * The entries behind one revenue or expense account's cash-basis figure: the manual entries and the like that count as posted, and each
   * share a payment (or a deposit applied, or one taken back) recognised, each with the entry that moved the money. They come to exactly
   * the figure the cash-basis income statement shows for the account; write-offs are not here because nothing was paid.
   */
  function cashLedger(accountId: string, p: Period): LedgerAccount {
    const acc = db.prepare("SELECT id, code, name, type, normal_balance FROM accounts WHERE id = ? AND type IN ('revenue','expense')").get(accountId) as Row | undefined;
    if (!acc) throw new ApiError(404, 'not_found', 'Account not found');
    const credit = acc.normal_balance === 'credit';
    type Line = { date: string; entryNumber: number; entryId: string | null; memo: string; lineMemo: string; source: string; debit: bigint; credit: bigint };
    const out: Line[] = [];
    for (const r of db.prepare(
      `SELECT e.date, e.number, e.id AS entry_id, e.memo, e.source, l.memo AS line_memo, CAST(l.debit AS TEXT) AS debit, CAST(l.credit AS TEXT) AS credit
       FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' LEFT JOIN journal_entries o ON o.id = e.reversal_of
       WHERE l.account_id = ? AND e.date >= ? AND e.date <= ? ${CASH_BASE_FILTER} ORDER BY e.date, e.number, l.line_no`).all(accountId, p.from, p.to, ...ACCRUAL_DOC_SOURCES, ...ACCRUAL_DOC_SOURCES) as Row[])
      out.push({ date: r.date, entryNumber: Number(r.number), entryId: r.entry_id, memo: r.memo, lineMemo: r.line_memo, source: r.source, debit: BigInt(r.debit), credit: BigInt(r.credit) });
    const rows: TraceRow[] = [];
    recognition(p, undefined, rows);
    const numberOf = db.prepare('SELECT number FROM journal_entries WHERE id = ?');
    for (const t of rows.filter((x) => x.accountId === accountId)) {
      const n = t.entryId ? (numberOf.get(t.entryId) as Row | undefined)?.number : undefined;
      out.push({ date: t.date, entryNumber: n === undefined ? 0 : Number(n), entryId: t.entryId, memo: t.note, lineMemo: '', source: 'cash_settlement',
        // revenue is a credit and expense a debit when positive; a share taken back goes the other way
        debit: (credit ? t.amount < 0n : t.amount > 0n) ? (t.amount < 0n ? -t.amount : t.amount) : 0n,
        credit: (credit ? t.amount > 0n : t.amount < 0n) ? (t.amount < 0n ? -t.amount : t.amount) : 0n });
    }
    out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.entryNumber - b.entryNumber));
    let running = 0n; let td = 0n; let tc = 0n;
    const lines = out.map((l) => {
      td += l.debit; tc += l.credit;
      running += credit ? l.credit - l.debit : l.debit - l.credit;
      return { date: l.date, entryNumber: l.entryNumber, entryId: l.entryId, memo: l.memo, lineMemo: l.lineMemo, source: l.source, debit: toCanonical(l.debit), credit: toCanonical(l.credit), balance: toCanonical(running) };
    });
    return {
      accountId: acc.id as string, code: acc.code as string, name: acc.name as string, type: acc.type as string, normalBalance: acc.normal_balance as string,
      openingBalance: '0', lines, activity: toCanonical(running), totalDebit: toCanonical(td), totalCredit: toCanonical(tc), closingBalance: toCanonical(running),
    };
  }

  function cashIncome(input: unknown = {}) {
    const p = period(input);
    const accrual = ctx.accrualIncome(input);
    // 1. what stays as posted: manual entries and anything not replaced by payment-time recognition
    const baseRows = db.prepare(
      `SELECT a.id, a.code, a.name, a.type, a.normal_balance, CAST(COALESCE(SUM(l.debit),0) AS TEXT) AS d, CAST(COALESCE(SUM(l.credit),0) AS TEXT) AS c
       FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' JOIN accounts a ON a.id = l.account_id
       LEFT JOIN journal_entries o ON o.id = e.reversal_of
       WHERE a.type IN ('revenue','expense') AND e.date >= ? AND e.date <= ? ${CASH_BASE_FILTER}
       GROUP BY a.id`).all(p.from, p.to, ...ACCRUAL_DOC_SOURCES, ...ACCRUAL_DOC_SOURCES) as Row[];
    const amount = new Map<string, bigint>();
    const meta = new Map<string, { code: string; name: string; type: string }>();
    for (const r of baseRows) {
      meta.set(r.id, { code: r.code, name: r.name, type: r.type });
      amount.set(r.id, r.normal_balance === 'debit' ? BigInt(r.d) - BigInt(r.c) : BigInt(r.c) - BigInt(r.d));
    }
    const rec = recognition(p);
    // 3. combine; only revenue and expense accounts appear (a bill line on an asset account is not an expense)
    const accountInfo = new Map((db.prepare("SELECT id, code, name, type FROM accounts WHERE type IN ('revenue','expense')").all() as Row[]).map((r) => [r.id as string, r]));
    for (const [id, v] of rec) {
      const a = accountInfo.get(id);
      if (!a) continue;
      meta.set(id, { code: a.code, name: a.name, type: a.type });
      amount.set(id, (amount.get(id) ?? 0n) + v);
    }
    const pick = (type: string) => [...amount.entries()].filter(([id, v]) => meta.get(id)!.type === type && v !== 0n)
      .map(([id, v]) => ({ accountId: id, code: meta.get(id)!.code, name: meta.get(id)!.name, value: v })).sort((a, b) => a.code.localeCompare(b.code));
    const rev = pick('revenue');
    const exp = pick('expense');
    const tot = (xs: { value: bigint }[]) => xs.reduce((a, r) => a + r.value, 0n);
    const line = (r: { accountId: string; code: string; name: string; value: bigint }) => ({ accountId: r.accountId, code: r.code, name: r.name, amount: toCanonical(r.value) });

    // the bridge from the accrual figures, so a reader can see exactly what moved
    const acc = new Map<string, { code: string; name: string; value: bigint; type: string }>();
    for (const r of accrual.revenue) acc.set(r.accountId, { code: r.code, name: r.name, value: parseAmount(r.amount), type: 'revenue' });
    for (const r of accrual.expenses) acc.set(r.accountId, { code: r.code, name: r.name, value: parseAmount(r.amount), type: 'expense' });
    const bridge = [...new Set([...acc.keys(), ...[...amount.keys()]])].map((id) => {
      const a = acc.get(id);
      const m = meta.get(id);
      const type = a?.type ?? m!.type;
      const accrualV = a?.value ?? 0n;
      const cashV = amount.get(id) ?? 0n;
      return { accountId: id, code: a?.code ?? m!.code, name: a?.name ?? m!.name, type, accrual: toCanonical(accrualV), cash: toCanonical(cashV), difference: toCanonical(cashV - accrualV), diff: cashV - accrualV };
    }).filter((b) => b.diff !== 0n).sort((x, y) => x.code.localeCompare(y.code)).map(({ diff: _d, ...b }) => b);
    return {
      basis: 'cash' as const, from: p.from, to: p.to, revenue: rev.map(line), expenses: exp.map(line),
      totalRevenue: toCanonical(tot(rev)), totalExpenses: toCanonical(tot(exp)), netIncome: toCanonical(tot(rev) - tot(exp)),
      accrualNetIncome: accrual.netIncome, timingDifference: toCanonical(tot(rev) - tot(exp) - parseAmount(accrual.netIncome)), bridge,
    };
  }

  // ================================================================= cash-basis balance sheet
  /**
   * What the cash basis leaves out of the balance sheet as of a date, in the ledger's own terms: unpaid receivables, unpaid payables,
   * and the sales tax on documents that are not yet paid (tax counts when collected). Equity takes the difference, so it still balances.
   */
  function cashAdjustment(asOf: string) {
    const set = db.prepare('SELECT receivables_account_id AS ar, payables_account_id AS ap, allowance_account_id AS al FROM company_settings').get() as Row;
    const bal = new Map(ctx.balances({ to: asOf }).map((b) => [b.id, b]));
    const signed = (id: string) => { const b = bal.get(id); return b ? (b.normal === 'debit' ? b.balance : -b.balance) : 0n; };
    const collected = new Map<string, bigint>();
    recognition({ from: '0001-01-01', to: asOf }, collected);
    const posted = new Map<string, bigint>();
    for (const [lines, head, dateCol, fk, sign] of [['invoice_lines', 'invoices', 'issue_date', 'invoice_id', 1n], ['credit_memo_lines', 'credit_memos', 'date', 'credit_memo_id', -1n]] as const) {
      for (const r of db.prepare(
        `SELECT t.account_id AS acc, CAST(l.tax AS TEXT) AS tax, d.${dateCol} AS date, d.status, (SELECT date FROM journal_entries WHERE id = d.void_entry_id) AS void_date
         FROM ${lines} l JOIN ${head} d ON d.id = l.${fk} JOIN tax_rates t ON t.id = l.tax_rate_id WHERE d.status IN ('posted','voided')`).all() as Row[]) {
        if (r.date <= asOf) posted.set(r.acc, (posted.get(r.acc) ?? 0n) + sign * BigInt(r.tax));
        if (r.status === 'voided' && r.void_date && r.void_date <= asOf) posted.set(r.acc, (posted.get(r.acc) ?? 0n) - sign * BigInt(r.tax));
      }
    }
    const unpaidTax = new Map<string, bigint>();
    for (const [acc, v] of posted) { const u = v - (collected.get(acc) ?? 0n); if (u !== 0n) unpaidTax.set(acc, u); }
    // receivables net of the allowance: the cash basis counts neither (an estimate of unpaid bills is not cash)
    const allowanceId = (set.al ?? null) as string | null;
    const receivables = signed(set.ar) + (allowanceId ? signed(allowanceId) : 0n);
    const payables = -signed(set.ap);
    const taxTotal = [...unpaidTax.values()].reduce((a, v) => a + v, 0n);
    return { receivablesId: set.ar as string, allowanceId, payablesId: set.ap as string, receivables, payables, unpaidTax, timing: payables + taxTotal - receivables };
  }

  // ================================================================= class changes and health checks
  const CLASSES: Record<string, string[]> = { asset: ['cash', 'operating', 'investing'], liability: ['operating', 'financing'], equity: ['financing'] };
  /** Plain-language reason a class cannot be set, or null. Shared by the action and the Accounts screen. */
  function cashFlowProblem(accountId: string, value: string): string | null {
    const a = db.prepare('SELECT type FROM accounts WHERE id = ?').get(accountId) as Row | undefined;
    if (!a) return 'Account not found';
    const allowed = CLASSES[a.type];
    if (!allowed) return 'Only asset, liability and equity accounts have a cash flow class';
    if (!allowed.includes(value)) return `For this kind of account choose: ${allowed.join(', ')}`;
    if (value !== 'operating' && db.prepare(`SELECT 1 FROM (${CONTROL_SQL}) WHERE id = ?`).get(accountId))
      return 'Receivables, customer deposits, payables and vendor prepayments are always operating';
    return null;
  }

  function addChecks(add: (id: string, name: string, ok: boolean, detail: string) => void) {
    const bad = (db.prepare(
      `SELECT code FROM accounts WHERE (type = 'asset' AND (cash_flow IS NULL OR cash_flow NOT IN ('cash','operating','investing')))
         OR (type = 'liability' AND (cash_flow IS NULL OR cash_flow NOT IN ('operating','financing')))
         OR (type = 'equity' AND (cash_flow IS NULL OR cash_flow <> 'financing'))
         OR (type IN ('revenue','expense') AND cash_flow IS NOT NULL)
         OR (id IN (${CONTROL_SQL}) AND cash_flow IS NOT 'operating')`).all() as Row[]).map((r) => r.code);
    add('cash_flow_classes', 'Every account has a valid cash flow class', bad.length === 0, bad.length === 0 ? 'Every balance sheet account is classified.' : `Wrong or missing class on: ${bad.join(', ')}.`);
    const all = { from: '0001-01-01', to: '9999-12-31' };
    const cf = cashFlow(all);
    add('cash_flow_ties', 'The cash flow statement ties to the cash accounts', cf.agrees, cf.agrees ? 'Net change in cash from the statement equals the ledger.' : `The statement shows ${cf.closingCash} but the cash accounts hold ${cf.ledgerClosingCash}.`);
    const eq = equityStatement(all);
    add('equity_statement_ties', "The equity statement ties to the balance sheet", eq.agrees, eq.agrees ? 'Opening equity plus changes equals closing equity.' : `The statement shows ${eq.closingEquity} but the ledger holds ${eq.ledgerClosingEquity}.`);
    const st = salesTaxSummary(all);
    const off = st.reconciliation.filter((r) => !r.agrees).map((r) => r.code);
    add('sales_tax_ties', 'Sales tax per rate agrees with the tax accounts', off.length === 0, off.length === 0 ? 'Tax on documents equals the tax accounts.' : `These tax accounts disagree with the documents: ${off.join(', ')}.`);
  }

  return { api: { cashFlow, equityStatement, salesTaxSummary, cashIncome, cashLedger, cashAdjustment, cashFlowProblem }, addChecks };
}
