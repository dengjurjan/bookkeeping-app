// Bank reconciliation (KP-12 part B).
//
// The person picks a bank or cash account, the statement's ending date and the ending balance it states (by default the closing balance of an imported
// statement), and ticks off the ledger lines that have cleared the bank. The screen shows
//     difference = statement ending balance - (opening balance + the lines cleared)
// and the reconciliation can be finished only when the difference is exactly zero. A finished reconciliation is frozen; only the latest one of an
// account can be undone, with a reason, and that releases its lines. Nothing here ever changes the ledger.
//
// Rules, each also held by the database (reconcile-schema.ts): see the header of that file. The two decisions made here:
//  - Opening balance. The FIRST reconciliation of an account starts from a balance the person states once (zero when left out): the balance already
//    agreed with the bank before this program kept the books. Every later one starts from the previous finished ending balance and nothing else, so the
//    cleared lines add up from one reconciliation to the next with no gap. The stated first figure is shown as "entered, not proven" on the report and in
//    the change log; undoing the first reconciliation lets the person state it again.
//  - A posted entry with a cleared line cannot be reversed or voided (a reversal would put a second, uncleared line in the books that the bank never
//    saw). The refusal says which reconciliation to undo first; undoing goes newest first, so any can be reached.
// Bank-statement lines (imported) are used only as an aid: a ledger line that has a statement line of exactly the same amount within 30 days is shown
// with that suggestion, and a button ticks the suggested ones when the person presses it. Nothing is ever cleared by itself.
import { randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import { toCsv } from './dataio.ts';
import { reconcileStartInput, reconcileUpdateInput, reconcileClearInput, reconcileUndoInput, parseAmount, isWithinPlaces, toCanonical, formatAmount } from '../../shared/src/index.ts';

type Row = Record<string, any>;
type Perm = 'read' | 'bank.write' | 'data.export';

export type ReconcileCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown) => void;
  actor: () => string;
  requirePerm: (p: Perm) => void;
  now: () => string;
  today: () => string;
  getSettings: () => any;
};

const refuse = (status: number, code: string, message: string, issues: { path: string; message: string }[] = []) => new ApiError(status, code, message, issues);
const bad = (path: string, message: string) => refuse(422, 'validation_failed', 'Some fields are not valid', [{ path, message }]);
/** Statement balances beyond this are refused: far past any real account, and well inside what the database holds. */
const MAX_BALANCE = 10n ** 12n * 10n ** 6n;
/** How far apart (days) a ledger line and a statement line of the same amount may be and still be suggested as a pair. */
export const SUGGEST_WINDOW_DAYS = 30;
const days = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

export function createReconcile(ctx: ReconcileCtx) {
  const { db, tx, validate, log, actor, requirePerm, now } = ctx;
  const places = () => Number(ctx.getSettings().amountDecimals);
  const big = (v: unknown) => BigInt(String(v));
  const show = (v: bigint) => formatAmount(v, places(), 'plain');

  // ================================================================= small reads
  function accountOf(id: string) {
    return db.prepare('SELECT id, code, name, type, cash_flow, archived FROM accounts WHERE id = ?').get(id) as Row | undefined;
  }
  const label = (a: Row) => `${a.code} ${a.name}`;
  const latestFinished = (accountId: string) =>
    db.prepare("SELECT id, statement_date, CAST(ending_balance AS TEXT) AS ending FROM reconciliations WHERE account_id = ? AND status = 'finished' ORDER BY statement_date DESC LIMIT 1").get(accountId) as Row | undefined;
  const inProgressOf = (accountId: string) =>
    db.prepare("SELECT id, statement_date FROM reconciliations WHERE account_id = ? AND status = 'in_progress'").get(accountId) as Row | undefined;
  function rowOf(id: string): Row {
    const r = db.prepare(
      `SELECT r.id, r.account_id, r.statement_date, CAST(r.opening_balance AS TEXT) AS opening, CAST(r.ending_balance AS TEXT) AS ending, r.status, r.statement_id,
              r.started_at, r.finished_at, r.undone_at, r.undo_reason, su.name AS started_by, fu.name AS finished_by, uu.name AS undone_by
       FROM reconciliations r JOIN users su ON su.id = r.started_by LEFT JOIN users fu ON fu.id = r.finished_by LEFT JOIN users uu ON uu.id = r.undone_by WHERE r.id = ?`).get(id) as Row | undefined;
    if (!r) throw refuse(404, 'not_found', 'That reconciliation does not exist');
    return r;
  }
  const marked = (id: string) => db.prepare('SELECT CAST(COALESCE(SUM(amount), 0) AS TEXT) AS total, COUNT(*) AS n FROM reconciliation_lines WHERE reconciliation_id = ?').get(id) as Row;

  /** A statement figure typed by the person, in internal units: within the company's decimals and a believable size. */
  function money(path: string, text: string): bigint {
    let v: bigint;
    try { v = parseAmount(text.trim()); } catch (e) { throw bad(path, (e as Error).message); }
    if (!isWithinPlaces(v < 0n ? -v : v, places())) throw bad(path, `Use at most ${places()} decimal place${places() === 1 ? '' : 's'}`);
    if (v > MAX_BALANCE || v < -MAX_BALANCE) throw bad(path, 'That amount is too large');
    return v;
  }

  // ================================================================= what the screen starts from
  /** The next reconciliation of an account: where it starts from, what is in progress, and the imported statements that could be used. */
  function defaults(accountId: string) {
    requirePerm('read');
    const a = accountOf(String(accountId));
    if (!a) throw refuse(404, 'not_found', 'That account does not exist');
    const prev = latestFinished(a.id);
    const progress = inProgressOf(a.id);
    const statements = (db.prepare(
      `SELECT id, filename, period_from, period_to, CAST(opening_balance AS TEXT) AS opening, CAST(closing_balance AS TEXT) AS closing FROM bank_statements
       WHERE account_id = ? AND period_to > ? ORDER BY period_to`).all(a.id, prev?.statement_date ?? '') as Row[])
      .map((s) => ({ id: s.id as string, filename: s.filename as string, periodFrom: s.period_from as string, periodTo: s.period_to as string, opening: toCanonical(big(s.opening)), closing: toCanonical(big(s.closing)) }));
    return {
      accountId: a.id as string, account: label(a), canReconcile: a.type === 'asset' && a.cash_flow === 'cash' && a.archived === 0,
      previous: prev ? { id: prev.id as string, statementDate: prev.statement_date as string, endingBalance: toCanonical(big(prev.ending)) } : null,
      /** the opening balance the next reconciliation will have: fixed by the last finished one, or the person's own figure when there is none */
      openingBalance: prev ? toCanonical(big(prev.ending)) : null,
      openingIsEntered: !prev,
      inProgressId: (progress?.id ?? null) as string | null,
      statements,
      /** the first statement after the last reconciliation: what the screen puts in the boxes (the person may change it) */
      suggested: statements[0] ? { statementId: statements[0].id, statementDate: statements[0].periodTo, endingBalance: statements[0].closing } : null,
    };
  }

  // ================================================================= starting, changing, leaving
  function start(input: unknown) {
    requirePerm('bank.write');
    const v = validate(reconcileStartInput, input);
    const a = accountOf(v.accountId);
    if (!a) throw bad('accountId', 'That account does not exist');
    if (a.type !== 'asset' || a.cash_flow !== 'cash') throw bad('accountId', `${label(a)} is not a bank or cash account. Only an asset account whose cash flow is cash can be reconciled; Accounts is where its cash flow is set.`);
    if (a.archived === 1) throw bad('accountId', `${label(a)} is archived`);
    let st: Row | undefined;
    if (v.statementId) {
      st = db.prepare('SELECT id, account_id, period_to, CAST(closing_balance AS TEXT) AS closing FROM bank_statements WHERE id = ?').get(v.statementId) as Row | undefined;
      if (!st) throw bad('statementId', 'That statement does not exist');
      if (st.account_id !== a.id) throw bad('statementId', 'That statement belongs to another account');
    }
    const date = v.statementDate ?? (st?.period_to as string | undefined);
    if (!date) throw bad('statementDate', "Enter the statement's ending date");
    if (date > ctx.today()) throw bad('statementDate', 'The statement date is in the future. Reconcile once the statement is dated.');
    const ending = v.endingBalance !== undefined && v.endingBalance.trim() !== '' ? money('endingBalance', v.endingBalance) : st ? big(st.closing) : null;
    if (ending === null) throw bad('endingBalance', "Enter the ending balance the statement states");
    return tx(() => {
      const open = inProgressOf(a.id);
      if (open) throw refuse(409, 'reconciliation_in_progress', `A reconciliation of ${label(a)} to ${open.statement_date} is already in progress. Finish it or discard it first.`);
      const prev = latestFinished(a.id);
      if (prev && date <= prev.statement_date) throw bad('statementDate', `The last finished reconciliation of ${label(a)} is to ${prev.statement_date}. The next statement date must be later.`);
      let opening: bigint;
      if (prev) {
        opening = big(prev.ending);
        if (v.openingBalance !== undefined && v.openingBalance.trim() !== '' && money('openingBalance', v.openingBalance) !== opening)
          throw bad('openingBalance', `The opening balance is not chosen: it is the last reconciliation's ending balance, ${show(opening)}. To start from another figure, undo the earlier reconciliations.`);
      } else opening = v.openingBalance !== undefined && v.openingBalance.trim() !== '' ? money('openingBalance', v.openingBalance) : 0n;
      const id = randomUUID();
      db.prepare("INSERT INTO reconciliations(id, account_id, statement_date, opening_balance, ending_balance, status, statement_id, started_by, started_at) VALUES (?,?,?,?,?, 'in_progress', ?,?,?)")
        .run(id, a.id, date, opening, ending, st?.id ?? null, actor(), now());
      log('reconciliations', id, 'start', { accountId: a.id, account: label(a), statementDate: date, openingBalance: toCanonical(opening), endingBalance: toCanonical(ending), statementId: st?.id ?? null, openingEntered: !prev });
      return detail(id);
    });
  }

  function update(id: string, input: unknown) {
    requirePerm('bank.write');
    const v = validate(reconcileUpdateInput, input);
    const r = rowOf(id);
    if (r.status !== 'in_progress') throw refuse(409, 'not_in_progress', 'Only a reconciliation that is in progress can be changed.');
    const date = v.statementDate ?? r.statement_date;
    const ending = v.endingBalance !== undefined ? money('endingBalance', v.endingBalance) : big(r.ending);
    if (date > ctx.today()) throw bad('statementDate', 'The statement date is in the future.');
    return tx(() => {
      const prev = latestFinished(r.account_id);
      if (prev && date <= prev.statement_date) throw bad('statementDate', `The last finished reconciliation is to ${prev.statement_date}. The statement date must be later.`);
      const later = Number((db.prepare('SELECT COUNT(*) AS n FROM reconciliation_lines rl JOIN journal_lines jl ON jl.id = rl.line_id JOIN journal_entries e ON e.id = jl.entry_id WHERE rl.reconciliation_id = ? AND e.date > ?').get(id, date) as Row).n);
      if (later > 0) throw bad('statementDate', `${later} cleared line${later === 1 ? ' is' : 's are'} dated after ${date}. Untick ${later === 1 ? 'it' : 'them'} first.`);
      db.prepare('UPDATE reconciliations SET statement_date = ?, ending_balance = ? WHERE id = ?').run(date, ending, id);
      log('reconciliations', id, 'update', { statementDate: date, endingBalance: toCanonical(ending), was: { statementDate: r.statement_date, endingBalance: toCanonical(big(r.ending)) } });
      return detail(id);
    });
  }

  /** Walks away from a reconciliation that was never finished. Nothing it held was ever a record, so it is deleted (the change log keeps that it happened). */
  function discard(id: string) {
    requirePerm('bank.write');
    const r = rowOf(id);
    if (r.status !== 'in_progress') throw refuse(409, 'not_in_progress', 'Only a reconciliation that is in progress can be discarded. A finished one is undone, with a reason.');
    tx(() => {
      const m = marked(id);
      db.prepare('DELETE FROM reconciliation_lines WHERE reconciliation_id = ?').run(id);
      db.prepare('DELETE FROM reconciliations WHERE id = ?').run(id);
      log('reconciliations', id, 'discard', { accountId: r.account_id, statementDate: r.statement_date, clearedLines: Number(m.n) });
    });
    return { discarded: true };
  }

  // ================================================================= ticking lines
  function setCleared(id: string, input: unknown) {
    requirePerm('bank.write');
    const v = validate(reconcileClearInput, input);
    const r = rowOf(id);
    if (r.status !== 'in_progress') throw refuse(409, 'not_in_progress', r.status === 'finished' ? 'This reconciliation is finished and frozen. Undo it to change which lines are cleared.' : 'Only a reconciliation that is in progress can be changed.');
    const ids = [...new Set(v.lineIds)];
    return tx(() => {
      let total = 0n; let count = 0;
      for (const lineId of ids) {
        const l = db.prepare(
          `SELECT jl.id, jl.account_id, CAST(jl.debit - jl.credit AS TEXT) AS amount, e.date, e.number, e.status
           FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id WHERE jl.id = ?`).get(lineId) as Row | undefined;
        if (!l) throw bad('lineIds', 'One of the lines does not exist');
        const here = db.prepare('SELECT 1 AS x FROM reconciliation_lines WHERE reconciliation_id = ? AND line_id = ?').get(id, lineId);
        if (!v.cleared) {
          if (here) { db.prepare('DELETE FROM reconciliation_lines WHERE reconciliation_id = ? AND line_id = ?').run(id, lineId); total += big(l.amount); count++; }
          continue;
        }
        if (here) continue;
        const who = `The line of entry ${l.number ?? '(draft)'} dated ${l.date}`;
        if (l.account_id !== r.account_id) throw bad('lineIds', `${who} belongs to another account`);
        if (l.status !== 'posted') throw bad('lineIds', `${who} is not posted yet. Only posted lines can be cleared.`);
        if (l.date > r.statement_date) throw bad('lineIds', `${who} is dated after the statement date ${r.statement_date}`);
        const other = db.prepare('SELECT r.statement_date, r.status FROM reconciliation_lines rl JOIN reconciliations r ON r.id = rl.reconciliation_id WHERE rl.line_id = ?').get(lineId) as Row | undefined;
        if (other) throw refuse(409, 'already_cleared', `${who} is already cleared in the reconciliation to ${other.statement_date}. A line is cleared once.`);
        db.prepare('INSERT INTO reconciliation_lines(reconciliation_id, line_id, amount) VALUES (?,?,?)').run(id, lineId, big(l.amount));
        total += big(l.amount); count++;
      }
      if (count > 0) log('reconciliations', id, v.cleared ? 'clear' : 'unclear', { lines: count, amount: toCanonical(total), lineIds: ids.slice(0, 100) });
      return detail(id);
    });
  }

  // ================================================================= finishing and undoing
  function finish(id: string) {
    requirePerm('bank.write');
    const r = rowOf(id);
    if (r.status !== 'in_progress') throw refuse(409, 'not_in_progress', r.status === 'finished' ? 'This reconciliation is already finished.' : 'Only a reconciliation that is in progress can be finished.');
    return tx(() => {
      const m = marked(id);
      const diff = big(r.ending) - (big(r.opening) + big(m.total));
      if (diff !== 0n) throw refuse(422, 'difference_not_zero', `The difference is ${show(diff)}. A reconciliation can be finished only when the statement's ending balance (${show(big(r.ending))}) equals the opening balance (${show(big(r.opening))}) plus the lines cleared (${show(big(m.total))}).`);
      db.prepare("UPDATE reconciliations SET status = 'finished', finished_by = ?, finished_at = ? WHERE id = ?").run(actor(), now(), id);
      log('reconciliations', id, 'finish', { accountId: r.account_id, statementDate: r.statement_date, openingBalance: toCanonical(big(r.opening)), endingBalance: toCanonical(big(r.ending)), clearedLines: Number(m.n), cleared: toCanonical(big(m.total)) });
      return detail(id);
    });
  }

  function undo(id: string, input: unknown) {
    requirePerm('bank.write');
    const v = validate(reconcileUndoInput, input);
    const r = rowOf(id);
    if (r.status !== 'finished') throw refuse(409, 'not_finished', r.status === 'in_progress' ? 'This reconciliation is not finished. Discard it instead.' : 'This reconciliation was already undone.');
    return tx(() => {
      const later = db.prepare("SELECT statement_date FROM reconciliations WHERE account_id = ? AND status = 'finished' AND statement_date > ? ORDER BY statement_date DESC LIMIT 1").get(r.account_id, r.statement_date) as Row | undefined;
      if (later) throw refuse(409, 'not_latest', `Only the latest finished reconciliation can be undone. Undo the one to ${later.statement_date} first (newest first).`);
      const open = inProgressOf(r.account_id);
      if (open) throw refuse(409, 'reconciliation_in_progress', `A reconciliation to ${open.statement_date} is in progress on this account. Finish or discard it before undoing a finished one.`);
      const lineIds = (db.prepare('SELECT line_id FROM reconciliation_lines WHERE reconciliation_id = ?').all(id) as Row[]).map((x) => x.line_id as string);
      const m = marked(id);
      db.prepare("UPDATE reconciliations SET status = 'undone', undone_by = ?, undone_at = ?, undo_reason = ? WHERE id = ?").run(actor(), now(), v.reason, id);
      log('reconciliations', id, 'undo', { reason: v.reason, accountId: r.account_id, statementDate: r.statement_date, endingBalance: toCanonical(big(r.ending)), releasedLines: lineIds.length, released: toCanonical(big(m.total)), lineIds });
      return detail(id);
    });
  }

  // ================================================================= reading
  function summaryOf(r: Row, a: Row) {
    const m = r.status === 'undone' ? null : marked(r.id);
    const cleared = m ? big(m.total) : null;
    return {
      id: r.id as string, accountId: r.account_id as string, account: label(a), statementDate: r.statement_date as string, status: r.status as 'in_progress' | 'finished' | 'undone',
      openingBalance: toCanonical(big(r.opening)), endingBalance: toCanonical(big(r.ending)), statementId: (r.statement_id ?? null) as string | null,
      clearedCount: m ? Number(m.n) : null, cleared: cleared === null ? null : toCanonical(cleared),
      difference: cleared === null ? null : toCanonical(big(r.ending) - (big(r.opening) + cleared)),
      startedBy: r.started_by as string, startedAt: r.started_at as string,
      finishedBy: (r.finished_by ?? null) as string | null, finishedAt: (r.finished_at ?? null) as string | null,
      undoneBy: (r.undone_by ?? null) as string | null, undoneAt: (r.undone_at ?? null) as string | null, undoReason: (r.undo_reason ?? null) as string | null,
    };
  }

  function list(input: { accountId?: string } = {}) {
    requirePerm('read');
    const rows = (input.accountId
      ? db.prepare("SELECT id FROM reconciliations WHERE account_id = ? ORDER BY statement_date DESC, started_at DESC").all(input.accountId)
      : db.prepare("SELECT id FROM reconciliations ORDER BY statement_date DESC, started_at DESC").all()) as Row[];
    return rows.map((x) => { const r = rowOf(x.id); return summaryOf(r, accountOf(r.account_id)!); });
  }

  /** Pairs uncleared ledger lines with statement lines of exactly the same amount within the window. Only a suggestion: nothing is ticked. */
  function suggestions(r: Row, lines: Row[]) {
    const prev = latestFinished(r.account_id);
    const bank = db.prepare(
      `SELECT bl.id, bl.date, bl.description, CAST(bl.amount AS TEXT) AS amount, bl.entry_id, p.entry_id AS pay_entry, bp.entry_id AS billpay_entry
       FROM bank_lines bl LEFT JOIN payments p ON p.id = bl.payment_id LEFT JOIN bill_payments bp ON bp.id = bl.bill_payment_id
       WHERE bl.account_id = ? AND bl.state <> 'ignored' AND bl.date <= ? AND bl.date > ?`).all(r.account_id, r.statement_date, prev?.statement_date ?? '') as Row[];
    const out = new Map<string, { bankLineId: string; date: string; description: string; linked: boolean }>();
    if (bank.length === 0) return out;
    const byAmount = new Map<string, Row[]>();
    for (const b of bank) { const k = String(big(b.amount)); (byAmount.get(k) ?? byAmount.set(k, []).get(k)!).push(b); }
    const pairs: { line: Row; bank: Row; linked: boolean; apart: number }[] = [];
    for (const l of lines) {
      if (l.cleared) continue;
      for (const b of byAmount.get(String(big(l.amount))) ?? []) {
        const linked = b.entry_id === l.entry_id || b.pay_entry === l.entry_id || b.billpay_entry === l.entry_id;
        const apart = Math.abs(days(b.date, l.date));
        if (linked || apart <= SUGGEST_WINDOW_DAYS) pairs.push({ line: l, bank: b, linked, apart });
      }
    }
    pairs.sort((x, y) => Number(y.linked) - Number(x.linked) || x.apart - y.apart || x.line.date.localeCompare(y.line.date) || String(x.line.id).localeCompare(String(y.line.id)) || String(x.bank.id).localeCompare(String(y.bank.id)));
    const usedBank = new Set<string>();
    for (const p of pairs) {
      if (out.has(p.line.id) || usedBank.has(p.bank.id)) continue;
      out.set(p.line.id, { bankLineId: p.bank.id, date: p.bank.date, description: p.bank.description, linked: p.linked });
      usedBank.add(p.bank.id);
    }
    return out;
  }

  /** The whole reconciliation: its figures and every line it is about (cleared, and not cleared as at its date). Also the data of the report. */
  function detail(id: string) {
    requirePerm('read');
    const r = rowOf(id);
    const a = accountOf(r.account_id)!;
    const base = summaryOf(r, a);
    let lines: Row[] = [];
    if (r.status !== 'undone') {
      lines = (db.prepare(
        `SELECT jl.id, jl.entry_id, e.number, e.date, e.source, COALESCE(NULLIF(jl.memo, ''), e.memo) AS memo, CAST(jl.debit - jl.credit AS TEXT) AS amount,
                rl.reconciliation_id AS rid, r2.statement_date AS later_date
         FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id AND e.status = 'posted'
         LEFT JOIN reconciliation_lines rl ON rl.line_id = jl.id LEFT JOIN reconciliations r2 ON r2.id = rl.reconciliation_id
         WHERE jl.account_id = ? AND e.date <= ? AND (rl.line_id IS NULL OR rl.reconciliation_id = ? OR r2.statement_date > ?)
         ORDER BY e.date, e.number, jl.line_no`).all(r.account_id, r.statement_date, id, r.statement_date) as Row[])
        .map((x) => ({ ...x, cleared: x.rid === id }));
    }
    const sug = r.status === 'in_progress' ? suggestions(r, lines) : new Map();
    const shapedLines = lines.map((x) => ({
      lineId: x.id as string, entryId: x.entry_id as string, entryNumber: Number(x.number), date: x.date as string, source: x.source as string, memo: String(x.memo ?? ''),
      amount: toCanonical(big(x.amount)), cleared: x.cleared as boolean,
      /** not cleared here, but cleared by a later reconciliation (so it was outstanding at this statement's date) */
      clearedLater: !x.cleared && x.rid !== null,
      suggestion: sug.get(x.id) ?? null,
    }));
    const uncleared = lines.filter((x) => !x.cleared);
    const unclearedTotal = uncleared.reduce((s, x) => s + big(x.amount), 0n);
    const ledger = r.status === 'undone' ? null : big((db.prepare("SELECT CAST(COALESCE(SUM(jl.debit - jl.credit), 0) AS TEXT) AS bal FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id AND e.status = 'posted' WHERE jl.account_id = ? AND e.date <= ?").get(r.account_id, r.statement_date) as Row).bal);
    const diff = base.difference === null ? null : parseAmount(base.difference);
    const prevFinished = db.prepare("SELECT COUNT(*) AS n FROM reconciliations WHERE account_id = ? AND status = 'finished' AND statement_date < ?").get(r.account_id, r.statement_date) as Row;
    let undoProblem: string | null = null;
    if (r.status === 'finished') {
      const later = db.prepare("SELECT statement_date FROM reconciliations WHERE account_id = ? AND status = 'finished' AND statement_date > ? ORDER BY statement_date DESC LIMIT 1").get(r.account_id, r.statement_date) as Row | undefined;
      const open = inProgressOf(r.account_id);
      undoProblem = later ? `Only the latest finished reconciliation can be undone. Undo the one to ${later.statement_date} first.` : open ? `A reconciliation to ${open.statement_date} is in progress on this account. Finish or discard it first.` : null;
    }
    return {
      ...base,
      /** true when its opening balance was stated by the person (no earlier finished reconciliation stands behind it) */
      openingEntered: Number(prevFinished.n) === 0,
      totals: { cleared: base.cleared, clearedCount: base.clearedCount, unclearedCount: uncleared.length, uncleared: toCanonical(unclearedTotal), ledgerBalance: ledger === null ? null : toCanonical(ledger), difference: base.difference },
      canFinish: r.status === 'in_progress' && diff === 0n,
      canUndo: r.status === 'finished' && undoProblem === null,
      undoProblem,
      lines: shapedLines,
    };
  }

  /** The report as a CSV (same right and same pattern as the other CSV exports: data.export). */
  function csv(id: string) {
    requirePerm('data.export');
    const d = detail(id);
    const p = places();
    const f = (v: string | null) => (v === null ? '' : formatAmount(v, p, 'plain'));
    const rows: Row[] = [];
    const put = (section: string, date: string, entry: string, description: string, amount: string) => rows.push({ section, date, entry, description, amount });
    put('Summary', '', '', `Account: ${d.account}`, '');
    put('Summary', d.statementDate, '', `Statement ending date (${d.status.replace('_', ' ')})`, '');
    put('Summary', '', '', d.openingEntered ? 'Opening balance (entered, not proven by an earlier reconciliation)' : 'Opening balance', f(d.openingBalance));
    put('Summary', '', '', `Cleared (${d.clearedCount ?? 0} lines)`, f(d.cleared));
    put('Summary', '', '', 'Statement ending balance', f(d.endingBalance));
    put('Summary', '', '', 'Difference (ending balance - (opening + cleared))', f(d.difference));
    for (const l of d.lines.filter((x) => x.cleared)) put('Cleared', l.date, String(l.entryNumber), l.memo, f(l.amount));
    put('Cleared', '', '', 'Total cleared', f(d.cleared));
    for (const l of d.lines.filter((x) => !x.cleared)) put('Not cleared', l.date, String(l.entryNumber), l.clearedLater ? `${l.memo} (cleared later)` : l.memo, f(l.amount));
    put('Not cleared', '', '', 'Total not cleared', f(d.totals.uncleared));
    put('Books', '', '', `Ledger balance on ${d.statementDate}`, f(d.totals.ledgerBalance));
    const out = toCsv([{ key: 'section', label: 'Section' }, { key: 'date', label: 'Date' }, { key: 'entry', label: 'Entry' }, { key: 'description', label: 'Description' }, { key: 'amount', label: 'Amount', num: true }], rows);
    return { filename: `reconciliation-${d.account.split(' ')[0]}-${d.statementDate}.csv`, csv: out };
  }

  // ================================================================= what a cleared line protects
  /** Why an entry cannot be reversed or voided because a line of it was cleared in a finished reconciliation, or null. */
  function reversalProblem(entryId: string): ApiError | null {
    const hit = db.prepare(
      `SELECT r.statement_date, e.number FROM reconciliation_lines rl JOIN reconciliations r ON r.id = rl.reconciliation_id JOIN journal_lines jl ON jl.id = rl.line_id JOIN journal_entries e ON e.id = jl.entry_id
       WHERE jl.entry_id = ? AND r.status = 'finished' ORDER BY r.statement_date DESC LIMIT 1`).get(entryId) as Row | undefined;
    if (!hit) return null;
    return refuse(409, 'entry_reconciled', `A line of entry ${hit.number} was cleared in the bank reconciliation to ${hit.statement_date}, so it cannot be reversed or voided: the bank has already counted it. Undo that reconciliation (newest first, with the ones after it) in Bank, Reconcile, then try again.`);
  }

  // ================================================================= proof (the health check)
  function problems(): string[] {
    const out: string[] = [];
    for (const r of db.prepare(
      `SELECT r.id, r.account_id, r.statement_date, r.status, CAST(r.opening_balance AS TEXT) AS opening, CAST(r.ending_balance AS TEXT) AS ending,
              CAST(COALESCE((SELECT SUM(amount) FROM reconciliation_lines WHERE reconciliation_id = r.id), 0) AS TEXT) AS cleared,
              (SELECT COUNT(*) FROM reconciliation_lines WHERE reconciliation_id = r.id) AS n
       FROM reconciliations r ORDER BY r.account_id, r.statement_date`).all() as Row[]) {
      const where = `the reconciliation to ${r.statement_date}`;
      if (r.status === 'undone' && r.n > 0) out.push(`${where} was undone but still holds ${r.n} cleared line${r.n === 1 ? '' : 's'}`);
      if (r.status === 'finished' && big(r.ending) !== big(r.opening) + big(r.cleared)) out.push(`${where}: the lines cleared (${show(big(r.cleared))}) plus the opening balance (${show(big(r.opening))}) are ${show(big(r.opening) + big(r.cleared) - big(r.ending))} away from its ending balance`);
    }
    // the chain of finished reconciliations: each starts where the one before ended, and dates move forward
    let last: Row | null = null;
    for (const r of db.prepare("SELECT account_id, statement_date, CAST(opening_balance AS TEXT) AS opening, CAST(ending_balance AS TEXT) AS ending FROM reconciliations WHERE status = 'finished' ORDER BY account_id, statement_date").all() as Row[]) {
      if (last && last.account_id === r.account_id) {
        if (big(r.opening) !== big(last.ending)) out.push(`the reconciliation to ${r.statement_date} starts from ${show(big(r.opening))}, not from the ${show(big(last.ending))} the one before ended with`);
        if (r.statement_date <= last.statement_date) out.push(`the reconciliations to ${last.statement_date} and ${r.statement_date} are out of order`);
      }
      last = r;
    }
    // every cleared line is still a posted line of the account, within the date, for the amount cleared
    for (const x of db.prepare(
      `SELECT r.statement_date, r.status, e.number, e.date, e.status AS e_status, jl.account_id AS l_account, r.account_id AS r_account, CAST(jl.debit - jl.credit AS TEXT) AS now_amount, CAST(rl.amount AS TEXT) AS amount
       FROM reconciliation_lines rl JOIN reconciliations r ON r.id = rl.reconciliation_id JOIN journal_lines jl ON jl.id = rl.line_id JOIN journal_entries e ON e.id = jl.entry_id`).all() as Row[]) {
      if (x.e_status !== 'posted' || x.l_account !== x.r_account || x.date > x.statement_date || big(x.now_amount) !== big(x.amount))
        out.push(`a line of entry ${x.number} cleared in the reconciliation to ${x.statement_date} is no longer a posted line of that account for the cleared amount`);
    }
    // a finished reconciliation holds no line of an entry that was reversed (the database refuses to let it happen)
    for (const x of db.prepare(
      `SELECT r.statement_date, e.number FROM reconciliation_lines rl JOIN reconciliations r ON r.id = rl.reconciliation_id JOIN journal_lines jl ON jl.id = rl.line_id JOIN journal_entries e ON e.id = jl.entry_id
       JOIN journal_entries rv ON rv.reversal_of = e.id WHERE r.status = 'finished' AND rv.created_at > r.finished_at`).all() as Row[])
      out.push(`entry ${x.number} was reversed after being cleared in the reconciliation to ${x.statement_date}`);
    return out;
  }
  function addChecks(add: (id: string, name: string, ok: boolean, detail: string) => void) {
    const p = problems();
    const n = Number((db.prepare("SELECT COUNT(*) AS n FROM reconciliations WHERE status = 'finished'").get() as Row).n);
    add('reconciliations', 'Every finished bank reconciliation adds up (opening balance plus the lines cleared equals its ending balance), starts where the last one ended, and its cleared lines are untouched', p.length === 0,
      p.length ? p.slice(0, 3).join('; ') : n ? `${n} finished reconciliation${n === 1 ? '' : 's'} add up` : 'No bank reconciliations are finished here');
  }

  return {
    api: {
      reconciliationDefaults: defaults, listReconciliations: list, getReconciliation: detail, startReconciliation: start, updateReconciliation: update,
      discardReconciliation: discard, setReconciliationCleared: setCleared, finishReconciliation: finish, undoReconciliation: undo, reconciliationCsv: csv,
    },
    reversalProblem,
    addChecks,
  };
}
