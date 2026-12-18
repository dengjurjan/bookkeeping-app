// The dashboard: the figures a person wants to see the moment they sign in. It adds no accounting of its own. Every number comes
// from the same functions the reports use (income statement, ledger balances, aging), so the dashboard can never disagree with them;
// the tests pin that.
import { accrualOnly } from './basis.ts';
import type { Db } from './db.ts';
import { parseAmount, toCanonical } from '../../shared/src/index.ts';
import { ApiError } from './errors.ts';

type Row = Record<string, any>;

export type DashboardCtx = {
  db: Db;
  requirePerm: (p: 'read') => void;
  today: () => string;
  /** Revenue and expenses over a range, as the Income statement report gives them. */
  incomeStatement: (q: { from: string; to: string }) => { totalRevenue: string; totalExpenses: string; netIncome: string };
  /** Ledger balance of every account up to a date (the base of every report). */
  balances: (f: { to?: string }) => { id: string; balance: bigint }[];
  arAging: (asOf?: string) => { totals: Record<string, string>; overdueCount: number };
  apAging: (asOf?: string) => { totals: Record<string, string>; overdueCount: number };
  /** The dates of a named period, by the company's fiscal year. The period of "this ..." ends today; "last year" ends with its fiscal year. */
  period: (key: PeriodKey) => { from: string; to: string };
  recurringDue: () => number;
  bankUndecided: () => number;
  bankReversed: () => number;
};

export const PERIODS = ['this_month', 'this_quarter', 'this_year', 'last_month', 'last_quarter', 'last_year'] as const;
export type PeriodKey = (typeof PERIODS)[number];

const pad = (n: number) => String(n).padStart(2, '0');
const BUCKETS = ['current', 'days1to30', 'days31to60', 'days61to90', 'over90'] as const;

/** The last `count` calendar months ending with the month of `today`, oldest first. */
export function lastMonths(today: string, count: number): { month: string; from: string; to: string }[] {
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7)) - 1;
  const out = [];
  for (let i = count - 1; i >= 0; i--) {
    const idx = y * 12 + m - i;
    const yy = Math.floor(idx / 12);
    const mm = idx % 12;
    const last = new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
    out.push({ month: `${yy}-${pad(mm + 1)}`, from: `${yy}-${pad(mm + 1)}-01`, to: `${yy}-${pad(mm + 1)}-${pad(last)}` });
  }
  return out;
}

export function createDashboard(ctx: DashboardCtx) {
  const { db, requirePerm } = ctx;

  function dashboard(input: unknown = {}) {
    requirePerm('read');
    accrualOnly((input as { basis?: unknown } | null)?.basis, 'dashboard');
    const today = ctx.today();
    const key = (input as { period?: unknown } | null)?.period ?? 'this_year';
    if (typeof key !== 'string' || !(PERIODS as readonly string[]).includes(key))
      throw new ApiError(422, 'validation_failed', 'Unknown period', [{ path: 'period', message: `Must be one of ${PERIODS.join(', ')}` }]);
    // Everything is shown as of the end of the period: the period's own results, and the balances on its last day.
    const per = ctx.period(key as PeriodKey);
    const end = per.to;

    const cashIds = new Set((db.prepare("SELECT id FROM accounts WHERE cash_flow = 'cash' AND archived = 0").all() as Row[]).map((r) => r.id as string));
    const cash = ctx.balances({ to: end }).filter((b) => cashIds.has(b.id)).reduce((a, b) => a + b.balance, 0n);

    const ytd = ctx.incomeStatement(per);
    const months = lastMonths(end, 12).map((m) => {
      const s = ctx.incomeStatement({ from: m.from, to: m.to });
      return { month: m.month, revenue: s.totalRevenue, expenses: s.totalExpenses, netIncome: s.netIncome };
    });

    const arAging = ctx.arAging(end);
    const apAging = ctx.apAging(end);
    const ar = arAging.totals;
    const ap = apAging.totals;
    const overdue = (t: Record<string, string>) => toCanonical(parseAmount(t.owed) - parseAmount(t.current));
    const aging = (t: Record<string, string>) => Object.fromEntries(BUCKETS.map((k) => [k, t[k]])) as Record<(typeof BUCKETS)[number], string>;
    const drafts = ['journal_entries', 'invoices', 'credit_memos', 'bills', 'vendor_credits']
      .reduce((a, t) => a + Number((db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE status = 'draft'`).get() as Row).n), 0);

    return {
      asOf: end,
      today,
      period: { key, from: per.from, to: per.to },
      fiscalYear: per,
      cash: toCanonical(cash),
      receivables: { owed: ar.owed, overdue: overdue(ar), overdueCount: arAging.overdueCount, aging: aging(ar) },
      payables: { owed: ap.owed, overdue: overdue(ap), overdueCount: apAging.overdueCount, aging: aging(ap) },
      yearToDate: { revenue: ytd.totalRevenue, expenses: ytd.totalExpenses, netIncome: ytd.netIncome },
      months,
      attention: { draftDocuments: drafts, recurringDue: ctx.recurringDue(), bankUndecided: ctx.bankUndecided(), bankReversed: ctx.bankReversed() },
    };
  }

  return { api: { dashboard } };
}
