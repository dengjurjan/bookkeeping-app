// Migration 35: tax return files (PLAN.md MI-68).
//
// A return file is a company-format file whose settings say kind = 'return'. The kind is fixed for the life of the file. Only a
// return file may hold the return, its filers, the companies linked to it and its facts; the database refuses them anywhere else.
//   tax_returns  exactly one row: the tax year (never changes) and the filing status
//   tax_filers   the taxpayer and, for a joint or separate married return only, the spouse
//   tax_links    company files whose figures feed the return, each tagged with whose it is
//   tax_facts    values the return rests on, each with where it came from; a value a person typed is confirmed by definition
// Applied migrations are frozen: a change goes in a new migration, never in an edit of this one.

const IS_RETURN = `EXISTS (SELECT 1 FROM company_settings WHERE kind = 'return')`;

export const TAX_RETURN_MIGRATION = `
ALTER TABLE company_settings ADD COLUMN kind TEXT NOT NULL DEFAULT 'books' CHECK(kind IN ('books','return'));
CREATE TRIGGER company_kind_never_changes BEFORE UPDATE OF kind ON company_settings
WHEN NEW.kind <> OLD.kind
BEGIN SELECT RAISE(ABORT, 'a file never changes between books and a tax return'); END;

CREATE TABLE tax_returns(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  tax_year INTEGER NOT NULL CHECK(tax_year BETWEEN 1990 AND 2200),
  filing_status TEXT CHECK(filing_status IS NULL OR filing_status IN ('single','mfj','mfs','hoh','qss')),
  created_at TEXT NOT NULL);
CREATE TRIGGER tax_returns_only_in_return_files BEFORE INSERT ON tax_returns
WHEN NOT ${IS_RETURN}
BEGIN SELECT RAISE(ABORT, 'only a tax return file holds a return'); END;
CREATE TRIGGER tax_returns_year_never_changes BEFORE UPDATE OF tax_year ON tax_returns
WHEN NEW.tax_year <> OLD.tax_year
BEGIN SELECT RAISE(ABORT, 'the tax year of a return never changes: make another return'); END;
CREATE TRIGGER tax_returns_never_deleted BEFORE DELETE ON tax_returns
BEGIN SELECT RAISE(ABORT, 'a return cannot be deleted from its file'); END;
CREATE TRIGGER tax_returns_status_keeps_spouse BEFORE UPDATE OF filing_status ON tax_returns
WHEN (NEW.filing_status IS NULL OR NEW.filing_status NOT IN ('mfj','mfs')) AND EXISTS (SELECT 1 FROM tax_filers WHERE role = 'spouse')
BEGIN SELECT RAISE(ABORT, 'remove the spouse before choosing a status without one'); END;

CREATE TABLE tax_filers(
  id TEXT PRIMARY KEY,
  role TEXT NOT NULL UNIQUE CHECK(role IN ('taxpayer','spouse')),
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 120),
  created_at TEXT NOT NULL);
CREATE TRIGGER tax_filers_only_in_return_files BEFORE INSERT ON tax_filers
WHEN NOT ${IS_RETURN}
BEGIN SELECT RAISE(ABORT, 'only a tax return file holds filers'); END;
CREATE TRIGGER tax_filers_spouse_needs_married_status BEFORE INSERT ON tax_filers
WHEN NEW.role = 'spouse' AND NOT EXISTS (SELECT 1 FROM tax_returns WHERE filing_status IN ('mfj','mfs'))
BEGIN SELECT RAISE(ABORT, 'a spouse is named only on a married return'); END;
CREATE TRIGGER tax_filers_role_never_changes BEFORE UPDATE OF role ON tax_filers
WHEN NEW.role <> OLD.role
BEGIN SELECT RAISE(ABORT, 'a filer keeps their role'); END;
CREATE TRIGGER tax_filers_taxpayer_stays BEFORE DELETE ON tax_filers
WHEN OLD.role = 'taxpayer'
BEGIN SELECT RAISE(ABORT, 'a return always has its taxpayer'); END;

CREATE TABLE tax_links(
  company_file TEXT PRIMARY KEY CHECK(company_file GLOB '*.books' AND company_file NOT GLOB '*[/\\]*' AND length(company_file) BETWEEN 7 AND 87),
  filer_id TEXT NOT NULL REFERENCES tax_filers(id) ON DELETE RESTRICT,
  linked_at TEXT NOT NULL,
  linked_by TEXT NOT NULL REFERENCES users(id));
CREATE TRIGGER tax_links_only_in_return_files BEFORE INSERT ON tax_links
WHEN NOT ${IS_RETURN}
BEGIN SELECT RAISE(ABORT, 'only a tax return file links companies'); END;

CREATE TABLE tax_facts(
  key TEXT PRIMARY KEY CHECK(length(key) BETWEEN 1 AND 80 AND key GLOB '[a-z]*' AND key NOT GLOB '*[^a-z0-9_.]*'),
  value TEXT NOT NULL CHECK(length(value) BETWEEN 1 AND 500),
  origin TEXT NOT NULL CHECK(origin IN ('extracted','user')),
  confirmed INTEGER NOT NULL CHECK(confirmed IN (0,1)),
  source TEXT NOT NULL CHECK(length(source) BETWEEN 1 AND 300),
  note TEXT NOT NULL DEFAULT '' CHECK(length(note) <= 300),
  set_by TEXT NOT NULL REFERENCES users(id),
  set_at TEXT NOT NULL,
  CHECK(origin <> 'user' OR confirmed = 1));
CREATE TRIGGER tax_facts_only_in_return_files BEFORE INSERT ON tax_facts
WHEN NOT ${IS_RETURN}
BEGIN SELECT RAISE(ABORT, 'only a tax return file holds facts'); END;
`;

// Migration 36: the documents a return's facts were read from (PLAN.md MI-70). Only the file's name, its fingerprint and what kind of form it was are kept, never
// the document itself, so the same file cannot be read in twice and every extracted fact can be traced to its source.
export const TAX_DOCUMENTS_MIGRATION = `
CREATE TABLE tax_documents(
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL CHECK(length(filename) BETWEEN 1 AND 200),
  sha256 TEXT NOT NULL UNIQUE CHECK(length(sha256) = 64),
  kind TEXT NOT NULL CHECK(kind IN ('w2','1098')),
  facts INTEGER NOT NULL CHECK(facts >= 0),
  imported_at TEXT NOT NULL,
  imported_by TEXT NOT NULL REFERENCES users(id));
CREATE TRIGGER tax_documents_only_in_return_files BEFORE INSERT ON tax_documents
WHEN NOT ${IS_RETURN}
BEGIN SELECT RAISE(ABORT, 'only a tax return file holds documents'); END;
CREATE TRIGGER tax_documents_never_change BEFORE UPDATE ON tax_documents
BEGIN SELECT RAISE(ABORT, 'a document record never changes'); END;
`;
