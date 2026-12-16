// Migration 42: a bank statement may come from an OFX file (source 'ofx'), besides CSV and PDF.
//
// The only change is the list of allowed sources in `bank_statements`. SQLite cannot change a CHECK in place, so the table is rebuilt with every
// column, index and safeguard exactly as before (see BANK_MIGRATION). Lines point at statements by id, so those links are only checked when the
// migration ends (deferred), by which time the rebuilt table holds the same ids again; the rows wait in a temporary copy meanwhile. Applied migrations are frozen: never edit this one.

export const BANK_OFX_MIGRATION = `
PRAGMA defer_foreign_keys = ON;

CREATE TEMP TABLE bank_statements_keep AS SELECT * FROM bank_statements;
DROP TABLE bank_statements;

CREATE TABLE bank_statements(
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  source TEXT NOT NULL CHECK(source IN ('csv','pdf','ofx')),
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

INSERT INTO bank_statements SELECT id, account_id, source, filename, sha256, file_data, period_from, period_to, opening_balance, closing_balance,
  line_count, skipped_count, skipped_amount, gap_reason, created_by, created_at FROM bank_statements_keep;
DROP TABLE bank_statements_keep;

CREATE INDEX idx_bank_statements_account ON bank_statements(account_id, period_to);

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
`;
