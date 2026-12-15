// Migration 23: the records behind mail intake (PLAN.md section 15, docs/MAIL-INTAKE-PHASE-1.md). It holds the mailboxes a company has approved,
// what was captured from them, and the rules that keep that safe; later migrations (26 to 34) add reading, filing and the rest.
//
// Every rule is here first, as a database rule, so that it holds even when the engine or a screen has a bug (decision 12). Applied migrations are
// frozen: never edit this one, add a new one.
//
// What is NOT stored here, on purpose: the access and refresh tokens, the device sign-in code, and the company file's password. They stay in the
// hub computer's protected store (secrets.ts), so a copy of this file, a backup or an export can never carry access to anyone's mail.

/** True when the text has no control characters and no NUL (a name, a subject, a folder: a line of ordinary text). */
const clean = (c: string) => `(instr(${c}, char(0)) = 0 AND ${c} NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*'))`;
const ISO = "'????-??-??T??:??:??*Z'";
/** SQL that is true when the user is active and may review this mailbox: its own connector, or an owner. */
const mayReview = (user: string, mailbox: string) =>
  `EXISTS (SELECT 1 FROM users u JOIN mailboxes b ON b.id = ${mailbox} WHERE u.id = ${user} AND u.active = 1 AND (u.role = 'owner' OR u.id = b.connector_id))`;
const mailboxOfMessage = (msg: string) => `(SELECT mailbox_id FROM mail_messages WHERE id = ${msg})`;

export const MAIL_MIGRATION = `
-- The connector right (MI-33): a flag on any user, not a role of its own. Owners may connect a mailbox without it (decided 2026-12-13).
ALTER TABLE users ADD COLUMN connector INTEGER NOT NULL DEFAULT 0 CHECK(connector IN (0,1));

-- A mailbox lives in the company file it was connected from (MI-47).
CREATE TABLE mailboxes(
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('microsoft')),
  address TEXT NOT NULL CHECK(length(address) BETWEEN 3 AND 254 AND address = lower(address) AND address GLOB '*?@?*'
    AND address NOT GLOB '*[^a-z0-9@._+-]*' AND length(address) - length(replace(address, '@', '')) = 1),
  display_name TEXT NOT NULL DEFAULT '' CHECK(length(display_name) <= 120 AND ${clean('display_name')}),
  connector_id TEXT NOT NULL REFERENCES users(id),
  access TEXT NOT NULL CHECK(access IN ('read_only','full')),
  status TEXT NOT NULL CHECK(status IN ('waiting_approval','approved','needs_reconnect','disconnected')),
  approved_by TEXT REFERENCES users(id),
  approved_at TEXT CHECK(approved_at IS NULL OR approved_at GLOB ${ISO}),
  approved_access TEXT CHECK(approved_access IS NULL OR approved_access IN ('read_only','full')),
  -- The first day mail is taken from (the start of the fiscal year when the mailbox was first approved, MI-12). Set once, never moved.
  backfill_from TEXT CHECK(backfill_from IS NULL OR backfill_from GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'),
  delta_token TEXT CHECK(delta_token IS NULL OR length(delta_token) <= 8192),
  last_checked_at TEXT CHECK(last_checked_at IS NULL OR last_checked_at GLOB ${ISO}),
  last_error TEXT CHECK(last_error IS NULL OR (length(last_error) BETWEEN 1 AND 60 AND last_error NOT GLOB '*[^a-z0-9_]*')),
  created_at TEXT NOT NULL CHECK(created_at GLOB ${ISO}),
  disconnected_at TEXT CHECK(disconnected_at IS NULL OR disconnected_at GLOB ${ISO}),
  -- Waiting for approval means nothing is approved. Approved (or only waiting to be reconnected) means an owner approved exactly this access level.
  CHECK(status <> 'waiting_approval' OR (approved_by IS NULL AND approved_at IS NULL AND approved_access IS NULL)),
  CHECK(status NOT IN ('approved','needs_reconnect') OR (approved_by IS NOT NULL AND approved_at IS NOT NULL AND approved_access IS NOT NULL
    AND approved_access = access AND backfill_from IS NOT NULL)),
  CHECK((status = 'disconnected') = (disconnected_at IS NOT NULL)),
  CHECK(status <> 'disconnected' OR delta_token IS NULL)
);
CREATE UNIQUE INDEX idx_mailboxes_address ON mailboxes(provider, address) WHERE status <> 'disconnected';
CREATE INDEX idx_mailboxes_connector ON mailboxes(connector_id);

CREATE TRIGGER mailboxes_start_waiting BEFORE INSERT ON mailboxes WHEN NEW.status <> 'waiting_approval'
BEGIN SELECT RAISE(ABORT, 'a mailbox starts out waiting for the owner to approve it'); END;
CREATE TRIGGER mailboxes_connector_valid_insert BEFORE INSERT ON mailboxes
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.connector_id AND active = 1 AND (role = 'owner' OR connector = 1))
BEGIN SELECT RAISE(ABORT, 'only an owner or someone with the connector right can connect a mailbox'); END;
CREATE TRIGGER mailboxes_connector_valid_update BEFORE UPDATE OF connector_id ON mailboxes
WHEN NEW.connector_id <> OLD.connector_id AND NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.connector_id AND active = 1 AND (role = 'owner' OR connector = 1))
BEGIN SELECT RAISE(ABORT, 'a mailbox can be handed only to an active owner or someone with the connector right'); END;
CREATE TRIGGER mailboxes_fixed_columns BEFORE UPDATE ON mailboxes
WHEN NEW.id <> OLD.id OR NEW.provider <> OLD.provider OR NEW.address <> OLD.address OR NEW.created_at <> OLD.created_at
BEGIN SELECT RAISE(ABORT, 'a mailbox keeps its address'); END;
CREATE TRIGGER mailboxes_status_moves BEFORE UPDATE OF status ON mailboxes
WHEN NEW.status <> OLD.status AND NOT (
  (OLD.status = 'waiting_approval' AND NEW.status IN ('approved','disconnected'))
  OR (OLD.status = 'approved' AND NEW.status IN ('waiting_approval','needs_reconnect','disconnected'))
  OR (OLD.status = 'needs_reconnect' AND NEW.status IN ('approved','waiting_approval','disconnected')))
BEGIN SELECT RAISE(ABORT, 'that is not a step a mailbox can take (a disconnected mailbox is connected afresh, never revived)'); END;
CREATE TRIGGER mailboxes_owner_approves BEFORE UPDATE ON mailboxes
WHEN NEW.status = 'approved' AND OLD.status = 'waiting_approval'
  AND NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.approved_by AND role = 'owner' AND active = 1)
BEGIN SELECT RAISE(ABORT, 'only an owner can approve a mailbox'); END;
CREATE TRIGGER mailboxes_reconnect_keeps_approval BEFORE UPDATE ON mailboxes
WHEN OLD.status = 'needs_reconnect' AND NEW.status = 'approved'
  AND (NEW.approved_by IS NOT OLD.approved_by OR NEW.approved_at IS NOT OLD.approved_at OR NEW.approved_access IS NOT OLD.approved_access OR NEW.access <> OLD.access)
BEGIN SELECT RAISE(ABORT, 'reconnecting a mailbox does not change what the owner approved'); END;
CREATE TRIGGER mailboxes_access_change_needs_approval BEFORE UPDATE OF access ON mailboxes
WHEN NEW.access <> OLD.access AND NEW.status NOT IN ('waiting_approval','disconnected')
BEGIN SELECT RAISE(ABORT, 'a changed access level needs the owner to approve it again'); END;
CREATE TRIGGER mailboxes_backfill_set_once BEFORE UPDATE OF backfill_from ON mailboxes
WHEN OLD.backfill_from IS NOT NULL AND NEW.backfill_from IS NOT OLD.backfill_from
BEGIN SELECT RAISE(ABORT, 'the day mail is taken from is set once and never moved'); END;
CREATE TRIGGER mailboxes_never_deleted BEFORE DELETE ON mailboxes
BEGIN SELECT RAISE(ABORT, 'a mailbox is disconnected, never deleted: captured documents refer to it'); END;

-- Nobody who still holds a live mailbox can be deactivated, or lose the connector right, until the mailbox has been handed to an owner (MI-50).
CREATE TRIGGER users_keep_mailbox_connectors BEFORE UPDATE OF active, connector, role ON users
WHEN (NEW.active = 0 OR (NEW.connector = 0 AND NEW.role <> 'owner'))
  AND EXISTS (SELECT 1 FROM mailboxes WHERE connector_id = NEW.id AND status <> 'disconnected')
BEGIN SELECT RAISE(ABORT, 'this person still connects a mailbox: hand it to the owner first'); END;

-- Senders a connector has decided about, per mailbox (MI-24).
CREATE TABLE mail_senders(
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),
  address TEXT NOT NULL CHECK(length(address) BETWEEN 3 AND 254 AND address = lower(address) AND address GLOB '*?@?*'
    AND address NOT GLOB '*[^a-z0-9@._+-]*' AND length(address) - length(replace(address, '@', '')) = 1),
  domain TEXT NOT NULL,
  rule TEXT NOT NULL CHECK(rule IN ('trusted','never')),
  set_by TEXT NOT NULL REFERENCES users(id),
  set_at TEXT NOT NULL CHECK(set_at GLOB ${ISO}),
  -- How many emails a 'never' rule has turned away, so the connector can see it work without anything of the email being kept (MI-24).
  suppressed_count INTEGER NOT NULL DEFAULT 0 CHECK(suppressed_count >= 0),
  last_suppressed_at TEXT CHECK(last_suppressed_at IS NULL OR last_suppressed_at GLOB ${ISO}),
  PRIMARY KEY(mailbox_id, address),
  CHECK(domain = substr(address, instr(address, '@') + 1))
);
CREATE TRIGGER mail_senders_set_by_reviewer_insert BEFORE INSERT ON mail_senders WHEN NOT ${mayReview('NEW.set_by', 'NEW.mailbox_id')}
BEGIN SELECT RAISE(ABORT, 'only the mailbox''s connector or an owner decides about a sender'); END;
CREATE TRIGGER mail_senders_set_by_reviewer_update BEFORE UPDATE ON mail_senders WHEN NOT ${mayReview('NEW.set_by', 'NEW.mailbox_id')}
BEGIN SELECT RAISE(ABORT, 'only the mailbox''s connector or an owner decides about a sender'); END;
CREATE TRIGGER mail_senders_fixed_key BEFORE UPDATE ON mail_senders WHEN NEW.mailbox_id <> OLD.mailbox_id OR NEW.address <> OLD.address
BEGIN SELECT RAISE(ABORT, 'a sender rule keeps its mailbox and address'); END;

-- The reference to a message (MI-15): who sent it, when, and where it was, never the whole message. Written once, never edited or removed.
CREATE TABLE mail_messages(
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),
  provider_message_id TEXT NOT NULL CHECK(length(provider_message_id) BETWEEN 1 AND 512 AND ${clean('provider_message_id')}),
  sender_address TEXT NOT NULL CHECK(length(sender_address) BETWEEN 3 AND 254 AND sender_address = lower(sender_address) AND sender_address GLOB '*?@?*'
    AND sender_address NOT GLOB '*[^a-z0-9@._+-]*' AND length(sender_address) - length(replace(sender_address, '@', '')) = 1),
  sender_name TEXT NOT NULL DEFAULT '' CHECK(length(sender_name) <= 200 AND ${clean('sender_name')}),
  received_at TEXT NOT NULL CHECK(received_at GLOB ${ISO}),
  subject TEXT NOT NULL DEFAULT '' CHECK(length(subject) <= 300 AND ${clean('subject')}),
  original_folder_id TEXT NOT NULL CHECK(length(original_folder_id) BETWEEN 1 AND 512 AND ${clean('original_folder_id')}),
  original_folder_name TEXT NOT NULL CHECK(length(original_folder_name) BETWEEN 1 AND 255 AND ${clean('original_folder_name')}),
  -- The email's own text, kept only when the text is itself the document (an emailed receipt). Plain text, never HTML that is shown as HTML.
  body_text TEXT CHECK(body_text IS NULL OR (length(body_text) BETWEEN 1 AND 100000 AND instr(body_text, char(0)) = 0)),
  captured_at TEXT NOT NULL CHECK(captured_at GLOB ${ISO}),
  UNIQUE(mailbox_id, provider_message_id)
);
CREATE INDEX idx_mail_messages_mailbox ON mail_messages(mailbox_id, received_at);
CREATE TRIGGER mail_messages_mailbox_approved BEFORE INSERT ON mail_messages
WHEN NOT EXISTS (SELECT 1 FROM mailboxes WHERE id = NEW.mailbox_id AND status = 'approved')
BEGIN SELECT RAISE(ABORT, 'nothing is captured from a mailbox the owner has not approved'); END;
CREATE TRIGGER mail_messages_not_before_backfill BEFORE INSERT ON mail_messages
WHEN substr(NEW.received_at, 1, 10) < (SELECT backfill_from FROM mailboxes WHERE id = NEW.mailbox_id)
BEGIN SELECT RAISE(ABORT, 'mail from before the day this mailbox is taken from is not captured'); END;
CREATE TRIGGER mail_messages_never_edited BEFORE UPDATE ON mail_messages
BEGIN SELECT RAISE(ABORT, 'a message reference is never edited'); END;
CREATE TRIGGER mail_messages_never_deleted BEFORE DELETE ON mail_messages
BEGIN SELECT RAISE(ABORT, 'a message reference is never removed: the documents refer to it'); END;

-- A captured file, stored once however many emails brought it (MI-14). Its type is decided by its own first bytes, never by its name.
CREATE TABLE mail_documents(
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL CHECK(length(filename) BETWEEN 1 AND 200 AND ${clean('filename')} AND filename NOT GLOB '*[/\\]*' AND filename NOT IN ('.','..')),
  content_type TEXT NOT NULL CHECK(content_type IN ('application/pdf','image/jpeg','image/png','image/heic','text/csv')),
  size INTEGER NOT NULL CHECK(size > 0 AND size <= 10485760),
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
  data BLOB NOT NULL CHECK(length(data) = size),
  created_at TEXT NOT NULL CHECK(created_at GLOB ${ISO}),
  UNIQUE(sha256)
);
CREATE TRIGGER mail_documents_type_matches_bytes BEFORE INSERT ON mail_documents
WHEN NOT (
  (NEW.content_type = 'application/pdf' AND hex(substr(NEW.data, 1, 5)) = '255044462D')
  OR (NEW.content_type = 'image/jpeg' AND hex(substr(NEW.data, 1, 3)) = 'FFD8FF')
  OR (NEW.content_type = 'image/png' AND hex(substr(NEW.data, 1, 8)) = '89504E470D0A1A0A')
  OR (NEW.content_type = 'image/heic' AND hex(substr(NEW.data, 5, 4)) = '66747970'
      AND hex(substr(NEW.data, 9, 4)) IN ('68656963','68656978','68657663','68657678','6D696631','6D736631'))
  OR (NEW.content_type = 'text/csv' AND instr(NEW.data, x'00') = 0))
BEGIN SELECT RAISE(ABORT, 'the file is not what its type says it is'); END;
CREATE TRIGGER mail_documents_never_edited BEFORE UPDATE ON mail_documents
BEGIN SELECT RAISE(ABORT, 'a captured file is never edited'); END;
CREATE TRIGGER mail_documents_never_deleted BEFORE DELETE ON mail_documents
BEGIN SELECT RAISE(ABORT, 'a captured file is never deleted: entries may rest on it'); END;

-- One row per captured thing: a document, or a flag that something needs a person (MI-8 to MI-11, MI-23).
CREATE TABLE mail_captures(
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL REFERENCES mail_messages(id),
  kind TEXT NOT NULL CHECK(kind IN ('invoice','receipt','statement','unknown')),
  flag TEXT NOT NULL DEFAULT 'none' CHECK(flag IN ('none','link_only','foreign_currency','unsupported_attachment','oversize','unreadable','possible_duplicate','body_document')),
  state TEXT NOT NULL CHECK(state IN ('held','released','rejected')),
  held_at TEXT NOT NULL CHECK(held_at GLOB ${ISO}),
  release_at TEXT NOT NULL CHECK(release_at GLOB ${ISO} AND release_at > held_at),
  released_at TEXT CHECK(released_at IS NULL OR released_at GLOB ${ISO}),
  released_by TEXT CHECK(released_by IS NULL OR length(released_by) BETWEEN 1 AND 64),
  reviewed_by TEXT REFERENCES users(id),
  rejected_at TEXT CHECK(rejected_at IS NULL OR rejected_at GLOB ${ISO}),
  flag_resolved_at TEXT CHECK(flag_resolved_at IS NULL OR flag_resolved_at GLOB ${ISO}),
  flag_resolved_by TEXT REFERENCES users(id),
  document_id TEXT REFERENCES mail_documents(id),
  -- What was not stored as a file, by name only, so a person can see what to go and get (an unsupported or oversize attachment).
  file_name TEXT CHECK(file_name IS NULL OR (length(file_name) BETWEEN 1 AND 200 AND ${clean('file_name')} AND file_name NOT GLOB '*[/\\]*')),
  file_type TEXT CHECK(file_type IS NULL OR (length(file_type) BETWEEN 1 AND 100 AND ${clean('file_type')})),
  -- A capture has a stored file unless it is one of the flags that has nothing to store.
  CHECK((document_id IS NOT NULL) = (flag NOT IN ('link_only','unsupported_attachment','oversize','body_document'))),
  -- Held, released and rejected each carry exactly their own facts. 'auto' is the 7-day release; 'linked' is a repeat of a file already released (MI-14); 'trusted' is a sender the connector trusts (MI-24).
  CHECK((state = 'held' AND released_at IS NULL AND released_by IS NULL AND rejected_at IS NULL AND reviewed_by IS NULL)
     OR (state = 'released' AND released_at IS NOT NULL AND released_by IS NOT NULL AND rejected_at IS NULL
         AND ((released_by IN ('auto','linked','trusted') AND reviewed_by IS NULL) OR (released_by NOT IN ('auto','linked','trusted') AND reviewed_by = released_by)))
     OR (state = 'rejected' AND rejected_at IS NOT NULL AND released_at IS NULL AND released_by IS NULL AND reviewed_by IS NOT NULL)),
  CHECK((flag_resolved_at IS NULL) = (flag_resolved_by IS NULL)),
  CHECK(flag_resolved_at IS NULL OR flag <> 'none')
);
-- One capture of a given file from a given message, and one of each flag per message and name, so a replayed sync cannot double anything (C1).
CREATE UNIQUE INDEX idx_mail_captures_message_document ON mail_captures(message_id, document_id) WHERE document_id IS NOT NULL;
CREATE UNIQUE INDEX idx_mail_captures_message_flag ON mail_captures(message_id, flag, COALESCE(file_name, '')) WHERE document_id IS NULL;
CREATE INDEX idx_mail_captures_state ON mail_captures(state, release_at);
CREATE INDEX idx_mail_captures_document ON mail_captures(document_id);

CREATE TRIGGER mail_captures_mailbox_approved BEFORE INSERT ON mail_captures
WHEN NOT EXISTS (SELECT 1 FROM mail_messages m JOIN mailboxes b ON b.id = m.mailbox_id WHERE m.id = NEW.message_id AND b.status = 'approved')
BEGIN SELECT RAISE(ABORT, 'nothing is captured from a mailbox the owner has not approved'); END;
CREATE TRIGGER mail_captures_body_needs_body BEFORE INSERT ON mail_captures
WHEN NEW.flag = 'body_document' AND (SELECT body_text FROM mail_messages WHERE id = NEW.message_id) IS NULL
BEGIN SELECT RAISE(ABORT, 'a body document needs the message text it came from'); END;
-- A new capture is held. It may arrive decided in two cases only: it comes from a sender the connector trusts, or it repeats a file that is already
-- decided in the SAME mailbox (the owner's rule, 2026-12-13): released if one copy is released, rejected only if every copy was rejected.
CREATE TRIGGER mail_captures_start_held BEFORE INSERT ON mail_captures
WHEN NEW.state <> 'held' AND NOT (
  (NEW.state = 'released' AND NEW.released_by = 'trusted' AND EXISTS (
     SELECT 1 FROM mail_messages m JOIN mail_senders s ON s.mailbox_id = m.mailbox_id AND s.address = m.sender_address
     WHERE m.id = NEW.message_id AND s.rule = 'trusted'))
  OR NEW.document_id IS NOT NULL AND (
    (NEW.state = 'released' AND NEW.released_by = 'linked' AND EXISTS (
       SELECT 1 FROM mail_captures c JOIN mail_messages m ON m.id = c.message_id
       WHERE c.document_id = NEW.document_id AND c.state = 'released' AND m.mailbox_id = ${mailboxOfMessage('NEW.message_id')}))
    OR (NEW.state = 'rejected' AND EXISTS (
       SELECT 1 FROM mail_captures c JOIN mail_messages m ON m.id = c.message_id
       WHERE c.document_id = NEW.document_id AND c.state = 'rejected' AND m.mailbox_id = ${mailboxOfMessage('NEW.message_id')})
       AND NOT EXISTS (
       SELECT 1 FROM mail_captures c JOIN mail_messages m ON m.id = c.message_id
       WHERE c.document_id = NEW.document_id AND c.state <> 'rejected' AND m.mailbox_id = ${mailboxOfMessage('NEW.message_id')})
       AND ${mayReview('NEW.reviewed_by', mailboxOfMessage('NEW.message_id'))})))
BEGIN SELECT RAISE(ABORT, 'a new capture is held until the connector has seen it'); END;
CREATE TRIGGER mail_captures_fixed_columns BEFORE UPDATE ON mail_captures
WHEN NEW.id <> OLD.id OR NEW.message_id <> OLD.message_id OR NEW.document_id IS NOT OLD.document_id OR NEW.held_at <> OLD.held_at
  OR NEW.file_name IS NOT OLD.file_name OR NEW.file_type IS NOT OLD.file_type
BEGIN SELECT RAISE(ABORT, 'what was captured is never changed'); END;
CREATE TRIGGER mail_captures_states_only_forward BEFORE UPDATE ON mail_captures
WHEN OLD.state <> 'held' AND NEW.state <> OLD.state
BEGIN SELECT RAISE(ABORT, 'a decided capture cannot be reopened, released after being rejected, or the other way round'); END;
CREATE TRIGGER mail_captures_decided_is_final BEFORE UPDATE ON mail_captures
WHEN OLD.state IN ('released','rejected') AND (NEW.kind <> OLD.kind OR NEW.flag <> OLD.flag OR NEW.release_at <> OLD.release_at
  OR NEW.released_at IS NOT OLD.released_at OR NEW.released_by IS NOT OLD.released_by OR NEW.reviewed_by IS NOT OLD.reviewed_by OR NEW.rejected_at IS NOT OLD.rejected_at)
BEGIN SELECT RAISE(ABORT, 'a decided capture is not changed'); END;
CREATE TRIGGER mail_captures_release_by_connector BEFORE UPDATE ON mail_captures
WHEN OLD.state = 'held' AND NEW.state = 'released'
  AND NOT (NEW.released_by = 'auto' AND NEW.released_at >= OLD.release_at)
  AND NOT ${mayReview('NEW.released_by', mailboxOfMessage('NEW.message_id'))}
BEGIN SELECT RAISE(ABORT, 'a capture is released by its connector or an owner, or by the program once its 7 days are over'); END;
CREATE TRIGGER mail_captures_reject_by_connector BEFORE UPDATE ON mail_captures
WHEN OLD.state = 'held' AND NEW.state = 'rejected' AND NOT ${mayReview('NEW.reviewed_by', mailboxOfMessage('NEW.message_id'))}
BEGIN SELECT RAISE(ABORT, 'a capture is rejected by its connector or an owner'); END;
CREATE TRIGGER mail_captures_hold_only_extends BEFORE UPDATE ON mail_captures
WHEN NEW.release_at <> OLD.release_at AND (OLD.state <> 'held' OR NEW.release_at < OLD.release_at)
BEGIN SELECT RAISE(ABORT, 'the time a held capture is released can only be moved later'); END;
CREATE TRIGGER mail_captures_never_deleted BEFORE DELETE ON mail_captures
BEGIN SELECT RAISE(ABORT, 'a capture is never deleted: entries may rest on it'); END;

-- Every move of an email in the mailbox, with the folder it came from, so each can be undone (MI-19). Only a full mailbox is ever filed (MI-17).
CREATE TABLE mail_filings(
  id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL REFERENCES mail_captures(id),
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),
  from_folder_id TEXT NOT NULL CHECK(length(from_folder_id) BETWEEN 1 AND 512 AND ${clean('from_folder_id')}),
  from_folder_name TEXT NOT NULL CHECK(length(from_folder_name) BETWEEN 1 AND 255 AND ${clean('from_folder_name')}),
  to_folder TEXT NOT NULL CHECK(to_folder IN ('Invoices','Receipts','Statements','Needs attention')),
  state TEXT NOT NULL CHECK(state IN ('pending','done','failed','undone')),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 1000),
  last_error TEXT CHECK(last_error IS NULL OR (length(last_error) BETWEEN 1 AND 60 AND last_error NOT GLOB '*[^a-z0-9_]*')),
  at TEXT NOT NULL CHECK(at GLOB ${ISO}),
  undone_at TEXT CHECK(undone_at IS NULL OR undone_at GLOB ${ISO}),
  CHECK((state = 'undone') = (undone_at IS NOT NULL))
);
CREATE INDEX idx_mail_filings_capture ON mail_filings(capture_id);
CREATE TRIGGER mail_filings_full_mailbox_only BEFORE INSERT ON mail_filings
WHEN NOT EXISTS (SELECT 1 FROM mailboxes WHERE id = NEW.mailbox_id AND access = 'full' AND status = 'approved')
BEGIN SELECT RAISE(ABORT, 'mail is filed only in a mailbox that is approved with full access; a read-only mailbox is never changed'); END;
CREATE TRIGGER mail_filings_mailbox_matches_capture BEFORE INSERT ON mail_filings
WHEN NEW.mailbox_id IS NOT (SELECT m.mailbox_id FROM mail_captures c JOIN mail_messages m ON m.id = c.message_id WHERE c.id = NEW.capture_id)
BEGIN SELECT RAISE(ABORT, 'a filing belongs to the mailbox its message came from'); END;
CREATE TRIGGER mail_filings_start_pending BEFORE INSERT ON mail_filings WHEN NEW.state <> 'pending'
BEGIN SELECT RAISE(ABORT, 'a filing starts out pending'); END;
CREATE TRIGGER mail_filings_fixed_columns BEFORE UPDATE ON mail_filings
WHEN NEW.id <> OLD.id OR NEW.capture_id <> OLD.capture_id OR NEW.mailbox_id <> OLD.mailbox_id OR NEW.from_folder_id <> OLD.from_folder_id
  OR NEW.from_folder_name <> OLD.from_folder_name OR NEW.to_folder <> OLD.to_folder OR NEW.at <> OLD.at
BEGIN SELECT RAISE(ABORT, 'a filing keeps the folder it came from and the folder it went to'); END;
CREATE TRIGGER mail_filings_state_moves BEFORE UPDATE OF state ON mail_filings
WHEN NEW.state <> OLD.state AND NOT (
  (OLD.state = 'pending' AND NEW.state IN ('done','failed'))
  OR (OLD.state = 'failed' AND NEW.state IN ('pending','done'))
  OR (OLD.state = 'done' AND NEW.state = 'undone'))
BEGIN SELECT RAISE(ABORT, 'that is not a step a filing can take'); END;
CREATE TRIGGER mail_filings_never_deleted BEFORE DELETE ON mail_filings
BEGIN SELECT RAISE(ABORT, 'a filing is never deleted: it is how a move is undone'); END;
`;

// Migration 24: Microsoft sign-in (Phase 2). A mailbox is now created by a sign-in, so its address is one Microsoft confirmed, and the owner can approve only
// a mailbox that has signed in at the level of access asked for. The tokens themselves are still NOT here: only the day and level of the last sign-in.
export const MAIL_SIGNIN_MIGRATION = `
ALTER TABLE mailboxes ADD COLUMN signed_in_at TEXT CHECK(signed_in_at IS NULL OR signed_in_at GLOB ${ISO});
-- The level of access that the sign-in's consent covers. Moving a mailbox to a higher level needs a new sign-in, because Microsoft asks for consent again (MI-2).
ALTER TABLE mailboxes ADD COLUMN signed_in_access TEXT CHECK(signed_in_access IS NULL OR signed_in_access IN ('read_only','full'));

CREATE TRIGGER mailboxes_signin_pair_insert BEFORE INSERT ON mailboxes
WHEN (NEW.signed_in_at IS NULL) <> (NEW.signed_in_access IS NULL)
BEGIN SELECT RAISE(ABORT, 'a sign-in has both a day and a level of access'); END;
CREATE TRIGGER mailboxes_signin_pair_update BEFORE UPDATE OF signed_in_at, signed_in_access ON mailboxes
WHEN (NEW.signed_in_at IS NULL) <> (NEW.signed_in_access IS NULL)
BEGIN SELECT RAISE(ABORT, 'a sign-in has both a day and a level of access'); END;

CREATE TRIGGER mailboxes_approve_needs_signin BEFORE UPDATE ON mailboxes
WHEN NEW.status = 'approved' AND OLD.status = 'waiting_approval' AND (NEW.signed_in_at IS NULL OR NEW.signed_in_access IS NOT NEW.access)
BEGIN SELECT RAISE(ABORT, 'a mailbox can be approved only after Microsoft has confirmed it at the level of access asked for'); END;
CREATE TRIGGER mailboxes_reconnect_needs_signin BEFORE UPDATE ON mailboxes
WHEN NEW.status = 'approved' AND OLD.status = 'needs_reconnect'
  AND (NEW.signed_in_at IS NULL OR NEW.signed_in_access IS NOT NEW.access OR NEW.signed_in_at IS OLD.signed_in_at)
BEGIN SELECT RAISE(ABORT, 'a mailbox is reconnected only by signing in again'); END;
CREATE TRIGGER mailboxes_signin_only_while_live BEFORE UPDATE OF signed_in_at ON mailboxes
WHEN NEW.signed_in_at IS NOT NULL AND NEW.status = 'disconnected'
BEGIN SELECT RAISE(ABORT, 'a disconnected mailbox holds no sign-in'); END;
CREATE TRIGGER mailboxes_disconnect_drops_signin BEFORE UPDATE OF status ON mailboxes
WHEN NEW.status = 'disconnected' AND (NEW.signed_in_at IS NOT NULL OR NEW.signed_in_access IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'disconnecting a mailbox ends its sign-in'); END;
`;

// Migration 25: filing mail in the mailbox (PLAN.md MI-17 to MI-22, MI-52 and the decisions of 2026-12-13).
// A person picks a type (invoice, receipt, statement) when confirming a held item, or later for one released without a type (a trusted sender, the
// 7-day release). Books never guesses a type. A type is set once, from "unknown", by someone who may look after the mailbox. A filing may only put
// an email where its capture's own type or flag says it belongs.
export const MAIL_FILING_MIGRATION = `
ALTER TABLE mail_captures ADD COLUMN kind_set_by TEXT REFERENCES users(id);
ALTER TABLE mail_captures ADD COLUMN kind_set_at TEXT CHECK(kind_set_at IS NULL OR kind_set_at GLOB ${ISO});

CREATE TRIGGER mail_captures_kind_pair_insert BEFORE INSERT ON mail_captures
WHEN (NEW.kind_set_by IS NULL) <> (NEW.kind_set_at IS NULL) OR (NEW.kind_set_by IS NOT NULL AND NEW.kind = 'unknown')
BEGIN SELECT RAISE(ABORT, 'a type set by a person has the person, the time and a real type'); END;
CREATE TRIGGER mail_captures_kind_pair_update BEFORE UPDATE OF kind, kind_set_by, kind_set_at ON mail_captures
WHEN (NEW.kind_set_by IS NULL) <> (NEW.kind_set_at IS NULL) OR (NEW.kind_set_by IS NOT NULL AND NEW.kind = 'unknown')
BEGIN SELECT RAISE(ABORT, 'a type set by a person has the person, the time and a real type'); END;

-- Replaces the rule of migration 23 that froze "kind" with everything else once decided: the type may be set once, from unknown, and nothing else changes.
DROP TRIGGER mail_captures_decided_is_final;
CREATE TRIGGER mail_captures_decided_is_final BEFORE UPDATE ON mail_captures
WHEN OLD.state IN ('released','rejected') AND (NEW.flag <> OLD.flag OR NEW.release_at <> OLD.release_at
  OR NEW.released_at IS NOT OLD.released_at OR NEW.released_by IS NOT OLD.released_by OR NEW.reviewed_by IS NOT OLD.reviewed_by OR NEW.rejected_at IS NOT OLD.rejected_at)
BEGIN SELECT RAISE(ABORT, 'a decided capture is not changed'); END;
CREATE TRIGGER mail_captures_kind_set_once BEFORE UPDATE OF kind ON mail_captures
WHEN NEW.kind <> OLD.kind AND NOT (
  OLD.kind = 'unknown' AND NEW.kind <> 'unknown' AND OLD.state <> 'rejected'
  AND NEW.kind_set_by IS NOT NULL AND NEW.kind_set_by IS NOT OLD.kind_set_by
  AND EXISTS (SELECT 1 FROM users u JOIN mailboxes b ON b.id = ${mailboxOfMessage('NEW.message_id')}
              WHERE u.id = NEW.kind_set_by AND u.active = 1 AND (u.role IN ('owner','bookkeeper') OR u.id = b.connector_id)))
BEGIN SELECT RAISE(ABORT, 'the type of a captured item is set once, from unknown, by someone who looks after the mailbox'); END;
CREATE TRIGGER mail_captures_rejected_keeps_kind BEFORE UPDATE OF kind ON mail_captures
WHEN OLD.state = 'rejected' AND NEW.kind <> OLD.kind
BEGIN SELECT RAISE(ABORT, 'a rejected capture is not changed'); END;

-- An email goes to a type folder only for a released capture of that type, and to Needs attention only for a capture that has a flag.
CREATE TRIGGER mail_filings_folder_matches_capture BEFORE INSERT ON mail_filings
WHEN NOT (
  (NEW.to_folder = 'Invoices' AND EXISTS (SELECT 1 FROM mail_captures WHERE id = NEW.capture_id AND state = 'released' AND kind = 'invoice'))
  OR (NEW.to_folder = 'Receipts' AND EXISTS (SELECT 1 FROM mail_captures WHERE id = NEW.capture_id AND state = 'released' AND kind = 'receipt'))
  OR (NEW.to_folder = 'Statements' AND EXISTS (SELECT 1 FROM mail_captures WHERE id = NEW.capture_id AND state = 'released' AND kind = 'statement'))
  OR (NEW.to_folder = 'Needs attention' AND EXISTS (SELECT 1 FROM mail_captures WHERE id = NEW.capture_id AND state IN ('held','released') AND flag <> 'none')))
BEGIN SELECT RAISE(ABORT, 'an email is filed where its capture says it belongs: a type folder for a confirmed type, Needs attention for a flag'); END;
-- A capture has at most one move waiting or failing at a time; the next is made only when that one is settled.
CREATE UNIQUE INDEX idx_mail_filings_open ON mail_filings(capture_id) WHERE state IN ('pending','failed');
`;

// Migration 26: a captured invoice read into a draft bill (PLAN.md MI-26, MI-27, MI-29, decided 2026-12-13).
// The draft is never posted by the program. A draft from a vendor Books has not seen, or from a sender domain it has not seen with that vendor, is marked
// "needs confirmation": the database refuses to post that bill until an owner or bookkeeper has confirmed it. Bank-detail changes come with a bank-detail reader.
export const MAIL_DRAFT_MIGRATION = `
CREATE TABLE mail_drafts(
  capture_id TEXT PRIMARY KEY REFERENCES mail_captures(id),
  -- The draft is the bill's own; if the draft bill is deleted this link goes with it and the capture can be read again.
  bill_id TEXT NOT NULL UNIQUE REFERENCES bills(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL CHECK(created_at GLOB ${ISO}),
  -- The domain the email came from, kept so a later email from the same vendor can be compared with it.
  sender_domain TEXT NOT NULL CHECK(length(sender_domain) BETWEEN 3 AND 253 AND sender_domain = lower(sender_domain) AND sender_domain NOT GLOB '*[^a-z0-9.-]*'),
  vendor_created INTEGER NOT NULL CHECK(vendor_created IN (0,1)),
  review TEXT NOT NULL CHECK(review IN ('clear','needs_confirmation')),
  reasons TEXT NOT NULL CHECK(reasons IN ('', 'new_vendor', 'new_sender_domain', 'new_vendor,new_sender_domain')),
  confirmed_by TEXT REFERENCES users(id),
  confirmed_at TEXT CHECK(confirmed_at IS NULL OR confirmed_at GLOB ${ISO}),
  CHECK((confirmed_by IS NULL) = (confirmed_at IS NULL)),
  CHECK((review = 'clear' AND reasons = '' AND confirmed_by IS NULL) OR (review = 'needs_confirmation' AND reasons <> ''))
);
CREATE INDEX idx_mail_drafts_bill ON mail_drafts(bill_id);

CREATE TRIGGER mail_drafts_capture_ok BEFORE INSERT ON mail_drafts
WHEN NOT EXISTS (SELECT 1 FROM mail_captures WHERE id = NEW.capture_id AND state = 'released' AND kind = 'invoice' AND document_id IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'only a released invoice with a file is read into a draft bill'); END;
CREATE TRIGGER mail_drafts_maker_ok BEFORE INSERT ON mail_drafts
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.created_by AND active = 1 AND role IN ('owner','bookkeeper'))
BEGIN SELECT RAISE(ABORT, 'a draft is made by an owner or a bookkeeper'); END;
CREATE TRIGGER mail_drafts_bill_is_draft BEFORE INSERT ON mail_drafts
WHEN NOT EXISTS (SELECT 1 FROM bills WHERE id = NEW.bill_id AND status = 'draft')
BEGIN SELECT RAISE(ABORT, 'a draft from mail is linked to a draft bill'); END;
CREATE TRIGGER mail_drafts_domain_matches BEFORE INSERT ON mail_drafts
WHEN NEW.sender_domain IS NOT (SELECT substr(g.sender_address, instr(g.sender_address, '@') + 1) FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id WHERE c.id = NEW.capture_id)
BEGIN SELECT RAISE(ABORT, 'the domain kept is the domain the email came from'); END;
CREATE TRIGGER mail_drafts_not_confirmed_at_birth BEFORE INSERT ON mail_drafts
WHEN NEW.confirmed_by IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'a draft is confirmed after it is made, by someone looking at it'); END;
CREATE TRIGGER mail_drafts_fixed_columns BEFORE UPDATE ON mail_drafts
WHEN NEW.capture_id <> OLD.capture_id OR NEW.bill_id <> OLD.bill_id OR NEW.created_by <> OLD.created_by OR NEW.created_at <> OLD.created_at
  OR NEW.sender_domain <> OLD.sender_domain OR NEW.vendor_created <> OLD.vendor_created OR NEW.review <> OLD.review OR NEW.reasons <> OLD.reasons
BEGIN SELECT RAISE(ABORT, 'what was found about a draft is not changed'); END;
CREATE TRIGGER mail_drafts_confirm_once BEFORE UPDATE OF confirmed_by, confirmed_at ON mail_drafts
WHEN NOT (OLD.review = 'needs_confirmation' AND OLD.confirmed_by IS NULL AND NEW.confirmed_by IS NOT NULL
  AND EXISTS (SELECT 1 FROM users WHERE id = NEW.confirmed_by AND active = 1 AND role IN ('owner','bookkeeper')))
BEGIN SELECT RAISE(ABORT, 'a draft that needs it is confirmed once, by an owner or a bookkeeper'); END;

-- The bill itself: a draft read from mail that still needs its sender confirmed cannot be posted, whoever asks and however.
CREATE TRIGGER bills_mail_draft_confirmed BEFORE UPDATE OF status ON bills
WHEN NEW.status = 'posted' AND OLD.status = 'draft'
  AND EXISTS (SELECT 1 FROM mail_drafts WHERE bill_id = NEW.id AND review = 'needs_confirmation' AND confirmed_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'a bill read from mail needs its sender confirmed before it is posted'); END;
`;

// Migration 27: a captured receipt read into a draft expense entry (PLAN.md MI-26, MI-27, decided 2026-12-13).
// A receipt is already paid, so the draft debits the expense account the bookkeeper chose and credits the account it was paid from, also chosen by them.
// The draft is an ordinary draft journal entry; it is never posted by the program.
export const MAIL_RECEIPT_MIGRATION = `
CREATE TABLE mail_entry_drafts(
  capture_id TEXT PRIMARY KEY REFERENCES mail_captures(id),
  entry_id TEXT NOT NULL UNIQUE REFERENCES journal_entries(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL CHECK(created_at GLOB ${ISO}),
  charge_account_id TEXT NOT NULL REFERENCES accounts(id),
  paid_from_account_id TEXT NOT NULL REFERENCES accounts(id),
  CHECK(charge_account_id <> paid_from_account_id)
);
CREATE TRIGGER mail_entry_drafts_capture_ok BEFORE INSERT ON mail_entry_drafts
WHEN NOT EXISTS (SELECT 1 FROM mail_captures WHERE id = NEW.capture_id AND state = 'released' AND kind = 'receipt' AND document_id IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'only a released receipt with a file is read into a draft entry'); END;
CREATE TRIGGER mail_entry_drafts_maker_ok BEFORE INSERT ON mail_entry_drafts
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.created_by AND active = 1 AND role IN ('owner','bookkeeper'))
BEGIN SELECT RAISE(ABORT, 'a draft is made by an owner or a bookkeeper'); END;
CREATE TRIGGER mail_entry_drafts_entry_is_draft BEFORE INSERT ON mail_entry_drafts
WHEN NOT EXISTS (SELECT 1 FROM journal_entries WHERE id = NEW.entry_id AND status = 'draft')
BEGIN SELECT RAISE(ABORT, 'a draft from mail is linked to a draft entry'); END;
CREATE TRIGGER mail_entry_drafts_accounts_ok BEFORE INSERT ON mail_entry_drafts
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.charge_account_id AND type = 'expense' AND archived = 0)
  OR NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.paid_from_account_id AND type IN ('asset','liability') AND archived = 0)
BEGIN SELECT RAISE(ABORT, 'a receipt is charged to an expense account and paid from an asset or liability account'); END;
CREATE TRIGGER mail_entry_drafts_never_changed BEFORE UPDATE ON mail_entry_drafts
BEGIN SELECT RAISE(ABORT, 'the link between a receipt and its draft is not changed'); END;
`;

// Migration 28: outside AI for reading one document, on demand (PLAN.md MI-28, decided 2026-12-13).
// The owner allows a connected service to be sent DOCUMENTS (separately from bank lines, and off until they do). A bookkeeper then asks for it one document
// at a time, after being told what is sent. Every use is recorded and the record cannot be changed or removed.
export const MAIL_OUTSIDE_AI_MIGRATION = `
ALTER TABLE ai_service_settings ADD COLUMN send_documents INTEGER NOT NULL DEFAULT 0 CHECK(send_documents IN (0, 1));

CREATE TABLE mail_ai_uses(
  id TEXT PRIMARY KEY,
  capture_id TEXT NOT NULL REFERENCES mail_captures(id),
  provider TEXT NOT NULL CHECK(provider IN ('anthropic', 'openai')),
  model TEXT NOT NULL CHECK(length(model) BETWEEN 1 AND 200),
  purpose TEXT NOT NULL CHECK(purpose IN ('invoice', 'receipt')),
  used_by TEXT NOT NULL REFERENCES users(id),
  used_at TEXT NOT NULL CHECK(used_at GLOB ${ISO}),
  chars_sent INTEGER NOT NULL CHECK(chars_sent BETWEEN 1 AND 100000)
);
CREATE INDEX idx_mail_ai_uses_capture ON mail_ai_uses(capture_id);
CREATE TRIGGER mail_ai_uses_allowed BEFORE INSERT ON mail_ai_uses
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.used_by AND active = 1 AND role IN ('owner','bookkeeper'))
  OR NOT EXISTS (SELECT 1 FROM mail_captures WHERE id = NEW.capture_id AND state = 'released' AND document_id IS NOT NULL)
  OR NOT EXISTS (SELECT 1 FROM ai_consents WHERE provider = NEW.provider)
  OR NOT EXISTS (SELECT 1 FROM ai_service_settings WHERE provider = NEW.provider AND enabled = 1 AND send_documents = 1)
  OR NEW.provider IS NOT (SELECT ai_remote FROM company_settings WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'outside AI is used only for a released document, by an owner or a bookkeeper, with a connected, allowed and chosen service'); END;
CREATE TRIGGER mail_ai_uses_no_update BEFORE UPDATE ON mail_ai_uses BEGIN SELECT RAISE(ABORT, 'a record of outside AI use is not changed'); END;
CREATE TRIGGER mail_ai_uses_no_delete BEFORE DELETE ON mail_ai_uses BEGIN SELECT RAISE(ABORT, 'a record of outside AI use is not removed'); END;
-- A service cannot be chosen, or kept, as the one for documents unless it is allowed them; allowing documents is separate from bank lines.
`;

// Migration 29: where an invoice asks to be paid (PLAN.md MI-29, decided 2026-12-13).
// A vendor's known bank details are only ever added by a person confirming a draft. A draft whose details are the first seen for the vendor, or differ from the
// known ones, needs that confirmation before its bill can be posted (the database refuses otherwise).
export const MAIL_BANK_DETAIL_MIGRATION = `
CREATE TABLE vendor_bank_details(
  id TEXT PRIMARY KEY,
  vendor_id TEXT NOT NULL REFERENCES vendors(id),
  kind TEXT NOT NULL CHECK(kind IN ('iban','routing','sort_code','account')),
  key_hash TEXT NOT NULL CHECK(length(key_hash) = 64 AND key_hash NOT GLOB '*[^0-9a-f]*'),
  shown TEXT NOT NULL CHECK(length(shown) BETWEEN 1 AND 100),
  added_by TEXT NOT NULL REFERENCES users(id),
  added_at TEXT NOT NULL CHECK(added_at GLOB ${ISO}),
  source_capture_id TEXT NOT NULL REFERENCES mail_captures(id),
  UNIQUE(vendor_id, key_hash)
);
CREATE TRIGGER vendor_bank_details_by_person BEFORE INSERT ON vendor_bank_details
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.added_by AND active = 1 AND role IN ('owner','bookkeeper'))
BEGIN SELECT RAISE(ABORT, 'a vendor''s bank details are confirmed by an owner or a bookkeeper'); END;
CREATE TRIGGER vendor_bank_details_no_update BEFORE UPDATE ON vendor_bank_details BEGIN SELECT RAISE(ABORT, 'known bank details are not changed'); END;
CREATE TRIGGER vendor_bank_details_no_delete BEFORE DELETE ON vendor_bank_details BEGIN SELECT RAISE(ABORT, 'known bank details are not removed'); END;

CREATE TABLE mail_draft_bank(
  capture_id TEXT PRIMARY KEY REFERENCES mail_drafts(capture_id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK(reason IN ('new_bank_details','changed_bank_details')),
  -- what the invoice asked to be paid to: a list of {kind, keyHash, shown}
  found TEXT NOT NULL CHECK(json_valid(found) AND json_type(found) = 'array' AND json_array_length(found) BETWEEN 1 AND 20),
  created_at TEXT NOT NULL CHECK(created_at GLOB ${ISO}),
  confirmed_by TEXT REFERENCES users(id),
  confirmed_at TEXT CHECK(confirmed_at IS NULL OR confirmed_at GLOB ${ISO}),
  CHECK((confirmed_by IS NULL) = (confirmed_at IS NULL))
);
CREATE TRIGGER mail_draft_bank_open_at_birth BEFORE INSERT ON mail_draft_bank
WHEN NEW.confirmed_by IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'bank details are confirmed after the draft is made, by someone looking at it'); END;
CREATE TRIGGER mail_draft_bank_confirm_once BEFORE UPDATE ON mail_draft_bank
WHEN NEW.capture_id <> OLD.capture_id OR NEW.reason <> OLD.reason OR NEW.found <> OLD.found OR NEW.created_at <> OLD.created_at
  OR OLD.confirmed_by IS NOT NULL OR NEW.confirmed_by IS NULL
  OR NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.confirmed_by AND active = 1 AND role IN ('owner','bookkeeper'))
BEGIN SELECT RAISE(ABORT, 'bank details are confirmed once, by an owner or a bookkeeper'); END;

CREATE TRIGGER bills_mail_bank_confirmed BEFORE UPDATE OF status ON bills
WHEN NEW.status = 'posted' AND OLD.status = 'draft'
  AND EXISTS (SELECT 1 FROM mail_draft_bank b JOIN mail_drafts d ON d.capture_id = b.capture_id WHERE d.bill_id = NEW.id AND b.confirmed_at IS NULL)
BEGIN SELECT RAISE(ABORT, 'a bill read from mail needs its bank details confirmed before it is posted'); END;
`;

// Migration 30: an emailed receipt whose body is itself the document (PLAN.md MI-15, decided 2026-12-13). Such a capture has no file, only the message text, so
// the two rules that asked for a file (reading a receipt into a draft entry, and recording an outside-AI use) now also accept a body document.
export const MAIL_BODY_DOCUMENT_MIGRATION = `
DROP TRIGGER mail_entry_drafts_capture_ok;
CREATE TRIGGER mail_entry_drafts_capture_ok BEFORE INSERT ON mail_entry_drafts
WHEN NOT EXISTS (SELECT 1 FROM mail_captures WHERE id = NEW.capture_id AND state = 'released' AND kind = 'receipt' AND (document_id IS NOT NULL OR flag = 'body_document'))
BEGIN SELECT RAISE(ABORT, 'only a released receipt with a file or an email body is read into a draft entry'); END;
DROP TRIGGER mail_ai_uses_allowed;
CREATE TRIGGER mail_ai_uses_allowed BEFORE INSERT ON mail_ai_uses
WHEN NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.used_by AND active = 1 AND role IN ('owner','bookkeeper'))
  OR NOT EXISTS (SELECT 1 FROM mail_captures WHERE id = NEW.capture_id AND state = 'released' AND (document_id IS NOT NULL OR flag = 'body_document'))
  OR NOT EXISTS (SELECT 1 FROM ai_consents WHERE provider = NEW.provider)
  OR NOT EXISTS (SELECT 1 FROM ai_service_settings WHERE provider = NEW.provider AND enabled = 1 AND send_documents = 1)
  OR NEW.provider IS NOT (SELECT ai_remote FROM company_settings WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'outside AI is used only for a released document, by an owner or a bookkeeper, with a connected, allowed and chosen service'); END;
`;

/** The plain text of an email body: markup, scripts and styles removed, the common entities decoded, white space collapsed. Never executed or rendered. */
export function bodyToText(body: string, type: 'html' | 'text'): string {
  let t = body;
  if (type === 'html') {
    t = t.replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|tr|li|h[1-6])>/gi, '\n').replace(/<\/t[dh]>/gi, '  ').replace(/<[^>]*>/g, ' ');
    t = t.replace(/&nbsp;/gi, ' ').replace(/&lt;/gi, '<').replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").replace(/&#(\d{1,5});/g, (_m, n: string) => String.fromCharCode(Number(n))).replace(/&amp;/gi, '&');
  }
  return t.replace(/\u0000/g, '').replace(/[ \t\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim().slice(0, 100000);
}
const RECEIPT_WORDS = /\b(receipt|invoice|order confirmation|your order|order (?:number|no\.?|#)|payment (?:received|confirmation|successful)|thank you for your (?:order|purchase|payment)|tax invoice|billing statement|you(?:'|’)ve been charged|amount charged)\b/i;
const MONEY = /(?:[$€£]\s?\d[\d,]*\.\d{2}\b|\b\d[\d,]*\.\d{2}\s?(?:USD|EUR|GBP|CAD|AUD)\b)/;
/** An email with no usable attachment is taken for a receipt only when its subject or text says so and it shows an amount of money. The connector still decides. */
export function looksLikeReceipt(subject: string, text: string): boolean {
  return (RECEIPT_WORDS.test(subject) || RECEIPT_WORDS.test(text.slice(0, 20000))) && MONEY.test(text.slice(0, 50000));
}

// Migration 31: the record of what a person did to a mailbox from the mail client (PLAN.md MI-62, Phase 4b): emails moved (to another folder, or to Deleted Items),
// folders made, folders renamed. It is the journal behind Undo and a trail of its own. Only a mailbox that is approved with full access is ever changed, and only by
// the person who looks after it or an owner. A row is written first as "pending", then settled; it is never edited otherwise and never deleted. A move can be undone
// only while it is still the latest thing done to that email, a rename only while it is still the latest rename of that folder; making a folder is not undone
// (Books never deletes a folder).
export const MAIL_ACTION_MIGRATION = `
CREATE TABLE mail_actions(
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL CHECK(kind IN ('move','create_folder','rename_folder')),
  state TEXT NOT NULL CHECK(state IN ('pending','done','failed','undone')),
  message_id TEXT CHECK(message_id IS NULL OR (length(message_id) BETWEEN 1 AND 512 AND ${clean('message_id')})),
  subject TEXT CHECK(subject IS NULL OR (length(subject) <= 300 AND ${clean('subject')})),
  from_folder_id TEXT CHECK(from_folder_id IS NULL OR (length(from_folder_id) BETWEEN 1 AND 512 AND ${clean('from_folder_id')})),
  from_folder_name TEXT CHECK(from_folder_name IS NULL OR (length(from_folder_name) BETWEEN 1 AND 255 AND ${clean('from_folder_name')})),
  to_folder_id TEXT CHECK(to_folder_id IS NULL OR (length(to_folder_id) BETWEEN 1 AND 512 AND ${clean('to_folder_id')})),
  to_folder_name TEXT CHECK(to_folder_name IS NULL OR (length(to_folder_name) BETWEEN 1 AND 255 AND ${clean('to_folder_name')})),
  folder_id TEXT CHECK(folder_id IS NULL OR (length(folder_id) BETWEEN 1 AND 512 AND ${clean('folder_id')})),
  parent_id TEXT CHECK(parent_id IS NULL OR (length(parent_id) BETWEEN 1 AND 512 AND ${clean('parent_id')})),
  old_name TEXT CHECK(old_name IS NULL OR (length(old_name) BETWEEN 1 AND 255 AND ${clean('old_name')})),
  new_name TEXT CHECK(new_name IS NULL OR (length(new_name) BETWEEN 1 AND 255 AND ${clean('new_name')})),
  last_error TEXT CHECK(last_error IS NULL OR (length(last_error) BETWEEN 1 AND 60 AND last_error NOT GLOB '*[^a-z0-9_]*')),
  at TEXT NOT NULL CHECK(at GLOB ${ISO}),
  undone_at TEXT CHECK(undone_at IS NULL OR undone_at GLOB ${ISO}),
  undone_by TEXT REFERENCES users(id),
  CHECK((state = 'undone') = (undone_at IS NOT NULL)),
  CHECK((state = 'undone') = (undone_by IS NOT NULL)),
  CHECK(kind <> 'move' OR (message_id IS NOT NULL AND from_folder_id IS NOT NULL AND from_folder_name IS NOT NULL AND to_folder_id IS NOT NULL AND to_folder_name IS NOT NULL AND from_folder_id <> to_folder_id)),
  CHECK(kind <> 'rename_folder' OR (folder_id IS NOT NULL AND old_name IS NOT NULL AND new_name IS NOT NULL AND old_name <> new_name)),
  CHECK(kind <> 'create_folder' OR (new_name IS NOT NULL AND (state NOT IN ('done') OR folder_id IS NOT NULL))),
  CHECK(kind <> 'create_folder' OR state <> 'undone')
);
CREATE INDEX idx_mail_actions_mailbox ON mail_actions(mailbox_id, at);
CREATE INDEX idx_mail_actions_message ON mail_actions(mailbox_id, message_id);
CREATE TRIGGER mail_actions_full_mailbox_only BEFORE INSERT ON mail_actions
WHEN NOT EXISTS (SELECT 1 FROM mailboxes WHERE id = NEW.mailbox_id AND access = 'full' AND signed_in_access = 'full' AND status = 'approved')
BEGIN SELECT RAISE(ABORT, 'a mailbox is changed only when it is approved with full access; a read-only mailbox is never changed'); END;
CREATE TRIGGER mail_actions_who_may BEFORE INSERT ON mail_actions
WHEN NOT ${mayReview('NEW.actor_id', 'NEW.mailbox_id')}
BEGIN SELECT RAISE(ABORT, 'a mailbox is organized only by the person who looks after it or an owner'); END;
CREATE TRIGGER mail_actions_start_pending BEFORE INSERT ON mail_actions WHEN NEW.state <> 'pending'
BEGIN SELECT RAISE(ABORT, 'an action is written as pending first, then settled'); END;
CREATE TRIGGER mail_actions_keep_record BEFORE UPDATE ON mail_actions
WHEN NEW.id IS NOT OLD.id OR NEW.mailbox_id IS NOT OLD.mailbox_id OR NEW.actor_id IS NOT OLD.actor_id OR NEW.kind IS NOT OLD.kind OR NEW.message_id IS NOT OLD.message_id
  OR NEW.subject IS NOT OLD.subject OR NEW.from_folder_id IS NOT OLD.from_folder_id OR NEW.from_folder_name IS NOT OLD.from_folder_name OR NEW.to_folder_id IS NOT OLD.to_folder_id
  OR NEW.to_folder_name IS NOT OLD.to_folder_name OR NEW.parent_id IS NOT OLD.parent_id OR NEW.old_name IS NOT OLD.old_name OR NEW.new_name IS NOT OLD.new_name OR NEW.at IS NOT OLD.at
  OR (NEW.folder_id IS NOT OLD.folder_id AND NOT (OLD.kind = 'create_folder' AND OLD.folder_id IS NULL))
BEGIN SELECT RAISE(ABORT, 'what was done to a mailbox is not edited afterwards'); END;
CREATE TRIGGER mail_actions_states BEFORE UPDATE OF state ON mail_actions
WHEN NEW.state <> OLD.state AND NOT ((OLD.state = 'pending' AND NEW.state IN ('done','failed')) OR (OLD.state = 'done' AND NEW.state = 'undone'))
BEGIN SELECT RAISE(ABORT, 'an action moves from pending to done or failed, and from done to undone, and no other way'); END;
CREATE TRIGGER mail_actions_undo_by BEFORE UPDATE OF state ON mail_actions
WHEN NEW.state = 'undone' AND NOT ${mayReview('NEW.undone_by', 'NEW.mailbox_id')}
BEGIN SELECT RAISE(ABORT, 'an action is undone only by the person who looks after the mailbox or an owner'); END;
CREATE TRIGGER mail_actions_undo_latest BEFORE UPDATE OF state ON mail_actions
WHEN NEW.state = 'undone' AND (
  (OLD.kind = 'move' AND EXISTS (SELECT 1 FROM mail_actions a WHERE a.mailbox_id = OLD.mailbox_id AND a.message_id = OLD.message_id AND a.rowid > OLD.rowid AND a.state IN ('pending','done')))
  OR (OLD.kind = 'rename_folder' AND EXISTS (SELECT 1 FROM mail_actions a WHERE a.mailbox_id = OLD.mailbox_id AND a.folder_id = OLD.folder_id AND a.kind = 'rename_folder' AND a.rowid > OLD.rowid AND a.state IN ('pending','done'))))
BEGIN SELECT RAISE(ABORT, 'an action is undone only while it is still the latest thing done to that email or folder'); END;
CREATE TRIGGER mail_actions_no_delete BEFORE DELETE ON mail_actions
BEGIN SELECT RAISE(ABORT, 'the record of what was done to a mailbox is kept'); END;
`;

// Migration 32: mailbox cleanup (PLAN.md MI-63, Phase 4c). Two things.
// 1. A switch per outside AI service, "mail for cleanup", OFF until the owner turns it on (like documents, MI-28): sender, subject and a short preview of the
//    mail in a person's mailbox go to the service only when it is on, connected, agreed to, chosen in Settings, and used by someone who looks after that mailbox.
// 2. A record of every cleanup run: which folder, by whom, by plain rules or by which service and model, how many messages were scanned and how many were given to
//    the service. The database refuses a run through a service that is not allowed, and the record cannot be edited (only its counts grow) or deleted.
export const MAIL_CLEANUP_MIGRATION = `
ALTER TABLE ai_service_settings ADD COLUMN send_mail INTEGER NOT NULL DEFAULT 0 CHECK(send_mail IN (0, 1));
CREATE TABLE mail_cleanup_runs(
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id),
  actor_id TEXT NOT NULL REFERENCES users(id),
  folder_id TEXT NOT NULL CHECK(length(folder_id) BETWEEN 1 AND 512 AND ${clean('folder_id')}),
  folder_name TEXT NOT NULL CHECK(length(folder_name) BETWEEN 1 AND 255 AND ${clean('folder_name')}),
  provider TEXT NOT NULL CHECK(provider IN ('rules','anthropic','openai')),
  model TEXT CHECK((provider = 'rules') = (model IS NULL) AND (model IS NULL OR (length(model) BETWEEN 1 AND 100 AND ${clean('model')}))),
  goal TEXT CHECK(goal IS NULL OR length(goal) <= 1000),
  scanned INTEGER NOT NULL CHECK(scanned BETWEEN 0 AND 1000),
  sent INTEGER NOT NULL DEFAULT 0 CHECK(sent BETWEEN 0 AND 1000 AND (provider <> 'rules' OR sent = 0)),
  suggested INTEGER CHECK(suggested IS NULL OR suggested BETWEEN 0 AND 1000),
  at TEXT NOT NULL CHECK(at GLOB ${ISO})
);
CREATE INDEX idx_mail_cleanup_runs_mailbox ON mail_cleanup_runs(mailbox_id, at);
CREATE TRIGGER mail_cleanup_runs_full_mailbox_only BEFORE INSERT ON mail_cleanup_runs
WHEN NOT EXISTS (SELECT 1 FROM mailboxes WHERE id = NEW.mailbox_id AND access = 'full' AND signed_in_access = 'full' AND status = 'approved')
BEGIN SELECT RAISE(ABORT, 'a mailbox is cleaned up only when it is approved with full access'); END;
CREATE TRIGGER mail_cleanup_runs_who_may BEFORE INSERT ON mail_cleanup_runs
WHEN NOT ${mayReview('NEW.actor_id', 'NEW.mailbox_id')}
BEGIN SELECT RAISE(ABORT, 'a mailbox is cleaned up only by the person who looks after it or an owner'); END;
CREATE TRIGGER mail_cleanup_runs_service_allowed BEFORE INSERT ON mail_cleanup_runs
WHEN NEW.provider <> 'rules' AND (
  NOT EXISTS (SELECT 1 FROM ai_consents WHERE provider = NEW.provider)
  OR NOT EXISTS (SELECT 1 FROM ai_service_settings WHERE provider = NEW.provider AND enabled = 1 AND send_mail = 1)
  OR NEW.provider IS NOT (SELECT ai_remote FROM company_settings WHERE id = 1)
  OR NEW.model IS NOT (SELECT ai_model FROM company_settings WHERE id = 1))
BEGIN SELECT RAISE(ABORT, 'mail goes to an outside AI service only when it is connected, agreed to, chosen, switched on and allowed mail for cleanup'); END;
CREATE TRIGGER mail_cleanup_runs_counts_only BEFORE UPDATE ON mail_cleanup_runs
WHEN NEW.id IS NOT OLD.id OR NEW.mailbox_id IS NOT OLD.mailbox_id OR NEW.actor_id IS NOT OLD.actor_id OR NEW.folder_id IS NOT OLD.folder_id OR NEW.folder_name IS NOT OLD.folder_name
  OR NEW.provider IS NOT OLD.provider OR NEW.model IS NOT OLD.model OR NEW.goal IS NOT OLD.goal OR NEW.scanned IS NOT OLD.scanned OR NEW.at IS NOT OLD.at
  OR NEW.sent < OLD.sent OR (OLD.suggested IS NOT NULL AND NEW.suggested IS NOT OLD.suggested)
BEGIN SELECT RAISE(ABORT, 'a cleanup run is kept as it was: only its counts grow'); END;
CREATE TRIGGER mail_cleanup_runs_no_delete BEFORE DELETE ON mail_cleanup_runs
BEGIN SELECT RAISE(ABORT, 'the record of a cleanup run is kept'); END;
`;

// A viewer sees screens only (owner's decision, 2026-12-14, docs/PLAN-ADDENDUM.md A10): the connector right belongs to owners and bookkeepers.
// A viewer who already holds it and has a mailbox keeps the flag until the owner next saves that person, which hands the mailbox over on the record
// (service.updateUser); here the flag is only cleared where there is nothing to hand over, and no viewer can be given it from now on.
export const MAIL_VIEWER_MIGRATION = `
UPDATE users SET connector = 0 WHERE role = 'viewer' AND connector = 1 AND NOT EXISTS (SELECT 1 FROM mailboxes WHERE connector_id = users.id);
CREATE TRIGGER users_viewer_no_connector_insert BEFORE INSERT ON users
WHEN NEW.role = 'viewer' AND NEW.connector = 1
BEGIN SELECT RAISE(ABORT, 'a viewer sees screens only and cannot be given the right to connect a mailbox'); END;
CREATE TRIGGER users_viewer_no_connector_update BEFORE UPDATE OF role, connector ON users
WHEN NEW.role = 'viewer' AND NEW.connector = 1 AND NOT (OLD.role = 'viewer' AND OLD.connector = 1)
BEGIN SELECT RAISE(ABORT, 'a viewer sees screens only and cannot be given the right to connect a mailbox'); END;
`;

// KP-1b (docs/PLAN-ADDENDUM.md B3): a draft entry whose source is a document (invoice, bill, payment...) is posted only along with its document. The program
// writes a ticket for the entry in the same step that makes it; the database refuses to post a document-sourced entry that has no ticket, so swapping in
// such a draft and posting it through the ordinary entry route no longer works. (Someone writing SQL who also writes a ticket is caught by the health
// check that every such entry has exactly one document, and by the period seals.)
export const DOCUMENT_ENTRY_MIGRATION = `
CREATE TABLE document_entry_tickets(
  entry_id TEXT PRIMARY KEY REFERENCES journal_entries(id),
  created_at TEXT NOT NULL
);
CREATE TRIGGER entries_document_source_needs_ticket BEFORE UPDATE OF status ON journal_entries
WHEN NEW.status = 'posted' AND OLD.status = 'draft'
  AND NEW.source IN ('invoice','payment','credit_memo','deposit_application','refund','write_off','bill','bill_payment','vendor_credit','prepayment_application','vendor_refund')
  AND NOT EXISTS (SELECT 1 FROM document_entry_tickets WHERE entry_id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'an entry made for a document is posted with that document, not on its own'); END;
CREATE TRIGGER document_entry_tickets_no_update BEFORE UPDATE ON document_entry_tickets
BEGIN SELECT RAISE(ABORT, 'a ticket is kept as it was'); END;
CREATE TRIGGER document_entry_tickets_no_delete BEFORE DELETE ON document_entry_tickets
BEGIN SELECT RAISE(ABORT, 'a ticket is kept as it was'); END;
`;

// SEC-8 / plan addendum D3: a sender marked trusted skips the 7-day hold only when the email passed sender authentication (see mail-auth.ts). When a
// trusted sender's email did not, it is held like any other and this mark says why, so the screen can say "unverified sender".
export const MAIL_SENDER_CHECK_MIGRATION = `
ALTER TABLE mail_messages ADD COLUMN trusted_unverified INTEGER NOT NULL DEFAULT 0 CHECK(trusted_unverified IN (0,1));
`;
