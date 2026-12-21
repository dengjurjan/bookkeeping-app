// The allowance for doubtful accounts. The estimate is a percentage of each receivables aging bucket (set by the owner); the period-end
// adjustment is an ordinary posted journal entry between bad debt expense and the allowance account, so every journal safeguard applies to it.
// While an allowance account is set, write-offs are taken against it (sales.ts). Nothing here is posted without the person seeing the figures first.
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { chartWidth, scaleStart } from './codes.ts';
import { allowanceAdjustInput, allowanceSettingsInput, formatPpmAsPercent, parseAmount, parsePercentToPpm, scaleRound, toCanonical } from '../../shared/src/index.ts';
import { ALLOWANCE_BUCKETS } from './allowance-schema.ts';

type Row = Record<string, unknown>;
type Bucket = (typeof ALLOWANCE_BUCKETS)[number];
const refuse = (status: number, code: string, message: string, issues: { path: string; message: string }[] = []) => new ApiError(status, code, message, issues);
const big = (v: unknown) => BigInt(String(v ?? 0));

export type AllowanceCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown) => void;
  actor: () => string;
  now: () => string;
  today: () => string;
  requirePerm: (p: 'read' | 'settings.manage' | 'sales.write') => void;
  amountDecimals: () => number;
  arAging: (asOf?: string) => { totals: Record<Bucket, string> };
  accountBalance: (accountId: string, asOf: string) => bigint; // debit minus credit
  accountsLike: () => unknown[];
  createAccount: (i: unknown) => { id: string };
  createDraft: (i: unknown) => { id: string };
  postEntry: (id: string) => unknown;
  requireOpenPeriod: (date: string) => void;
};

export function createAllowance(c: Omit<AllowanceCtx, 'accountsLike'>) {
  const { db } = c;
  const ctx: AllowanceCtx = { ...c, accountsLike: () => db.prepare("SELECT id FROM accounts WHERE type = 'asset' AND archived = 0 AND lower(name) = 'allowance for doubtful accounts'").all() };
  const settings = () => db.prepare('SELECT allowance_account_id AS acc, bad_debt_account_id AS bad FROM company_settings WHERE id = 1').get() as Row;

  function ratesPpm(): Record<Bucket, bigint> {
    const out = Object.fromEntries(ALLOWANCE_BUCKETS.map((b) => [b, 0n])) as Record<Bucket, bigint>;
    for (const r of db.prepare('SELECT bucket, rate_ppm FROM allowance_rates').all() as Row[]) out[r.bucket as Bucket] = big(r.rate_ppm);
    return out;
  }

  /** The setting: which account, and the percentage for each bucket. */
  function getAllowanceSettings() {
    ctx.requirePerm('read');
    const s = settings();
    const r = ratesPpm();
    const set = (db.prepare('SELECT COUNT(*) AS n FROM allowance_rates').get() as Row).n as number > 0;
    return { accountId: (s.acc ?? null) as string | null, ratesSet: set, ratesPercent: Object.fromEntries(ALLOWANCE_BUCKETS.map((b) => [b, formatPpmAsPercent(r[b])])) as Record<Bucket, string> };
  }

  function setAllowanceSettings(input: unknown) {
    ctx.requirePerm('settings.manage');
    const v = ctx.validate(allowanceSettingsInput, input);
    const ppm = {} as Record<Bucket, bigint>;
    const issues: { path: string; message: string }[] = [];
    for (const b of ALLOWANCE_BUCKETS) {
      try { ppm[b] = parsePercentToPpm(v.ratesPercent[b]); } catch { issues.push({ path: `ratesPercent.${b}`, message: 'A percentage from 0 to 100, up to 4 decimals' }); }
    }
    if (issues.length) throw refuse(422, 'validation_failed', 'Some fields are not valid', issues);
    if (v.createAccount && v.accountId) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'accountId', message: 'Choose an account or ask for a new one, not both' }]);
    if (v.createAccount && ctx.accountsLike().length) throw refuse(409, 'allowance_account_exists', 'An allowance account with that name already exists. Choose it from the list.');
    if (v.createAccount) {
      let n = scaleStart(1190, chartWidth(db));
      while (db.prepare('SELECT 1 FROM accounts WHERE code = ?').get(String(n))) n++;
      v.accountId = ctx.createAccount({ code: String(n), name: 'Allowance for Doubtful Accounts', type: 'asset' }).id;
    }
    if (v.accountId) {
      const a = db.prepare('SELECT type, archived, cash_flow FROM accounts WHERE id = ?').get(v.accountId) as Row | undefined;
      if (!a || a.type !== 'asset' || a.archived === 1) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'accountId', message: 'Choose an active asset account' }]);
      if (a.cash_flow !== 'operating') throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'accountId', message: 'That account must have the cash flow class operating, like receivables' }]);
      const st = db.prepare('SELECT receivables_account_id AS ar, prepayments_account_id AS pre FROM company_settings WHERE id = 1').get() as Row;
      if (v.accountId === st.ar || v.accountId === st.pre) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'accountId', message: 'Receivables and vendor prepayments cannot also be the allowance' }]);
    }
    const before = settings();
    if (!v.accountId && before.acc && (db.prepare('SELECT 1 FROM journal_lines WHERE account_id = ?').get(before.acc))) throw refuse(409, 'allowance_in_use', 'The allowance account has entries, so it cannot be switched off. Keep it and set the percentages to 0 if you no longer want an allowance.');
    if (v.accountId && before.acc && v.accountId !== before.acc && db.prepare('SELECT 1 FROM journal_lines WHERE account_id = ?').get(before.acc)) throw refuse(409, 'allowance_in_use', 'The allowance account already has entries, so it cannot be replaced by another account.');
    ctx.tx(() => {
      db.prepare('UPDATE company_settings SET allowance_account_id = ?, updated_at = ? WHERE id = 1').run(v.accountId, ctx.now());
      const up = db.prepare('INSERT INTO allowance_rates(bucket, rate_ppm, updated_at) VALUES (?,?,?) ON CONFLICT(bucket) DO UPDATE SET rate_ppm = excluded.rate_ppm, updated_at = excluded.updated_at');
      for (const b of ALLOWANCE_BUCKETS) up.run(b, ppm[b], ctx.now());
      // logged under its own name: a change to the company settings record would make an open Settings screen think someone else edited it
      ctx.log('allowance_settings', '1', 'set_allowance', { accountId: v.accountId, ratesPercent: v.ratesPercent });
    });
    return getAllowanceSettings();
  }

  /** What the allowance should be on a date, what it is, and the entry that would close the gap. Nothing is posted. */
  function allowanceReview(asOfIn?: string) {
    ctx.requirePerm('read');
    const s = settings();
    if (!s.acc) throw refuse(409, 'allowance_off', 'There is no allowance account yet. Choose one in the sales settings first.');
    const asOf = asOfIn && asOfIn < ctx.today() ? asOfIn : ctx.today();
    const places = ctx.amountDecimals();
    const aging = ctx.arAging(asOf).totals;
    const rates = ratesPpm();
    const buckets = ALLOWANCE_BUCKETS.map((b) => {
      const balance = parseAmount(aging[b]);
      const estimate = scaleRound(balance * rates[b], 1_000_000n, places);
      return { bucket: b, balance: toCanonical(balance), ratePercent: formatPpmAsPercent(rates[b]), estimate: toCanonical(estimate), _e: estimate };
    });
    const required = buckets.reduce((a, b) => a + b._e, 0n);
    const current = -ctx.accountBalance(s.acc as string, asOf); // credit balance as a positive number
    const amount = required - current; // positive: add to the allowance; negative: release some
    return {
      asOf, accountId: s.acc as string, badDebtAccountId: s.bad as string,
      buckets: buckets.map(({ _e, ...b }) => b),
      required: toCanonical(required), current: toCanonical(current), adjustment: toCanonical(amount),
      direction: amount > 0n ? ('increase' as const) : amount < 0n ? ('decrease' as const) : ('none' as const),
      ratesSet: (db.prepare('SELECT COUNT(*) AS n FROM allowance_rates').get() as Row).n as number > 0,
      past: db.prepare('SELECT id, as_of AS asOf, CAST(required AS TEXT) AS required, CAST(amount AS TEXT) AS amount, entry_id AS entryId, created_at AS createdAt FROM allowance_adjustments ORDER BY created_at DESC LIMIT 20').all()
        .map((r: any) => ({ ...r, required: toCanonical(big(r.required)), amount: toCanonical(big(r.amount)) })),
    };
  }

  /** Posts the adjustment the person saw. If the books moved since, nothing is posted and the new figures are asked to be looked at again. */
  function postAllowanceAdjustment(input: unknown) {
    ctx.requirePerm('sales.write');
    const v = ctx.validate(allowanceAdjustInput, input);
    const rev = allowanceReview(v.asOf);
    if (rev.asOf !== v.asOf) throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'asOf', message: 'Not after today' }]);
    if (!rev.ratesSet) throw refuse(409, 'allowance_rates_missing', 'Set the percentages for each aging bucket first.');
    let expected: bigint;
    try { expected = parseAmount(v.expectedAmount); } catch { throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'expectedAmount', message: 'Not a valid amount' }]); }
    if (toCanonical(expected) !== rev.adjustment) throw refuse(409, 'allowance_changed', `The books changed since you looked: the adjustment is now ${rev.adjustment}, not ${toCanonical(expected)}. Review it again.`);
    const amount = parseAmount(rev.adjustment);
    if (amount === 0n) throw refuse(409, 'allowance_nothing_to_do', 'The allowance already equals the estimate; there is nothing to post.');
    ctx.requireOpenPeriod(v.asOf);
    return ctx.tx(() => {
      const abs = amount < 0n ? -amount : amount;
      const text = `Allowance for doubtful accounts at ${v.asOf}`;
      const money = toCanonical(abs);
      const lines = amount > 0n
        ? [{ accountId: rev.badDebtAccountId, debit: money, credit: '0' }, { accountId: rev.accountId, debit: '0', credit: money }]
        : [{ accountId: rev.accountId, debit: money, credit: '0' }, { accountId: rev.badDebtAccountId, debit: '0', credit: money }];
      const draft = ctx.createDraft({ date: v.asOf, memo: text, lines });
      ctx.postEntry(draft.id);
      const id = crypto.randomUUID();
      db.prepare('INSERT INTO allowance_adjustments(id, as_of, required, previous, amount, entry_id, created_by, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, v.asOf, parseAmount(rev.required), parseAmount(rev.current), amount, draft.id, ctx.actor(), ctx.now());
      ctx.log('allowance_adjustments', id, 'create', { asOf: v.asOf, required: rev.required, previous: rev.current, amount: rev.adjustment, entryId: draft.id });
      return allowanceReview(v.asOf);
    });
  }

  function addChecks(add: (id: string, name: string, ok: boolean, detail: string) => void) {
    const s = settings();
    if (!s.acc) { add('allowance_consistent', 'The allowance for doubtful accounts is consistent', true, 'There is no allowance account.'); return; }
    const bal = -ctx.accountBalance(s.acc as string, '9999-12-31');
    const bad = db.prepare(`SELECT COUNT(*) AS n FROM allowance_adjustments a WHERE NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = a.entry_id AND e.status = 'posted')`).get() as Row;
    const ok = bal >= 0n && Number(bad.n) === 0;
    add('allowance_consistent', 'The allowance for doubtful accounts is consistent', ok,
      ok ? 'The allowance has a credit balance, as it should.' : bal < 0n ? 'The allowance has a debit balance: write-offs are larger than the allowance. Post an allowance adjustment.' : 'An allowance adjustment points to an entry that is not posted.');
  }

  return { api: { getAllowanceSettings, setAllowanceSettings, allowanceReview, postAllowanceAdjustment }, addChecks, ratesPpm };
}
