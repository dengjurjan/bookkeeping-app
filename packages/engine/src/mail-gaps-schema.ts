// Migration 55: the mail intake gaps of MI-109.
//
//   1. Link-only invoices (MI-10). A mail whose body only links to an invoice is captured as a flag ("link_only", which the schema already knew for a link
//      attached as a file). `link_host` is WHERE the link points: the host name only, never the rest of the link (which often holds a secret token). It exists
//      only on a link-only capture and never changes. Books never opens a link.
//   2. The document-type detector (MI-8). `suggested_type`, `suggested_reason` and `suggested_at` hold what the plain rules think a capture is, and why. They
//      are written together or not at all, and once a person has set the type of the capture the suggestion is frozen. A suggestion never sets the type
//      (`kind`): the type is set by a person.
//   3. Invoice matching. `mail_invoice_links` is the record that a person confirmed "this mail or document belongs to that issued invoice". It is a link
//      only: it posts nothing and changes no balance. Only a released capture can be linked, only to a posted invoice, only by an owner or bookkeeper; a link
//      is never edited or deleted, but a person can take it away once (unlinked_at, unlinked_by), and then link again.
// Applied migrations are frozen: never edit this one.

const clean = (c: string) => `(instr(${c}, char(0)) = 0 AND ${c} NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*'))`;
const ISO = "'????-??-??T??:??:??*Z'";

export const MAIL_GAPS_MIGRATION = `
ALTER TABLE mail_captures ADD COLUMN link_host TEXT CHECK(link_host IS NULL OR (length(link_host) BETWEEN 1 AND 253 AND link_host NOT GLOB '*[^a-z0-9.-]*'
  AND link_host NOT GLOB '.*' AND link_host NOT GLOB '*.' AND link_host NOT GLOB '*..*' AND link_host NOT GLOB '-*' AND link_host NOT GLOB '*-'));
ALTER TABLE mail_captures ADD COLUMN suggested_type TEXT CHECK(suggested_type IS NULL OR suggested_type IN ('bill','invoice','statement','receipt','tax_form','other'));
ALTER TABLE mail_captures ADD COLUMN suggested_reason TEXT CHECK(suggested_reason IS NULL OR (length(suggested_reason) BETWEEN 1 AND 600 AND ${clean('suggested_reason')}));
ALTER TABLE mail_captures ADD COLUMN suggested_at TEXT CHECK(suggested_at IS NULL OR suggested_at GLOB ${ISO});

CREATE TRIGGER mail_captures_link_host_only_links BEFORE INSERT ON mail_captures
WHEN NEW.link_host IS NOT NULL AND NEW.flag <> 'link_only'
BEGIN SELECT RAISE(ABORT, 'only a link-only capture names where its link points'); END;
CREATE TRIGGER mail_captures_link_host_keep BEFORE UPDATE OF link_host ON mail_captures
WHEN NEW.link_host IS NOT OLD.link_host
BEGIN SELECT RAISE(ABORT, 'where a link points is kept as it was captured'); END;

CREATE TRIGGER mail_captures_suggestion_whole_insert BEFORE INSERT ON mail_captures
WHEN (NEW.suggested_type IS NULL) <> (NEW.suggested_reason IS NULL) OR (NEW.suggested_type IS NULL) <> (NEW.suggested_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'a suggested type comes with its reason and its time'); END;
CREATE TRIGGER mail_captures_suggestion_whole_update BEFORE UPDATE OF suggested_type, suggested_reason, suggested_at ON mail_captures
WHEN (NEW.suggested_type IS NULL) <> (NEW.suggested_reason IS NULL) OR (NEW.suggested_type IS NULL) <> (NEW.suggested_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'a suggested type comes with its reason and its time'); END;
CREATE TRIGGER mail_captures_suggestion_frozen BEFORE UPDATE OF suggested_type, suggested_reason, suggested_at ON mail_captures
WHEN OLD.kind <> 'unknown' AND (NEW.suggested_type IS NOT OLD.suggested_type OR NEW.suggested_reason IS NOT OLD.suggested_reason OR NEW.suggested_at IS NOT OLD.suggested_at)
BEGIN SELECT RAISE(ABORT, 'a suggestion is not changed once a person has set the type'); END;

CREATE TABLE mail_invoice_links(
  id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL REFERENCES mail_captures(id),
  invoice_id TEXT NOT NULL REFERENCES invoices(id),
  linked_by TEXT NOT NULL REFERENCES users(id),
  linked_at TEXT NOT NULL CHECK(linked_at GLOB ${ISO}),
  unlinked_by TEXT REFERENCES users(id),
  unlinked_at TEXT CHECK(unlinked_at IS NULL OR unlinked_at GLOB ${ISO}),
  CHECK((unlinked_by IS NULL) = (unlinked_at IS NULL))
);
CREATE UNIQUE INDEX idx_mail_invoice_links_live ON mail_invoice_links(capture_id) WHERE unlinked_at IS NULL;
CREATE INDEX idx_mail_invoice_links_invoice ON mail_invoice_links(invoice_id);
CREATE TRIGGER mail_invoice_links_capture_released BEFORE INSERT ON mail_invoice_links
WHEN NOT EXISTS (SELECT 1 FROM mail_captures WHERE id = NEW.capture_id AND state = 'released')
BEGIN SELECT RAISE(ABORT, 'only a released document is linked to an invoice'); END;
CREATE TRIGGER mail_invoice_links_invoice_posted BEFORE INSERT ON mail_invoice_links
WHEN NOT EXISTS (SELECT 1 FROM invoices WHERE id = NEW.invoice_id AND status = 'posted')
BEGIN SELECT RAISE(ABORT, 'a mail is linked only to a posted invoice'); END;
CREATE TRIGGER mail_invoice_links_who_may BEFORE INSERT ON mail_invoice_links
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.linked_by AND active = 1 AND role IN ('owner','bookkeeper'))
BEGIN SELECT RAISE(ABORT, 'an owner or a bookkeeper confirms which invoice a mail belongs to'); END;
CREATE TRIGGER mail_invoice_links_fresh BEFORE INSERT ON mail_invoice_links
WHEN NEW.unlinked_at IS NOT NULL OR NEW.unlinked_by IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'a link starts out in place'); END;
CREATE TRIGGER mail_invoice_links_keep BEFORE UPDATE ON mail_invoice_links
WHEN OLD.unlinked_at IS NOT NULL OR NEW.unlinked_at IS NULL OR NEW.id <> OLD.id OR NEW.capture_id <> OLD.capture_id OR NEW.invoice_id <> OLD.invoice_id
  OR NEW.linked_by <> OLD.linked_by OR NEW.linked_at <> OLD.linked_at
BEGIN SELECT RAISE(ABORT, 'a link is kept as it was; it can only be taken away, once'); END;
CREATE TRIGGER mail_invoice_links_unlink_who BEFORE UPDATE ON mail_invoice_links
WHEN NEW.unlinked_by IS NOT NULL AND NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.unlinked_by AND active = 1 AND role IN ('owner','bookkeeper'))
BEGIN SELECT RAISE(ABORT, 'an owner or a bookkeeper takes a link away'); END;
CREATE TRIGGER mail_invoice_links_no_delete BEFORE DELETE ON mail_invoice_links
BEGIN SELECT RAISE(ABORT, 'a link is never deleted'); END;
`;
