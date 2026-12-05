// Migration 10: attachments and recurring templates.
//
// Attachments are files (a scanned bill, a signed contract) stored inside the company file next to the record they belong to,
// so a backup always carries them. They are evidence, so they are append-only once the record they belong to is posted:
// they can be added at any time, and deleted only while the record is still a draft (or is a customer or vendor).
// Each one keeps the SHA-256 of its bytes and the health check re-reads them to prove nothing changed.
//
// Recurring templates describe an invoice, bill or journal entry that repeats. Running them creates ordinary drafts (or posts them,
// if the template says so) through the same engine functions as a hand-made document. Every occurrence is recorded once, by a
// unique key, so running twice can never create the same document twice. Applied migrations are frozen: never edit this one.

const PARENTS: Record<string, { table: string; hasStatus: boolean }> = {
  journal_entry: { table: 'journal_entries', hasStatus: true },
  invoice: { table: 'invoices', hasStatus: true },
  credit_memo: { table: 'credit_memos', hasStatus: true },
  payment: { table: 'payments', hasStatus: true },
  bill: { table: 'bills', hasStatus: true },
  vendor_credit: { table: 'vendor_credits', hasStatus: true },
  bill_payment: { table: 'bill_payments', hasStatus: true },
  customer: { table: 'customers', hasStatus: false },
  vendor: { table: 'vendors', hasStatus: false },
};
export const ATTACHMENT_PARENT_KINDS = Object.keys(PARENTS);
const KINDS_SQL = ATTACHMENT_PARENT_KINDS.map((k) => `'${k}'`).join(',');

const parentExists = (kind: string, idExpr: string) => `EXISTS (SELECT 1 FROM ${PARENTS[kind].table} WHERE id = ${idExpr})`;
const anyParentExists = (k: string, id: string) => `(${ATTACHMENT_PARENT_KINDS.map((p) => `(${k} = '${p}' AND ${parentExists(p, id)})`).join(' OR ')})`;
const postedParentExists = (k: string, id: string) =>
  `(${ATTACHMENT_PARENT_KINDS.filter((p) => PARENTS[p].hasStatus).map((p) => `(${k} = '${p}' AND EXISTS (SELECT 1 FROM ${PARENTS[p].table} WHERE id = ${id} AND status <> 'draft'))`).join(' OR ')})`;

const cascade = ATTACHMENT_PARENT_KINDS.map((k) => `
CREATE TRIGGER attachments_cascade_${k} AFTER DELETE ON ${PARENTS[k].table}
BEGIN DELETE FROM attachments WHERE parent_kind = '${k}' AND parent_id = OLD.id; END;`).join('\n');

export const PRODUCTIVITY_MIGRATION = `
CREATE TABLE attachments(
  id TEXT PRIMARY KEY,
  parent_kind TEXT NOT NULL CHECK(parent_kind IN (${KINDS_SQL})),
  parent_id TEXT NOT NULL,
  filename TEXT NOT NULL CHECK(length(filename) BETWEEN 1 AND 200),
  content_type TEXT NOT NULL CHECK(length(content_type) BETWEEN 1 AND 100),
  size INTEGER NOT NULL CHECK(size > 0 AND size <= 10485760),
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  data BLOB NOT NULL CHECK(length(data) = size),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL);
CREATE INDEX idx_attachments_parent ON attachments(parent_kind, parent_id);
CREATE UNIQUE INDEX idx_attachments_unique_file ON attachments(parent_kind, parent_id, sha256);

CREATE TRIGGER attachments_parent_must_exist BEFORE INSERT ON attachments
WHEN NOT ${anyParentExists('NEW.parent_kind', 'NEW.parent_id')}
BEGIN SELECT RAISE(ABORT, 'the record this file belongs to does not exist'); END;

CREATE TRIGGER attachments_never_edited BEFORE UPDATE ON attachments
BEGIN SELECT RAISE(ABORT, 'an attachment cannot be edited; delete it while its record is a draft, or attach a new file'); END;

CREATE TRIGGER attachments_kept_on_posted BEFORE DELETE ON attachments
WHEN ${postedParentExists('OLD.parent_kind', 'OLD.parent_id')}
BEGIN SELECT RAISE(ABORT, 'attachments on a posted record are kept as evidence and cannot be deleted'); END;
${cascade}

CREATE TABLE recurring_templates(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('journal_entry','invoice','bill')),
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
  frequency TEXT NOT NULL CHECK(frequency IN ('weekly','monthly','quarterly','yearly')),
  start_date TEXT NOT NULL CHECK(date(start_date) = start_date),
  next_date TEXT NOT NULL CHECK(date(next_date) = next_date),
  end_date TEXT CHECK(end_date IS NULL OR (date(end_date) = end_date AND end_date >= start_date)),
  mode TEXT NOT NULL CHECK(mode IN ('draft','post')),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  payload TEXT NOT NULL CHECK(json_valid(payload)),
  occurrences INTEGER NOT NULL DEFAULT 0 CHECK(occurrences >= 0),
  last_error TEXT,
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(next_date >= start_date));
CREATE UNIQUE INDEX idx_recurring_name ON recurring_templates(lower(name));

CREATE TRIGGER recurring_kind_locked BEFORE UPDATE OF kind ON recurring_templates
BEGIN SELECT RAISE(ABORT, 'the kind of a recurring template cannot change'); END;
CREATE TRIGGER recurring_never_backwards BEFORE UPDATE OF next_date, occurrences ON recurring_templates
WHEN NEW.next_date < OLD.next_date OR NEW.occurrences < OLD.occurrences
BEGIN SELECT RAISE(ABORT, 'a recurring template cannot go back to an earlier date'); END;
CREATE TRIGGER recurring_no_delete_with_runs BEFORE DELETE ON recurring_templates
WHEN EXISTS (SELECT 1 FROM recurring_runs WHERE template_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'a template that has created documents cannot be deleted; pause it instead'); END;

CREATE TABLE recurring_runs(
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES recurring_templates(id),
  occurrence_date TEXT NOT NULL CHECK(date(occurrence_date) = occurrence_date),
  doc_kind TEXT NOT NULL CHECK(doc_kind IN ('journal_entry','invoice','bill')),
  doc_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('drafted','posted')),
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  UNIQUE(template_id, occurrence_date));
CREATE TRIGGER recurring_runs_no_update BEFORE UPDATE ON recurring_runs
BEGIN SELECT RAISE(ABORT, 'the record of what a template created cannot change'); END;
CREATE TRIGGER recurring_runs_no_delete BEFORE DELETE ON recurring_runs
BEGIN SELECT RAISE(ABORT, 'the record of what a template created cannot be deleted'); END;
`;
