// Migration 13: bank and card statements (M10a).
//
// A statement is what the bank says happened to one account; its lines are never changed after they are read in, only decided about
// (matched to something already in the books, turned into a draft entry, or ignored with a reason). Amounts are stored as the effect on
// the account's own debit-normal balance, so a deposit into a bank account is positive and a withdrawal negative, and a purchase on a
// card (a liability) is negative, because it raises what is owed.
//
// What the database refuses on its own (the engine also checks all of it first and says why in plain language):
//  - a statement that does not add up: opening balance + every line + the lines skipped as already imported = closing balance
//  - a line that is edited, moved to another statement or account, or deleted once it has been decided about
//  - a line pointing at more than one record, at a payment that is not posted, in another account, or for another amount
//  - the same record decided about by two lines; the same bank transaction imported twice for an account
//  - posting a draft entry whose amount on the bank account no longer equals the bank line it came from
// And it keeps the books true by itself: voiding a matched payment, or deleting a draft entry made from a line, sets that line free again,
// because the bank's transaction is real whether or not the books still show it.
// Applied migrations are frozen: never edit this one.

export const BANK_MIGRATION = `
CREATE TABLE bank_statements(
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  source TEXT NOT NULL CHECK(source IN ('csv','pdf')),
  filename TEXT NOT NULL CHECK(length(trim(filename)) > 0),
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  file_data BLOB NOT NULL,
  period_from TEXT NOT NULL CHECK(period_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  period_to TEXT NOT NULL CHECK(period_to GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND period_to >= period_from),
  opening_balance INTEGER NOT NULL,
  closing_balance INTEGER NOT NULL,
  line_count INTEGER NOT NULL CHECK(line_count >= 0),
  skipped_count INTEGER NOT NULL DEFAULT 0 CHECK(skipped_count >= 0),
  skipped_amount INTEGER NOT NULL DEFAULT 0,
  gap_reason TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  UNIQUE(account_id, sha256));

CREATE TABLE bank_lines(
  id TEXT PRIMARY KEY,
  statement_id TEXT NOT NULL REFERENCES bank_statements(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  seq INTEGER NOT NULL CHECK(seq >= 1),
  date TEXT NOT NULL CHECK(date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  description TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount <> 0),
  balance_after INTEGER,
  fingerprint TEXT NOT NULL CHECK(length(fingerprint) = 64),
  state TEXT NOT NULL DEFAULT 'new' CHECK(state IN ('new','matched','drafted','ignored')),
  payment_id TEXT REFERENCES payments(id),
  bill_payment_id TEXT REFERENCES bill_payments(id),
  entry_id TEXT REFERENCES journal_entries(id),
  note TEXT,
  decided_by TEXT REFERENCES users(id),
  decided_at TEXT,
  UNIQUE(statement_id, seq),
  UNIQUE(account_id, fingerprint),
  CHECK(
    (state = 'new' AND payment_id IS NULL AND bill_payment_id IS NULL AND entry_id IS NULL)
    OR (state = 'ignored' AND payment_id IS NULL AND bill_payment_id IS NULL AND entry_id IS NULL AND note IS NOT NULL AND length(trim(note)) > 0)
    OR (state = 'matched' AND entry_id IS NULL AND ((payment_id IS NOT NULL) + (bill_payment_id IS NOT NULL)) = 1)
    OR (state = 'drafted' AND entry_id IS NOT NULL AND payment_id IS NULL AND bill_payment_id IS NULL)));
CREATE UNIQUE INDEX uq_bank_line_payment ON bank_lines(payment_id) WHERE payment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_bank_line_bill_payment ON bank_lines(bill_payment_id) WHERE bill_payment_id IS NOT NULL;
CREATE UNIQUE INDEX uq_bank_line_entry ON bank_lines(entry_id) WHERE entry_id IS NOT NULL;
CREATE INDEX idx_bank_lines_state ON bank_lines(account_id, state, date);
CREATE INDEX idx_bank_statements_account ON bank_statements(account_id, period_to);

-- ---- statements: only bank-like accounts, never changed, removable only while no line was decided about
CREATE TRIGGER bank_statement_account_type BEFORE INSERT ON bank_statements
WHEN (SELECT type FROM accounts WHERE id = NEW.account_id) NOT IN ('asset','liability')
BEGIN SELECT RAISE(ABORT, 'statements belong to a bank, cash or card account (an asset or a liability)'); END;

CREATE TRIGGER bank_statement_no_update BEFORE UPDATE ON bank_statements
BEGIN SELECT RAISE(ABORT, 'an imported statement is never changed; remove it and import it again'); END;

CREATE TRIGGER bank_statement_zero_lines_add_up AFTER INSERT ON bank_statements
WHEN NEW.line_count = 0 AND NEW.opening_balance + NEW.skipped_amount <> NEW.closing_balance
BEGIN SELECT RAISE(ABORT, 'the statement does not add up: opening balance plus its lines must equal the closing balance'); END;

CREATE TRIGGER bank_statement_delete_guard BEFORE DELETE ON bank_statements
WHEN EXISTS (SELECT 1 FROM bank_lines WHERE statement_id = OLD.id AND state <> 'new')
BEGIN SELECT RAISE(ABORT, 'some lines of this statement were already matched, drafted or ignored; undo them first'); END;

-- ---- lines: complete only when the statement adds up
CREATE TRIGGER bank_line_belongs BEFORE INSERT ON bank_lines
WHEN NEW.account_id <> (SELECT account_id FROM bank_statements WHERE id = NEW.statement_id)
BEGIN SELECT RAISE(ABORT, 'a line belongs to the account of its statement'); END;

CREATE TRIGGER bank_line_starts_new BEFORE INSERT ON bank_lines
WHEN NEW.state <> 'new'
BEGIN SELECT RAISE(ABORT, 'a line starts undecided'); END;

CREATE TRIGGER bank_line_not_too_many BEFORE INSERT ON bank_lines
WHEN (SELECT COUNT(*) FROM bank_lines WHERE statement_id = NEW.statement_id) >= (SELECT line_count FROM bank_statements WHERE id = NEW.statement_id)
BEGIN SELECT RAISE(ABORT, 'the statement already has all the lines it declared'); END;

CREATE TRIGGER bank_statement_adds_up AFTER INSERT ON bank_lines
WHEN (SELECT COUNT(*) FROM bank_lines WHERE statement_id = NEW.statement_id) = (SELECT line_count FROM bank_statements WHERE id = NEW.statement_id)
 AND (SELECT s.opening_balance + s.skipped_amount + (SELECT SUM(amount) FROM bank_lines WHERE statement_id = s.id) - s.closing_balance FROM bank_statements s WHERE s.id = NEW.statement_id) <> 0
BEGIN SELECT RAISE(ABORT, 'the statement does not add up: opening balance plus its lines must equal the closing balance'); END;

CREATE TRIGGER bank_line_immutable BEFORE UPDATE OF statement_id, account_id, seq, date, description, amount, balance_after, fingerprint ON bank_lines
BEGIN SELECT RAISE(ABORT, 'what the bank reported is never changed'); END;

CREATE TRIGGER bank_line_delete_guard BEFORE DELETE ON bank_lines
WHEN OLD.state <> 'new'
BEGIN SELECT RAISE(ABORT, 'a line that was matched, drafted or ignored stays until it is undone'); END;

CREATE TRIGGER bank_line_payment_ok BEFORE UPDATE OF payment_id ON bank_lines
WHEN NEW.payment_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM payments p WHERE p.id = NEW.payment_id AND p.status = 'posted' AND p.account_id = NEW.account_id AND p.amount = NEW.amount)
BEGIN SELECT RAISE(ABORT, 'a deposit can only be matched to a posted customer payment into the same account for exactly the same amount'); END;

CREATE TRIGGER bank_line_bill_payment_ok BEFORE UPDATE OF bill_payment_id ON bank_lines
WHEN NEW.bill_payment_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM bill_payments p WHERE p.id = NEW.bill_payment_id AND p.status = 'posted' AND p.account_id = NEW.account_id AND p.amount = -NEW.amount)
BEGIN SELECT RAISE(ABORT, 'a withdrawal can only be matched to a posted bill payment from the same account for exactly the same amount'); END;

CREATE TRIGGER bank_line_entry_ok BEFORE UPDATE OF entry_id ON bank_lines
WHEN NEW.entry_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM journal_lines l WHERE l.entry_id = NEW.entry_id AND l.account_id = NEW.account_id)
BEGIN SELECT RAISE(ABORT, 'the entry made from a bank line must touch the bank account'); END;

-- ---- the books stay true: a draft is posted only while it still equals the bank line it came from
CREATE TRIGGER bank_entry_matches_line BEFORE UPDATE OF status ON journal_entries
WHEN OLD.status = 'draft' AND NEW.status = 'posted' AND EXISTS (
  SELECT 1 FROM bank_lines b WHERE b.entry_id = NEW.id
    AND (SELECT COALESCE(SUM(l.debit) - SUM(l.credit), 0) FROM journal_lines l WHERE l.entry_id = NEW.id AND l.account_id = b.account_id) <> b.amount)
BEGIN SELECT RAISE(ABORT, 'this entry no longer equals the bank line it was made from; set the amount on the bank account back, or undo the bank line and start again'); END;

-- ---- and a line is set free when what it pointed at stops existing
CREATE TRIGGER bank_free_line_of_voided_payment AFTER UPDATE OF status ON payments
WHEN NEW.status = 'voided' AND OLD.status <> 'voided'
BEGIN UPDATE bank_lines SET state = 'new', payment_id = NULL, note = NULL, decided_by = NULL, decided_at = NULL WHERE payment_id = NEW.id; END;

CREATE TRIGGER bank_free_line_of_voided_bill_payment AFTER UPDATE OF status ON bill_payments
WHEN NEW.status = 'voided' AND OLD.status <> 'voided'
BEGIN UPDATE bank_lines SET state = 'new', bill_payment_id = NULL, note = NULL, decided_by = NULL, decided_at = NULL WHERE bill_payment_id = NEW.id; END;

CREATE TRIGGER bank_free_line_of_deleted_draft BEFORE DELETE ON journal_entries
WHEN OLD.status = 'draft'
BEGIN UPDATE bank_lines SET state = 'new', entry_id = NULL, note = NULL, decided_by = NULL, decided_at = NULL WHERE entry_id = OLD.id; END;
`;

// Migration 33 (receipts and statement lines): an entry a line points at must move the line's account by exactly the line's amount, and a reversed
// entry (or a reversal) is never what a bank line stands for. The entry that a receipt from mail made can be the entry of the line that paid it,
// so the same money is entered once, whichever came first.
export const BANK_LINK_MIGRATION = `
CREATE TRIGGER bank_line_entry_amount BEFORE UPDATE OF entry_id ON bank_lines
WHEN NEW.entry_id IS NOT NULL AND EXISTS (SELECT 1 FROM journal_lines t WHERE t.entry_id = NEW.entry_id AND t.account_id = NEW.account_id)
 AND (SELECT COALESCE(SUM(l.debit) - SUM(l.credit), 0) FROM journal_lines l WHERE l.entry_id = NEW.entry_id AND l.account_id = NEW.account_id) <> NEW.amount
BEGIN SELECT RAISE(ABORT, 'the entry must move the bank account by exactly the amount of the line'); END;

CREATE TRIGGER bank_line_entry_live BEFORE UPDATE OF entry_id ON bank_lines
WHEN NEW.entry_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM journal_entries e WHERE e.id = NEW.entry_id
    AND (e.reversal_of IS NOT NULL OR EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of = e.id)))
BEGIN SELECT RAISE(ABORT, 'a reversed entry, or the reversal of one, is not what a bank line stands for'); END;
`;

// A transfer between two of the person's own accounts is on both statements: one entry, and one line of EACH account may stand for it.
// (Before, one entry could be one line only, so the second statement made the payment a second time.) The second line can let go again.
export const BANK_TRANSFER_LINK_MIGRATION = `
DROP INDEX uq_bank_line_entry;
CREATE UNIQUE INDEX uq_bank_line_entry ON bank_lines(entry_id, account_id) WHERE entry_id IS NOT NULL;

DROP TRIGGER bank_line_keeps_posted_entry;
CREATE TRIGGER bank_line_keeps_posted_entry BEFORE UPDATE OF entry_id ON bank_lines
WHEN OLD.entry_id IS NOT NULL AND NEW.entry_id IS NULL
 AND EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = OLD.entry_id AND e.status = 'posted' AND e.reversal_of IS NULL
             AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of = e.id))
 AND NOT EXISTS (SELECT 1 FROM mail_entry_drafts d WHERE d.entry_id = OLD.entry_id)
 AND NOT EXISTS (SELECT 1 FROM bank_lines b WHERE b.entry_id = OLD.entry_id AND b.id <> OLD.id)
BEGIN SELECT RAISE(ABORT, 'the entry made from this line is posted; reverse that entry first, then release the line'); END;
`;
