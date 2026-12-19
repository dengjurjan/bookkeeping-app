// Migration 56: tax return stage 5 (PLAN.md MI-110).
//
//   1. tax_documents learns the new kinds of form that can be read (1099-INT, 1099-DIV, 1099-R, a broker's composite 1099, a gift letter) and how the
//      page was read: from its own text ('text') or by text recognition of a scan ('scan'). SQLite cannot change a CHECK, so the table is rebuilt; its rows
//      and its rules (only in a return file, a record never changes) carry over unchanged.
//   2. tax_blockers: what stops a return from being called complete. A form this program cannot compute, an amount in a box the calculation does not
//      apply, and the state return. A blocker is recorded once, is never deleted, and is closed once: a person sets it aside with a stated reason
//      (kept and shown in every report), or, for the state blocker only, the program withdraws it when the residence state is changed.
// Applied migrations are frozen: never edit this one.

const IS_RETURN = `EXISTS (SELECT 1 FROM company_settings WHERE kind = 'return')`;
const clean = (c: string) => `(instr(${c}, char(0)) = 0 AND ${c} NOT GLOB ('*[' || char(1) || '-' || char(31) || char(127) || ']*'))`;

export const TAX_STAGE5_MIGRATION = `
ALTER TABLE tax_documents RENAME TO tax_documents_before_stage5;
CREATE TABLE tax_documents(
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL CHECK(length(filename) BETWEEN 1 AND 200),
  sha256 TEXT NOT NULL UNIQUE CHECK(length(sha256) = 64),
  kind TEXT NOT NULL CHECK(kind IN ('w2','1098','1099-int','1099-div','1099-r','composite','donation','unsupported')),
  facts INTEGER NOT NULL CHECK(facts >= 0),
  imported_at TEXT NOT NULL,
  imported_by TEXT NOT NULL REFERENCES users(id),
  read_by TEXT NOT NULL DEFAULT 'text' CHECK(read_by IN ('text','scan')),
  notes TEXT NOT NULL DEFAULT '' CHECK(length(notes) <= 4000));
INSERT INTO tax_documents(id, filename, sha256, kind, facts, imported_at, imported_by) SELECT id, filename, sha256, kind, facts, imported_at, imported_by FROM tax_documents_before_stage5;
DROP TABLE tax_documents_before_stage5;
CREATE TRIGGER tax_documents_only_in_return_files BEFORE INSERT ON tax_documents
WHEN NOT ${IS_RETURN}
BEGIN SELECT RAISE(ABORT, 'only a tax return file holds documents'); END;
CREATE TRIGGER tax_documents_never_change BEFORE UPDATE ON tax_documents
BEGIN SELECT RAISE(ABORT, 'a document record never changes'); END;

CREATE TABLE tax_blockers(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('form','amount','state')),
  form TEXT NOT NULL CHECK(length(form) BETWEEN 1 AND 80 AND ${clean('form')}),
  detail TEXT NOT NULL CHECK(length(detail) BETWEEN 1 AND 400 AND ${clean('detail')}),
  source TEXT NOT NULL CHECK(length(source) BETWEEN 1 AND 300 AND ${clean('source')}),
  recorded_at TEXT NOT NULL,
  recorded_by TEXT NOT NULL REFERENCES users(id),
  closed_at TEXT,
  closed_by TEXT REFERENCES users(id),
  closed_how TEXT CHECK(closed_how IS NULL OR closed_how IN ('set_aside','withdrawn')),
  closed_reason TEXT CHECK(closed_reason IS NULL OR (length(trim(closed_reason)) BETWEEN 1 AND 300 AND ${clean('closed_reason')})),
  UNIQUE(form, detail, source),
  CHECK((closed_at IS NULL AND closed_by IS NULL AND closed_how IS NULL AND closed_reason IS NULL)
     OR (closed_at IS NOT NULL AND closed_by IS NOT NULL AND closed_how IS NOT NULL AND closed_reason IS NOT NULL
         AND (closed_how <> 'set_aside' OR length(trim(closed_reason)) >= 10)
         AND (closed_how <> 'withdrawn' OR kind = 'state'))));
CREATE TRIGGER tax_blockers_only_in_return_files BEFORE INSERT ON tax_blockers
WHEN NOT ${IS_RETURN}
BEGIN SELECT RAISE(ABORT, 'only a tax return file holds blockers'); END;
CREATE TRIGGER tax_blockers_never_deleted BEFORE DELETE ON tax_blockers
BEGIN SELECT RAISE(ABORT, 'a blocker is never deleted: set it aside with a reason'); END;
CREATE TRIGGER tax_blockers_closed_once BEFORE UPDATE ON tax_blockers
WHEN OLD.closed_at IS NOT NULL OR NEW.id <> OLD.id OR NEW.kind <> OLD.kind OR NEW.form <> OLD.form OR NEW.detail <> OLD.detail OR NEW.source <> OLD.source
  OR NEW.recorded_at <> OLD.recorded_at OR NEW.recorded_by <> OLD.recorded_by
BEGIN SELECT RAISE(ABORT, 'a blocker never changes, except that it is closed once'); END;
`;
