// The database design for sales: customers, tax rates, invoices, credit memos, payments, applications,
// refunds and write-offs. Every rule the engine checks is enforced here too, so no single layer is trusted.
//
// Two conventions:
//  - Money is stored as whole internal units (1/1,000,000), exactly like journal lines.
//  - A posted document is frozen. The only change allowed afterwards is voiding it, and a void needs its own reversing
//    journal entry. Document numbers are assigned at posting and are sequential with no gaps.

/** Smallest unit allowed for a decimal-places setting, as SQL (0 places -> 1,000,000 units, 2 places -> 10,000 ...). */
const STEP = (dec: string) =>
  `(CASE ${dec} WHEN 0 THEN 1000000 WHEN 1 THEN 100000 WHEN 2 THEN 10000 WHEN 3 THEN 1000 WHEN 4 THEN 100 WHEN 5 THEN 10 ELSE 1 END)`;

/** Rules every document line must satisfy, on the way in and when edited. */
const LINE_RULES = `
  SELECT RAISE(ABORT, 'the description must be 1 to 200 characters') WHERE length(trim(NEW.description)) = 0 OR length(NEW.description) > 200;
  SELECT RAISE(ABORT, 'a line needs an active revenue account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.revenue_account_id AND type = 'revenue' AND archived = 0);
  SELECT RAISE(ABORT, 'the line tax does not match its tax rate')
    WHERE (NEW.tax_rate_id IS NULL AND (NEW.tax_rate_ppm <> 0 OR NEW.tax <> 0))
       OR (NEW.tax_rate_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM tax_rates WHERE id = NEW.tax_rate_id AND archived = 0 AND rate_ppm = NEW.tax_rate_ppm));
  SELECT RAISE(ABORT, 'an amount is too large') WHERE NEW.quantity > 1000000000000000000 OR NEW.unit_price > 1000000000000000000 OR NEW.net > 1000000000000000000 OR NEW.tax > 1000000000000000000;`;

const DOC_SOURCES = `'invoice', 'payment', 'credit_memo', 'deposit_application', 'refund', 'write_off'`;
const ALL_SOURCES = `'manual', 'reversal', 'year_end_close', 'void', ${DOC_SOURCES}`;
const AR = `(SELECT receivables_account_id FROM company_settings)`;
const DEP = `(SELECT deposits_account_id FROM company_settings)`;
const BAD = `(SELECT bad_debt_account_id FROM company_settings)`;
const MAX_AMOUNT = '1000000000000000000';

/** "NEW.x IS NOT OLD.x OR ..." for every column that must never change. */
const changed = (cols: string[]) => cols.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ');

export const realDate = (col: string) =>
  `(NEW.${col} NOT GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' OR date(NEW.${col}) IS NOT NEW.${col})`;

/** Rules for an entry that a document posts: it must exist, be posted, have the right source and date, and be unique. */
const ENTRY_EXISTS = (entry: string, source: string, date: string) =>
  `NEW.${entry} IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.${entry} AND status = 'posted' AND source = '${source}' AND date = ${date} AND reversal_of IS NULL)`;
const VOID_ENTRY_OK = (voidEntry: string, origEntry: string, notBefore: string) =>
  `NEW.${voidEntry} IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.${voidEntry} AND status = 'posted' AND source = 'void' AND reversal_of = OLD.${origEntry} AND date >= ${notBefore})`;

/** Triggers shared by invoices and credit memos (a header table plus a lines table). */
function salesDocument(c: {
  table: string; lines: string; fk: string; source: string; label: string; numberLabel: string;
  dateCol: string; frozen: string[]; arSide: 'debit' | 'credit'; extraInsert?: string; extraPostRules?: string; voidDependents: string;
}) {
  const t = c.table;
  const otherSide = c.arSide === 'debit' ? 'credit' : 'debit';
  return `
CREATE TRIGGER ${t}_insert_valid BEFORE INSERT ON ${t}
BEGIN
  SELECT RAISE(ABORT, 'a new ${c.label} must be a draft without a number or journal entry')
    WHERE NEW.status <> 'draft' OR NEW.number IS NOT NULL OR NEW.entry_id IS NOT NULL OR NEW.void_entry_id IS NOT NULL
       OR NEW.posted_at IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
  SELECT RAISE(ABORT, 'the reference is too long') WHERE length(NEW.reference) > 60;
  SELECT RAISE(ABORT, 'the ${c.label} date must be a real date written YYYY-MM-DD') WHERE ${realDate(c.dateCol)};
  SELECT RAISE(ABORT, 'the customer is archived') WHERE EXISTS (SELECT 1 FROM customers WHERE id = NEW.customer_id AND archived = 1);
  ${c.extraInsert ?? ''}
END;

-- Only these moves are possible: draft -> posted, posted -> voided. Anything else is refused.
CREATE TRIGGER ${t}_transitions BEFORE UPDATE ON ${t}
WHEN NOT ((OLD.status = 'draft' AND NEW.status IN ('draft', 'posted')) OR (OLD.status = 'posted' AND NEW.status IN ('posted', 'voided')))
BEGIN SELECT RAISE(ABORT, 'this ${c.label} cannot move to that status'); END;

CREATE TRIGGER ${t}_draft_edit BEFORE UPDATE ON ${t}
WHEN OLD.status = 'draft' AND NEW.status = 'draft'
BEGIN
  SELECT RAISE(ABORT, 'a draft ${c.label} has no number or journal entry yet')
    WHERE NEW.number IS NOT NULL OR NEW.entry_id IS NOT NULL OR NEW.void_entry_id IS NOT NULL OR NEW.posted_at IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
  SELECT RAISE(ABORT, 'the reference is too long') WHERE length(NEW.reference) > 60;
  SELECT RAISE(ABORT, 'the ${c.label} date must be a real date written YYYY-MM-DD') WHERE ${realDate(c.dateCol)};
  SELECT RAISE(ABORT, 'the customer is archived') WHERE EXISTS (SELECT 1 FROM customers WHERE id = NEW.customer_id AND archived = 1);
END;

-- A posted ${c.label} is frozen. Only the void details can be filled in.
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
  SELECT RAISE(ABORT, 'the ${c.label} totals do not match its lines')
    WHERE NEW.subtotal <> (SELECT COALESCE(SUM(net), 0) FROM ${c.lines} WHERE ${c.fk} = OLD.id)
       OR NEW.tax_total <> (SELECT COALESCE(SUM(tax), 0) FROM ${c.lines} WHERE ${c.fk} = OLD.id)
       OR NEW.total <> NEW.subtotal + NEW.tax_total;
  SELECT RAISE(ABORT, 'a ${c.label} total must be more than zero') WHERE NEW.total <= 0;
  SELECT RAISE(ABORT, 'amounts must respect the decimal places the ${c.label} was made with')
    WHERE NEW.subtotal % ${STEP('NEW.amount_decimals')} <> 0 OR NEW.tax_total % ${STEP('NEW.amount_decimals')} <> 0
       OR EXISTS (SELECT 1 FROM ${c.lines} WHERE ${c.fk} = OLD.id AND (net % ${STEP('NEW.amount_decimals')} <> 0 OR tax % ${STEP('NEW.amount_decimals')} <> 0));
  SELECT RAISE(ABORT, 'a posted ${c.label} must have a number') WHERE NEW.number IS NULL;
  SELECT RAISE(ABORT, '${c.numberLabel} numbers must be sequential with no gaps')
    WHERE NEW.number <> COALESCE((SELECT MAX(number) FROM ${t}), 0) + 1;
  SELECT RAISE(ABORT, 'lines must use active revenue accounts')
    WHERE EXISTS (SELECT 1 FROM ${c.lines} l JOIN accounts a ON a.id = l.revenue_account_id WHERE l.${c.fk} = OLD.id AND (a.type <> 'revenue' OR a.archived = 1));
  SELECT RAISE(ABORT, 'the customer is archived') WHERE EXISTS (SELECT 1 FROM customers WHERE id = NEW.customer_id AND archived = 1);
  SELECT RAISE(ABORT, 'a posted ${c.label} needs its own posted journal entry')
    WHERE ${ENTRY_EXISTS('entry_id', c.source, `NEW.${c.dateCol}`)};
  SELECT RAISE(ABORT, 'the journal entry does not match the ${c.label}')
    WHERE (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id AND ${c.arSide} > 0) <> 1
       OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id AND ${otherSide} > 0 AND account_id = ${AR}) > 0
       OR COALESCE((SELECT SUM(${c.arSide}) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AR}), 0) <> NEW.total;
  SELECT RAISE(ABORT, 'that journal entry already belongs to another ${c.label}')
    WHERE EXISTS (SELECT 1 FROM ${t} WHERE entry_id = NEW.entry_id AND id <> OLD.id);
  SELECT RAISE(ABORT, 'posting details are missing') WHERE NEW.posted_at IS NULL OR NEW.posted_by IS NULL;
  ${c.extraPostRules ?? ''}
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

-- Lines: the same checks whether a line is added or an existing draft line is edited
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

export const SALES_MIGRATION = `
-- ===================================================================== settings
ALTER TABLE company_settings ADD COLUMN receivables_account_id TEXT REFERENCES accounts(id);
ALTER TABLE company_settings ADD COLUMN deposits_account_id TEXT REFERENCES accounts(id);
ALTER TABLE company_settings ADD COLUMN bad_debt_account_id TEXT REFERENCES accounts(id);
ALTER TABLE company_settings ADD COLUMN invoice_prefix TEXT NOT NULL DEFAULT 'INV-';
ALTER TABLE company_settings ADD COLUMN payment_prefix TEXT NOT NULL DEFAULT 'PMT-';
ALTER TABLE company_settings ADD COLUMN credit_memo_prefix TEXT NOT NULL DEFAULT 'CM-';
ALTER TABLE company_settings ADD COLUMN refund_prefix TEXT NOT NULL DEFAULT 'RFD-';
ALTER TABLE company_settings ADD COLUMN writeoff_prefix TEXT NOT NULL DEFAULT 'WO-';
ALTER TABLE company_settings ADD COLUMN default_terms_days INTEGER NOT NULL DEFAULT 30 CHECK(default_terms_days BETWEEN 0 AND 365);

-- ===================================================================== customers and tax rates
CREATE TABLE customers(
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
CREATE UNIQUE INDEX idx_customers_name ON customers(lower(name));

CREATE TABLE tax_rates(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  rate_ppm INTEGER NOT NULL CHECK(rate_ppm BETWEEN 0 AND 1000000),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL REFERENCES users(id));
CREATE UNIQUE INDEX idx_tax_rates_name ON tax_rates(lower(name));

-- ===================================================================== invoices and credit memos
CREATE TABLE invoices(
  id TEXT PRIMARY KEY,
  number INTEGER UNIQUE,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  issue_date TEXT NOT NULL,
  due_date TEXT NOT NULL,
  reference TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('draft','posted','voided')),
  amount_decimals INTEGER NOT NULL CHECK(amount_decimals BETWEEN 0 AND 6),
  tax_rounding TEXT NOT NULL CHECK(tax_rounding IN ('line','document')),
  subtotal INTEGER NOT NULL DEFAULT 0 CHECK(subtotal >= 0),
  tax_total INTEGER NOT NULL DEFAULT 0 CHECK(tax_total >= 0),
  total INTEGER NOT NULL DEFAULT 0 CHECK(total >= 0),
  entry_id TEXT REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  posted_at TEXT, posted_by TEXT REFERENCES users(id),
  voided_at TEXT, voided_by TEXT REFERENCES users(id), void_reason TEXT,
  CHECK(due_date >= issue_date));
CREATE TABLE invoice_lines(
  id TEXT PRIMARY KEY,
  invoice_id TEXT NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  description TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity > 0),
  unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
  revenue_account_id TEXT NOT NULL REFERENCES accounts(id),
  tax_rate_id TEXT REFERENCES tax_rates(id),
  tax_rate_ppm INTEGER NOT NULL DEFAULT 0 CHECK(tax_rate_ppm BETWEEN 0 AND 1000000),
  net INTEGER NOT NULL CHECK(net >= 0),
  tax INTEGER NOT NULL DEFAULT 0 CHECK(tax >= 0),
  UNIQUE(invoice_id, line_no));

CREATE TABLE credit_memos(
  id TEXT PRIMARY KEY,
  number INTEGER UNIQUE,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  date TEXT NOT NULL,
  related_invoice_id TEXT REFERENCES invoices(id),
  reference TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('draft','posted','voided')),
  amount_decimals INTEGER NOT NULL CHECK(amount_decimals BETWEEN 0 AND 6),
  tax_rounding TEXT NOT NULL CHECK(tax_rounding IN ('line','document')),
  subtotal INTEGER NOT NULL DEFAULT 0 CHECK(subtotal >= 0),
  tax_total INTEGER NOT NULL DEFAULT 0 CHECK(tax_total >= 0),
  total INTEGER NOT NULL DEFAULT 0 CHECK(total >= 0),
  entry_id TEXT REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  posted_at TEXT, posted_by TEXT REFERENCES users(id),
  voided_at TEXT, voided_by TEXT REFERENCES users(id), void_reason TEXT);
CREATE TABLE credit_memo_lines(
  id TEXT PRIMARY KEY,
  credit_memo_id TEXT NOT NULL REFERENCES credit_memos(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  description TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK(quantity > 0),
  unit_price INTEGER NOT NULL CHECK(unit_price >= 0),
  revenue_account_id TEXT NOT NULL REFERENCES accounts(id),
  tax_rate_id TEXT REFERENCES tax_rates(id),
  tax_rate_ppm INTEGER NOT NULL DEFAULT 0 CHECK(tax_rate_ppm BETWEEN 0 AND 1000000),
  net INTEGER NOT NULL CHECK(net >= 0),
  tax INTEGER NOT NULL DEFAULT 0 CHECK(tax >= 0),
  UNIQUE(credit_memo_id, line_no));

-- ===================================================================== payments, applications, refunds, write-offs
CREATE TABLE payments(
  id TEXT PRIMARY KEY,
  number INTEGER UNIQUE,
  customer_id TEXT NOT NULL REFERENCES customers(id),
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

CREATE TABLE applications(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('payment','credit_memo','deposit')),
  source_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  amount INTEGER NOT NULL CHECK(amount > 0),
  date TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active','voided')),
  entry_id TEXT REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  voided_at TEXT, voided_by TEXT REFERENCES users(id));
CREATE UNIQUE INDEX idx_app_payment_pair ON applications(source_id, invoice_id) WHERE kind = 'payment' AND status = 'active';
CREATE UNIQUE INDEX idx_app_entry ON applications(entry_id) WHERE entry_id IS NOT NULL;
CREATE INDEX idx_app_invoice ON applications(invoice_id);
CREATE INDEX idx_app_source ON applications(source_id);

CREATE TABLE refunds(
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  customer_id TEXT NOT NULL REFERENCES customers(id),
  date TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK(source_kind IN ('payment','credit_memo')),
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
CREATE UNIQUE INDEX idx_refunds_entry ON refunds(entry_id);

CREATE TABLE write_offs(
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  date TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount > 0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('posted','voided')),
  entry_id TEXT NOT NULL REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  voided_at TEXT, voided_by TEXT REFERENCES users(id), void_reason TEXT);
CREATE UNIQUE INDEX idx_write_offs_entry ON write_offs(entry_id);

CREATE INDEX idx_invoices_customer ON invoices(customer_id);
CREATE INDEX idx_payments_customer ON payments(customer_id);
CREATE INDEX idx_credit_memos_customer ON credit_memos(customer_id);

-- ===================================================================== views: the single definition of every balance
-- Applications count only while active, and a payment's own allocations count only while that payment is posted.
CREATE VIEW counted_applications AS
  SELECT a.* FROM applications a
  WHERE a.status = 'active' AND (a.kind <> 'payment' OR EXISTS (SELECT 1 FROM payments p WHERE p.id = a.source_id AND p.status = 'posted'));

CREATE VIEW invoice_balances AS
  SELECT invoice_id, customer_id, total, applied, written_off, total - applied - written_off AS balance FROM (
    SELECT i.id AS invoice_id, i.customer_id, i.total,
      COALESCE((SELECT SUM(amount) FROM counted_applications WHERE invoice_id = i.id), 0) AS applied,
      COALESCE((SELECT SUM(amount) FROM write_offs WHERE invoice_id = i.id AND status = 'posted'), 0) AS written_off
    FROM invoices i WHERE i.status = 'posted');

CREATE VIEW payment_remainders AS
  SELECT payment_id, customer_id, amount, applied, refunded, amount - applied - refunded AS remainder FROM (
    SELECT p.id AS payment_id, p.customer_id, p.amount,
      COALESCE((SELECT SUM(amount) FROM counted_applications WHERE source_id = p.id AND kind IN ('payment','deposit')), 0) AS applied,
      COALESCE((SELECT SUM(amount) FROM refunds WHERE source_kind = 'payment' AND source_id = p.id AND status = 'posted'), 0) AS refunded
    FROM payments p WHERE p.status = 'posted');

CREATE VIEW credit_remainders AS
  SELECT credit_memo_id, customer_id, total, applied, refunded, total - applied - refunded AS remainder FROM (
    SELECT c.id AS credit_memo_id, c.customer_id, c.total,
      COALESCE((SELECT SUM(amount) FROM counted_applications WHERE source_id = c.id AND kind = 'credit_memo'), 0) AS applied,
      COALESCE((SELECT SUM(amount) FROM refunds WHERE source_kind = 'credit_memo' AND source_id = c.id AND status = 'posted'), 0) AS refunded
    FROM credit_memos c WHERE c.status = 'posted');

-- ===================================================================== journal rules for document entries
CREATE TRIGGER entries_source_valid BEFORE INSERT ON journal_entries
WHEN NEW.source NOT IN (${ALL_SOURCES})
BEGIN SELECT RAISE(ABORT, 'unknown journal entry source'); END;

-- Voids reverse document entries; ordinary reversals reverse everything else. Never the other way round.
CREATE TRIGGER entries_void_source BEFORE INSERT ON journal_entries
BEGIN
  SELECT RAISE(ABORT, 'a void entry must reverse a document entry')
    WHERE NEW.source = 'void' AND (NEW.reversal_of IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.reversal_of AND source IN (${DOC_SOURCES})));
  SELECT RAISE(ABORT, 'document entries are voided from their document, not reversed')
    WHERE NEW.reversal_of IS NOT NULL AND NEW.source <> 'void' AND EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.reversal_of AND source IN (${DOC_SOURCES}));
END;

-- Receivables and customer deposits belong to the sales documents. Nothing else may touch them.
CREATE TRIGGER lines_control_accounts BEFORE INSERT ON journal_lines
WHEN (NEW.account_id = ${AR} OR NEW.account_id = ${DEP})
  AND (SELECT source FROM journal_entries WHERE id = NEW.entry_id) NOT IN ('void', ${DOC_SOURCES})
BEGIN SELECT RAISE(ABORT, 'this account is maintained by invoices, payments and credit memos and cannot be used in other entries'); END;

CREATE TRIGGER lines_control_accounts_update BEFORE UPDATE OF account_id, entry_id ON journal_lines
WHEN (NEW.account_id = ${AR} OR NEW.account_id = ${DEP})
  AND (SELECT source FROM journal_entries WHERE id = NEW.entry_id) NOT IN ('void', ${DOC_SOURCES})
BEGIN SELECT RAISE(ABORT, 'this account is maintained by invoices, payments and credit memos and cannot be used in other entries'); END;

-- What an entry is, and what it reverses, is fixed when it is created.
CREATE TRIGGER entries_source_fixed BEFORE UPDATE OF source, reversal_of ON journal_entries
WHEN NEW.source IS NOT OLD.source OR NEW.reversal_of IS NOT OLD.reversal_of
BEGIN SELECT RAISE(ABORT, 'the source of an entry and what it reverses cannot change'); END;

-- ===================================================================== settings rules
CREATE TRIGGER settings_sales_valid_insert BEFORE INSERT ON company_settings
BEGIN
  SELECT RAISE(ABORT, 'document prefixes may use up to 10 letters, digits, dots or dashes')
    WHERE NEW.invoice_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.invoice_prefix) > 10
       OR NEW.payment_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.payment_prefix) > 10
       OR NEW.credit_memo_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.credit_memo_prefix) > 10
       OR NEW.refund_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.refund_prefix) > 10
       OR NEW.writeoff_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.writeoff_prefix) > 10;
END;
CREATE TRIGGER settings_sales_valid_update BEFORE UPDATE ON company_settings
BEGIN
  SELECT RAISE(ABORT, 'document prefixes may use up to 10 letters, digits, dots or dashes')
    WHERE NEW.invoice_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.invoice_prefix) > 10
       OR NEW.payment_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.payment_prefix) > 10
       OR NEW.credit_memo_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.credit_memo_prefix) > 10
       OR NEW.refund_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.refund_prefix) > 10
       OR NEW.writeoff_prefix GLOB '*[^A-Za-z0-9._-]*' OR length(NEW.writeoff_prefix) > 10;
  SELECT RAISE(ABORT, 'the accounts receivable account must be an active asset account')
    WHERE NEW.receivables_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.receivables_account_id AND type = 'asset' AND archived = 0);
  SELECT RAISE(ABORT, 'the customer deposits account must be an active liability account')
    WHERE NEW.deposits_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.deposits_account_id AND type = 'liability' AND archived = 0);
  SELECT RAISE(ABORT, 'the bad debt account must be an active expense account')
    WHERE NEW.bad_debt_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.bad_debt_account_id AND type = 'expense' AND archived = 0);
  SELECT RAISE(ABORT, 'receivables, customer deposits, bad debt and retained earnings must be four different accounts')
    WHERE NEW.receivables_account_id IN (NEW.deposits_account_id, NEW.bad_debt_account_id, NEW.retained_earnings_account_id)
       OR NEW.deposits_account_id IN (NEW.bad_debt_account_id, NEW.retained_earnings_account_id)
       OR NEW.bad_debt_account_id IN (NEW.retained_earnings_account_id);
END;
CREATE TRIGGER settings_sales_accounts_locked BEFORE UPDATE OF receivables_account_id, deposits_account_id ON company_settings
WHEN ((NEW.receivables_account_id IS NOT OLD.receivables_account_id AND OLD.receivables_account_id IS NOT NULL)
   OR (NEW.deposits_account_id IS NOT OLD.deposits_account_id AND OLD.deposits_account_id IS NOT NULL))
  AND (EXISTS (SELECT 1 FROM invoices) OR EXISTS (SELECT 1 FROM credit_memos) OR EXISTS (SELECT 1 FROM payments)
    OR EXISTS (SELECT 1 FROM refunds) OR EXISTS (SELECT 1 FROM write_offs))
BEGIN SELECT RAISE(ABORT, 'the receivables and customer deposits accounts cannot change once sales documents exist'); END;

-- Lowering the decimal places while an open amount is finer than the new setting would leave it impossible to pay off.
CREATE TRIGGER settings_decimals_keep_open_amounts BEFORE UPDATE OF amount_decimals ON company_settings
WHEN NEW.amount_decimals < OLD.amount_decimals AND (
  EXISTS (SELECT 1 FROM invoice_balances WHERE balance % ${STEP('NEW.amount_decimals')} <> 0)
  OR EXISTS (SELECT 1 FROM payment_remainders WHERE remainder % ${STEP('NEW.amount_decimals')} <> 0)
  OR EXISTS (SELECT 1 FROM credit_remainders WHERE remainder % ${STEP('NEW.amount_decimals')} <> 0))
BEGIN SELECT RAISE(ABORT, 'open invoices, payments or credit memos have amounts finer than that; settle them first or keep the current decimal places'); END;

-- Accounts that the sales settings and tax rates depend on cannot be archived or retyped.
CREATE TRIGGER accounts_sales_stay_active BEFORE UPDATE OF archived ON accounts
WHEN NEW.archived = 1 AND (
  EXISTS (SELECT 1 FROM company_settings WHERE OLD.id IN (receivables_account_id, deposits_account_id, bad_debt_account_id))
  OR EXISTS (SELECT 1 FROM tax_rates WHERE account_id = OLD.id AND archived = 0))
BEGIN SELECT RAISE(ABORT, 'this account is used by the sales settings or a tax rate; change those first'); END;
CREATE TRIGGER accounts_sales_keep_type BEFORE UPDATE OF type ON accounts
WHEN NEW.type <> OLD.type AND (
  EXISTS (SELECT 1 FROM company_settings WHERE OLD.id IN (receivables_account_id, deposits_account_id, bad_debt_account_id))
  OR EXISTS (SELECT 1 FROM tax_rates WHERE account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM invoice_lines WHERE revenue_account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM credit_memo_lines WHERE revenue_account_id = OLD.id))
BEGIN SELECT RAISE(ABORT, 'this account is used by sales settings, tax rates or documents and must keep its type'); END;

-- ===================================================================== customers and tax rates
-- Any table with an update guard also needs a delete guard: INSERT OR REPLACE is a delete followed by an insert.
CREATE TRIGGER customers_no_delete_with_documents BEFORE DELETE ON customers
WHEN EXISTS (SELECT 1 FROM invoices WHERE customer_id = OLD.id) OR EXISTS (SELECT 1 FROM credit_memos WHERE customer_id = OLD.id)
  OR EXISTS (SELECT 1 FROM payments WHERE customer_id = OLD.id) OR EXISTS (SELECT 1 FROM refunds WHERE customer_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'a customer with documents cannot be deleted; archive the customer instead'); END;
CREATE TRIGGER tax_rates_no_delete_when_used BEFORE DELETE ON tax_rates
WHEN EXISTS (SELECT 1 FROM invoice_lines WHERE tax_rate_id = OLD.id) OR EXISTS (SELECT 1 FROM credit_memo_lines WHERE tax_rate_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'a tax rate that has been used cannot be deleted; archive it instead'); END;
CREATE TRIGGER accounts_no_delete_when_referenced BEFORE DELETE ON accounts
WHEN EXISTS (SELECT 1 FROM company_settings WHERE OLD.id IN (retained_earnings_account_id, receivables_account_id, deposits_account_id, bad_debt_account_id))
  OR EXISTS (SELECT 1 FROM tax_rates WHERE account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM invoice_lines WHERE revenue_account_id = OLD.id) OR EXISTS (SELECT 1 FROM credit_memo_lines WHERE revenue_account_id = OLD.id)
  OR EXISTS (SELECT 1 FROM payments WHERE account_id = OLD.id) OR EXISTS (SELECT 1 FROM refunds WHERE account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'this account is in use by the settings, a tax rate or a document and cannot be deleted'); END;

CREATE TRIGGER customers_valid_insert BEFORE INSERT ON customers
BEGIN
  SELECT RAISE(ABORT, 'the customer name must be 1 to 120 characters') WHERE length(trim(NEW.name)) = 0 OR length(NEW.name) > 120;
  SELECT RAISE(ABORT, 'a customer detail is too long')
    WHERE length(NEW.email) > 200 OR length(NEW.phone) > 40 OR length(NEW.address) > 400 OR length(NEW.tax_id) > 40 OR length(NEW.notes) > 2000;
END;
CREATE TRIGGER customers_valid_update BEFORE UPDATE OF name, email, phone, address, tax_id, notes ON customers
BEGIN
  SELECT RAISE(ABORT, 'the customer name must be 1 to 120 characters') WHERE length(trim(NEW.name)) = 0 OR length(NEW.name) > 120;
  SELECT RAISE(ABORT, 'a customer detail is too long')
    WHERE length(NEW.email) > 200 OR length(NEW.phone) > 40 OR length(NEW.address) > 400 OR length(NEW.tax_id) > 40 OR length(NEW.notes) > 2000;
END;
CREATE TRIGGER customers_archive_needs_zero BEFORE UPDATE OF archived ON customers
WHEN NEW.archived = 1 AND OLD.archived = 0 AND (
  EXISTS (SELECT 1 FROM invoice_balances WHERE customer_id = OLD.id AND balance > 0)
  OR EXISTS (SELECT 1 FROM payment_remainders WHERE customer_id = OLD.id AND remainder > 0)
  OR EXISTS (SELECT 1 FROM credit_remainders WHERE customer_id = OLD.id AND remainder > 0)
  OR EXISTS (SELECT 1 FROM invoices WHERE customer_id = OLD.id AND status = 'draft')
  OR EXISTS (SELECT 1 FROM credit_memos WHERE customer_id = OLD.id AND status = 'draft'))
BEGIN SELECT RAISE(ABORT, 'a customer can only be archived when nothing is owed either way and no drafts remain'); END;

CREATE TRIGGER tax_rates_valid_insert BEFORE INSERT ON tax_rates
BEGIN
  SELECT RAISE(ABORT, 'the tax rate name must be 1 to 60 characters') WHERE length(trim(NEW.name)) = 0 OR length(NEW.name) > 60;
  SELECT RAISE(ABORT, 'the tax account must be an active liability account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'liability' AND archived = 0)
       OR NEW.account_id IN (SELECT deposits_account_id FROM company_settings);
END;
CREATE TRIGGER tax_rates_valid_update BEFORE UPDATE OF name, account_id ON tax_rates
BEGIN
  SELECT RAISE(ABORT, 'the tax rate name must be 1 to 60 characters') WHERE length(trim(NEW.name)) = 0 OR length(NEW.name) > 60;
  SELECT RAISE(ABORT, 'the tax account must be an active liability account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'liability' AND archived = 0)
       OR NEW.account_id IN (SELECT deposits_account_id FROM company_settings);
END;
CREATE TRIGGER tax_rates_frozen_when_used BEFORE UPDATE OF rate_ppm, account_id ON tax_rates
WHEN (NEW.rate_ppm <> OLD.rate_ppm OR NEW.account_id <> OLD.account_id)
  AND (EXISTS (SELECT 1 FROM invoice_lines WHERE tax_rate_id = OLD.id) OR EXISTS (SELECT 1 FROM credit_memo_lines WHERE tax_rate_id = OLD.id))
BEGIN SELECT RAISE(ABORT, 'a tax rate that has been used cannot change; archive it and add a new one'); END;

${salesDocument({
  table: 'invoices', lines: 'invoice_lines', fk: 'invoice_id', source: 'invoice', label: 'invoice', numberLabel: 'invoice', dateCol: 'issue_date', arSide: 'debit',
  frozen: ['id', 'number', 'customer_id', 'issue_date', 'due_date', 'reference', 'memo', 'amount_decimals', 'tax_rounding', 'subtotal', 'tax_total', 'total', 'entry_id', 'created_by', 'created_at', 'posted_at', 'posted_by'],
  extraInsert: `SELECT RAISE(ABORT, 'the due date cannot be before the invoice date') WHERE NEW.due_date < NEW.issue_date;`,
  voidDependents: `SELECT RAISE(ABORT, 'an invoice with payments, credits or write-offs applied cannot be voided; void those first')
    WHERE EXISTS (SELECT 1 FROM counted_applications WHERE invoice_id = OLD.id) OR EXISTS (SELECT 1 FROM write_offs WHERE invoice_id = OLD.id AND status = 'posted');`,
})}

${salesDocument({
  table: 'credit_memos', lines: 'credit_memo_lines', fk: 'credit_memo_id', source: 'credit_memo', label: 'credit memo', numberLabel: 'credit memo', dateCol: 'date', arSide: 'credit',
  frozen: ['id', 'number', 'customer_id', 'date', 'related_invoice_id', 'reference', 'memo', 'amount_decimals', 'tax_rounding', 'subtotal', 'tax_total', 'total', 'entry_id', 'created_by', 'created_at', 'posted_at', 'posted_by'],
  extraInsert: `SELECT RAISE(ABORT, 'the related invoice must be a posted invoice of the same customer')
    WHERE NEW.related_invoice_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM invoices WHERE id = NEW.related_invoice_id AND status = 'posted' AND customer_id = NEW.customer_id);`,
  voidDependents: `SELECT RAISE(ABORT, 'a credit memo that has been applied or refunded cannot be voided; void those first')
    WHERE EXISTS (SELECT 1 FROM counted_applications WHERE kind = 'credit_memo' AND source_id = OLD.id)
       OR EXISTS (SELECT 1 FROM refunds WHERE source_kind = 'credit_memo' AND source_id = OLD.id AND status = 'posted');`,
})}

-- ===================================================================== payments
CREATE TRIGGER payments_insert_valid BEFORE INSERT ON payments
BEGIN
  SELECT RAISE(ABORT, 'a new payment must be a draft without a number or journal entry')
    WHERE NEW.status <> 'draft' OR NEW.number IS NOT NULL OR NEW.entry_id IS NOT NULL OR NEW.void_entry_id IS NOT NULL OR NEW.posted_at IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
  SELECT RAISE(ABORT, 'the reference is too long') WHERE length(NEW.reference) > 60;
  SELECT RAISE(ABORT, 'the payment date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  SELECT RAISE(ABORT, 'an amount is too large') WHERE NEW.amount > ${MAX_AMOUNT};
  SELECT RAISE(ABORT, 'the customer is archived') WHERE EXISTS (SELECT 1 FROM customers WHERE id = NEW.customer_id AND archived = 1);
  SELECT RAISE(ABORT, 'money must go into an active asset account such as a bank or cash account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'asset' AND archived = 0) OR NEW.account_id = ${AR};
END;
CREATE TRIGGER payments_draft_edit BEFORE UPDATE ON payments
WHEN OLD.status = 'draft' AND NEW.status = 'draft'
BEGIN
  SELECT RAISE(ABORT, 'a draft payment has no number or journal entry yet')
    WHERE NEW.number IS NOT NULL OR NEW.entry_id IS NOT NULL OR NEW.void_entry_id IS NOT NULL OR NEW.posted_at IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
  SELECT RAISE(ABORT, 'the reference is too long') WHERE length(NEW.reference) > 60;
  SELECT RAISE(ABORT, 'the payment date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  SELECT RAISE(ABORT, 'an amount is too large') WHERE NEW.amount > ${MAX_AMOUNT};
  SELECT RAISE(ABORT, 'the customer is archived') WHERE EXISTS (SELECT 1 FROM customers WHERE id = NEW.customer_id AND archived = 1);
  SELECT RAISE(ABORT, 'money must go into an active asset account such as a bank or cash account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'asset' AND archived = 0) OR NEW.account_id = ${AR};
END;
CREATE TRIGGER payments_transitions BEFORE UPDATE ON payments
WHEN NOT ((OLD.status = 'draft' AND NEW.status IN ('draft', 'posted')) OR (OLD.status = 'posted' AND NEW.status IN ('posted', 'voided')))
BEGIN SELECT RAISE(ABORT, 'this payment cannot move to that status'); END;
CREATE TRIGGER payments_frozen BEFORE UPDATE ON payments
WHEN OLD.status = 'posted' AND NEW.status IN ('posted', 'voided')
  AND (${changed(['id', 'number', 'customer_id', 'date', 'method', 'reference', 'memo', 'account_id', 'amount', 'entry_id', 'created_by', 'created_at', 'posted_at', 'posted_by'])})
BEGIN SELECT RAISE(ABORT, 'a posted payment cannot be changed; void it instead'); END;
CREATE TRIGGER payments_voided_frozen BEFORE UPDATE ON payments
WHEN OLD.status = 'voided'
BEGIN SELECT RAISE(ABORT, 'a voided payment cannot be changed'); END;
CREATE TRIGGER payments_posted_no_unvoid BEFORE UPDATE ON payments
WHEN OLD.status = 'posted' AND NEW.status = 'posted' AND (NEW.void_entry_id IS NOT OLD.void_entry_id OR NEW.voided_at IS NOT OLD.voided_at OR NEW.voided_by IS NOT OLD.voided_by OR NEW.void_reason IS NOT OLD.void_reason)
BEGIN SELECT RAISE(ABORT, 'void details can only be set by voiding'); END;
CREATE TRIGGER payments_post_rules BEFORE UPDATE ON payments
WHEN OLD.status = 'draft' AND NEW.status = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'a posted payment must have a number') WHERE NEW.number IS NULL;
  SELECT RAISE(ABORT, 'payment numbers must be sequential with no gaps') WHERE NEW.number <> COALESCE((SELECT MAX(number) FROM payments), 0) + 1;
  SELECT RAISE(ABORT, 'the customer is archived') WHERE EXISTS (SELECT 1 FROM customers WHERE id = NEW.customer_id AND archived = 1);
  SELECT RAISE(ABORT, 'money must go into an active asset account such as a bank or cash account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'asset' AND archived = 0) OR NEW.account_id = ${AR};
  SELECT RAISE(ABORT, 'the payments allocated to invoices add up to more than the payment')
    WHERE (SELECT COALESCE(SUM(amount), 0) FROM applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active') > NEW.amount;
  SELECT RAISE(ABORT, 'an allocation points at an invoice that is not posted')
    WHERE EXISTS (SELECT 1 FROM applications a WHERE a.kind = 'payment' AND a.source_id = OLD.id AND a.status = 'active'
                  AND NOT EXISTS (SELECT 1 FROM invoice_balances b WHERE b.invoice_id = a.invoice_id));
  SELECT RAISE(ABORT, 'an allocation is more than what the invoice still owes')
    WHERE EXISTS (SELECT 1 FROM applications a JOIN invoice_balances b ON b.invoice_id = a.invoice_id
                  WHERE a.kind = 'payment' AND a.source_id = OLD.id AND a.status = 'active' AND a.amount > b.balance);
  SELECT RAISE(ABORT, 'allocations must be dated like the payment')
    WHERE EXISTS (SELECT 1 FROM applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active' AND date <> NEW.date);
  SELECT RAISE(ABORT, 'a posted payment needs its own posted journal entry') WHERE ${ENTRY_EXISTS('entry_id', 'payment', 'NEW.date')};
  SELECT RAISE(ABORT, 'the journal entry does not match the payment')
    WHERE (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id AND debit > 0) <> 1
       OR COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = NEW.account_id), 0) <> NEW.amount
       OR COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AR}), 0)
          <> (SELECT COALESCE(SUM(amount), 0) FROM applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active')
       OR COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${DEP}), 0)
          <> NEW.amount - (SELECT COALESCE(SUM(amount), 0) FROM applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active')
       OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id) <>
          1 + (SELECT COUNT(*) FROM (SELECT 1 FROM applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active' LIMIT 1))
            + (CASE WHEN NEW.amount > (SELECT COALESCE(SUM(amount), 0) FROM applications WHERE kind = 'payment' AND source_id = OLD.id AND status = 'active') THEN 1 ELSE 0 END);
  SELECT RAISE(ABORT, 'that journal entry already belongs to another payment') WHERE EXISTS (SELECT 1 FROM payments WHERE entry_id = NEW.entry_id AND id <> OLD.id);
  SELECT RAISE(ABORT, 'posting details are missing') WHERE NEW.posted_at IS NULL OR NEW.posted_by IS NULL;
END;
CREATE TRIGGER payments_void_rules BEFORE UPDATE ON payments
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
BEGIN
  SELECT RAISE(ABORT, 'a void needs its own reversing journal entry, dated on or after the payment')
    WHERE ${VOID_ENTRY_OK('void_entry_id', 'entry_id', 'OLD.date')};
  SELECT RAISE(ABORT, 'void details are missing')
    WHERE NEW.voided_at IS NULL OR NEW.voided_by IS NULL OR NEW.void_reason IS NULL OR length(trim(NEW.void_reason)) < 3;
  SELECT RAISE(ABORT, 'a payment whose balance was applied or refunded cannot be voided; void those first')
    WHERE EXISTS (SELECT 1 FROM counted_applications WHERE kind = 'deposit' AND source_id = OLD.id)
       OR EXISTS (SELECT 1 FROM refunds WHERE source_kind = 'payment' AND source_id = OLD.id AND status = 'posted');
END;
CREATE TRIGGER payments_no_delete_posted BEFORE DELETE ON payments
WHEN OLD.status <> 'draft'
BEGIN SELECT RAISE(ABORT, 'a posted payment cannot be deleted; void it instead'); END;
CREATE UNIQUE INDEX idx_payments_entry ON payments(entry_id) WHERE entry_id IS NOT NULL;
CREATE UNIQUE INDEX idx_payments_void_entry ON payments(void_entry_id) WHERE void_entry_id IS NOT NULL;

-- ===================================================================== applications of payments, credit memos and deposits to invoices
CREATE TRIGGER applications_insert_rules BEFORE INSERT ON applications
BEGIN
  SELECT RAISE(ABORT, 'a new application must be active') WHERE NEW.status <> 'active' OR NEW.void_entry_id IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'the date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  SELECT RAISE(ABORT, 'the invoice must be posted')
    WHERE NOT EXISTS (SELECT 1 FROM invoices WHERE id = NEW.invoice_id AND status = 'posted');
  SELECT RAISE(ABORT, 'the amount is more than the invoice still owes')
    WHERE NEW.amount > COALESCE((SELECT balance FROM invoice_balances WHERE invoice_id = NEW.invoice_id), 0);
  SELECT RAISE(ABORT, 'nothing can be applied to an invoice before its date')
    WHERE NEW.date < (SELECT issue_date FROM invoices WHERE id = NEW.invoice_id);
  SELECT RAISE(ABORT, 'the payment, credit memo or deposit must belong to the same customer and be in the right state')
    WHERE (NEW.kind = 'payment' AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = NEW.source_id AND p.status = 'draft'
             AND p.customer_id = (SELECT customer_id FROM invoices WHERE id = NEW.invoice_id)))
       OR (NEW.kind = 'deposit' AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.id = NEW.source_id AND p.status = 'posted'
             AND p.customer_id = (SELECT customer_id FROM invoices WHERE id = NEW.invoice_id)))
       OR (NEW.kind = 'credit_memo' AND NOT EXISTS (SELECT 1 FROM credit_memos c WHERE c.id = NEW.source_id AND c.status = 'posted'
             AND c.customer_id = (SELECT customer_id FROM invoices WHERE id = NEW.invoice_id)));
  SELECT RAISE(ABORT, 'the allocations add up to more than the payment')
    WHERE NEW.kind = 'payment' AND (SELECT COALESCE(SUM(amount), 0) FROM applications WHERE kind = 'payment' AND source_id = NEW.source_id AND status = 'active') + NEW.amount
          > (SELECT amount FROM payments WHERE id = NEW.source_id);
  SELECT RAISE(ABORT, 'the amount is more than the unapplied balance of the payment')
    WHERE NEW.kind = 'deposit' AND NEW.amount > COALESCE((SELECT remainder FROM payment_remainders WHERE payment_id = NEW.source_id), 0);
  SELECT RAISE(ABORT, 'the amount is more than the unapplied balance of the credit memo')
    WHERE NEW.kind = 'credit_memo' AND NEW.amount > COALESCE((SELECT remainder FROM credit_remainders WHERE credit_memo_id = NEW.source_id), 0);
  SELECT RAISE(ABORT, 'only applying a payment balance has its own journal entry') WHERE NEW.kind <> 'deposit' AND NEW.entry_id IS NOT NULL;
  SELECT RAISE(ABORT, 'applying a payment balance needs its own posted journal entry')
    WHERE NEW.kind = 'deposit' AND (
      NEW.entry_id IS NULL
      OR NOT EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = NEW.entry_id AND e.status = 'posted' AND e.source = 'deposit_application' AND e.date = NEW.date AND e.reversal_of IS NULL)
      OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id) <> 2
      OR COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${DEP}), 0) <> NEW.amount
      OR COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AR}), 0) <> NEW.amount);
END;
CREATE TRIGGER applications_frozen BEFORE UPDATE ON applications
WHEN NOT (OLD.status = 'active' AND NEW.status = 'voided' AND NEW.id IS OLD.id AND NEW.kind IS OLD.kind AND NEW.source_id IS OLD.source_id
  AND NEW.invoice_id IS OLD.invoice_id AND NEW.amount IS OLD.amount AND NEW.date IS OLD.date AND NEW.entry_id IS OLD.entry_id
  AND NEW.created_by IS OLD.created_by AND NEW.created_at IS OLD.created_at)
BEGIN SELECT RAISE(ABORT, 'an application can only be voided, never changed'); END;
CREATE TRIGGER applications_void_rules BEFORE UPDATE ON applications
WHEN OLD.status = 'active' AND NEW.status = 'voided'
BEGIN
  SELECT RAISE(ABORT, 'void details are missing') WHERE NEW.voided_at IS NULL OR NEW.voided_by IS NULL;
  SELECT RAISE(ABORT, 'a payment''s own allocations go away only when the payment is voided') WHERE OLD.kind = 'payment';
  SELECT RAISE(ABORT, 'unapplying a payment balance needs a reversing journal entry')
    WHERE OLD.kind = 'deposit' AND (NEW.void_entry_id IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.void_entry_id AND status = 'posted' AND source = 'void' AND reversal_of = OLD.entry_id));
  SELECT RAISE(ABORT, 'only applications of a payment balance have a void entry') WHERE OLD.kind <> 'deposit' AND NEW.void_entry_id IS NOT NULL;
END;
CREATE TRIGGER applications_no_delete BEFORE DELETE ON applications
WHEN NOT (OLD.kind = 'payment' AND EXISTS (SELECT 1 FROM payments WHERE id = OLD.source_id AND status = 'draft'))
BEGIN SELECT RAISE(ABORT, 'applications cannot be deleted'); END;

-- ===================================================================== refunds
CREATE TRIGGER refunds_insert_rules BEFORE INSERT ON refunds
BEGIN
  SELECT RAISE(ABORT, 'a new refund must be posted without void details') WHERE NEW.status <> 'posted' OR NEW.void_entry_id IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'refund numbers must be sequential with no gaps') WHERE NEW.number <> COALESCE((SELECT MAX(number) FROM refunds), 0) + 1;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
  SELECT RAISE(ABORT, 'the reference is too long') WHERE length(NEW.reference) > 60;
  SELECT RAISE(ABORT, 'the refund date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  SELECT RAISE(ABORT, 'an amount is too large') WHERE NEW.amount > ${MAX_AMOUNT};
  SELECT RAISE(ABORT, 'the customer is archived') WHERE EXISTS (SELECT 1 FROM customers WHERE id = NEW.customer_id AND archived = 1);
  SELECT RAISE(ABORT, 'money must be paid from an active asset account such as a bank or cash account')
    WHERE NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND type = 'asset' AND archived = 0) OR NEW.account_id = ${AR};
  SELECT RAISE(ABORT, 'the refund is more than the unapplied balance, or belongs to another customer')
    WHERE (NEW.source_kind = 'payment' AND NEW.amount > COALESCE((SELECT remainder FROM payment_remainders WHERE payment_id = NEW.source_id AND customer_id = NEW.customer_id), 0))
       OR (NEW.source_kind = 'credit_memo' AND NEW.amount > COALESCE((SELECT remainder FROM credit_remainders WHERE credit_memo_id = NEW.source_id AND customer_id = NEW.customer_id), 0));
  SELECT RAISE(ABORT, 'a refund cannot be dated before what it refunds')
    WHERE (NEW.source_kind = 'payment' AND NEW.date < (SELECT date FROM payments WHERE id = NEW.source_id))
       OR (NEW.source_kind = 'credit_memo' AND NEW.date < (SELECT date FROM credit_memos WHERE id = NEW.source_id));
  SELECT RAISE(ABORT, 'a refund needs its own posted journal entry')
    WHERE NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND status = 'posted' AND source = 'refund' AND date = NEW.date AND reversal_of IS NULL)
       OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id) <> 2
       OR COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = NEW.account_id), 0) <> NEW.amount
       OR (NEW.source_kind = 'payment' AND COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${DEP}), 0) <> NEW.amount)
       OR (NEW.source_kind = 'credit_memo' AND COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AR}), 0) <> NEW.amount);
END;
CREATE TRIGGER refunds_frozen BEFORE UPDATE ON refunds
WHEN OLD.status = 'voided' OR NOT (OLD.status = 'posted' AND NEW.status = 'voided' AND NOT (${changed(['id', 'number', 'customer_id', 'date', 'source_kind', 'source_id', 'amount', 'account_id', 'method', 'reference', 'memo', 'entry_id', 'created_by', 'created_at'])}))
BEGIN SELECT RAISE(ABORT, 'a refund can only be voided, never changed'); END;
CREATE TRIGGER refunds_void_rules BEFORE UPDATE ON refunds
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
BEGIN
  SELECT RAISE(ABORT, 'a void needs its own reversing journal entry, dated on or after the refund') WHERE ${VOID_ENTRY_OK('void_entry_id', 'entry_id', 'OLD.date')};
  SELECT RAISE(ABORT, 'void details are missing') WHERE NEW.voided_at IS NULL OR NEW.voided_by IS NULL OR NEW.void_reason IS NULL OR length(trim(NEW.void_reason)) < 3;
END;
CREATE TRIGGER refunds_no_delete BEFORE DELETE ON refunds BEGIN SELECT RAISE(ABORT, 'a refund cannot be deleted; void it instead'); END;

-- ===================================================================== write-offs (direct write-off of an uncollectible balance)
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
       OR COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${BAD}), 0) <> NEW.amount
       OR COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AR}), 0) <> NEW.amount;
END;
CREATE TRIGGER write_offs_frozen BEFORE UPDATE ON write_offs
WHEN OLD.status = 'voided' OR NOT (OLD.status = 'posted' AND NEW.status = 'voided' AND NOT (${changed(['id', 'number', 'invoice_id', 'date', 'amount', 'reason', 'entry_id', 'created_by', 'created_at'])}))
BEGIN SELECT RAISE(ABORT, 'a write-off can only be voided, never changed'); END;
CREATE TRIGGER write_offs_void_rules BEFORE UPDATE ON write_offs
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
BEGIN
  SELECT RAISE(ABORT, 'a void needs its own reversing journal entry, dated on or after the write-off') WHERE ${VOID_ENTRY_OK('void_entry_id', 'entry_id', 'OLD.date')};
  SELECT RAISE(ABORT, 'void details are missing') WHERE NEW.voided_at IS NULL OR NEW.voided_by IS NULL OR NEW.void_reason IS NULL OR length(trim(NEW.void_reason)) < 3;
END;
CREATE TRIGGER write_offs_no_delete BEFORE DELETE ON write_offs BEGIN SELECT RAISE(ABORT, 'a write-off cannot be deleted; void it instead'); END;
`;
