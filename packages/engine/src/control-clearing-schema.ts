// Migration 54: clearing a hand-posted receivable or payable balance (KP-2).
//
// A company file can hold a balance on the receivables or payables account that was posted by hand, before the sales and purchase documents existed:
// no customer or vendor owns it, and the control accounts refuse any new manual line. One action moves it onto customers or vendors. It writes
//   - one correcting entry (source 'control_clearing'): credit receivables (debit payables) against a clearing account, and
//   - opening invoices (bills) for the same total, which debit receivables (credit payables) against the very same clearing account.
// The clearing account therefore nets to exactly zero, no other account moves, and only the owner of the balance changes. The database holds the
// rules itself: the entry, the documents and the hand lines all tie to the amount when the clearing is written; a document of a live clearing is not
// voided alone; a clearing is voided as a whole, and only while none of its documents has been paid, credited or written off.
//
// The links (documents, hand lines) are written before the clearing row and point at it with a foreign key that is checked at the end of the
// transaction, so the clearing row can be checked against everything it names at the one moment it is written.
// Applied migrations are frozen: never edit this one.

import { realDate } from './sales-schema.ts';

const DOC_SOURCES = `'invoice', 'payment', 'credit_memo', 'deposit_application', 'refund', 'write_off', 'bill', 'bill_payment', 'vendor_credit', 'prepayment_application', 'vendor_refund', 'bill_write_off', 'control_clearing'`;
export const CLEARING_SOURCES = DOC_SOURCES;
const ALL_SOURCES = `'manual', 'reversal', 'year_end_close', 'void', ${DOC_SOURCES}`;
const AR = `(SELECT receivables_account_id FROM company_settings)`;
const DEP = `(SELECT deposits_account_id FROM company_settings)`;
const AP = `(SELECT payables_account_id FROM company_settings)`;
const PRE = `(SELECT prepayments_account_id FROM company_settings)`;
const changed = (cols: string[]) => cols.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ');
const LINKS = ['invoices', 'credit_memos', 'payments', 'applications', 'refunds', 'write_offs', 'bills', 'vendor_credits', 'bill_payments', 'bill_applications', 'vendor_refunds', 'bill_write_offs', 'control_clearings']
  .flatMap((t) => [`SELECT entry_id FROM ${t} WHERE entry_id IS NOT NULL`, `SELECT void_entry_id FROM ${t} WHERE void_entry_id IS NOT NULL`]).join(' UNION ALL ');
const SOURCES_WITH_VOID = `${DOC_SOURCES}, 'void'`;

// the figures the rules compare, always over what is posted
const LEDGER_AR = `COALESCE((SELECT SUM(l.debit - l.credit) FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' WHERE l.account_id = ${AR}), 0)`;
const LEDGER_AP = `COALESCE((SELECT SUM(l.credit - l.debit) FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' WHERE l.account_id = ${AP}), 0)`;
const OWNED_AR = `(COALESCE((SELECT SUM(balance) FROM invoice_balances), 0) - COALESCE((SELECT SUM(remainder) FROM credit_remainders), 0))`;
const OWNED_AP = `(COALESCE((SELECT SUM(balance) FROM bill_balances), 0) - COALESCE((SELECT SUM(remainder) FROM vendor_credit_remainders), 0))`;
const UNOWNED = `CASE NEW.side WHEN 'receivable' THEN ${LEDGER_AR} - ${OWNED_AR} ELSE ${LEDGER_AP} - ${OWNED_AP} END`;
const CONTROL = `CASE NEW.side WHEN 'receivable' THEN ${AR} ELSE ${AP} END`;
// the one other line of the correcting entry: the clearing account
const CLEARING_ACCOUNT = `(SELECT account_id FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id <> ${CONTROL})`;
const VOID_ENTRY_OK = `NEW.void_entry_id IS NULL OR NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.void_entry_id AND status = 'posted' AND source = 'void' AND reversal_of = OLD.entry_id AND date >= OLD.date)`;

export const CONTROL_CLEARING_MIGRATION = `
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
  AND (SELECT source FROM journal_entries WHERE id = NEW.entry_id) NOT IN (${SOURCES_WITH_VOID})
BEGIN SELECT RAISE(ABORT, 'this account is maintained by sales and purchase documents and cannot be used in other entries'); END;

DROP TRIGGER lines_control_accounts_update;
CREATE TRIGGER lines_control_accounts_update BEFORE UPDATE OF account_id, entry_id ON journal_lines
WHEN (NEW.account_id = ${AR} OR NEW.account_id = ${DEP} OR NEW.account_id = ${AP} OR NEW.account_id = ${PRE})
  AND (SELECT source FROM journal_entries WHERE id = NEW.entry_id) NOT IN (${SOURCES_WITH_VOID})
BEGIN SELECT RAISE(ABORT, 'this account is maintained by sales and purchase documents and cannot be used in other entries'); END;

DROP TRIGGER entries_document_source_needs_ticket;
CREATE TRIGGER entries_document_source_needs_ticket BEFORE UPDATE OF status ON journal_entries
WHEN NEW.status = 'posted' AND OLD.status = 'draft'
  AND NEW.source IN (${DOC_SOURCES})
  AND NOT EXISTS (SELECT 1 FROM document_entry_tickets WHERE entry_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'an entry made for a document is posted with that document, not on its own'); END;

DROP TRIGGER document_tickets_for_documents;
CREATE TRIGGER document_tickets_for_documents BEFORE INSERT ON document_entry_tickets
WHEN NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND status = 'draft' AND source IN (${SOURCES_WITH_VOID}))
BEGIN SELECT RAISE(ABORT, 'a ticket is made only for a draft entry of a document'); END;

DROP VIEW document_links;
CREATE VIEW document_links AS ${LINKS};

-- ===================================================================== the clearing record
CREATE TABLE control_clearings(
  id TEXT PRIMARY KEY,
  number INTEGER NOT NULL UNIQUE,
  side TEXT NOT NULL CHECK(side IN ('receivable','payable')),
  mode TEXT NOT NULL CHECK(mode IN ('lines','residual')),
  date TEXT NOT NULL,
  amount INTEGER NOT NULL CHECK(amount > 0),
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('posted','voided')),
  entry_id TEXT NOT NULL REFERENCES journal_entries(id),
  void_entry_id TEXT REFERENCES journal_entries(id),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  voided_at TEXT, voided_by TEXT REFERENCES users(id), void_reason TEXT);
CREATE UNIQUE INDEX idx_control_clearings_entry ON control_clearings(entry_id);

-- the opening invoices or bills a clearing made, and the hand lines it took out of the control account
CREATE TABLE control_clearing_documents(
  clearing_id TEXT NOT NULL REFERENCES control_clearings(id) DEFERRABLE INITIALLY DEFERRED,
  doc_kind TEXT NOT NULL CHECK(doc_kind IN ('invoice','bill')),
  doc_id TEXT NOT NULL UNIQUE,
  PRIMARY KEY(clearing_id, doc_id));
CREATE TABLE control_clearing_lines(
  clearing_id TEXT NOT NULL REFERENCES control_clearings(id) DEFERRABLE INITIALLY DEFERRED,
  line_id TEXT NOT NULL REFERENCES journal_lines(id),
  PRIMARY KEY(clearing_id, line_id));

CREATE TRIGGER control_clearing_documents_insert BEFORE INSERT ON control_clearing_documents
BEGIN
  SELECT RAISE(ABORT, 'a clearing can name only a posted invoice or bill that exists')
    WHERE NOT ((NEW.doc_kind = 'invoice' AND EXISTS (SELECT 1 FROM invoices WHERE id = NEW.doc_id AND status = 'posted'))
            OR (NEW.doc_kind = 'bill' AND EXISTS (SELECT 1 FROM bills WHERE id = NEW.doc_id AND status = 'posted')));
END;
CREATE TRIGGER control_clearing_lines_insert BEFORE INSERT ON control_clearing_lines
BEGIN
  SELECT RAISE(ABORT, 'a clearing can name only a posted line of the receivables or payables account that was made by hand')
    WHERE NOT EXISTS (SELECT 1 FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
      WHERE l.id = NEW.line_id AND e.status = 'posted' AND e.source IN ('manual', 'reversal') AND l.account_id IN (${AR}, ${AP}));
  SELECT RAISE(ABORT, 'this line was already cleared by a clearing that has not been voided')
    WHERE EXISTS (SELECT 1 FROM control_clearing_lines x JOIN control_clearings c ON c.id = x.clearing_id WHERE x.line_id = NEW.line_id AND c.status = 'posted');
END;
CREATE TRIGGER control_clearing_documents_no_update BEFORE UPDATE ON control_clearing_documents BEGIN SELECT RAISE(ABORT, 'what a clearing made is kept as it was'); END;
CREATE TRIGGER control_clearing_documents_no_delete BEFORE DELETE ON control_clearing_documents BEGIN SELECT RAISE(ABORT, 'what a clearing made is kept as it was'); END;
CREATE TRIGGER control_clearing_lines_no_update BEFORE UPDATE ON control_clearing_lines BEGIN SELECT RAISE(ABORT, 'what a clearing took is kept as it was'); END;
CREATE TRIGGER control_clearing_lines_no_delete BEFORE DELETE ON control_clearing_lines BEGIN SELECT RAISE(ABORT, 'what a clearing took is kept as it was'); END;

CREATE TRIGGER control_clearings_insert_rules BEFORE INSERT ON control_clearings
BEGIN
  SELECT RAISE(ABORT, 'a new clearing must be posted without void details') WHERE NEW.status <> 'posted' OR NEW.void_entry_id IS NOT NULL OR NEW.voided_at IS NOT NULL;
  SELECT RAISE(ABORT, 'clearing numbers must be sequential with no gaps') WHERE NEW.number <> COALESCE((SELECT MAX(number) FROM control_clearings), 0) + 1;
  SELECT RAISE(ABORT, 'the reason must be 1 to 200 characters') WHERE length(trim(NEW.reason)) = 0 OR length(NEW.reason) > 200;
  SELECT RAISE(ABORT, 'the clearing date must be a real date written YYYY-MM-DD') WHERE ${realDate('date')};
  -- the correcting entry: one posted entry of its own, two lines, the control account against one account of the right kind
  SELECT RAISE(ABORT, 'a clearing needs its own posted correcting entry')
    WHERE NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND status = 'posted' AND source = 'control_clearing' AND date = NEW.date AND reversal_of IS NULL)
       OR (SELECT COUNT(*) FROM journal_lines WHERE entry_id = NEW.entry_id) <> 2;
  SELECT RAISE(ABORT, 'the correcting entry must take the amount out of the control account against a clearing account')
    WHERE (NEW.side = 'receivable' AND (
            COALESCE((SELECT SUM(credit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AR} AND debit = 0), 0) <> NEW.amount
         OR NOT EXISTS (SELECT 1 FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = NEW.entry_id AND a.type = 'revenue' AND l.debit = NEW.amount AND l.credit = 0)))
       OR (NEW.side = 'payable' AND (
            COALESCE((SELECT SUM(debit) FROM journal_lines WHERE entry_id = NEW.entry_id AND account_id = ${AP} AND credit = 0), 0) <> NEW.amount
         OR NOT EXISTS (SELECT 1 FROM journal_lines l JOIN accounts a ON a.id = l.account_id WHERE l.entry_id = NEW.entry_id AND a.type = 'expense' AND l.credit = NEW.amount AND l.debit = 0)));
  -- the documents: all of the right kind, posted, dated the day of the clearing, no tax, all on the clearing account, adding up to the amount
  SELECT RAISE(ABORT, 'a clearing needs its documents')
    WHERE NOT EXISTS (SELECT 1 FROM control_clearing_documents WHERE clearing_id = NEW.id);
  SELECT RAISE(ABORT, 'the invoices of a clearing must be posted, dated the day of the clearing, without tax, on the clearing account, and add up to its amount')
    WHERE NEW.side = 'receivable' AND (
      EXISTS (SELECT 1 FROM control_clearing_documents WHERE clearing_id = NEW.id AND doc_kind <> 'invoice')
      OR (SELECT COUNT(*) FROM control_clearing_documents WHERE clearing_id = NEW.id)
         <> (SELECT COUNT(*) FROM control_clearing_documents d JOIN invoices i ON i.id = d.doc_id WHERE d.clearing_id = NEW.id AND i.status = 'posted' AND i.issue_date = NEW.date AND i.tax_total = 0)
      OR COALESCE((SELECT SUM(i.total) FROM control_clearing_documents d JOIN invoices i ON i.id = d.doc_id WHERE d.clearing_id = NEW.id), 0) <> NEW.amount
      OR EXISTS (SELECT 1 FROM control_clearing_documents d JOIN invoice_lines il ON il.invoice_id = d.doc_id WHERE d.clearing_id = NEW.id AND il.revenue_account_id <> ${CLEARING_ACCOUNT}));
  SELECT RAISE(ABORT, 'the bills of a clearing must be posted, dated the day of the clearing, without tax, on the clearing account, and add up to its amount')
    WHERE NEW.side = 'payable' AND (
      EXISTS (SELECT 1 FROM control_clearing_documents WHERE clearing_id = NEW.id AND doc_kind <> 'bill')
      OR (SELECT COUNT(*) FROM control_clearing_documents WHERE clearing_id = NEW.id)
         <> (SELECT COUNT(*) FROM control_clearing_documents d JOIN bills b ON b.id = d.doc_id WHERE d.clearing_id = NEW.id AND b.status = 'posted' AND b.bill_date = NEW.date)
      OR COALESCE((SELECT SUM(b.total) FROM control_clearing_documents d JOIN bills b ON b.id = d.doc_id WHERE d.clearing_id = NEW.id), 0) <> NEW.amount
      OR EXISTS (SELECT 1 FROM control_clearing_documents d JOIN bill_lines bl ON bl.bill_id = d.doc_id WHERE d.clearing_id = NEW.id AND bl.account_id <> ${CLEARING_ACCOUNT}));
  -- nothing made by hand on the control account is dated after the clearing
  SELECT RAISE(ABORT, 'a hand entry on the control account is dated after the clearing')
    WHERE EXISTS (SELECT 1 FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
      WHERE e.status = 'posted' AND e.source IN ('manual', 'reversal') AND l.account_id = ${CONTROL} AND e.date > NEW.date);
  -- the hand lines it takes
  SELECT RAISE(ABORT, 'a clearing of chosen lines needs its lines, and a clearing of the unowned balance takes none')
    WHERE (NEW.mode = 'lines' AND NOT EXISTS (SELECT 1 FROM control_clearing_lines WHERE clearing_id = NEW.id))
       OR (NEW.mode = 'residual' AND EXISTS (SELECT 1 FROM control_clearing_lines WHERE clearing_id = NEW.id));
  SELECT RAISE(ABORT, 'the lines of a clearing must be posted hand lines of its control account, dated no later than the clearing, not cleared before, and add up to its amount')
    WHERE NEW.mode = 'lines' AND (
      EXISTS (SELECT 1 FROM control_clearing_lines x JOIN journal_lines l ON l.id = x.line_id JOIN journal_entries e ON e.id = l.entry_id
        WHERE x.clearing_id = NEW.id AND (l.account_id <> ${CONTROL} OR e.status <> 'posted' OR e.source NOT IN ('manual', 'reversal') OR e.date > NEW.date))
      OR EXISTS (SELECT 1 FROM control_clearing_lines x JOIN control_clearing_lines y ON y.line_id = x.line_id AND y.clearing_id <> x.clearing_id
        JOIN control_clearings c ON c.id = y.clearing_id AND c.status = 'posted' WHERE x.clearing_id = NEW.id)
      OR COALESCE((SELECT SUM(CASE NEW.side WHEN 'receivable' THEN l.debit - l.credit ELSE l.credit - l.debit END)
                   FROM control_clearing_lines x JOIN journal_lines l ON l.id = x.line_id WHERE x.clearing_id = NEW.id), 0) <> NEW.amount);
  -- afterwards the customers (vendors) own no more than the control account holds, and a clearing of the unowned balance leaves nothing unowned
  SELECT RAISE(ABORT, 'the customers or vendors would own more than the control account holds')
    WHERE ${UNOWNED} < 0;
  SELECT RAISE(ABORT, 'a clearing of the unowned balance must clear all of it')
    WHERE NEW.mode = 'residual' AND ${UNOWNED} <> 0;
END;

CREATE TRIGGER control_clearings_frozen BEFORE UPDATE ON control_clearings
WHEN OLD.status = 'voided' OR NOT (OLD.status = 'posted' AND NEW.status = 'voided' AND NOT (${changed(['id', 'number', 'side', 'mode', 'date', 'amount', 'reason', 'entry_id', 'created_by', 'created_at'])}))
BEGIN SELECT RAISE(ABORT, 'a clearing can only be voided, never changed'); END;
CREATE TRIGGER control_clearings_void_rules BEFORE UPDATE ON control_clearings
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
BEGIN
  SELECT RAISE(ABORT, 'a void needs its own reversing journal entry, dated on or after the clearing') WHERE ${VOID_ENTRY_OK} OR NEW.void_entry_id IS NULL;
  SELECT RAISE(ABORT, 'void details are missing') WHERE NEW.voided_at IS NULL OR NEW.voided_by IS NULL OR NEW.void_reason IS NULL OR length(trim(NEW.void_reason)) < 3;
  SELECT RAISE(ABORT, 'a document of this clearing has payments, credits or write-offs; undo those first')
    WHERE EXISTS (SELECT 1 FROM control_clearing_documents d JOIN invoice_balances b ON b.invoice_id = d.doc_id WHERE d.clearing_id = OLD.id AND b.balance <> b.total)
       OR EXISTS (SELECT 1 FROM control_clearing_documents d JOIN bill_balances b ON b.bill_id = d.doc_id WHERE d.clearing_id = OLD.id AND b.balance <> b.total);
END;
CREATE TRIGGER control_clearings_no_delete BEFORE DELETE ON control_clearings BEGIN SELECT RAISE(ABORT, 'a clearing cannot be deleted; void it instead'); END;

-- a document of a live clearing is voided with the clearing, never alone
CREATE TRIGGER invoices_void_not_alone BEFORE UPDATE ON invoices
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
  AND EXISTS (SELECT 1 FROM control_clearing_documents d JOIN control_clearings c ON c.id = d.clearing_id WHERE d.doc_id = OLD.id AND c.status = 'posted')
BEGIN SELECT RAISE(ABORT, 'this invoice belongs to a clearing of a hand-posted balance; void the clearing instead'); END;
CREATE TRIGGER bills_void_not_alone BEFORE UPDATE ON bills
WHEN OLD.status = 'posted' AND NEW.status = 'voided'
  AND EXISTS (SELECT 1 FROM control_clearing_documents d JOIN control_clearings c ON c.id = d.clearing_id WHERE d.doc_id = OLD.id AND c.status = 'posted')
BEGIN SELECT RAISE(ABORT, 'this bill belongs to a clearing of a hand-posted balance; void the clearing instead'); END;
`;
