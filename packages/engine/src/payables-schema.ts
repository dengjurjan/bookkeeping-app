// The database design for payables: vendors, bills, vendor credits, bill payments, applications and vendor refunds.
// It mirrors the sales design (see sales-schema.ts) and follows the same rules:
//  - a posted document is frozen; the only change is a void, which needs its own reversing journal entry
//  - document numbers are assigned at posting and have no gaps
//  - every rule the engine checks is enforced here too
//
// Migration 7 (sales) is frozen, so changes to its safeguards are made by dropping and recreating them here.

const STEP = (dec: string) =>
  `(CASE ${dec} WHEN 0 THEN 1000000 WHEN 1 THEN 100000 WHEN 2 THEN 10000 WHEN 3 THEN 1000 WHEN 4 THEN 100 WHEN 5 THEN 10 ELSE 1 END)`;

const DOC_SOURCES = `'invoice', 'payment', 'credit_memo', 'deposit_application', 'refund', 'write_off', 'bill', 'bill_payment', 'vendor_credit', 'prepayment_application', 'vendor_refund'`;
const ALL_SOURCES = `'manual', 'reversal', 'year_end_close', 'void', ${DOC_SOURCES}`;
const AR = `(SELECT receivables_account_id FROM company_settings)`;
const DEP = `(SELECT deposits_account_id FROM company_settings)`;
const AP = `(SELECT payables_account_id FROM company_settings)`;
const PRE = `(SELECT prepayments_account_id FROM company_settings)`;
const NOT_CONTROL = (col: string) => `${col} <> COALESCE(${AR}, '') AND ${col} <> COALESCE(${PRE}, '')`;
const MAX_AMOUNT = '1000000000000000000';

const changed = (cols: string[]) => cols.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ');
const realDate = (col: string) => `(NEW.${col} NOT GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' OR date(NEW.${col}) IS NOT NEW.${col})`;
const ENTRY_EXISTS = (entry: string, source: string, date: string) =>
  `NEW.${entry} IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.${entry} AND status = 'posted' AND source = '${source}' AND date = ${date} AND reversal_of IS NULL)`;
const VOID_ENTRY_OK = (voidEntry: string, origEntry: string, notBefore: string) =>
  `NEW.${voidEntry} IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.${voidEntry} AND status = 'posted' AND source = 'void' AND reversal_of = OLD.${origEntry} AND date >= ${notBefore})`;

/** What a bill or vendor credit line may post to: an active expense or asset account that is not a controlled account. */
const LINE_RULES = `
  SELECT RAISE(ABORT, 'the description must be 1 to 200 characters') WHERE length(trim(NEW.description)) = 0 OR length(NEW.description) > 200;
  SELECT RAISE(ABORT, 'a line needs an active expense or asset account that the documents do not control')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type IN ('expense', 'asset') AND archived = 0 AND ${NOT_CONTROL('id')});
  SELECT RAISE(ABORT, 'an amount is too large') WHERE NEW.quantity > ${MAX_AMOUNT} OR NEW.unit_price > ${MAX_AMOUNT} OR NEW.net > ${MAX_AMOUNT};`;

function purchaseDocument(c: {
  table: string; lines: string; fk: string; source: string; label: string; numberLabel: string;
  dateCol: string; frozen: string[]; apSide: 'debit' | 'credit'; extraInsert?: string; voidDependents: string;
}) {
  const t = c.table;
  const otherSide = c.apSide === 'debit' ? 'credit' : 'debit';
  return `
CREATE TRIGGER ${t}_insert_valid BEFORE INSERT ON ${t}
BEGIN
  SELECT RAISE(ABORT, 'a new ${c.label} must be a draft without a number or journal entry')
    WHERE NEW.status <> 'draft' OR NEW.number IS NOT NULL OR NEW.entry_id IS NOT NULL OR NEW.void_entry_id IS NOT NULL
       OR NEW.posted_at IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
  SELECT RAISE(ABORT, 'the vendor reference is too long') WHERE length(NEW.vendor_ref) > 60;
  SELECT RAISE(ABORT, 'the ${c.label} date must be a real date written YYYY-MM-DD') WHERE ${realDate(c.dateCol)};
  SELECT RAISE(ABORT, 'the vendor is archived') WHERE EXISTS (SELECT 1 FROM vendors WHERE id = NEW.vendor_id AND archived = 1);
  ${c.extraInsert ?? ''}
END;

CREATE TRIGGER ${t}_transitions BEFORE UPDATE ON ${t}
WHEN NOT ((OLD.status = 'draft' AND NEW.status IN ('draft', 'posted')) OR (OLD.status = 'posted' AND NEW.status IN ('posted', 'voided')))
BEGIN SELECT RAISE(ABORT, 'this ${c.label} cannot move to that status'); END;

CREATE TRIGGER ${t}_draft_edit BEFORE UPDATE ON ${t}
WHEN OLD.status = 'draft' AND NEW.status = 'draft'
BEGIN
  SELECT RAISE(ABORT, 'a draft ${c.label} has no number or journal entry yet')
    WHERE NEW.number IS NOT NULL OR NEW.entry_id IS NOT NULL OR NEW.void_entry_id IS NOT NULL OR NEW.posted_at IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
  SELECT RAISE(ABORT, 'the vendor reference is too long') WHERE length(NEW.vendor_ref) > 60;
  SELECT RAISE(ABORT, 'the ${c.label} date must be a real date written YYYY-MM-DD') WHERE ${realDate(c.dateCol)};
  SELECT RAISE(ABORT, 'the vendor is archived') WHERE EXISTS (SELECT 1 FROM vendors WHERE id = NEW.vendor_id AND archived = 1);
END;

CREATE TRIGGER ${t}_frozen BEFORE UPDATE ON ${t}
WHEN OLD.status = 'posted' AND NEW.status IN ('posted', 'voided') AND (${changed(c.frozen)})
BEGIN SELECT RAISE(ABORT, 'a posted ${c.label} cannot be changed; void it instead'); END;
CREATE TRIGGER ${t}_voided_frozen BEFORE UPDATE ON ${t}
WHEN OLD.status = 'voided'
BEGIN SELECT RAISE(ABORT, 'a voided ${c.label} cannot be changed'); END;
CREATE TRIGGER ${t}_posted_no_unvoid BEFORE UPDATE ON ${t}
WHEN OLD.status = 'posted' AND NEW.status = 'posted' AND (NEW.void_entry_id IS NOT OLD.void_entry_id OR NEW.voided_at IS NOT OLD.voided_at OR NEW.voided_by IS NOT OLD.voided_by OR NEW.void_reason IS NOT OLD.void_reason)
BEGIN SELECT RAISE(ABORT, 'void details can only be set by voiding'); END;

CREATE TRIGGER ${t}_post_rules BEFORE UPDATE ON ${t}
WHEN OLD.status = 'draft' AND NEW.status = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'a ${c.label} needs at least one line') WHERE NOT EXISTS (SELECT 1 FROM ${c.lines} WHERE ${c.fk} = OLD.id);
  SELECT RAISE(ABORT, 'the ${c.label} total does not match its lines')
    WHERE NEW.total <> (SELECT COALESCE(SUM(net), 0) FROM ${c.lines} WHERE ${c.fk} = OLD.id);
  SELECT RAISE(ABORT, 'a ${c.label} total must be more than zero') WHERE NEW.total <= 0;
  SELECT RAISE(ABORT, 'amounts must respect the decimal places the ${c.label} was made with')
    WHERE NEW.total % ${STEP('NEW.amount_decimals')} <> 0
       OR EXISTS (SELECT 1 FROM ${c.lines} WHERE ${c.fk} = OLD.id AND net % ${STEP('NEW.amount_decimals')} <> 0);
  SELECT RAISE(ABORT, 'a posted ${c.label} must have a number') WHERE NEW.number IS NULL;
  SELECT RAISE(ABORT, '${c.numberLabel} numbers must be sequential with no gaps')
    WHERE NEW.number <> COALESCE((SELECT MAX(number) FROM ${t}), 0) + 1;
  SELECT RAISE(ABORT, 'lines must use active expense or asset accounts that the documents do not control')
    WHERE EXISTS (SELECT 1 FROM ${c.lines} l WHERE l.${c.fk} = OLD.id AND NOT EXISTS
      (SELECT 1 FROM accounts a WHERE a.id = l.account_id AND a.type IN ('expense', 'asset') AND a.archived = 0 AND ${NOT_CONTROL('a.id')}));
  SELECT RAISE(ABORT, 'the vendor is archived') WHERE EXISTS (SELECT 1 FROM vendors WHERE id = NEW.vendor_id AND archived = 1);
  SELECT RAISE(ABORT, 'a posted ${c.label} needs its own posted journal entry')
    WHERE ${ENTRY_EXISTS('entry_id', c.source, `NEW.${c.dateCol}`)};
  SELECT RAISE(ABORT, 'the journal entry does not match the ${c.label}')
    WHERE (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id AND ${c.apSide} > 0) <> 1
       OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id AND ${otherSide} > 0 AND account_id = ${AP}) > 0
       OR COALESCE((SELECT SUM(${c.apSide}) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AP}), 0) <> NEW.total;
  SELECT RAISE(ABORT, 'that journal entry already belongs to another ${c.label}')
    WHERE EXISTS (SELECT 1 FROM ${t} WHERE entry_id = NEW.entry_id AND id <> OLD.id);
  SELECT RAISE(ABORT, 'posting details are missing') WHERE NEW.posted_at IS NULL OR NEW.posted_by IS NULL;
END;

CREATE TRIGGER ${t}_void_rules BEFORE UPDATE ON ${t}
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
BEGIN
  SELECT RAISE(ABORT, 'a void needs its own reversing journal entry, dated on or after the ${c.label}')
    WHERE ${VOID_ENTRY_OK('void_entry_id', 'entry_id', `OLD.${c.dateCol}`)};
  SELECT RAISE(ABORT, 'void details are missing')
    WHERE NEW.voided_at IS NULL OR NEW.voided_by IS NULL OR NEW.void_reason IS NULL OR length(trim(NEW.void_reason)) < 3;
  ${c.voidDependents}
END;

CREATE TRIGGER ${t}_no_delete_posted BEFORE DELETE ON ${t}
WHEN OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'a posted ${c.label} cannot be deleted; void it instead'); END;

CREATE UNIQUE INDEX idx_${t}_entry ON ${t}(entry_id) WHERE entry_id IS NOT NULL;
CREATE UNIQUE INDEX idx_${t}_void_entry ON ${t}(void_entry_id) WHERE void_entry_id IS NOT NULL;
-- The same vendor reference cannot be entered twice (so a bill is never paid twice). A voided one frees its reference.
CREATE UNIQUE INDEX idx_${t}_vendor_ref ON ${t}(vendor_id, lower(vendor_ref)) WHERE vendor_ref <> '' AND status <> 'voided';

CREATE TRIGGER ${c.lines}_valid BEFORE INSERT ON ${c.lines}
BEGIN
  SELECT RAISE(ABORT, 'lines can only be added while the ${c.label} is a draft')
    WHERE (SELECT status FROM ${t} WHERE id = NEW.${c.fk}) <> 'draft';
  ${LINE_RULES}
END;
CREATE TRIGGER ${c.lines}_valid_update BEFORE UPDATE ON ${c.lines}
BEGIN
  ${LINE_RULES}
END;
CREATE TRIGGER ${c.lines}_draft_only_update BEFORE UPDATE ON ${c.lines}
WHEN (SELECT status FROM ${t} WHERE id = OLD.${c.fk}) <> 'draft' OR (SELECT status FROM ${t} WHERE id = NEW.${c.fk}) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'lines of a posted ${c.label} cannot be changed'); END;
CREATE TRIGGER ${c.lines}_draft_only_delete BEFORE DELETE ON ${c.lines}
WHEN (SELECT status FROM ${t} WHERE id = OLD.${c.fk}) <> 'draft'
BEGIN SELECT RAISE(ABORT, 'lines of a posted ${c.label} cannot be deleted'); END;
`;
}

export const PAYABLES_MIGRATION = `
-- ===================================================================== settings
ALTER TABLE company_settings ADD COLUMN payables_account_id TEXT REFERENCES accounts(id);
ALTER TABLE company_settings ADD COLUMN prepayments_account_id TEXT REFERENCES accounts(id);
ALTER TABLE company_settings ADD COLUMN bill_prefix TEXT NOT NULL DEFAULT 'BILL-';
ALTER TABLE company_settings ADD COLUMN bill_payment_prefix TEXT NOT NULL DEFAULT 'BPAY-';
ALTER TABLE company_settings ADD COLUMN vendor_credit_prefix TEXT NOT NULL DEFAULT 'VC-';
ALTER TABLE company_settings ADD COLUMN vendor_refund_prefix TEXT NOT NULL DEFAULT 'VREF-';

-- ===================================================================== vendors
CREATE TABLE vendors(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  phone TEXT NOT NULL DEFAULT '',
  address TEXT NOT NULL DEFAULT '',
  tax_id TEXT NOT NULL DEFAULT '',
  terms_days INTEGER NOT NULL DEFAULT 30 CHECK(terms_days BETWEEN 0 AND 365),
  notes TEXT NOT NULL DEFAULT '',
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id));
CREATE UNIQUE INDEX idx_vendors_name ON vendors(lower(name));

-- ===================================================================== bills and vendor credits
CREATE TABLE bills(
  id TEXT PRIMARY KEY,
  number INTEGER UNIQUE,
  vendor_id TEXT NOT NULL REFERENCES vendors(id),
  bill_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  vendor_ref TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('draft','posted','voided')),
  amount_decimals INTEGER NOT NULL CHECK(amount_decimals BETWEEN 0 AND 6),
  total INTEGER NOT NULL DEFAULT 0 CHECK(total >= 0),
  entry_id TEXT REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  posted_at TEXT, posted_by TEXT REFERENCES users(id),
  voided_at TEXT, voided_by TEXT REFERENCES users(id), void_reason TEXT,
  CHECK(due_date >= bill_date));
CREATE TABLE bill_lines(
  id TEXT PRIMARY KEY,
  bill_id TEXT NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  description TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity > 0),
  unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  net INTEGER NOT NULL CHECK(net >= 0),
  UNIQUE(bill_id, line_no));

CREATE TABLE vendor_credits(
  id TEXT PRIMARY KEY,
  number INTEGER UNIQUE,
  vendor_id TEXT NOT NULL REFERENCES vendors(id),
  date TEXT NOT NULL,
  related_bill_id TEXT REFERENCES bills(id),
  vendor_ref TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('draft','posted','voided')),
  amount_decimals INTEGER NOT NULL CHECK(amount_decimals BETWEEN 0 AND 6),
  total INTEGER NOT NULL DEFAULT 0 CHECK(total >= 0),
  entry_id TEXT REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  posted_at TEXT, posted_by TEXT REFERENCES users(id),
  voided_at TEXT, voided_by TEXT REFERENCES users(id), void_reason TEXT);
CREATE TABLE vendor_credit_lines(
  id TEXT PRIMARY KEY,
  vendor_credit_id TEXT NOT NULL REFERENCES vendor_credits(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  description TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity > 0),
  unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  net INTEGER NOT NULL CHECK(net >= 0),
  UNIQUE(vendor_credit_id, line_no));

-- ===================================================================== bill payments, applications, vendor refunds
CREATE TABLE bill_payments(
  id TEXT PRIMARY KEY,
  number INTEGER UNIQUE,
  vendor_id TEXT NOT NULL REFERENCES vendors(id),
  date TEXT NOT NULL,
  method TEXT NOT NULL CHECK(method IN ('cash','check','card','transfer','other')),
  reference TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  account_id TEXT NOT NULL REFERENCES accounts(id),
  amount INTEGER NOT NULL CHECK(amount > 0),
  status TEXT NOT NULL CHECK(status IN ('draft','posted','voided')),
  entry_id TEXT REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  posted_at TEXT, posted_by TEXT REFERENCES users(id),
  voided_at TEXT, voided_by TEXT REFERENCES users(id), void_reason TEXT);

CREATE TABLE bill_applications(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('payment','vendor_credit','prepayment')),
  source_id TEXT NOT NULL,
  bill_id TEXT NOT NULL REFERENCES bills(id),
  amount INTEGER NOT NULL CHECK(amount > 0),
  date TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','voided')),
  entry_id TEXT REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  voided_at TEXT, voided_by TEXT REFERENCES users(id));
CREATE UNIQUE INDEX idx_bill_app_payment_pair ON bill_applications(source_id, bill_id) WHERE kind = 'payment' AND status = 'active';
CREATE UNIQUE INDEX idx_bill_app_entry ON bill_applications(entry_id) WHERE entry_id IS NOT NULL;
CREATE INDEX idx_bill_app_bill ON bill_applications(bill_id);
CREATE INDEX idx_bill_app_source ON bill_applications(source_id);

CREATE TABLE vendor_refunds(
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  vendor_id TEXT NOT NULL REFERENCES vendors(id),
  date TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('prepayment','vendor_credit')),
  source_id TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount > 0),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  method TEXT NOT NULL CHECK(method IN ('cash','check','card','transfer','other')),
  reference TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('posted','voided')),
  entry_id TEXT NOT NULL REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  voided_at TEXT, voided_by TEXT REFERENCES users(id), void_reason TEXT);
CREATE UNIQUE INDEX idx_vendor_refunds_entry ON vendor_refunds(entry_id);

CREATE INDEX idx_bills_vendor ON bills(vendor_id);
CREATE INDEX idx_bill_payments_vendor ON bill_payments(vendor_id);
CREATE INDEX idx_vendor_credits_vendor ON vendor_credits(vendor_id);

-- ===================================================================== views: the single definition of every payables balance
CREATE VIEW counted_bill_applications AS
  SELECT a.* FROM bill_applications a
  WHERE a.status = 'active' AND (a.kind <> 'payment' OR EXISTS (SELECT 1 FROM bill_payments p WHERE p.id = a.source_id AND p.status = 'posted'));

CREATE VIEW bill_balances AS
  SELECT bill_id, vendor_id, total, applied, total - applied AS balance FROM (
    SELECT b.id AS bill_id, b.vendor_id, b.total,
      COALESCE((SELECT SUM(amount) FROM counted_bill_applications WHERE bill_id = b.id), 0) AS applied
    FROM bills b WHERE b.status = 'posted');

CREATE VIEW bill_payment_remainders AS
  SELECT payment_id, vendor_id, amount, applied, refunded, amount - applied - refunded AS remainder FROM (
    SELECT p.id AS payment_id, p.vendor_id, p.amount,
      COALESCE((SELECT SUM(amount) FROM counted_bill_applications WHERE source_id = p.id AND kind IN ('payment','prepayment')), 0) AS applied,
      COALESCE((SELECT SUM(amount) FROM vendor_refunds WHERE source_kind = 'prepayment' AND source_id = p.id AND status = 'posted'), 0) AS refunded
    FROM bill_payments p WHERE p.status = 'posted');

CREATE VIEW vendor_credit_remainders AS
  SELECT vendor_credit_id, vendor_id, total, applied, refunded, total - applied - refunded AS remainder FROM (
    SELECT c.id AS vendor_credit_id, c.vendor_id, c.total,
      COALESCE((SELECT SUM(amount) FROM counted_bill_applications WHERE source_id = c.id AND kind = 'vendor_credit'), 0) AS applied,
      COALESCE((SELECT SUM(amount) FROM vendor_refunds WHERE source_kind = 'vendor_credit' AND source_id = c.id AND status = 'posted'), 0) AS refunded
    FROM vendor_credits c WHERE c.status = 'posted');

-- ===================================================================== journal rules, extended for the new document kinds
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

-- Receivables, customer deposits, payables and vendor prepayments belong to the documents. Nothing else may touch them.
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

-- Something the sales documents were missing: a credit or payment cannot be applied before its own date.
CREATE TRIGGER applications_not_before_source BEFORE INSERT ON applications
WHEN NEW.date < COALESCE(
  CASE NEW.kind WHEN 'credit_memo' THEN (SELECT date FROM credit_memos WHERE id = NEW.source_id)
                ELSE (SELECT date FROM payments WHERE id = NEW.source_id) END, '')
BEGIN SELECT RAISE(ABORT, 'an application cannot be dated before the payment or credit memo it comes from'); END;

-- ===================================================================== settings rules
CREATE TRIGGER settings_payables_valid_update BEFORE UPDATE ON company_settings
BEGIN
  SELECT RAISE(ABORT, 'document prefixes may use up to 10 letters, digits, dots or dashes')
    WHERE NEW.bill_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.bill_prefix) > 10
       OR NEW.bill_payment_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.bill_payment_prefix) > 10
       OR NEW.vendor_credit_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.vendor_credit_prefix) > 10
       OR NEW.vendor_refund_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.vendor_refund_prefix) > 10;
  SELECT RAISE(ABORT, 'the accounts payable account must be an active liability account')
    WHERE NEW.payables_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.payables_account_id AND type = 'liability' AND archived = 0);
  SELECT RAISE(ABORT, 'the vendor prepayments account must be an active asset account')
    WHERE NEW.prepayments_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.prepayments_account_id AND type = 'asset' AND archived = 0);
  SELECT RAISE(ABORT, 'receivables, deposits, payables, prepayments, bad debt and retained earnings must be six different accounts')
    WHERE NEW.payables_account_id IN (NEW.receivables_account_id, NEW.deposits_account_id, NEW.bad_debt_account_id, NEW.retained_earnings_account_id, NEW.prepayments_account_id)
       OR NEW.prepayments_account_id IN (NEW.receivables_account_id, NEW.deposits_account_id, NEW.bad_debt_account_id, NEW.retained_earnings_account_id);
END;
CREATE TRIGGER settings_payables_accounts_locked BEFORE UPDATE OF payables_account_id, prepayments_account_id ON company_settings
WHEN ((NEW.payables_account_id IS NOT OLD.payables_account_id AND OLD.payables_account_id IS NOT NULL)
   OR (NEW.prepayments_account_id IS NOT OLD.prepayments_account_id AND OLD.prepayments_account_id IS NOT NULL))
  AND (EXISTS (SELECT 1 FROM bills) OR EXISTS (SELECT 1 FROM vendor_credits) OR EXISTS (SELECT 1 FROM bill_payments) OR EXISTS (SELECT 1 FROM vendor_refunds))
BEGIN SELECT RAISE(ABORT, 'the payables and vendor prepayments accounts cannot change once purchase documents exist'); END;
CREATE TRIGGER settings_decimals_keep_open_payables BEFORE UPDATE OF amount_decimals ON company_settings
WHEN NEW.amount_decimals < OLD.amount_decimals AND (
  EXISTS (SELECT 1 FROM bill_balances WHERE balance % ${STEP('NEW.amount_decimals')} <> 0)
  OR EXISTS (SELECT 1 FROM bill_payment_remainders WHERE remainder % ${STEP('NEW.amount_decimals')} <> 0)
  OR EXISTS (SELECT 1 FROM vendor_credit_remainders WHERE remainder % ${STEP('NEW.amount_decimals')} <> 0))
BEGIN SELECT RAISE(ABORT, 'open bills, payments or vendor credits have amounts finer than that; settle them first or keep the current decimal places'); END;

-- Accounts the payables settings and documents depend on cannot be archived, retyped or deleted.
CREATE TRIGGER accounts_payables_stay_active BEFORE UPDATE OF archived ON accounts
WHEN NEW.archived = 1 AND EXISTS (SELECT 1 FROM company_settings WHERE OLD.id IN (payables_account_id, prepayments_account_id))
BEGIN SELECT RAISE(ABORT, 'this account is used by the payables settings; change those first'); END;
CREATE TRIGGER accounts_payables_keep_type BEFORE UPDATE OF type ON accounts
WHEN NEW.type <> OLD.type AND (
  EXISTS (SELECT 1 FROM company_settings WHERE OLD.id IN (payables_account_id, prepayments_account_id))
  OR EXISTS (SELECT 1 FROM bill_lines WHERE account_id = OLD.id) OR EXISTS (SELECT 1 FROM vendor_credit_lines WHERE account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM bill_payments WHERE account_id = OLD.id) OR EXISTS (SELECT 1 FROM vendor_refunds WHERE account_id = OLD.id))
BEGIN SELECT RAISE(ABORT, 'this account is used by payables settings or documents and must keep its type'); END;
CREATE TRIGGER accounts_no_delete_when_referenced_payables BEFORE DELETE ON accounts
WHEN EXISTS (SELECT 1 FROM company_settings WHERE OLD.id IN (payables_account_id, prepayments_account_id))
  OR EXISTS (SELECT 1 FROM bill_lines WHERE account_id = OLD.id) OR EXISTS (SELECT 1 FROM vendor_credit_lines WHERE account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM bill_payments WHERE account_id = OLD.id) OR EXISTS (SELECT 1 FROM vendor_refunds WHERE account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'this account is in use by the payables settings or a document and cannot be deleted'); END;

-- ===================================================================== vendors
CREATE TRIGGER vendors_no_delete_with_documents BEFORE DELETE ON vendors
WHEN EXISTS (SELECT 1 FROM bills WHERE vendor_id = OLD.id) OR EXISTS (SELECT 1 FROM vendor_credits WHERE vendor_id = OLD.id)
  OR EXISTS (SELECT 1 FROM bill_payments WHERE vendor_id = OLD.id) OR EXISTS (SELECT 1 FROM vendor_refunds WHERE vendor_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'a vendor with documents cannot be deleted; archive the vendor instead'); END;
CREATE TRIGGER vendors_valid_insert BEFORE INSERT ON vendors
BEGIN
  SELECT RAISE(ABORT, 'the vendor name must be 1 to 120 characters') WHERE length(trim(NEW.name)) = 0 OR length(NEW.name) > 120;
  SELECT RAISE(ABORT, 'a vendor detail is too long')
    WHERE length(NEW.email) > 200 OR length(NEW.phone) > 40 OR length(NEW.address) > 400 OR length(NEW.tax_id) > 40 OR length(NEW.notes) > 2000;
END;
CREATE TRIGGER vendors_valid_update BEFORE UPDATE OF name, email, phone, address, tax_id, notes ON vendors
BEGIN
  SELECT RAISE(ABORT, 'the vendor name must be 1 to 120 characters') WHERE length(trim(NEW.name)) = 0 OR length(NEW.name) > 120;
  SELECT RAISE(ABORT, 'a vendor detail is too long')
    WHERE length(NEW.email) > 200 OR length(NEW.phone) > 40 OR length(NEW.address) > 400 OR length(NEW.tax_id) > 40 OR length(NEW.notes) > 2000;
END;
CREATE TRIGGER vendors_archive_needs_zero BEFORE UPDATE OF archived ON vendors
WHEN NEW.archived = 1 AND OLD.archived = 0 AND (
  EXISTS (SELECT 1 FROM bill_balances WHERE vendor_id = OLD.id AND balance > 0)
  OR EXISTS (SELECT 1 FROM bill_payment_remainders WHERE vendor_id = OLD.id AND remainder > 0)
  OR EXISTS (SELECT 1 FROM vendor_credit_remainders WHERE vendor_id = OLD.id AND remainder > 0)
  OR EXISTS (SELECT 1 FROM bills WHERE vendor_id = OLD.id AND status = 'draft')
  OR EXISTS (SELECT 1 FROM vendor_credits WHERE vendor_id = OLD.id AND status = 'draft'))
BEGIN SELECT RAISE(ABORT, 'a vendor can only be archived when nothing is owed either way and no drafts remain'); END;

${purchaseDocument({
  table: 'bills', lines: 'bill_lines', fk: 'bill_id', source: 'bill', label: 'bill', numberLabel: 'bill', dateCol: 'bill_date', apSide: 'credit',
  frozen: ['id', 'number', 'vendor_id', 'bill_date', 'due_date', 'vendor_ref', 'memo', 'amount_decimals', 'total', 'entry_id', 'created_by', 'created_at', 'posted_at', 'posted_by'],
  extraInsert: `SELECT RAISE(ABORT, 'the due date cannot be before the bill date') WHERE NEW.due_date < NEW.bill_date;`,
  voidDependents: `SELECT RAISE(ABORT, 'a bill with payments or credits applied cannot be voided; void or unapply those first')
    WHERE EXISTS (SELECT 1 FROM counted_bill_applications WHERE bill_id = OLD.id);`,
})}

${purchaseDocument({
  table: 'vendor_credits', lines: 'vendor_credit_lines', fk: 'vendor_credit_id', source: 'vendor_credit', label: 'vendor credit', numberLabel: 'vendor credit', dateCol: 'date', apSide: 'debit',
  frozen: ['id', 'number', 'vendor_id', 'date', 'related_bill_id', 'vendor_ref', 'memo', 'amount_decimals', 'total', 'entry_id', 'created_by', 'created_at', 'posted_at', 'posted_by'],
  extraInsert: `SELECT RAISE(ABORT, 'the related bill must be a posted bill of the same vendor')
    WHERE NEW.related_bill_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM bills WHERE id = NEW.related_bill_id AND status = 'posted' AND vendor_id = NEW.vendor_id);`,
  voidDependents: `SELECT RAISE(ABORT, 'a vendor credit that has been applied or refunded cannot be voided; void those first')
    WHERE EXISTS (SELECT 1 FROM counted_bill_applications WHERE kind = 'vendor_credit' AND source_id = OLD.id)
       OR EXISTS (SELECT 1 FROM vendor_refunds WHERE source_kind = 'vendor_credit' AND source_id = OLD.id AND status = 'posted');`,
})}

-- ===================================================================== bill payments
CREATE TRIGGER bill_payments_insert_valid BEFORE INSERT ON bill_payments
BEGIN
  SELECT RAISE(ABORT, 'a new payment must be a draft without a number or journal entry')
    WHERE NEW.status <> 'draft' OR NEW.number IS NOT NULL OR NEW.entry_id IS NOT NULL OR NEW.void_entry_id IS NOT NULL OR NEW.posted_at IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
  SELECT RAISE(ABORT, 'the reference is too long') WHERE length(NEW.reference) > 60;
  SELECT RAISE(ABORT, 'the payment date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  SELECT RAISE(ABORT, 'an amount is too large') WHERE NEW.amount > ${MAX_AMOUNT};
  SELECT RAISE(ABORT, 'the vendor is archived') WHERE EXISTS (SELECT 1 FROM vendors WHERE id = NEW.vendor_id AND archived = 1);
  SELECT RAISE(ABORT, 'money must be paid from an active asset account such as a bank or cash account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'asset' AND archived = 0 AND ${NOT_CONTROL('id')});
END;
CREATE TRIGGER bill_payments_draft_edit BEFORE UPDATE ON bill_payments
WHEN OLD.status = 'draft' AND NEW.status = 'draft'
BEGIN
  SELECT RAISE(ABORT, 'a draft payment has no number or journal entry yet')
    WHERE NEW.number IS NOT NULL OR NEW.entry_id IS NOT NULL OR NEW.void_entry_id IS NOT NULL OR NEW.posted_at IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
  SELECT RAISE(ABORT, 'the reference is too long') WHERE length(NEW.reference) > 60;
  SELECT RAISE(ABORT, 'the payment date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  SELECT RAISE(ABORT, 'an amount is too large') WHERE NEW.amount > ${MAX_AMOUNT};
  SELECT RAISE(ABORT, 'the vendor is archived') WHERE EXISTS (SELECT 1 FROM vendors WHERE id = NEW.vendor_id AND archived = 1);
  SELECT RAISE(ABORT, 'money must be paid from an active asset account such as a bank or cash account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'asset' AND archived = 0 AND ${NOT_CONTROL('id')});
END;
CREATE TRIGGER bill_payments_transitions BEFORE UPDATE ON bill_payments
WHEN NOT ((OLD.status = 'draft' AND NEW.status IN ('draft', 'posted')) OR (OLD.status = 'posted' AND NEW.status IN ('posted', 'voided')))
BEGIN SELECT RAISE(ABORT, 'this payment cannot move to that status'); END;
CREATE TRIGGER bill_payments_frozen BEFORE UPDATE ON bill_payments
WHEN OLD.status = 'posted' AND NEW.status IN ('posted', 'voided')
  AND (${changed(['id', 'number', 'vendor_id', 'date', 'method', 'reference', 'memo', 'account_id', 'amount', 'entry_id', 'created_by', 'created_at', 'posted_at', 'posted_by'])})
BEGIN SELECT RAISE(ABORT, 'a posted payment cannot be changed; void it instead'); END;
CREATE TRIGGER bill_payments_voided_frozen BEFORE UPDATE ON bill_payments
WHEN OLD.status = 'voided'
BEGIN SELECT RAISE(ABORT, 'a voided payment cannot be changed'); END;
CREATE TRIGGER bill_payments_posted_no_unvoid BEFORE UPDATE ON bill_payments
WHEN OLD.status = 'posted' AND NEW.status = 'posted' AND (NEW.void_entry_id IS NOT OLD.void_entry_id OR NEW.voided_at IS NOT OLD.voided_at OR NEW.voided_by IS NOT OLD.voided_by OR NEW.void_reason IS NOT OLD.void_reason)
BEGIN SELECT RAISE(ABORT, 'void details can only be set by voiding'); END;
CREATE TRIGGER bill_payments_post_rules BEFORE UPDATE ON bill_payments
WHEN OLD.status = 'draft' AND NEW.status = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'a posted payment must have a number') WHERE NEW.number IS NULL;
  SELECT RAISE(ABORT, 'payment numbers must be sequential with no gaps') WHERE NEW.number <> COALESCE((SELECT MAX(number) FROM bill_payments), 0) + 1;
  SELECT RAISE(ABORT, 'the vendor is archived') WHERE EXISTS (SELECT 1 FROM vendors WHERE id = NEW.vendor_id AND archived = 1);
  SELECT RAISE(ABORT, 'money must be paid from an active asset account such as a bank or cash account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'asset' AND archived = 0 AND ${NOT_CONTROL('id')});
  SELECT RAISE(ABORT, 'the allocations add up to more than the payment')
    WHERE (SELECT COALESCE(SUM(amount), 0) FROM bill_applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active') > NEW.amount;
  SELECT RAISE(ABORT, 'an allocation points at a bill that is not posted')
    WHERE EXISTS (SELECT 1 FROM bill_applications a WHERE a.kind = 'payment' AND a.source_id = OLD.id AND a.status = 'active'
                  AND NOT EXISTS (SELECT 1 FROM bill_balances b WHERE b.bill_id = a.bill_id));
  SELECT RAISE(ABORT, 'an allocation is more than what the bill still owes')
    WHERE EXISTS (SELECT 1 FROM bill_applications a JOIN bill_balances b ON b.bill_id = a.bill_id
                  WHERE a.kind = 'payment' AND a.source_id = OLD.id AND a.status = 'active' AND a.amount > b.balance);
  SELECT RAISE(ABORT, 'allocations must be dated like the payment')
    WHERE EXISTS (SELECT 1 FROM bill_applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active' AND date <> NEW.date);
  SELECT RAISE(ABORT, 'a posted payment needs its own posted journal entry') WHERE ${ENTRY_EXISTS('entry_id', 'bill_payment', 'NEW.date')};
  SELECT RAISE(ABORT, 'the journal entry does not match the payment')
    WHERE (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id AND credit > 0) <> 1
       OR COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = NEW.account_id), 0) <> NEW.amount
       OR COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AP}), 0)
          <> (SELECT COALESCE(SUM(amount), 0) FROM bill_applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active')
       OR COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${PRE}), 0)
          <> NEW.amount - (SELECT COALESCE(SUM(amount), 0) FROM bill_applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active')
       OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id) <>
          1 + (SELECT COUNT(*) FROM (SELECT 1 FROM bill_applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active' LIMIT 1))
            + (CASE WHEN NEW.amount > (SELECT COALESCE(SUM(amount), 0) FROM bill_applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active') THEN 1 ELSE 0 END);
  SELECT RAISE(ABORT, 'that journal entry already belongs to another payment') WHERE EXISTS (SELECT 1 FROM bill_payments WHERE entry_id = NEW.entry_id AND id <> OLD.id);
  SELECT RAISE(ABORT, 'posting details are missing') WHERE NEW.posted_at IS NULL OR NEW.posted_by IS NULL;
END;
CREATE TRIGGER bill_payments_void_rules BEFORE UPDATE ON bill_payments
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
BEGIN
  SELECT RAISE(ABORT, 'a void needs its own reversing journal entry, dated on or after the payment')
    WHERE ${VOID_ENTRY_OK('void_entry_id', 'entry_id', 'OLD.date')};
  SELECT RAISE(ABORT, 'void details are missing')
    WHERE NEW.voided_at IS NULL OR NEW.voided_by IS NULL OR NEW.void_reason IS NULL OR length(trim(NEW.void_reason)) < 3;
  SELECT RAISE(ABORT, 'a payment whose balance was applied or refunded cannot be voided; void those first')
    WHERE EXISTS (SELECT 1 FROM counted_bill_applications WHERE kind = 'prepayment' AND source_id = OLD.id)
       OR EXISTS (SELECT 1 FROM vendor_refunds WHERE source_kind = 'prepayment' AND source_id = OLD.id AND status = 'posted');
END;
CREATE TRIGGER bill_payments_no_delete_posted BEFORE DELETE ON bill_payments
WHEN OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'a posted payment cannot be deleted; void it instead'); END;
CREATE UNIQUE INDEX idx_bill_payments_entry ON bill_payments(entry_id) WHERE entry_id IS NOT NULL;
CREATE UNIQUE INDEX idx_bill_payments_void_entry ON bill_payments(void_entry_id) WHERE void_entry_id IS NOT NULL;

-- ===================================================================== applications of payments, vendor credits and prepayments to bills
CREATE TRIGGER bill_applications_insert_rules BEFORE INSERT ON bill_applications
BEGIN
  SELECT RAISE(ABORT, 'a new application must be active') WHERE NEW.status <> 'active' OR NEW.void_entry_id IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'the date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  SELECT RAISE(ABORT, 'the bill must be posted') WHERE NOT EXISTS (SELECT 1 FROM bills WHERE id = NEW.bill_id AND status = 'posted');
  SELECT RAISE(ABORT, 'the amount is more than the bill still owes')
    WHERE NEW.amount > COALESCE((SELECT balance FROM bill_balances WHERE bill_id = NEW.bill_id), 0);
  SELECT RAISE(ABORT, 'nothing can be applied to a bill before its date')
    WHERE NEW.date < (SELECT bill_date FROM bills WHERE id = NEW.bill_id);
  SELECT RAISE(ABORT, 'the payment, vendor credit or prepayment must belong to the same vendor and be in the right state')
    WHERE (NEW.kind = 'payment' AND NOT EXISTS (SELECT 1 FROM bill_payments p WHERE p.id = NEW.source_id AND p.status = 'draft'
             AND p.vendor_id = (SELECT vendor_id FROM bills WHERE id = NEW.bill_id)))
       OR (NEW.kind = 'prepayment' AND NOT EXISTS (SELECT 1 FROM bill_payments p WHERE p.id = NEW.source_id AND p.status = 'posted'
             AND p.vendor_id = (SELECT vendor_id FROM bills WHERE id = NEW.bill_id)))
       OR (NEW.kind = 'vendor_credit' AND NOT EXISTS (SELECT 1 FROM vendor_credits c WHERE c.id = NEW.source_id AND c.status = 'posted'
             AND c.vendor_id = (SELECT vendor_id FROM bills WHERE id = NEW.bill_id)));
  SELECT RAISE(ABORT, 'an application cannot be dated before the payment or vendor credit it comes from')
    WHERE NEW.date < COALESCE(CASE NEW.kind WHEN 'vendor_credit' THEN (SELECT date FROM vendor_credits WHERE id = NEW.source_id)
                                            ELSE (SELECT date FROM bill_payments WHERE id = NEW.source_id) END, '');
  SELECT RAISE(ABORT, 'the allocations add up to more than the payment')
    WHERE NEW.kind = 'payment' AND (SELECT COALESCE(SUM(amount), 0) FROM bill_applications WHERE kind = 'payment' AND source_id = NEW.source_id AND status = 'active') + NEW.amount
          > (SELECT amount FROM bill_payments WHERE id = NEW.source_id);
  SELECT RAISE(ABORT, 'the amount is more than the unapplied balance of the payment')
    WHERE NEW.kind = 'prepayment' AND NEW.amount > COALESCE((SELECT remainder FROM bill_payment_remainders WHERE payment_id = NEW.source_id), 0);
  SELECT RAISE(ABORT, 'the amount is more than the unapplied balance of the vendor credit')
    WHERE NEW.kind = 'vendor_credit' AND NEW.amount > COALESCE((SELECT remainder FROM vendor_credit_remainders WHERE vendor_credit_id = NEW.source_id), 0);
  SELECT RAISE(ABORT, 'only applying a payment balance has its own journal entry') WHERE NEW.kind <> 'prepayment' AND NEW.entry_id IS NOT NULL;
  SELECT RAISE(ABORT, 'applying a payment balance needs its own posted journal entry')
    WHERE NEW.kind = 'prepayment' AND (
      NEW.entry_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = NEW.entry_id AND e.status = 'posted' AND e.source = 'prepayment_application' AND e.date = NEW.date AND e.reversal_of IS NULL)
      OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id) <> 2
      OR COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AP}), 0) <> NEW.amount
      OR COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${PRE}), 0) <> NEW.amount);
END;
CREATE TRIGGER bill_applications_frozen BEFORE UPDATE ON bill_applications
WHEN NOT (OLD.status = 'active' AND NEW.status = 'voided' AND NEW.id IS OLD.id AND NEW.kind IS OLD.kind AND NEW.source_id IS OLD.source_id
  AND NEW.bill_id IS OLD.bill_id AND NEW.amount IS OLD.amount AND NEW.date IS OLD.date AND NEW.entry_id IS OLD.entry_id
  AND NEW.created_by IS OLD.created_by AND NEW.created_at IS OLD.created_at)
BEGIN SELECT RAISE(ABORT, 'an application can only be voided, never changed'); END;
CREATE TRIGGER bill_applications_void_rules BEFORE UPDATE ON bill_applications
WHEN OLD.status = 'active' AND NEW.status = 'voided'
BEGIN
  SELECT RAISE(ABORT, 'void details are missing') WHERE NEW.voided_at IS NULL OR NEW.voided_by IS NULL;
  SELECT RAISE(ABORT, 'a payment''s own allocations go away only when the payment is voided') WHERE OLD.kind = 'payment';
  SELECT RAISE(ABORT, 'unapplying a payment balance needs a reversing journal entry')
    WHERE OLD.kind = 'prepayment' AND (NEW.void_entry_id IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.void_entry_id AND status = 'posted' AND source = 'void' AND reversal_of = OLD.entry_id));
  SELECT RAISE(ABORT, 'only applications of a payment balance have a void entry') WHERE OLD.kind <> 'prepayment' AND NEW.void_entry_id IS NOT NULL;
END;
CREATE TRIGGER bill_applications_no_delete BEFORE DELETE ON bill_applications
WHEN NOT (OLD.kind = 'payment' AND EXISTS (SELECT 1 FROM bill_payments WHERE id = OLD.source_id AND status = 'draft'))
BEGIN SELECT RAISE(ABORT, 'applications cannot be deleted'); END;

-- ===================================================================== vendor refunds (the vendor gives money back to us)
CREATE TRIGGER vendor_refunds_insert_rules BEFORE INSERT ON vendor_refunds
BEGIN
  SELECT RAISE(ABORT, 'a new refund must be posted without void details') WHERE NEW.status <> 'posted' OR NEW.void_entry_id IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'refund numbers must be sequential with no gaps') WHERE NEW.number <> COALESCE((SELECT MAX(number) FROM vendor_refunds), 0) + 1;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
  SELECT RAISE(ABORT, 'the reference is too long') WHERE length(NEW.reference) > 60;
  SELECT RAISE(ABORT, 'the refund date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  SELECT RAISE(ABORT, 'an amount is too large') WHERE NEW.amount > ${MAX_AMOUNT};
  SELECT RAISE(ABORT, 'the vendor is archived') WHERE EXISTS (SELECT 1 FROM vendors WHERE id = NEW.vendor_id AND archived = 1);
  SELECT RAISE(ABORT, 'money must go into an active asset account such as a bank or cash account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'asset' AND archived = 0 AND ${NOT_CONTROL('id')});
  SELECT RAISE(ABORT, 'the refund is more than the unapplied balance, or belongs to another vendor')
    WHERE (NEW.source_kind = 'prepayment' AND NEW.amount > COALESCE((SELECT remainder FROM bill_payment_remainders WHERE payment_id = NEW.source_id AND vendor_id = NEW.vendor_id), 0))
       OR (NEW.source_kind = 'vendor_credit' AND NEW.amount > COALESCE((SELECT remainder FROM vendor_credit_remainders WHERE vendor_credit_id = NEW.source_id AND vendor_id = NEW.vendor_id), 0));
  SELECT RAISE(ABORT, 'a refund cannot be dated before what it refunds')
    WHERE (NEW.source_kind = 'prepayment' AND NEW.date < (SELECT date FROM bill_payments WHERE id = NEW.source_id))
       OR (NEW.source_kind = 'vendor_credit' AND NEW.date < (SELECT date FROM vendor_credits WHERE id = NEW.source_id));
  SELECT RAISE(ABORT, 'a refund needs its own posted journal entry')
    WHERE NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND status = 'posted' AND source = 'vendor_refund' AND date = NEW.date AND reversal_of IS NULL)
       OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id) <> 2
       OR COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = NEW.account_id), 0) <> NEW.amount
       OR (NEW.source_kind = 'prepayment' AND COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${PRE}), 0) <> NEW.amount)
       OR (NEW.source_kind = 'vendor_credit' AND COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AP}), 0) <> NEW.amount);
END;
CREATE TRIGGER vendor_refunds_frozen BEFORE UPDATE ON vendor_refunds
WHEN OLD.status = 'voided' OR NOT (OLD.status = 'posted' AND NEW.status = 'voided' AND NOT (${changed(['id', 'number', 'vendor_id', 'date', 'source_kind', 'source_id', 'amount', 'account_id', 'method', 'reference', 'memo', 'entry_id', 'created_by', 'created_at'])}))
BEGIN SELECT RAISE(ABORT, 'a refund can only be voided, never changed'); END;
CREATE TRIGGER vendor_refunds_void_rules BEFORE UPDATE ON vendor_refunds
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
BEGIN
  SELECT RAISE(ABORT, 'a void needs its own reversing journal entry, dated on or after the refund') WHERE ${VOID_ENTRY_OK('void_entry_id', 'entry_id', 'OLD.date')};
  SELECT RAISE(ABORT, 'void details are missing') WHERE NEW.voided_at IS NULL OR NEW.voided_by IS NULL OR NEW.void_reason IS NULL OR length(trim(NEW.void_reason)) < 3;
END;
CREATE TRIGGER vendor_refunds_no_delete BEFORE DELETE ON vendor_refunds BEGIN SELECT RAISE(ABORT, 'a refund cannot be deleted; void it instead'); END;
`;
