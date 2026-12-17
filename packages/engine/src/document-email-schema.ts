// Migration 46: a record of every invoice or customer statement Books saved as a DRAFT email in a connected mailbox (MI-97).
//
// Books never sends mail. It saves a draft, with the PDF attached, in the mailbox's Drafts folder; a person opens it in their mail program, reads it and
// presses Send. This table is the record of those drafts: who made it, in which mailbox, for which document, to which address. A row is written after
// Microsoft has accepted the draft and is never changed or deleted. The database holds the rules itself: only a mailbox approved with full access can have
// one, only by the person who looks after that mailbox or an owner, an invoice must be posted and the customer's, a statement needs its date.
// Applied migrations are frozen: never edit this one.

const clean = (c: string) => `(instr(${c}, char(0)) = 0 AND ${c} NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*'))`;
const ISO = "'????-??-??T??:??:??*Z'";

export const DOCUMENT_EMAIL_MIGRATION = `
CREATE TABLE document_emails(
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK(kind IN ('invoice','statement')),
  invoice_id TEXT REFERENCES invoices(id),
  customer_id TEXT NOT NULL REFERENCES customers(id),
  as_of TEXT CHECK(as_of IS NULL OR as_of GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  recipient TEXT NOT NULL CHECK(length(recipient) BETWEEN 3 AND 254 AND recipient = lower(recipient) AND recipient GLOB '*?@?*'
    AND recipient NOT GLOB '*[^a-z0-9@._+-]*' AND length(recipient) - length(replace(recipient, '@', '')) = 1),
  subject TEXT NOT NULL CHECK(length(subject) BETWEEN 1 AND 300 AND ${clean('subject')}),
  provider_message_id TEXT NOT NULL CHECK(length(provider_message_id) BETWEEN 1 AND 512 AND ${clean('provider_message_id')}),
  at TEXT NOT NULL CHECK(at GLOB ${ISO}),
  CHECK(kind <> 'invoice' OR (invoice_id IS NOT NULL AND as_of IS NULL)),
  CHECK(kind <> 'statement' OR (invoice_id IS NULL AND as_of IS NOT NULL))
);
CREATE INDEX idx_document_emails_invoice ON document_emails(invoice_id);
CREATE INDEX idx_document_emails_customer ON document_emails(customer_id, at);
CREATE TRIGGER document_emails_full_mailbox_only BEFORE INSERT ON document_emails
WHEN NOT EXISTS (SELECT 1 FROM mailboxes WHERE id = NEW.mailbox_id AND access = 'full' AND signed_in_access = 'full' AND status = 'approved')
BEGIN SELECT RAISE(ABORT, 'a draft email is saved only in a mailbox approved with full access'); END;
CREATE TRIGGER document_emails_who_may BEFORE INSERT ON document_emails
WHEN NOT EXISTS (SELECT 1 FROM users u JOIN mailboxes b ON b.id = NEW.mailbox_id WHERE u.id = NEW.actor_id AND u.active = 1 AND (u.role = 'owner' OR u.id = b.connector_id))
BEGIN SELECT RAISE(ABORT, 'a draft email is saved by the person who looks after the mailbox or an owner'); END;
CREATE TRIGGER document_emails_invoice_ok BEFORE INSERT ON document_emails
WHEN NEW.invoice_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM invoices WHERE id = NEW.invoice_id AND status = 'posted' AND customer_id = NEW.customer_id)
BEGIN SELECT RAISE(ABORT, 'only a posted invoice is emailed, to its own customer'); END;
CREATE TRIGGER document_emails_keep BEFORE UPDATE ON document_emails
BEGIN SELECT RAISE(ABORT, 'the record of a draft email is never changed'); END;
CREATE TRIGGER document_emails_no_delete BEFORE DELETE ON document_emails
BEGIN SELECT RAISE(ABORT, 'the record of a draft email is never deleted'); END;
`;
