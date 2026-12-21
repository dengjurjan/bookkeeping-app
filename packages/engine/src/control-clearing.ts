// Clearing a hand-posted receivable or payable balance (KP-2, MI-106).
//
// What a person sees: "this much on receivables is not owned by any customer; here are the entries that put it there". They name who owns it and
// the engine does the rest in one transaction, with a ticket for each journal entry and an audit record:
//   1. opening invoices (bills), one per customer (vendor) named, all dated the day of the clearing, against a clearing account (4990 for sales,
//      6990 for costs, the same accounts the opening-balance imports use, MI-89);
//   2. ONE correcting entry that takes the same total out of the control account against that same clearing account.
// The clearing account therefore nets to exactly zero and no other account moves. The other side of the hand entry (the revenue, expense, equity
// or asset it was posted against) is deliberately left alone: it was right when it was made and still is; only the owner of the balance was missing.
// Nothing here is a policy choice about income: the balance sheet and the income statement are identical before and after, and the action is
// refused unless a before/after proof says so (the preview shows it, the action checks it again on the real ledger and undoes itself if it fails).
//
// Principles as everywhere (PLAN.md section 12): the engine computes every figure; every action says in plain words what the database would refuse;
// the database enforces the same (migration 54, control-clearing-schema.ts); a posted clearing is only ever voided, as a whole.
import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { chartWidth, codeAt } from './codes.ts';
import { controlClearingInput, type ControlClearingInput, formatDocNumber, isoDate, parseAmount, toCanonical, voidDocInput } from '../../shared/src/index.ts';

type Row = Record<string, any>;
type Issue = { path: string; message: string };
type Side = 'receivable' | 'payable';
type SysLine = { accountId: string; debit: bigint; credit: bigint; memo?: string };
type Problem = { code: string; path: string; message: string };

export type ClearingCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown, asUser?: string) => void;
  actor: () => string;
  requirePerm: (p: 'read' | 'sales.write') => void;
  now: () => string;
  today: () => string;
  getSettings: () => { amountDecimals: number; receivablesAccountId: string; payablesAccountId: string };
  createSystemEntry: (p: { date: string; memo: string; source: string; lines: SysLine[]; reversalOf?: string }) => string;
  createVoidEntry: (origEntryId: string, date: string, memo: string) => string;
  isPeriodClosed: (date: string) => boolean;
  createAccount: (i: { code: string; name: string; type: 'revenue' | 'expense' }) => { id: string };
  ops: () => {
    createInvoiceDraft: (i: unknown) => { id: string };
    postInvoice: (id: string) => { id: string; label: string; total: string };
    voidInvoice: (id: string, i: unknown) => unknown;
    createBillDraft: (i: unknown) => { id: string };
    postBill: (id: string) => { id: string; label: string; total: string };
    voidBill: (id: string, i: unknown) => unknown;
  };
};

const big = (v: unknown) => BigInt(String(v ?? 0));
const cn = (v: unknown) => toCanonical(big(v));
const refuse = (status: number, code: string, message: string, issues?: Issue[]) => new ApiError(status, code, message, issues);
const labelOf = (n: number) => formatDocNumber('CLR-', n);

const SIDE = {
  receivable: {
    clearingCode: '4990', clearingName: 'Opening balances clearing (sales)', clearingType: 'revenue' as const,
    what: 'receivables', parties: 'customers', docs: 'invoices', doc: 'invoice', party: 'customer'
  },
  payable: {
    clearingCode: '6990', clearingName: 'Opening balances clearing (costs)', clearingType: 'expense' as const,
    what: 'payables', parties: 'vendors', docs: 'bills', doc: 'bill', party: 'vendor',
  },
};

export function createControlClearing(ctx: ClearingCtx) {
  const { db, tx, validate, log, actor, requirePerm, now, today } = ctx;
  const nextNumber = () => Number((db.prepare('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM control_clearings').get() as Row).n);

  const sideOf = (raw: unknown): Side => {
    if (raw !== 'receivable' && raw !== 'payable') throw refuse(422, 'validation_failed', 'Some fields are not valid', [{ path: 'side', message: 'Choose receivables or payables' }]);
    return raw;
  };
  const controlId = (side: Side) => (side === 'receivable' ? ctx.getSettings().receivablesAccountId : ctx.getSettings().payablesAccountId);

  // ---------------------------------------------------------------- the figures (always over what is posted)
  /** What the ledger holds on the control account: receivables debit-normal, payables credit-normal. */
  function ledger(side: Side): bigint {
    const r = db.prepare("SELECT CAST(COALESCE(SUM(l.debit), 0) AS TEXT) AS d, CAST(COALESCE(SUM(l.credit), 0) AS TEXT) AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' WHERE l.account_id = ?").get(controlId(side)) as Row;
    return side === 'receivable' ? big(r.d) - big(r.c) : big(r.c) - big(r.d);
  }
  /** What customers (vendors) own by their documents, less credits not yet used: the same figure the aging report and Check my books compare to the ledger. */
  function owned(side: Side): bigint {
    const q = side === 'receivable'
      ? "SELECT CAST(COALESCE((SELECT SUM(balance) FROM invoice_balances), 0) - COALESCE((SELECT SUM(remainder) FROM credit_remainders), 0) AS TEXT) AS v"
      : "SELECT CAST(COALESCE((SELECT SUM(balance) FROM bill_balances), 0) - COALESCE((SELECT SUM(remainder) FROM vendor_credit_remainders), 0) AS TEXT) AS v";
    return big((db.prepare(q).get() as Row).v);
  }
  /** Balance of every account, posted lines only (debit minus credit). */
  function allBalances(): Map<string, bigint> {
    const m = new Map<string, bigint>();
    for (const r of db.prepare("SELECT l.account_id AS id, CAST(SUM(l.debit) AS TEXT) AS d, CAST(SUM(l.credit) AS TEXT) AS c FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' GROUP BY l.account_id").all() as Row[])
      m.set(r.id, big(r.d) - big(r.c));
    return m;
  }
  type Totals = { assets: bigint; liabilities: bigint; equity: bigint; income: bigint };
  /** Totals by kind of account from per-account (debit minus credit) balances. */
  function totalsOf(bal: Map<string, bigint>): Totals {
    const t: Totals = { assets: 0n, liabilities: 0n, equity: 0n, income: 0n };
    for (const a of db.prepare('SELECT id, type FROM accounts').all() as Row[]) {
      const b = bal.get(a.id) ?? 0n;
      if (a.type === 'asset') t.assets += b;
      else if (a.type === 'liability') t.liabilities -= b;
      else if (a.type === 'equity') t.equity -= b;
      else if (a.type === 'revenue') t.income -= b;
      else if (a.type === 'expense') t.income -= b;
    }
    return t;
  }
  /** The clearing account's code at the chart's width: 4990 in a 4-digit chart, 49900000 in an 8-digit one. */
  const clearingCodeOf = (side: Side) => codeAt(Number(SIDE[side].clearingCode), chartWidth(db));
  /** By its code, or, if the person gave it another code, by its name and type. */
  const clearingAccount = (side: Side) =>
    (db.prepare('SELECT id, code, name, type, archived FROM accounts WHERE code = ?').get(clearingCodeOf(side))
      ?? db.prepare('SELECT id, code, name, type, archived FROM accounts WHERE name = ? AND type = ? AND archived = 0').get(SIDE[side].clearingName, SIDE[side].clearingType)) as Row | undefined;
  /** Why the clearing account cannot be used, or null: the code belongs to something else. */
  function clearingConflict(side: Side): string | null {
    const s = SIDE[side];
    const a = clearingAccount(side);
    if (a && (a.type !== s.clearingType || a.archived === 1))
      return `Account code ${a.code} is already used for "${a.name}" (${a.archived === 1 ? 'archived' : a.type}). Moving a hand-posted balance needs ${clearingCodeOf(side)} for "${s.clearingName}", so rename or renumber that account first.`;
    return null;
  }

  // ---------------------------------------------------------------- what the person sees first
  function handLines(side: Side) {
    const rows = db.prepare(
      `SELECT l.id, l.entry_id, e.number, e.date, e.memo, CAST(l.debit AS TEXT) AS debit, CAST(l.credit AS TEXT) AS credit,
         (SELECT group_concat(a.code || ' ' || a.name, ', ') FROM journal_lines o JOIN accounts a ON a.id = o.account_id WHERE o.entry_id = l.entry_id AND o.account_id <> l.account_id) AS others,
         COALESCE((SELECT c.number FROM control_clearing_lines x JOIN control_clearings c ON c.id = x.clearing_id WHERE x.line_id = l.id AND c.status = 'posted'),
                  (SELECT MIN(c.number) FROM control_clearings c WHERE c.status = 'posted' AND c.mode = 'residual' AND c.side = ? AND c.date >= e.date)) AS cleared_by
       FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
       WHERE e.status = 'posted' AND e.source IN ('manual', 'reversal') AND l.account_id = ? ORDER BY e.date, e.number, l.line_no`).all(side, controlId(side)) as Row[];
    return rows.map((r) => ({
      lineId: r.id as string, entryId: r.entry_id as string, entryNumber: r.number === null ? null : Number(r.number), date: r.date as string, memo: r.memo as string,
      otherAccounts: (r.others ?? '') as string,
      amount: toCanonical(side === 'receivable' ? big(r.debit) - big(r.credit) : big(r.credit) - big(r.debit)),
      clearedBy: r.cleared_by === null ? null : labelOf(Number(r.cleared_by)),
    }));
  }
  const lastHandDate = (side: Side) => (db.prepare("SELECT MAX(e.date) AS d FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id WHERE e.status = 'posted' AND e.source IN ('manual', 'reversal') AND l.account_id = ?").get(controlId(side)) as Row).d as string | null;

  function options(rawSide: unknown) {
    requirePerm('read');
    const side = sideOf(rawSide);
    const s = SIDE[side];
    const ca = db.prepare('SELECT id, code, name FROM accounts WHERE id = ?').get(controlId(side)) as Row;
    const lg = ledger(side); const ow = owned(side);
    const acc = clearingAccount(side);
    const lines = handLines(side);
    return {
      side, controlAccount: { id: ca.id as string, code: ca.code as string, name: ca.name as string },
      ledger: toCanonical(lg), subledger: toCanonical(ow), unassigned: toCanonical(lg - ow),
      handLines: lines, lastHandDate: lastHandDate(side),
      clearingAccount: { code: acc?.code ?? clearingCodeOf(side), name: s.clearingName, exists: !!acc, problem: clearingConflict(side) },
      today: today(),
    };
  }

  // ---------------------------------------------------------------- the plan: everything checked, nothing written
  type Plan = {
    side: Side; date: string; mode: 'lines' | 'residual'; amount: bigint | null; problems: Problem[]; lineIds: string[]; docTotal: bigint;
    proof: ReturnType<typeof buildProof> | null;
  };
  function plan(v: ControlClearingInput): Plan {
    const side = v.side as Side;
    const s = SIDE[side];
    const problems: Problem[] = [];
    const bad = (code: string, path: string, message: string) => problems.push({ code, path, message });
    const lines = handLines(side);
    const lg = ledger(side); const ow = owned(side); const unowned = lg - ow;

    if (ctx.isPeriodClosed(v.date)) bad('period_closed', 'date', `Period ${v.date.slice(0, 7)} is closed. Choose a date in an open period, or reopen that period.`);
    if (v.date > today()) bad('clearing_date_future', 'date', `The date cannot be after today (${today()}).`);
    const conflict = clearingConflict(side);
    if (conflict) bad('clearing_account_conflict', 'date', conflict);
    const last = lastHandDate(side);
    if (last && v.date < last) bad('clearing_before_hand_entry', 'date', `A hand-posted entry on ${s.what} is dated ${last}, after ${v.date}. Choose ${last} or a later date, so the balance is never taken out before it was put in.`);

    let amount: bigint | null = null;
    const lineIds: string[] = [];
    if (v.mode === 'lines') {
      let sum = 0n;
      for (const id of v.lineIds ?? []) {
        const l = lines.find((x) => x.lineId === id);
        if (!l) { bad('clearing_line_invalid', 'lineIds', `A chosen line is not a hand-posted line of the ${s.what} account (it may belong to a document, or be on another account).`); continue; }
        if (l.clearedBy) { bad('clearing_line_taken', 'lineIds', `The line of entry ${l.entryNumber} (${l.date}) was already cleared by ${l.clearedBy}. Void that clearing first to clear it again.`); continue; }
        lineIds.push(id); sum += parseAmount(l.amount);
      }
      if (problems.every((p) => p.path !== 'lineIds')) {
        if (sum <= 0n) bad(side === 'receivable' ? 'clearing_not_a_debit_balance' : 'clearing_not_a_credit_balance', 'lineIds',
          `The chosen lines add up to ${toCanonical(sum)}. Only an amount that customers or vendors owe can be moved onto them; a ${side === 'receivable' ? 'credit' : 'debit'} balance is handled with ${side === 'receivable' ? 'a credit memo' : 'a vendor credit'}.`);
        else if (sum > unowned) bad('clearing_exceeds_unowned', 'lineIds', `Only ${toCanonical(unowned > 0n ? unowned : 0n)} of ${s.what} is not owned by ${s.parties} yet; the chosen lines come to ${toCanonical(sum)}. The rest is already explained by ${s.docs}.`);
        else amount = sum;
      }
    } else {
      if (unowned <= 0n) bad('clearing_nothing_to_clear', 'mode', `Every amount on ${s.what} is already owned by a ${s.party}: nothing is left to move.`);
      else if (v.expectedAmount === undefined || v.expectedAmount.trim() === '' || ((): boolean => { try { return parseAmount(v.expectedAmount) !== unowned; } catch { return true; } })())
        bad('clearing_expected_changed', 'expectedAmount', `The balance not owned by ${s.parties} is ${toCanonical(unowned)}, not ${v.expectedAmount?.trim() || 'the figure that was confirmed'}. Look at it again before clearing.`);
      else amount = unowned;
    }

    // the people and the documents
    let docTotal = 0n;
    v.documents.forEach((d, i) => {
      docTotal += parseAmount(d.amount);
      const p = (side === 'receivable' ? db.prepare('SELECT id, name, archived FROM customers WHERE id = ?') : db.prepare('SELECT id, name, archived FROM vendors WHERE id = ?')).get(d.partyId) as Row | undefined;
      if (!p) bad('clearing_party_invalid', `documents.${i}.partyId`, `Choose a ${s.party} for each ${s.doc}.`);
      else if (p.archived === 1) bad('clearing_party_invalid', `documents.${i}.partyId`, `${p.name} is archived. Restore the ${s.party} first.`);
      if (d.dueDate && d.dueDate < v.date) bad('clearing_due_before_date', `documents.${i}.dueDate`, `A due date cannot be before the day of the clearing (${v.date}).`);
    });
    if (amount !== null && docTotal !== amount)
      bad('clearing_documents_mismatch', 'documents', `The ${s.docs} add up to ${toCanonical(docTotal)} but the balance being moved is ${toCanonical(amount)}. They must be exactly the same.`);

    const proof = amount !== null ? buildProof(side, amount, lg, ow, v.date) : null;
    if (proof && !proof.ties) bad('clearing_proof_failed', 'documents', 'The before and after figures do not tie, so nothing is made.');
    return { side, date: v.date, mode: v.mode, amount, problems, lineIds, docTotal, proof };
  }

  /** The before/after table: the control account, the customers' (vendors') side, what is unowned, the clearing account, and the balance sheet and income totals.
   *  "After" is worked out from the entries the action would make (not assumed), so a table that ties proves the plan. */
  function buildProof(side: Side, amount: bigint, lg: bigint, ow: bigint, _date: string) {
    const s = SIDE[side];
    const before = allBalances();
    const control = controlId(side);
    const acc = clearingAccount(side);
    const clearingId = acc?.id ?? '__clearing__';
    // debit minus credit, per account: the opening documents put the amount on the control account (receivables debit, payables credit) against the clearing account,
    // and the correcting entry takes the same amount back out
    const delta = new Map<string, bigint>();
    const put = (id: string, d: bigint) => delta.set(id, (delta.get(id) ?? 0n) + d);
    const sign = side === 'receivable' ? 1n : -1n;
    put(control, sign * amount); put(clearingId, -sign * amount); // the opening documents
    put(control, -sign * amount); put(clearingId, sign * amount); // the correcting entry
    const after = new Map(before);
    for (const [id, d] of delta) after.set(id, (after.get(id) ?? 0n) + d);
    const typeOf = (id: string) => (id === '__clearing__' ? s.clearingType : (db.prepare('SELECT type FROM accounts WHERE id = ?').get(id) as Row | undefined)?.type);
    // totals: the not-yet-existing clearing account is counted by its type
    const tot = (m: Map<string, bigint>): Totals => {
      const t = totalsOf(new Map([...m].filter(([k]) => k !== '__clearing__')));
      const c = m.get('__clearing__') ?? 0n;
      if (c !== 0n && typeOf('__clearing__') !== undefined) t.income -= c;
      return t;
    };
    const tb = tot(before); const ta = tot(after);
    const clearingBefore = acc ? before.get(acc.id) ?? 0n : 0n;
    const clearingAfter = clearingBefore + (delta.get(clearingId) ?? 0n);
    const ledgerAfter = lg + sign * (delta.get(control) ?? 0n);
    const ownedAfter = ow + amount; // the new documents
    const norm = (v: bigint) => (side === 'receivable' ? v : -v); // the clearing account shown on its own normal side
    const row = (key: string, label: string, b: bigint, a: bigint) => ({ key, label, before: toCanonical(b), after: toCanonical(a), same: a === b });
    const rows = [
      row('control', `${s.what[0].toUpperCase()}${s.what.slice(1)} in the ledger`, lg, ledgerAfter),
      { ...row('subledger', side === 'receivable' ? 'Owed by customers (invoices less unused credits)' : 'Owed to vendors (bills less unused credits)', ow, ownedAfter), same: ownedAfter - ow === amount },
      { ...row('unassigned', side === 'receivable' ? 'On receivables but owned by no customer' : 'On payables but owed to no vendor', lg - ow, ledgerAfter - ownedAfter), same: ledgerAfter - ownedAfter === lg - ow - amount },
      row('clearing', `Clearing account ${acc?.code ?? clearingCodeOf(side)} (nets to nothing)`, norm(-clearingBefore), norm(-clearingAfter)),
      row('assets', 'Total assets', tb.assets, ta.assets),
      row('liabilities', 'Total liabilities', tb.liabilities, ta.liabilities),
      row('equity', 'Total equity', tb.equity, ta.equity),
      row('income', 'Net income, all dates', tb.income, ta.income),
    ];
    // "same" for the three figures that are supposed to move is their own rule above; everything else must be unchanged
    const ties = rows.every((r) => r.same) && ledgerAfter - ownedAfter >= 0n;
    return { rows, ties };
  }

  /** The amount a choice of lines (or of the whole unowned balance) comes to, so a screen can show it before the documents are filled in. Null when the choice is not valid yet. */
  function selectionAmount(input: unknown): string | null {
    const i = (input ?? {}) as Record<string, unknown>;
    if (i.side !== 'receivable' && i.side !== 'payable') return null;
    const side = i.side as Side;
    const unowned = ledger(side) - owned(side);
    if (i.mode === 'residual') return unowned > 0n ? toCanonical(unowned) : null;
    if (i.mode !== 'lines' || !Array.isArray(i.lineIds)) return null;
    const lines = handLines(side);
    let sum = 0n;
    for (const id of new Set(i.lineIds.map(String))) {
      const l = lines.find((x) => x.lineId === id);
      if (!l || l.clearedBy) return null;
      sum += parseAmount(l.amount);
    }
    return sum > 0n && sum <= unowned ? toCanonical(sum) : null;
  }

  function preview(input: unknown) {
    requirePerm('read');
    const parsed = controlClearingInput(ctx.getSettings().amountDecimals).safeParse(input);
    if (!parsed.success) {
      const problems = parsed.error.issues.map((i) => ({ code: 'validation_failed', path: i.path.join('.'), message: i.message }));
      return { valid: false, ties: false, amount: selectionAmount(input), problems, proof: null };
    }
    const p = plan(parsed.data);
    return { valid: p.problems.length === 0, ties: p.problems.length === 0 && !!p.proof?.ties, amount: p.amount === null ? null : toCanonical(p.amount), problems: p.problems, proof: p.proof };
  }

  // ---------------------------------------------------------------- reading
  const docRows = (id: string, side: Side) => {
    const inv = side === 'receivable';
    const rows = db.prepare(
      inv ? `SELECT d.doc_id AS id, i.number, i.status, i.customer_id AS party_id, c.name AS party_name, CAST(i.total AS TEXT) AS total, CAST(COALESCE(b.balance, 0) AS TEXT) AS balance, i.reference AS ref
             FROM control_clearing_documents d JOIN invoices i ON i.id = d.doc_id JOIN customers c ON c.id = i.customer_id LEFT JOIN invoice_balances b ON b.invoice_id = i.id WHERE d.clearing_id = ? ORDER BY i.number`
          : `SELECT d.doc_id AS id, i.number, i.status, i.vendor_id AS party_id, c.name AS party_name, CAST(i.total AS TEXT) AS total, CAST(COALESCE(b.balance, 0) AS TEXT) AS balance, i.vendor_ref AS ref
             FROM control_clearing_documents d JOIN bills i ON i.id = d.doc_id JOIN vendors c ON c.id = i.vendor_id LEFT JOIN bill_balances b ON b.bill_id = i.id WHERE d.clearing_id = ? ORDER BY i.number`).all(id) as Row[];
    const prefix = (inv ? db.prepare('SELECT invoice_prefix AS p FROM company_settings WHERE id = 1') : db.prepare('SELECT bill_prefix AS p FROM company_settings WHERE id = 1')).get() as Row;
    return rows.map((r) => ({
      kind: inv ? 'invoice' : 'bill', id: r.id as string, label: formatDocNumber(String(prefix.p), Number(r.number)), status: r.status as string, partyId: r.party_id as string, partyName: r.party_name as string,
      amount: cn(r.total), balance: cn(r.balance), reference: (r.ref ?? '') as string,
    }));
  }
  const dto = (r: Row) => ({
    id: r.id as string, number: Number(r.number), label: labelOf(Number(r.number)), side: r.side as Side, mode: r.mode as 'lines' | 'residual', date: r.date as string, amount: cn(r.amount),
    reason: r.reason as string, status: r.status as 'posted' | 'voided', entryId: r.entry_id as string, entryNumber: r.entry_number === null ? null : Number(r.entry_number),
    voidEntryId: (r.void_entry_id ?? null) as string | null, createdBy: r.created_by as string, createdAt: r.created_at as string,
    voidedAt: (r.voided_at ?? null) as string | null, voidReason: (r.void_reason ?? null) as string | null,
  });
  // a constant, joined to constant tails below (never a value)
  const SELECT = 'SELECT c.*, e.number AS entry_number FROM control_clearings c JOIN journal_entries e ON e.id = c.entry_id';
  function get(id: string) {
    requirePerm('read');
    const r = db.prepare(SELECT + ' WHERE c.id = ?').get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'Clearing not found');
    const lines = db.prepare(
      `SELECT l.id, e.number, e.date, e.memo, CAST(l.debit AS TEXT) AS debit, CAST(l.credit AS TEXT) AS credit FROM control_clearing_lines x JOIN journal_lines l ON l.id = x.line_id JOIN journal_entries e ON e.id = l.entry_id
       WHERE x.clearing_id = ? ORDER BY e.date, e.number`).all(id) as Row[];
    const side = r.side as Side;
    return {
      ...dto(r), documents: docRows(id, side),
      lines: lines.map((l) => ({ lineId: l.id as string, entryNumber: l.number === null ? null : Number(l.number), date: l.date as string, memo: l.memo as string, amount: toCanonical(side === 'receivable' ? big(l.debit) - big(l.credit) : big(l.credit) - big(l.debit)) })),
    };
  }
  function list(q: { side?: string } = {}) {
    requirePerm('read');
    const rows = (q.side ? db.prepare(SELECT + ' WHERE c.side = ? ORDER BY c.number DESC').all(q.side) : db.prepare(SELECT + ' ORDER BY c.number DESC').all()) as Row[];
    return rows.map((r) => ({ ...dto(r), documentCount: Number((db.prepare('SELECT COUNT(*) AS n FROM control_clearing_documents WHERE clearing_id = ?').get(r.id) as Row).n) }));
  }

  // ---------------------------------------------------------------- doing it
  function create(input: unknown) {
    requirePerm('sales.write');
    const v = validate(controlClearingInput(ctx.getSettings().amountDecimals), input);
    const p = plan(v);
    if (p.problems.length || p.amount === null) {
      const first = p.problems[0] ?? { code: 'clearing_nothing_to_clear', path: 'mode', message: 'There is nothing to clear.' };
      throw refuse(422, first.code, first.message, p.problems.map((x) => ({ path: x.path, message: x.message })));
    }
    const side = p.side; const s = SIDE[side]; const amount = p.amount; const date = p.date;
    return tx(() => {
      const before = allBalances();
      const unownedBefore = ledger(side) - owned(side);
      const number = nextNumber(); const text = labelOf(number); const id = randomUUID();
      let acc = clearingAccount(side);
      if (!acc) { ctx.createAccount({ code: clearingCodeOf(side), name: s.clearingName, type: s.clearingType }); acc = clearingAccount(side)!; }
      const clearingId = acc.id as string;
      const o = ctx.ops();
      const memo = `Balance brought forward from hand-posted entries (${text})`;
      const made = v.documents.map((d) => {
        const lineFor = { description: d.description?.trim() || 'Balance brought forward', quantity: '1', unitPrice: d.amount };
        if (side === 'receivable') {
          const dr = o.createInvoiceDraft({ customerId: d.partyId, issueDate: date, dueDate: d.dueDate ?? date, reference: d.reference ?? '', memo, lines: [{ ...lineFor, revenueAccountId: clearingId, taxRateId: null }] });
          return { kind: 'invoice' as const, id: o.postInvoice(dr.id).id };
        }
        const dr = o.createBillDraft({ vendorId: d.partyId, billDate: date, dueDate: d.dueDate ?? date, vendorRef: d.reference ?? '', memo, lines: [{ ...lineFor, accountId: clearingId }] });
        return { kind: 'bill' as const, id: o.postBill(dr.id).id };
      });
      const insDoc = db.prepare('INSERT INTO control_clearing_documents(clearing_id, doc_kind, doc_id) VALUES (?,?,?)');
      for (const d of made) insDoc.run(id, d.kind, d.id);
      const insLine = db.prepare('INSERT INTO control_clearing_lines(clearing_id, line_id) VALUES (?,?)');
      for (const l of p.lineIds) insLine.run(id, l);
      const entryText = `${text} · ${s.what} moved onto ${s.parties}`;
      const control = controlId(side);
      const entryId = ctx.createSystemEntry({ date, memo: entryText, source: 'control_clearing', lines: side === 'receivable'
        ? [{ accountId: control, debit: 0n, credit: amount, memo: entryText }, { accountId: clearingId, debit: amount, credit: 0n, memo: entryText }]
        : [{ accountId: control, debit: amount, credit: 0n, memo: entryText }, { accountId: clearingId, debit: 0n, credit: amount, memo: entryText }] });
      db.prepare(`INSERT INTO control_clearings(id, number, side, mode, date, amount, reason, status, entry_id, created_by, created_at) VALUES (?,?,?,?,?,?,?, 'posted', ?, ?, ?)`)
        .run(id, number, side, p.mode, date, amount, v.reason, entryId, actor(), now());
      // the proof on the real ledger: every account is exactly where it was, and what is unowned fell by the amount
      const after = allBalances();
      const moved = [...new Set([...before.keys(), ...after.keys()])].filter((k) => (before.get(k) ?? 0n) !== (after.get(k) ?? 0n));
      const unownedAfter = ledger(side) - owned(side);
      if (moved.length > 0 || unownedAfter !== unownedBefore - amount)
        throw refuse(500, 'clearing_proof_failed', 'The books did not tie after the clearing, so nothing was made. Nothing was changed.');
      log('control_clearings', id, 'create', { number, side, mode: p.mode, date, amount: toCanonical(amount), reason: v.reason, entryId, lines: p.lineIds.length, documents: made.map((m) => m.id) });
      return get(id);
    });
  }

  // ---------------------------------------------------------------- voiding
  function voidProblem(id: string, date: string): ApiError | null {
    const r = db.prepare('SELECT * FROM control_clearings WHERE id = ?').get(id) as Row | undefined;
    if (!r) return refuse(404, 'not_found', 'Clearing not found');
    if (r.status === 'voided') return refuse(409, 'already_voided', 'This clearing is already voided.');
    if (!isoDate.safeParse(date).success) return refuse(422, 'validation_failed', 'Invalid date', [{ path: 'date', message: 'Use a real date written YYYY-MM-DD' }]);
    if (date < r.date) return refuse(422, 'date_before_document', `A void cannot be dated before the clearing (${r.date}).`);
    if (ctx.isPeriodClosed(date)) return refuse(422, 'period_closed', `Period ${date.slice(0, 7)} is closed. Void it on a date in an open period, or reopen that period.`);
    const used = db.prepare(
      `SELECT COUNT(*) AS n FROM control_clearing_documents d
       WHERE d.clearing_id = ? AND (EXISTS (SELECT 1 FROM invoice_balances b WHERE b.invoice_id = d.doc_id AND b.balance <> b.total)
                                 OR EXISTS (SELECT 1 FROM bill_balances b WHERE b.bill_id = d.doc_id AND b.balance <> b.total))`).get(id) as Row;
    if (Number(used.n) > 0) return refuse(409, 'clearing_documents_in_use', `A payment, credit or write-off has been applied to ${Number(used.n) === 1 ? 'a document' : 'documents'} of this clearing. Void or unapply those first.`);
    return null;
  }
  function checkVoid(id: string, input: { date?: string } = {}) {
    requirePerm('read');
    const p = voidProblem(id, input?.date ?? today());
    return p ? { ok: false as const, code: p.code, message: p.message } : { ok: true as const };
  }
  function voidClearing(id: string, input: unknown) {
    requirePerm('sales.write');
    const d = validate(voidDocInput, input);
    const date = d.date ?? today();
    const problem = voidProblem(id, date);
    if (problem) throw problem;
    const r = db.prepare('SELECT * FROM control_clearings WHERE id = ?').get(id) as Row;
    const text = labelOf(Number(r.number));
    return tx(() => {
      const voidEntry = ctx.createVoidEntry(r.entry_id, date, `Void of clearing ${text}`);
      db.prepare("UPDATE control_clearings SET status = 'voided', void_entry_id = ?, voided_at = ?, voided_by = ?, void_reason = ? WHERE id = ?").run(voidEntry, now(), actor(), d.reason, id);
      const o = ctx.ops();
      for (const doc of db.prepare('SELECT doc_kind, doc_id FROM control_clearing_documents WHERE clearing_id = ? ORDER BY rowid').all(id) as Row[])
        (doc.doc_kind === 'invoice' ? o.voidInvoice : o.voidBill)(doc.doc_id, { reason: `Clearing ${text} was voided`, date });
      log('control_clearings', id, 'void', { reason: d.reason, date });
      return get(id);
    });
  }

  // ---------------------------------------------------------------- Check my books
  function addChecks(add: (id: string, name: string, ok: boolean, detail: string) => void) {
    const problems: string[] = [];
    for (const c of db.prepare('SELECT * FROM control_clearings ORDER BY number').all() as Row[]) {
      const text = labelOf(Number(c.number));
      const docs = docRows(c.id, c.side as Side);
      if (docs.length === 0) { problems.push(`${text}: has no documents`); continue; }
      if (c.status === 'posted') {
        const live = docs.filter((d) => d.status === 'posted');
        const total = live.reduce((a, d) => a + parseAmount(d.amount), 0n);
        if (live.length !== docs.length) problems.push(`${text}: a document was voided on its own`);
        else if (total !== big(c.amount)) problems.push(`${text}: its documents add up to ${toCanonical(total)}, not ${cn(c.amount)}`);
        const lines = db.prepare(`SELECT COUNT(*) AS n FROM control_clearing_lines x JOIN journal_lines l ON l.id = x.line_id JOIN journal_entries e ON e.id = l.entry_id WHERE x.clearing_id = ? AND (e.status <> 'posted' OR l.account_id <> ?)`)
          .get(c.id, c.side === 'receivable' ? ctx.getSettings().receivablesAccountId : ctx.getSettings().payablesAccountId) as Row;
        if (Number(lines.n) > 0) problems.push(`${text}: a line it took is no longer on the control account`);
        const e = db.prepare("SELECT COUNT(*) AS n FROM journal_lines WHERE entry_id = ?").get(c.entry_id) as Row;
        if (Number(e.n) !== 2) problems.push(`${text}: its correcting entry changed`);
      } else if (docs.some((d) => d.status !== 'voided')) problems.push(`${text}: it was voided but a document of it is still live`);
    }
    add('control_clearings', 'Every cleared hand-posted balance still has its documents, and they add up to it', problems.length === 0,
      problems.length ? problems.slice(0, 5).join('; ') : 'All clearings tie to their documents');
  }

  return {
    api: {
      controlClearingOptions: options, previewControlClearing: preview, createControlClearing: create,
      getControlClearing: get, listControlClearings: list, checkVoidControlClearing: checkVoid, voidControlClearing: voidClearing,
    },
    addChecks,
  };
}
