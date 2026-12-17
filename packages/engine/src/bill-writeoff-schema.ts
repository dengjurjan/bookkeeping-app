// Migration 47: bill write-offs (KP-7).
//
// A payable that is no longer owed (the vendor forgave it, or it lapsed) leaves accounts payable and is recognised as other income in an account chosen
// once in the settings: debit accounts payable, credit that income account. It mirrors the invoice write-off (sales-schema.ts): a posted record that
// can only be voided, its own journal entry, numbers with no gaps. The bill's balance now subtracts its live write-offs, in the one view every
// balance comes from. Applied migrations are frozen: never edit this one.

import { realDate } from './sales-schema.ts';

const DOC_SOURCES = `'invoice', 'payment', 'credit_memo', 'deposit_application', 'refund', 'write_off', 'bill', 'bill_payment', 'vendor_credit', 'prepayment_application', 'vendor_refund', 'bill_write_off'`;
export const BILL_WRITEOFF_SOURCES = DOC_SOURCES;
const ALL_SOURCES = `'manual', 'reversal', 'year_end_close', 'void', ${DOC_SOURCES}`;
const AR = `(SELECT receivables_account_id FROM company_settings)`;
const DEP = `(SELECT deposits_account_id FROM company_settings)`;
const AP = `(SELECT payables_account_id FROM company_settings)`;
const PRE = `(SELECT prepayments_account_id FROM company_settings)`;
const INCOME = `(SELECT bill_writeoff_account_id FROM company_settings)`;
const changed = (cols: string[]) => cols.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ');
const VOID_ENTRY_OK = (voidEntry: string, origEntry: string, notBefore: string) =>
  `NEW.${voidEntry} IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.${voidEntry} AND status = 'posted' AND source = 'void' AND reversal_of = OLD.${origEntry} AND date >= ${notBefore})`;

export const BILL_WRITEOFF_MIGRATION = `
ALTER TABLE company_settings ADD COLUMN bill_writeoff_account_id TEXT REFERENCES accounts(id);
ALTER TABLE company_settings ADD COLUMN bill_writeoff_prefix TEXT NOT NULL DEFAULT 'BWO-';

CREATE TABLE bill_write_offs(
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  bill_id TEXT NOT NULL REFERENCES bills(id),
  date TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount > 0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('posted','voided')),
  entry_id TEXT NOT NULL REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  voided_at TEXT, voided_by TEXT REFERENCES users(id), void_reason TEXT);
CREATE UNIQUE INDEX idx_bill_write_offs_entry ON bill_write_offs(entry_id);
CREATE INDEX idx_bill_write_offs_bill ON bill_write_offs(bill_id);

-- the one definition of what a bill still owes: payments and credits applied, and live write-offs, come off the total
DROP VIEW bill_balances;
CREATE VIEW bill_balances AS
  SELECT bill_id, vendor_id, total, applied, written_off, total - applied - written_off AS balance FROM (
    SELECT b.id AS bill_id, b.vendor_id, b.total,
      COALESCE((SELECT SUM(amount) FROM counted_bill_applications WHERE bill_id = b.id), 0) AS applied,
      COALESCE((SELECT SUM(amount) FROM bill_write_offs WHERE bill_id = b.id AND status = 'posted'), 0) AS written_off
    FROM bills b WHERE b.status = 'posted');

-- ===================================================================== journal rules: one more kind of document entry
DROP TRIGGER entries_source_valid;
CREATE TRIGGER entries_source_valid BEFORE INSERT ON journal_entries
WHEN NEW.source NOT IN (${ALL_SOURCES})
BEGIN SELECT RAISE(ABORT, 'unknown journal entry source'); END;

DROP TRIGGER entries_void_source;
CREATE TRIGGER entries_void_source BEFORE INSERT ON journal_entries
BEGIN
  SELECT RAISE(ABORT, 'a void entry must reverse a document entry')
    WHERE NEW.source = 'void' AND (NEW.reversal_of IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.reversal_of AND source IN (${DOC_SOURCES})));
  SELECT RAISE(ABORT, 'document entries are voided from their document, not reversed')
    WHERE NEW.reversal_of IS NOT NULL AND NEW.source <> 'void' AND EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.reversal_of AND source IN (${DOC_SOURCES}));
END;

DROP TRIGGER lines_control_accounts;
CREATE TRIGGER lines_control_accounts BEFORE INSERT ON journal_lines
WHEN (NEW.account_id = ${AR} OR NEW.account_id = ${DEP} OR NEW.account_id = ${AP} OR NEW.account_id = ${PRE})
  AND (SELECT source FROM journal_entries WHERE id = NEW.entry_id) NOT IN ('void', ${DOC_SOURCES})
BEGIN SELECT RAISE(ABORT, 'this account is maintained by sales and purchase documents and cannot be used in other entries'); END;

DROP TRIGGER lines_control_accounts_update;
CREATE TRIGGER lines_control_accounts_update BEFORE UPDATE OF account_id, entry_id ON journal_lines
WHEN (NEW.account_id = ${AR} OR NEW.account_id = ${DEP} OR NEW.account_id = ${AP} OR NEW.account_id = ${PRE})
  AND (SELECT source FROM journal_entries WHERE id = NEW.entry_id) NOT IN ('void', ${DOC_SOURCES})
BEGIN SELECT RAISE(ABORT, 'this account is maintained by sales and purchase documents and cannot be used in other entries'); END;

-- a draft entry made for a document is posted only along with that document (KP-1b)
DROP TRIGGER entries_document_source_needs_ticket;
CREATE TRIGGER entries_document_source_needs_ticket BEFORE UPDATE OF status ON journal_entries
WHEN NEW.status = 'posted' AND OLD.status = 'draft'
  AND NEW.source IN (${DOC_SOURCES})
  AND NOT EXISTS (SELECT 1 FROM document_entry_tickets WHERE entry_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'an entry made for a document is posted with that document, not on its own'); END;

-- ===================================================================== the write-off record
CREATE TRIGGER bill_write_offs_insert_rules BEFORE INSERT ON bill_write_offs
BEGIN
  SELECT RAISE(ABORT, 'a new write-off must be posted without void details') WHERE NEW.status <> 'posted' OR NEW.void_entry_id IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'write-off numbers must be sequential with no gaps') WHERE NEW.number <> COALESCE((SELECT MAX(number) FROM bill_write_offs), 0) + 1;
  SELECT RAISE(ABORT, 'the reason must be 1 to 200 characters') WHERE length(trim(NEW.reason)) = 0 OR length(NEW.reason) > 200;
  SELECT RAISE(ABORT, 'the write-off date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  SELECT RAISE(ABORT, 'the bill must be posted and the write-off no more than it still owes')
    WHERE NEW.amount > COALESCE((SELECT balance FROM bill_balances WHERE bill_id = NEW.bill_id), 0);
  SELECT RAISE(ABORT, 'a write-off cannot be dated before the bill') WHERE NEW.date < (SELECT bill_date FROM bills WHERE id = NEW.bill_id);
  SELECT RAISE(ABORT, 'choose the write-off income account in the settings first') WHERE ${INCOME} IS NULL;
  SELECT RAISE(ABORT, 'a write-off needs its own posted journal entry')
    WHERE NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND status = 'posted' AND source = 'bill_write_off' AND date = NEW.date AND reversal_of IS NULL)
       OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id) <> 2
       OR COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AP}), 0) <> NEW.amount
       OR COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${INCOME}), 0) <> NEW.amount;
END;
CREATE TRIGGER bill_write_offs_frozen BEFORE UPDATE ON bill_write_offs
WHEN OLD.status = 'voided' OR NOT (OLD.status = 'posted' AND NEW.status = 'voided' AND NOT (${changed(['id', 'number', 'bill_id', 'date', 'amount', 'reason', 'entry_id', 'created_by', 'created_at'])}))
BEGIN SELECT RAISE(ABORT, 'a write-off can only be voided, never changed'); END;
CREATE TRIGGER bill_write_offs_void_rules BEFORE UPDATE ON bill_write_offs
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
BEGIN
  SELECT RAISE(ABORT, 'a void needs its own reversing journal entry, dated on or after the write-off') WHERE ${VOID_ENTRY_OK('void_entry_id', 'entry_id', 'OLD.date')};
  SELECT RAISE(ABORT, 'void details are missing') WHERE NEW.voided_at IS NULL OR NEW.voided_by IS NULL OR NEW.void_reason IS NULL OR length(trim(NEW.void_reason)) < 3;
END;
CREATE TRIGGER bill_write_offs_no_delete BEFORE DELETE ON bill_write_offs BEGIN SELECT RAISE(ABORT, 'a write-off cannot be deleted; void it instead'); END;

-- a bill with a live write-off cannot be voided: the write-off is voided first
CREATE TRIGGER bills_void_needs_no_write_offs BEFORE UPDATE ON bills
WHEN OLD.status = 'posted' AND NEW.status = 'voided' AND EXISTS (SELECT 1 FROM bill_write_offs WHERE bill_id = OLD.id AND status = 'posted')
BEGIN SELECT RAISE(ABORT, 'a bill with a write-off cannot be voided; void the write-off first'); END;

-- ===================================================================== the setting
CREATE TRIGGER settings_bill_writeoff_valid BEFORE UPDATE ON company_settings
BEGIN
  SELECT RAISE(ABORT, 'the write-off prefix may use up to 10 letters, digits, dots or dashes')
    WHERE NEW.bill_writeoff_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.bill_writeoff_prefix) > 10;
  SELECT RAISE(ABORT, 'the bill write-off income account must be an active revenue account that the documents do not control')
    WHERE NEW.bill_writeoff_account_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.bill_writeoff_account_id AND type = 'revenue' AND archived = 0
                      AND id <> COALESCE(NEW.receivables_account_id, '') AND id <> COALESCE(NEW.deposits_account_id, '')
                      AND id <> COALESCE(NEW.payables_account_id, '') AND id <> COALESCE(NEW.prepayments_account_id, ''));
  SELECT RAISE(ABORT, 'the write-off income account cannot change or be switched off once a write-off has used it')
    WHERE OLD.bill_writeoff_account_id IS NOT NULL AND NEW.bill_writeoff_account_id IS NOT OLD.bill_writeoff_account_id
      AND EXISTS (SELECT 1 FROM bill_write_offs);
END;
CREATE TRIGGER accounts_bill_writeoff_stay_active BEFORE UPDATE OF archived ON accounts
WHEN NEW.archived = 1 AND EXISTS (SELECT 1 FROM company_settings WHERE bill_writeoff_account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'this account is the bill write-off income account; change that setting first'); END;
CREATE TRIGGER accounts_bill_writeoff_keep_type BEFORE UPDATE OF type ON accounts
WHEN NEW.type <> OLD.type AND EXISTS (SELECT 1 FROM company_settings WHERE bill_writeoff_account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'this account is the bill write-off income account and must stay a revenue account'); END;
CREATE TRIGGER accounts_bill_writeoff_no_delete BEFORE DELETE ON accounts
WHEN EXISTS (SELECT 1 FROM company_settings WHERE bill_writeoff_account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'this account is the bill write-off income account and cannot be deleted'); END;
`;
