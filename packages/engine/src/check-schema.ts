// Migration 49: printed checks (KP-7).
//
// A posted bill payment can be printed as a check. Each bank or cash account that checks are written on has a counter, the number of the NEXT check
// (check_counters); printing a payment's check takes the next number and records it (printed_checks). The database keeps this honest on its own:
//  - a number is taken from the counter and nothing else, so numbers on one account run in order and never repeat
//  - the counter only ever moves up (a new box of checks may start higher), so a number is never reused
//  - a payment has at most one check, and it belongs to the account the payment was paid from
//  - voiding the payment voids its check, which keeps its number; nothing is deleted and a voided check never comes back
// Applied migrations are frozen: never edit this one.

export const CHECK_MAX_NUMBER = 99_999_999;

const changed = (cols: string[]) => cols.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ');

export const CHECK_MIGRATION = `
CREATE TABLE check_counters(
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  next_number INTEGER NOT NULL CHECK(next_number BETWEEN 1 AND ${CHECK_MAX_NUMBER + 1}),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL);

CREATE TABLE printed_checks(
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES check_counters(account_id),
  number INTEGER NOT NULL CHECK(number BETWEEN 1 AND ${CHECK_MAX_NUMBER}),
  payment_id TEXT NOT NULL UNIQUE REFERENCES bill_payments(id),
  status TEXT NOT NULL CHECK(status IN ('issued','voided')),
  issued_by TEXT NOT NULL REFERENCES users(id),
  issued_at TEXT NOT NULL,
  voided_at TEXT,
  UNIQUE(account_id, number));

-- ===================================================================== the counters
CREATE TRIGGER check_counters_insert_rules BEFORE INSERT ON check_counters
BEGIN
  SELECT RAISE(ABORT, 'checks are written on an active bank or cash account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'asset' AND cash_flow = 'cash' AND archived = 0);
END;
CREATE TRIGGER check_counters_only_up BEFORE UPDATE ON check_counters
WHEN ${changed(['account_id', 'created_by', 'created_at'])} OR NEW.next_number < OLD.next_number
BEGIN SELECT RAISE(ABORT, 'the next check number can only go up, so that a check number is never used twice'); END;
CREATE TRIGGER check_counters_no_delete BEFORE DELETE ON check_counters BEGIN SELECT RAISE(ABORT, 'a check counter cannot be deleted'); END;

-- ===================================================================== the checks
CREATE TRIGGER printed_checks_insert_rules BEFORE INSERT ON printed_checks
BEGIN
  SELECT RAISE(ABORT, 'a new check must be issued, not voided') WHERE NEW.status <> 'issued' OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'a check takes the next number of its account, never another')
    WHERE NEW.number <> COALESCE((SELECT next_number FROM check_counters WHERE account_id = NEW.account_id), -1);
  SELECT RAISE(ABORT, 'a check is printed for a posted bill payment, paid from the same account, made by check')
    WHERE NOT EXISTS (SELECT 1 FROM bill_payments WHERE id = NEW.payment_id AND status = 'posted' AND account_id = NEW.account_id AND method = 'check');
END;
-- taking a number moves the counter on, in the same step
CREATE TRIGGER printed_checks_move_counter AFTER INSERT ON printed_checks
BEGIN UPDATE check_counters SET next_number = NEW.number + 1, updated_at = NEW.issued_at WHERE account_id = NEW.account_id; END;
CREATE TRIGGER printed_checks_only_void BEFORE UPDATE ON printed_checks
WHEN OLD.status <> 'issued' OR NEW.status <> 'voided' OR NEW.voided_at IS NULL OR (${changed(['id', 'account_id', 'number', 'payment_id', 'issued_by', 'issued_at'])})
BEGIN SELECT RAISE(ABORT, 'a check can only be voided, never changed, and a voided check stays voided'); END;
CREATE TRIGGER printed_checks_no_delete BEFORE DELETE ON printed_checks BEGIN SELECT RAISE(ABORT, 'a check cannot be deleted; its number stays on record'); END;

-- voiding a payment voids its check and keeps its number; a check is voided only along with its payment
CREATE TRIGGER bill_payments_void_voids_check AFTER UPDATE ON bill_payments
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
BEGIN UPDATE printed_checks SET status = 'voided', voided_at = NEW.voided_at WHERE payment_id = OLD.id AND status = 'issued'; END;
CREATE TRIGGER printed_checks_void_with_payment BEFORE UPDATE ON printed_checks
WHEN NEW.status = 'voided' AND OLD.status = 'issued'
BEGIN
  SELECT RAISE(ABORT, 'a check is voided by voiding its payment')
    WHERE NOT EXISTS (SELECT 1 FROM bill_payments WHERE id = OLD.payment_id AND status = 'voided');
END;
`;
