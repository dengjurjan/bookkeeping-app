// Migration 53: an entry made for a document ends up with its document (KP-1b, second part; docs/PLAN-ADDENDUM.md B3).
//
// Migration 39 made the database refuse to post an entry whose source is a document unless the program had written a ticket for it. Someone who writes
// both the draft and its ticket in SQL could still post it with no document. SQLite cannot check a rule at the end of a transaction, so the database
// holds it at the moments it can:
//   - a ticket is made only for a draft entry whose source is a document (or a void), so a ticket cannot be made for anything else;
//   - (the source of an entry never changes: that trigger, entries_source_fixed, has existed since the sales migration, so a draft cannot take a document source later);
//   - no further ticket (so no further document entry) is made, and no month or year is closed, while an earlier ticketed entry has no document.
// The health check ("Every document and its journal entry belong together") and the period seals still name the same thing. Files made before this
// migration keep working: only tickets made after it are held to the rule (document_ticket_floor remembers where the line was drawn).
// Applied migrations are frozen: never edit this one.

const LINKS = ['invoices', 'credit_memos', 'payments', 'applications', 'refunds', 'write_offs', 'bills', 'vendor_credits', 'bill_payments', 'bill_applications', 'vendor_refunds', 'bill_write_offs']
  .flatMap((t) => [`SELECT entry_id FROM ${t} WHERE entry_id IS NOT NULL`, `SELECT void_entry_id FROM ${t} WHERE void_entry_id IS NOT NULL`]).join(' UNION ALL ');
const SOURCES = `'invoice','payment','credit_memo','deposit_application','refund','write_off','bill','bill_payment','vendor_credit','prepayment_application','vendor_refund','bill_write_off','void'`;
const NEW_AND_BARE = (e: string) => `${e}.rowid > (SELECT last_old FROM document_ticket_floor) AND NOT EXISTS (SELECT 1 FROM document_links WHERE entry_id = ${e}.entry_id)`;
const LAST_BARE = `EXISTS (SELECT 1 FROM document_entry_tickets t WHERE t.rowid = (SELECT MAX(rowid) FROM document_entry_tickets) AND ${NEW_AND_BARE('t')})`;
const CLOSING_BARE = `NEW.status = 'closed' AND length(NEW.key) = 7 AND EXISTS (SELECT 1 FROM document_entry_tickets t JOIN journal_entries e ON e.id = t.entry_id WHERE substr(e.date, 1, 7) = NEW.key AND ${NEW_AND_BARE('t')})`;

export const DOCUMENT_ENTRY_RULES_MIGRATION = `
CREATE TABLE document_ticket_floor(id INTEGER PRIMARY KEY CHECK(id = 1), last_old INTEGER NOT NULL);
INSERT INTO document_ticket_floor(id, last_old) SELECT 1, COALESCE(MAX(rowid), 0) FROM document_entry_tickets;
CREATE TRIGGER document_ticket_floor_no_update BEFORE UPDATE ON document_ticket_floor
BEGIN SELECT RAISE(ABORT, 'a ticket is kept as it was'); END;
CREATE TRIGGER document_ticket_floor_no_delete BEFORE DELETE ON document_ticket_floor
BEGIN SELECT RAISE(ABORT, 'a ticket is kept as it was'); END;

-- every entry and void_entry link a document holds, in one place
CREATE VIEW document_links AS ${LINKS};

CREATE TRIGGER document_tickets_for_documents BEFORE INSERT ON document_entry_tickets
WHEN NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND status = 'draft' AND source IN (${SOURCES}))
BEGIN SELECT RAISE(ABORT, 'a ticket is made only for a draft entry of a document'); END;

CREATE TRIGGER document_tickets_after_complete BEFORE INSERT ON document_entry_tickets
WHEN ${LAST_BARE}
BEGIN SELECT RAISE(ABORT, 'an earlier entry made for a document has no document; run Check my books'); END;

CREATE TRIGGER periods_close_needs_documents_insert BEFORE INSERT ON periods
WHEN ${CLOSING_BARE}
BEGIN SELECT RAISE(ABORT, 'an entry made for a document in this period has no document, so it cannot be closed'); END;
CREATE TRIGGER periods_close_needs_documents_update BEFORE UPDATE OF status ON periods
WHEN OLD.status <> 'closed' AND ${CLOSING_BARE}
BEGIN SELECT RAISE(ABORT, 'an entry made for a document in this period has no document, so it cannot be closed'); END;
`;
