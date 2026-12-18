// Migration 52 (KP-12 part B): bank reconciliation.
//
// A reconciliation ticks off (clears) the ledger lines of one bank or cash account against a bank statement's ending balance. It can be finished only
// when "ending balance = opening balance + the lines cleared" holds exactly. The database keeps this honest on its own (the engine checks first and says
// why in plain words):
//  - only an active asset account whose cash flow class is cash is reconciled; one reconciliation is in progress per account at a time
//  - a line is cleared in at most one reconciliation, and only a posted line of that account dated on or before the statement date can be cleared
//  - the first reconciliation of an account starts from an opening balance the person states; every later one starts from the previous finished
//    ending balance, and statement dates only move forward
//  - finishing needs the difference to be exactly zero; a finished reconciliation is frozen (its figures, its marks and its dates never change)
//  - undoing needs a reason, applies only to the LATEST finished reconciliation of the account, and only when none is in progress; the undo releases its lines
//  - a posted entry that holds a line cleared in a finished reconciliation cannot be reversed or voided (a reversal would put a second, uncleared
//    line in the books that the bank never saw); undo the reconciliations back to that one first
//  - an account that has a reconciliation in progress or finished keeps its cash flow class
// Reconciling changes nothing in the ledger. Applied migrations are frozen: never edit this one.

export const RECONCILE_MIGRATION = `
CREATE TABLE reconciliations(
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  statement_date TEXT NOT NULL CHECK(statement_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  opening_balance INTEGER NOT NULL,
  ending_balance INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('in_progress','finished','undone')),
  statement_id TEXT REFERENCES bank_statements(id),
  started_by TEXT NOT NULL REFERENCES users(id),
  started_at TEXT NOT NULL,
  finished_by TEXT REFERENCES users(id),
  finished_at TEXT,
  undone_by TEXT REFERENCES users(id),
  undone_at TEXT,
  undo_reason TEXT,
  CHECK((status = 'in_progress' AND finished_by IS NULL AND finished_at IS NULL AND undone_by IS NULL AND undone_at IS NULL AND undo_reason IS NULL)
     OR (status = 'finished' AND finished_by IS NOT NULL AND finished_at IS NOT NULL AND undone_by IS NULL AND undone_at IS NULL AND undo_reason IS NULL)
     OR (status = 'undone' AND finished_by IS NOT NULL AND finished_at IS NOT NULL AND undone_by IS NOT NULL AND undone_at IS NOT NULL AND undo_reason IS NOT NULL AND length(trim(undo_reason)) > 0)));
CREATE UNIQUE INDEX idx_reconciliation_one_in_progress ON reconciliations(account_id) WHERE status = 'in_progress';
CREATE UNIQUE INDEX idx_reconciliation_one_per_date ON reconciliations(account_id, statement_date) WHERE status IN ('in_progress','finished');
CREATE INDEX idx_reconciliation_account ON reconciliations(account_id, statement_date);

CREATE TABLE reconciliation_lines(
  reconciliation_id TEXT NOT NULL REFERENCES reconciliations(id),
  line_id TEXT NOT NULL UNIQUE REFERENCES journal_lines(id),
  amount INTEGER NOT NULL CHECK(amount <> 0),
  PRIMARY KEY(reconciliation_id, line_id));

-- ===================================================================== a reconciliation starts
CREATE TRIGGER reconciliation_insert_rules BEFORE INSERT ON reconciliations
BEGIN
  SELECT RAISE(ABORT, 'a reconciliation starts in progress')
    WHERE NEW.status <> 'in_progress';
  SELECT RAISE(ABORT, 'only an active bank or cash account (an asset account whose cash flow is cash) can be reconciled')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'asset' AND cash_flow = 'cash' AND archived = 0);
  SELECT RAISE(ABORT, 'the statement date must be after the date of the last finished reconciliation of this account')
    WHERE NEW.statement_date <= COALESCE((SELECT MAX(statement_date) FROM reconciliations WHERE account_id = NEW.account_id AND status = 'finished'), '');
  SELECT RAISE(ABORT, 'the opening balance must be the ending balance of the last finished reconciliation of this account')
    WHERE EXISTS (SELECT 1 FROM reconciliations WHERE account_id = NEW.account_id AND status = 'finished')
      AND NEW.opening_balance <> (SELECT ending_balance FROM reconciliations WHERE account_id = NEW.account_id AND status = 'finished' ORDER BY statement_date DESC LIMIT 1);
END;

-- ===================================================================== changes to a reconciliation
CREATE TRIGGER reconciliation_update_rules BEFORE UPDATE ON reconciliations
BEGIN
  SELECT RAISE(ABORT, 'the account, opening balance and start of a reconciliation never change')
    WHERE NEW.id IS NOT OLD.id OR NEW.account_id IS NOT OLD.account_id OR NEW.opening_balance IS NOT OLD.opening_balance
       OR NEW.started_by IS NOT OLD.started_by OR NEW.started_at IS NOT OLD.started_at OR NEW.statement_id IS NOT OLD.statement_id;
  SELECT RAISE(ABORT, 'an undone reconciliation cannot change')
    WHERE OLD.status = 'undone';
  SELECT RAISE(ABORT, 'a finished reconciliation is frozen; it can only be undone, and only the latest one')
    WHERE OLD.status = 'finished' AND (NEW.status <> 'undone' OR NEW.statement_date IS NOT OLD.statement_date OR NEW.ending_balance IS NOT OLD.ending_balance
       OR NEW.finished_by IS NOT OLD.finished_by OR NEW.finished_at IS NOT OLD.finished_at);
  SELECT RAISE(ABORT, 'a reconciliation in progress can only be finished')
    WHERE OLD.status = 'in_progress' AND NEW.status NOT IN ('in_progress','finished');
  SELECT RAISE(ABORT, 'only the latest finished reconciliation of an account can be undone')
    WHERE OLD.status = 'finished' AND EXISTS (SELECT 1 FROM reconciliations WHERE account_id = OLD.account_id AND status = 'finished' AND statement_date > OLD.statement_date);
  SELECT RAISE(ABORT, 'finish or discard the reconciliation in progress on this account before undoing a finished one')
    WHERE OLD.status = 'finished' AND EXISTS (SELECT 1 FROM reconciliations WHERE account_id = OLD.account_id AND status = 'in_progress');
  SELECT RAISE(ABORT, 'the statement date must be after the date of the last finished reconciliation of this account')
    WHERE OLD.status = 'in_progress' AND NEW.statement_date <= COALESCE((SELECT MAX(statement_date) FROM reconciliations WHERE account_id = OLD.account_id AND status = 'finished'), '');
  SELECT RAISE(ABORT, 'a cleared line is dated after that statement date; untick it first')
    WHERE OLD.status = 'in_progress' AND EXISTS (SELECT 1 FROM reconciliation_lines rl JOIN journal_lines jl ON jl.id = rl.line_id JOIN journal_entries e ON e.id = jl.entry_id
      WHERE rl.reconciliation_id = OLD.id AND e.date > NEW.statement_date);
  SELECT RAISE(ABORT, 'a reconciliation can be finished only when the difference is exactly zero')
    WHERE OLD.status = 'in_progress' AND NEW.status = 'finished'
      AND NEW.ending_balance <> NEW.opening_balance + COALESCE((SELECT SUM(amount) FROM reconciliation_lines WHERE reconciliation_id = OLD.id), 0);
END;
-- undoing releases the lines
CREATE TRIGGER reconciliation_undo_releases AFTER UPDATE OF status ON reconciliations
WHEN NEW.status = 'undone'
BEGIN DELETE FROM reconciliation_lines WHERE reconciliation_id = NEW.id; END;

CREATE TRIGGER reconciliation_no_delete BEFORE DELETE ON reconciliations
WHEN OLD.status <> 'in_progress'
BEGIN SELECT RAISE(ABORT, 'a finished or undone reconciliation is part of the record and cannot be deleted'); END;

-- ===================================================================== the cleared lines
CREATE TRIGGER reconciliation_lines_insert_rules BEFORE INSERT ON reconciliation_lines
BEGIN
  SELECT RAISE(ABORT, 'lines can be ticked only in a reconciliation that is in progress')
    WHERE NOT EXISTS (SELECT 1 FROM reconciliations WHERE id = NEW.reconciliation_id AND status = 'in_progress');
  SELECT RAISE(ABORT, 'only a posted line of this account, dated on or before the statement date, can be cleared, for its exact amount')
    WHERE NOT EXISTS (
      SELECT 1 FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id JOIN reconciliations r ON r.id = NEW.reconciliation_id
      WHERE jl.id = NEW.line_id AND e.status = 'posted' AND jl.account_id = r.account_id AND e.date <= r.statement_date AND NEW.amount = jl.debit - jl.credit);
END;
CREATE TRIGGER reconciliation_lines_no_update BEFORE UPDATE ON reconciliation_lines
BEGIN SELECT RAISE(ABORT, 'a cleared line never changes; untick it and tick it again'); END;
CREATE TRIGGER reconciliation_lines_delete_rules BEFORE DELETE ON reconciliation_lines
WHEN NOT EXISTS (SELECT 1 FROM reconciliations WHERE id = OLD.reconciliation_id AND status IN ('in_progress','undone'))
BEGIN SELECT RAISE(ABORT, 'the lines of a finished reconciliation are frozen; undo the reconciliation to release them'); END;

-- ===================================================================== what a cleared line protects
CREATE TRIGGER reconciliation_cleared_not_reversed BEFORE INSERT ON journal_entries
WHEN NEW.reversal_of IS NOT NULL AND EXISTS (
  SELECT 1 FROM reconciliation_lines rl JOIN reconciliations r ON r.id = rl.reconciliation_id JOIN journal_lines jl ON jl.id = rl.line_id
  WHERE jl.entry_id = NEW.reversal_of AND r.status = 'finished')
BEGIN SELECT RAISE(ABORT, 'a line of this entry was cleared in a finished bank reconciliation; undo that reconciliation before reversing or voiding it'); END;

CREATE TRIGGER reconciliation_keeps_cash_class BEFORE UPDATE OF cash_flow, type ON accounts
WHEN OLD.cash_flow = 'cash' AND (NEW.cash_flow IS NOT 'cash' OR NEW.type <> OLD.type)
 AND EXISTS (SELECT 1 FROM reconciliations WHERE account_id = OLD.id AND status IN ('in_progress','finished'))
BEGIN SELECT RAISE(ABORT, 'this account has a bank reconciliation; undo or discard them before changing its cash flow'); END;
`;
