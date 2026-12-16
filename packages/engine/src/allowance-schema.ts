// Migration 43: the allowance for doubtful accounts.
//
// A contra-asset account (credit balance) that holds the estimate of what customers will not pay. The estimate comes from the receivables aging:
// a percentage per bucket. The period-end adjustment is an ordinary posted journal entry (debit bad debt expense, credit the allowance, or the
// reverse when the estimate falls), recorded in allowance_adjustments so reports can tell it from cash-basis events. While an allowance account is
// set, a write-off is taken against the allowance instead of expense. Applied migrations are frozen: never edit this one.

import { realDate } from './sales-schema.ts';

export const ALLOWANCE_BUCKETS = ['current', 'days1to30', 'days31to60', 'days61to90', 'over90'] as const;

export const ALLOWANCE_MIGRATION = `
-- A write-off is taken against the allowance while there is one, else against bad debt expense (same rules as before otherwise).
DROP TRIGGER write_offs_insert_rules;
CREATE TRIGGER write_offs_insert_rules BEFORE INSERT ON write_offs
BEGIN
  SELECT RAISE(ABORT, 'a new write-off must be posted without void details') WHERE NEW.status <> 'posted' OR NEW.void_entry_id IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'write-off numbers must be sequential with no gaps') WHERE NEW.number <> COALESCE((SELECT MAX(number) FROM write_offs), 0) + 1;
  SELECT RAISE(ABORT, 'the reason must be 1 to 200 characters') WHERE length(trim(NEW.reason)) = 0 OR length(NEW.reason) > 200;
  SELECT RAISE(ABORT, 'the write-off date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  SELECT RAISE(ABORT, 'the invoice must be posted and the write-off no more than it still owes')
    WHERE NEW.amount > COALESCE((SELECT balance FROM invoice_balances WHERE invoice_id = NEW.invoice_id), 0);
  SELECT RAISE(ABORT, 'a write-off cannot be dated before the invoice') WHERE NEW.date < (SELECT issue_date FROM invoices WHERE id = NEW.invoice_id);
  SELECT RAISE(ABORT, 'a write-off needs its own posted journal entry')
    WHERE NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND status = 'posted' AND source = 'write_off' AND date = NEW.date AND reversal_of IS NULL)
       OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id) <> 2
       OR COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id
            AND account_id = COALESCE((SELECT allowance_account_id FROM company_settings), (SELECT bad_debt_account_id FROM company_settings))), 0) <> NEW.amount
       OR COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = (SELECT receivables_account_id FROM company_settings)), 0) <> NEW.amount;
END;

ALTER TABLE company_settings ADD COLUMN allowance_account_id TEXT REFERENCES accounts(id);

CREATE TABLE allowance_rates (
  bucket TEXT PRIMARY KEY CHECK (bucket IN (${ALLOWANCE_BUCKETS.map((b) => `'${b}'`).join(', ')})),
  rate_ppm INTEGER NOT NULL CHECK (rate_ppm BETWEEN 0 AND 1000000),
  updated_at TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE allowance_adjustments (
  id TEXT PRIMARY KEY,
  as_of TEXT NOT NULL CHECK (as_of GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  required INTEGER NOT NULL CHECK (required >= 0),
  previous INTEGER NOT NULL,
  amount INTEGER NOT NULL CHECK (amount <> 0),
  entry_id TEXT NOT NULL UNIQUE REFERENCES journal_entries(id),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TRIGGER allowance_adjustments_valid BEFORE INSERT ON allowance_adjustments
BEGIN
  SELECT RAISE(ABORT, 'an allowance adjustment must be a posted journal entry that moves the allowance account by exactly its amount')
    WHERE NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = NEW.entry_id AND e.status = 'posted')
       OR (SELECT COALESCE(SUM(l.credit) - SUM(l.debit), 0) FROM journal_lines l WHERE l.entry_id = NEW.entry_id
             AND l.account_id = (SELECT allowance_account_id FROM company_settings WHERE id = 1)) <> NEW.amount;
END;
CREATE TRIGGER allowance_adjustments_no_update BEFORE UPDATE ON allowance_adjustments BEGIN SELECT RAISE(ABORT, 'allowance adjustments cannot be changed'); END;
CREATE TRIGGER allowance_adjustments_no_delete BEFORE DELETE ON allowance_adjustments BEGIN SELECT RAISE(ABORT, 'allowance adjustments cannot be deleted'); END;

CREATE TRIGGER settings_allowance_account BEFORE UPDATE OF allowance_account_id, receivables_account_id ON company_settings
BEGIN
  SELECT RAISE(ABORT, 'the allowance for doubtful accounts must be an active asset account with the cash flow class operating, different from receivables and vendor prepayments')
    WHERE NEW.allowance_account_id IS NOT NULL
      AND (NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.allowance_account_id AND type = 'asset' AND archived = 0 AND cash_flow IS 'operating')
           OR NEW.allowance_account_id IS NEW.receivables_account_id OR NEW.allowance_account_id IS NEW.prepayments_account_id);
  SELECT RAISE(ABORT, 'the allowance account cannot change or be switched off once it has been used')
    WHERE OLD.allowance_account_id IS NOT NULL AND NEW.allowance_account_id IS NOT OLD.allowance_account_id
      AND EXISTS (SELECT 1 FROM journal_lines WHERE account_id = OLD.allowance_account_id);
END;
CREATE TRIGGER accounts_allowance_stay_active BEFORE UPDATE OF archived ON accounts
WHEN NEW.archived = 1 AND EXISTS (SELECT 1 FROM company_settings WHERE allowance_account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'this account is the allowance for doubtful accounts; change that setting first'); END;
CREATE TRIGGER accounts_allowance_keep_type BEFORE UPDATE OF type ON accounts
WHEN NEW.type <> OLD.type AND EXISTS (SELECT 1 FROM company_settings WHERE allowance_account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'this account is the allowance for doubtful accounts and must stay an asset account'); END;
CREATE TRIGGER accounts_allowance_stay_operating BEFORE UPDATE OF cash_flow ON accounts
WHEN NEW.cash_flow IS NOT 'operating' AND EXISTS (SELECT 1 FROM company_settings WHERE allowance_account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'the allowance for doubtful accounts is always operating, like receivables'); END;
CREATE TRIGGER accounts_allowance_no_delete BEFORE DELETE ON accounts
WHEN EXISTS (SELECT 1 FROM company_settings WHERE allowance_account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'this account is the allowance for doubtful accounts and cannot be deleted'); END;
`;
