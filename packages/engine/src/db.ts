// Database layer. SQLite through a SQLCipher-compatible driver, so a company file can optionally be
// encrypted with a password. SQL Server for the cloud comes later behind the same shape.
// The triggers below are the SECOND line of defense. The service layer validates first and
// gives friendly errors; these make the critical rules impossible to break even by direct SQL.
import { LOGO_MIGRATION } from './logo-schema.ts';
import { BANK_OFX_MIGRATION } from './bank-ofx-schema.ts';
import { ALLOWANCE_MIGRATION } from './allowance-schema.ts';
import { DISCOUNT_MIGRATION } from './discount-schema.ts';
import { INCLUSIVE_MIGRATION } from './inclusive-schema.ts';
import { DOCUMENT_EMAIL_MIGRATION } from './document-email-schema.ts';
import { BILL_WRITEOFF_MIGRATION } from './bill-writeoff-schema.ts';
import { CASH_ACCOUNT_MIGRATION } from './cash-account-schema.ts';
import { CHECK_MIGRATION } from './check-schema.ts';
import { RECURRING_TIMER_MIGRATION } from './recurring-timer-schema.ts';
import { BANK_RULES_MIGRATION } from './bank-rules-schema.ts';
import { RECONCILE_MIGRATION } from './reconcile-schema.ts';
import { DOCUMENT_ENTRY_RULES_MIGRATION } from './document-entry-schema.ts';
import { CONTROL_CLEARING_MIGRATION } from './control-clearing-schema.ts';
import { MAIL_GAPS_MIGRATION } from './mail-gaps-schema.ts';
import Database from 'better-sqlite3-multiple-ciphers';
import { closeSync, copyFileSync, openSync, readSync, unlinkSync } from 'node:fs';
import { ownerOnlyDatabase } from './private-files.ts';
import { SALES_MIGRATION } from './sales-schema.ts';
import { PAYABLES_MIGRATION } from './payables-schema.ts';
import { REPORTS_MIGRATION } from './reports-schema.ts';
import { PRODUCTIVITY_MIGRATION } from './productivity-schema.ts';
import { PROFILE_MIGRATION } from './profile-schema.ts';
import { SECURITY_MIGRATION, SESSION_DEVICE_MIGRATION } from './security-schema.ts';
import { MAIL_MIGRATION, MAIL_SIGNIN_MIGRATION, MAIL_FILING_MIGRATION, MAIL_DRAFT_MIGRATION, MAIL_RECEIPT_MIGRATION, MAIL_OUTSIDE_AI_MIGRATION, MAIL_BANK_DETAIL_MIGRATION, MAIL_BODY_DOCUMENT_MIGRATION, MAIL_ACTION_MIGRATION, MAIL_CLEANUP_MIGRATION, MAIL_VIEWER_MIGRATION, DOCUMENT_ENTRY_MIGRATION, MAIL_SENDER_CHECK_MIGRATION } from './mail-schema.ts';
import { BANK_MIGRATION, BANK_LINK_MIGRATION, BANK_TRANSFER_LINK_MIGRATION } from './bank-schema.ts';
import { TAX_MIGRATION } from './tax-schema.ts';
import { TAX_RETURN_MIGRATION, TAX_DOCUMENTS_MIGRATION } from './tax-return-schema.ts';
import { INTEGRITY_MIGRATION } from './integrity-schema.ts';
import { TAX_STAGE5_MIGRATION } from './tax-stage5-schema.ts';

/** The small slice of the driver the engine uses. */
export type Db = {
  exec(sql: string): void;
  prepare(sql: string): { run(...p: any[]): any; get(...p: any[]): any; all(...p: any[]): any[] };
  close(): void;
};

export class EncryptedFileError extends Error {
  constructor(message = 'This company file is encrypted. Enter its password to open it.') { super(message); }
}
/** The file was last used by a newer version of this program. Opening it here could damage it, so it is refused. */
export class FileTooNewError extends Error {
  fileVersion: number;
  knownVersion: number;
  constructor(fileVersion: number, knownVersion: number) {
    super(`This company file was made by a newer version of the program (file format ${fileVersion}, this program understands up to ${knownVersion}). Update the program to open it. Nothing was changed.`);
    this.fileVersion = fileVersion;
    this.knownVersion = knownVersion;
  }
}
/** The file's own rules (triggers, views, table definitions) are not the ones this program's migrations make: someone changed or added to them. */
export class TamperedFileError extends Error {
  problems: string[];
  constructor(problems: string[]) {
    super(`This company file was refused: its built-in safeguards are not the ones this program installs (${problems.slice(0, 3).join('; ')}${problems.length > 3 ? `; and ${problems.length - 3} more` : ''}). Nothing was changed. Restore a backup, or ask whoever supplied the file.`);
    this.problems = problems;
  }
}
export class WrongPasswordError extends Error {
  constructor(message = 'Wrong password for this company file.') { super(message); }
}

/** Rules about company settings, checked on insert and update so no code path can store a bad value. */
const SETTINGS_RULES = `
  SELECT RAISE(ABORT, 'currency must be three capital letters') WHERE NEW.currency NOT GLOB '[A-Z][A-Z][A-Z]';
  SELECT RAISE(ABORT, 'accent color must look like #2563eb')
    WHERE NEW.accent_color NOT GLOB '#[0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F][0-9a-fA-F]';
  SELECT RAISE(ABORT, 'unknown date format') WHERE NEW.date_format NOT IN ('YYYY-MM-DD', 'MM/DD/YYYY', 'DD/MM/YYYY');
  SELECT RAISE(ABORT, 'unknown number format') WHERE NEW.number_format NOT IN ('us', 'eu', 'plain');
  SELECT RAISE(ABORT, 'company name must be 1 to 120 characters') WHERE length(trim(NEW.name)) = 0 OR length(NEW.name) > 120;
  SELECT RAISE(ABORT, 'product name must be 1 to 60 characters') WHERE length(trim(NEW.product_name)) = 0 OR length(NEW.product_name) > 60;
  SELECT RAISE(ABORT, 'the retained earnings account must be an active equity account')
    WHERE NEW.retained_earnings_account_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.retained_earnings_account_id AND type = 'equity' AND archived = 0);
  SELECT RAISE(ABORT, 'the automatic sign-in user must be active')
    WHERE NEW.auto_sign_in_user_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM users WHERE id = NEW.auto_sign_in_user_id AND active = 1);
`;
const ACCOUNT_RULES = `
  SELECT RAISE(ABORT, 'account code must be 1 to 12 letters, digits, dots or dashes')
    WHERE NEW.code GLOB '*[^0-9A-Za-z.-]*' OR length(NEW.code) < 1 OR length(NEW.code) > 12;
  SELECT RAISE(ABORT, 'account name must be 1 to 120 characters') WHERE length(trim(NEW.name)) = 0 OR length(NEW.name) > 120;
  SELECT RAISE(ABORT, 'account type and normal balance do not match')
    WHERE NOT ((NEW.type IN ('asset', 'expense') AND NEW.normal_balance = 'debit')
            OR (NEW.type IN ('liability', 'equity', 'revenue') AND NEW.normal_balance = 'credit'));
`;
const USER_RULES = `
  SELECT RAISE(ABORT, 'username must be 3 to 32 lowercase letters, digits, dots, dashes or underscores')
    WHERE NEW.username IS NULL OR NEW.username GLOB '*[^a-z0-9._-]*' OR length(NEW.username) < 3 OR length(NEW.username) > 32;
  SELECT RAISE(ABORT, 'name must be 1 to 80 characters') WHERE length(trim(NEW.name)) = 0 OR length(NEW.name) > 80;
`;
const ENTRY_RULES = `
  SELECT RAISE(ABORT, 'the entry date must be a real date written YYYY-MM-DD')
    WHERE NEW.date NOT GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]' OR date(NEW.date) IS NOT NEW.date;
  SELECT RAISE(ABORT, 'the memo is too long') WHERE length(NEW.memo) > 500;
`;

const BASE_MIGRATIONS: string[] = [
  /* 1 */ `
CREATE TABLE users(
  id TEXT PRIMARY KEY, name TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('owner','bookkeeper','viewer')));

CREATE TABLE company_settings(
  id INTEGER PRIMARY KEY CHECK(id = 1),
  name TEXT NOT NULL,
  currency TEXT NOT NULL,
  fiscal_year_start_month INTEGER NOT NULL CHECK(fiscal_year_start_month BETWEEN 1 AND 12),
  amount_decimals INTEGER NOT NULL CHECK(amount_decimals BETWEEN 0 AND 6),
  unit_decimals INTEGER NOT NULL CHECK(unit_decimals BETWEEN 0 AND 6),
  tax_rounding TEXT NOT NULL CHECK(tax_rounding IN ('line','document')),
  date_format TEXT NOT NULL,
  number_format TEXT NOT NULL,
  product_name TEXT NOT NULL,
  accent_color TEXT NOT NULL,
  updated_at TEXT NOT NULL);

CREATE TABLE accounts(
  id TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('asset','liability','equity','revenue','expense')),
  normal_balance TEXT NOT NULL CHECK(normal_balance IN ('debit','credit')),
  archived INTEGER NOT NULL DEFAULT 0 CHECK(archived IN (0,1)),
  created_at TEXT NOT NULL);

CREATE TABLE journal_entries(
  id TEXT PRIMARY KEY,
  number INTEGER UNIQUE,
  date TEXT NOT NULL,
  memo TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK(status IN ('draft','posted')),
  reversal_of TEXT REFERENCES journal_entries(id),
  source TEXT NOT NULL DEFAULT 'manual',
  created_by TEXT NOT NULL REFERENCES users(id),
  device_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  posted_at TEXT,
  posted_by TEXT REFERENCES users(id));

CREATE TABLE journal_lines(
  id TEXT PRIMARY KEY,
  entry_id TEXT NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
  line_no INTEGER NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  debit INTEGER NOT NULL DEFAULT 0 CHECK(debit >= 0),
  credit INTEGER NOT NULL DEFAULT 0 CHECK(credit >= 0),
  memo TEXT NOT NULL DEFAULT '',
  CHECK(debit = 0 OR credit = 0),
  CHECK(debit > 0 OR credit > 0),
  UNIQUE(entry_id, line_no));

CREATE TABLE change_log(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL, user_id TEXT NOT NULL, device_id TEXT NOT NULL,
  table_name TEXT NOT NULL, record_id TEXT NOT NULL, action TEXT NOT NULL, detail TEXT NOT NULL);

-- Entries are always created as drafts; they only become posted through the post rules below.
CREATE TRIGGER entries_insert_draft_only BEFORE INSERT ON journal_entries
WHEN NEW.status <> 'draft' OR NEW.number IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'journal entries must be created as drafts without a number'); END;

-- Posted entries are immutable.
CREATE TRIGGER entries_posted_no_update BEFORE UPDATE ON journal_entries
WHEN OLD.status = 'posted'
BEGIN SELECT RAISE(ABORT, 'posted journal entries cannot be changed'); END;

CREATE TRIGGER entries_posted_no_delete BEFORE DELETE ON journal_entries
WHEN OLD.status = 'posted'
BEGIN SELECT RAISE(ABORT, 'posted journal entries cannot be deleted'); END;

-- Rules that must hold at the moment of posting.
CREATE TRIGGER entries_post_rules BEFORE UPDATE ON journal_entries
WHEN OLD.status = 'draft' AND NEW.status = 'posted'
BEGIN
  SELECT RAISE(ABORT, 'a posted entry must have a number')
    WHERE NEW.number IS NULL;
  SELECT RAISE(ABORT, 'entry numbers must be sequential with no gaps')
    WHERE NEW.number <> COALESCE((SELECT MAX(number) FROM journal_entries), 0) + 1;
  SELECT RAISE(ABORT, 'an entry needs at least two lines')
    WHERE (SELECT COUNT(*) FROM journal_lines WHERE entry_id = OLD.id) < 2;
  SELECT RAISE(ABORT, 'entry is not balanced: debits must equal credits')
    WHERE (SELECT COALESCE(SUM(debit), 0) FROM journal_lines WHERE entry_id = OLD.id)
       <> (SELECT COALESCE(SUM(credit), 0) FROM journal_lines WHERE entry_id = OLD.id);
END;

-- Lines of a posted entry are immutable too.
CREATE TRIGGER lines_posted_no_insert BEFORE INSERT ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = NEW.entry_id) = 'posted'
BEGIN SELECT RAISE(ABORT, 'lines cannot be added to a posted entry'); END;

CREATE TRIGGER lines_posted_no_update BEFORE UPDATE ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = OLD.entry_id) = 'posted'
  OR (SELECT status FROM journal_entries WHERE id = NEW.entry_id) = 'posted'
BEGIN SELECT RAISE(ABORT, 'lines of a posted entry cannot be changed'); END;

CREATE TRIGGER lines_posted_no_delete BEFORE DELETE ON journal_lines
WHEN (SELECT status FROM journal_entries WHERE id = OLD.entry_id) = 'posted'
BEGIN SELECT RAISE(ABORT, 'lines of a posted entry cannot be deleted'); END;

CREATE INDEX idx_lines_entry ON journal_lines(entry_id);
CREATE INDEX idx_lines_account ON journal_lines(account_id);
`,
  /* 2: periods (hard locks), account protections, append-only audit trail */ `
CREATE TABLE periods(
  key TEXT PRIMARY KEY CHECK(key GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]'),
  status TEXT NOT NULL CHECK(status IN ('open','closed')),
  closed_at TEXT,
  closed_by TEXT REFERENCES users(id),
  reopened_at TEXT,
  reopened_by TEXT REFERENCES users(id),
  reopen_reason TEXT);

-- Nothing can be posted into a closed month, whatever code tries it.
CREATE TRIGGER entries_no_post_in_closed_period BEFORE UPDATE ON journal_entries
WHEN OLD.status = 'draft' AND NEW.status = 'posted'
  AND EXISTS (SELECT 1 FROM periods WHERE key = substr(NEW.date, 1, 7) AND status = 'closed')
BEGIN SELECT RAISE(ABORT, 'cannot post into a closed period'); END;

-- Accounts with history keep their type and can never be deleted (archive instead).
CREATE TRIGGER accounts_type_locked BEFORE UPDATE OF type, normal_balance ON accounts
WHEN (NEW.type <> OLD.type OR NEW.normal_balance <> OLD.normal_balance)
  AND EXISTS (SELECT 1 FROM journal_lines WHERE account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'an account type cannot change once the account has transactions'); END;

CREATE TRIGGER accounts_no_delete_with_history BEFORE DELETE ON accounts
WHEN EXISTS (SELECT 1 FROM journal_lines WHERE account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'accounts with transactions can only be archived'); END;

-- The audit trail is append-only.
CREATE TRIGGER change_log_no_update BEFORE UPDATE ON change_log
BEGIN SELECT RAISE(ABORT, 'the audit trail cannot be changed'); END;
CREATE TRIGGER change_log_no_delete BEFORE DELETE ON change_log
BEGIN SELECT RAISE(ABORT, 'the audit trail cannot be changed'); END;
CREATE INDEX idx_change_log_record ON change_log(table_name, record_id);
`,
  /* 3: fiscal years and retained earnings */ `
ALTER TABLE company_settings ADD COLUMN retained_earnings_account_id TEXT REFERENCES accounts(id);

CREATE TABLE fiscal_years(
  start_year INTEGER PRIMARY KEY,
  start_date TEXT NOT NULL,
  end_date TEXT NOT NULL,
  closed_at TEXT NOT NULL,
  closed_by TEXT NOT NULL REFERENCES users(id),
  closing_entry_id TEXT REFERENCES journal_entries(id),
  net_income INTEGER NOT NULL);

-- A month inside a closed fiscal year cannot be reopened. Reopen the fiscal year first.
CREATE TRIGGER periods_no_reopen_in_closed_year BEFORE UPDATE ON periods
WHEN OLD.status = 'closed' AND NEW.status = 'open'
  AND EXISTS (SELECT 1 FROM fiscal_years WHERE substr(start_date, 1, 7) <= OLD.key AND OLD.key <= substr(end_date, 1, 7))
BEGIN SELECT RAISE(ABORT, 'this period belongs to a closed fiscal year; reopen the fiscal year first'); END;
`,
  /* 4: users with passwords, sessions, automatic sign-in */ `
ALTER TABLE users ADD COLUMN username TEXT;
UPDATE users SET username = lower(replace(name, ' ', ''));
CREATE UNIQUE INDEX idx_users_username ON users(username);
ALTER TABLE users ADD COLUMN password_hash TEXT;
ALTER TABLE users ADD COLUMN active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1));
ALTER TABLE users ADD COLUMN failed_logins INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN locked_until TEXT;
ALTER TABLE users ADD COLUMN created_at TEXT;
UPDATE users SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');

CREATE TABLE sessions(
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL);

ALTER TABLE company_settings ADD COLUMN auto_sign_in_user_id TEXT REFERENCES users(id);
UPDATE company_settings SET auto_sign_in_user_id = (SELECT id FROM users WHERE role = 'owner' ORDER BY rowid LIMIT 1);

-- There is always at least one active owner, and users are never deleted (their history stays attributed).
CREATE TRIGGER users_keep_an_owner BEFORE UPDATE OF role, active ON users
WHEN OLD.role = 'owner' AND OLD.active = 1 AND (NEW.role <> 'owner' OR NEW.active = 0)
  AND (SELECT COUNT(*) FROM users WHERE role = 'owner' AND active = 1 AND id <> OLD.id) = 0
BEGIN SELECT RAISE(ABORT, 'there must always be at least one active owner'); END;

CREATE TRIGGER users_no_delete BEFORE DELETE ON users
BEGIN SELECT RAISE(ABORT, 'users cannot be deleted; deactivate them instead'); END;
`,
  /* 5: defense in depth. Every rule the engine checks is also enforced here, so no single layer is trusted. */ `
CREATE TABLE fiscal_year_unlocks(start_year INTEGER PRIMARY KEY);

-- Tables that must never lose rows, however the delete happens (including INSERT OR REPLACE).
CREATE TRIGGER periods_no_delete BEFORE DELETE ON periods
BEGIN SELECT RAISE(ABORT, 'periods cannot be deleted'); END;
CREATE TRIGGER settings_no_delete BEFORE DELETE ON company_settings
BEGIN SELECT RAISE(ABORT, 'the company settings cannot be deleted'); END;

-- A closed fiscal year record never changes, and only disappears when the year is reopened.
CREATE TRIGGER fiscal_years_no_update BEFORE UPDATE ON fiscal_years
BEGIN SELECT RAISE(ABORT, 'a closed fiscal year record cannot be changed'); END;
CREATE TRIGGER fiscal_years_delete_needs_reopen BEFORE DELETE ON fiscal_years
WHEN NOT EXISTS (SELECT 1 FROM fiscal_year_unlocks WHERE start_year = OLD.start_year)
BEGIN SELECT RAISE(ABORT, 'a closed fiscal year can only be removed by reopening it'); END;
CREATE TRIGGER fiscal_years_need_closed_months BEFORE INSERT ON fiscal_years
BEGIN
  SELECT RAISE(ABORT, 'every month of the fiscal year must be closed first')
    WHERE (SELECT COUNT(*) FROM periods WHERE status = 'closed'
             AND key >= substr(NEW.start_date, 1, 7) AND key <= substr(NEW.end_date, 1, 7)) <> 12;
  SELECT RAISE(ABORT, 'a fiscal year cannot be closed while it has draft entries')
    WHERE EXISTS (SELECT 1 FROM journal_entries WHERE status = 'draft' AND date >= NEW.start_date AND date <= NEW.end_date);
END;

-- Settings, accounts, users, entries: valid values only.
CREATE TRIGGER settings_valid_insert BEFORE INSERT ON company_settings BEGIN ${SETTINGS_RULES} END;
CREATE TRIGGER settings_valid_update BEFORE UPDATE ON company_settings BEGIN ${SETTINGS_RULES} END;
CREATE TRIGGER accounts_valid_insert BEFORE INSERT ON accounts BEGIN ${ACCOUNT_RULES} END;
CREATE TRIGGER accounts_valid_update BEFORE UPDATE OF code, name, type, normal_balance ON accounts BEGIN ${ACCOUNT_RULES} END;
CREATE TRIGGER users_valid_insert BEFORE INSERT ON users BEGIN ${USER_RULES} END;
CREATE TRIGGER users_valid_update BEFORE UPDATE OF username, name ON users BEGIN ${USER_RULES} END;
CREATE TRIGGER entries_valid_insert BEFORE INSERT ON journal_entries BEGIN ${ENTRY_RULES} END;
CREATE TRIGGER entries_valid_update BEFORE UPDATE OF date, memo ON journal_entries WHEN OLD.status = 'draft' BEGIN ${ENTRY_RULES} END;
CREATE TRIGGER lines_valid_insert BEFORE INSERT ON journal_lines
BEGIN
  SELECT RAISE(ABORT, 'the amount is too large') WHERE NEW.debit > 1000000000000000000 OR NEW.credit > 1000000000000000000;
  SELECT RAISE(ABORT, 'the line memo is too long') WHERE length(NEW.memo) > 200;
END;

-- Account rules the engine also checks.
CREATE TRIGGER accounts_archive_needs_zero BEFORE UPDATE OF archived ON accounts
WHEN NEW.archived = 1 AND OLD.archived = 0 AND COALESCE((
  SELECT SUM(l.debit) - SUM(l.credit) FROM journal_lines l
  JOIN journal_entries e ON e.id = l.entry_id AND e.status = 'posted' WHERE l.account_id = OLD.id), 0) <> 0
BEGIN SELECT RAISE(ABORT, 'an account can only be archived when its balance is zero'); END;
CREATE TRIGGER lines_no_archived_account BEFORE INSERT ON journal_lines
WHEN EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND archived = 1)
  AND (SELECT source FROM journal_entries WHERE id = NEW.entry_id) <> 'year_end_close'
BEGIN SELECT RAISE(ABORT, 'archived accounts cannot be used in new entries'); END;
CREATE TRIGGER lines_no_archived_account_update BEFORE UPDATE OF account_id ON journal_lines
WHEN EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND archived = 1)
BEGIN SELECT RAISE(ABORT, 'archived accounts cannot be used in new entries'); END;

-- The user who signs in automatically cannot be deactivated while that is on.
CREATE TRIGGER users_auto_signin_stays_active BEFORE UPDATE OF active ON users
WHEN NEW.active = 0 AND EXISTS (SELECT 1 FROM company_settings WHERE auto_sign_in_user_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'this user signs in automatically; change that first'); END;
`,
  /* 6: protect the retained earnings account (added after 5 had already been applied to real files; never edit an applied migration) */ `
CREATE TRIGGER accounts_retained_earnings_stays_active BEFORE UPDATE OF archived ON accounts
WHEN NEW.archived = 1 AND EXISTS (SELECT 1 FROM company_settings WHERE retained_earnings_account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'the retained earnings account cannot be archived; choose another in Settings first'); END;
CREATE TRIGGER accounts_retained_earnings_stays_equity BEFORE UPDATE OF type ON accounts
WHEN NEW.type <> 'equity' AND EXISTS (SELECT 1 FROM company_settings WHERE retained_earnings_account_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'the retained earnings account must stay an equity account'); END;
`,
];

/** Migrations 1-6 are the base, 7 is sales, 8 is payables, 9 is the cash flow classes, 10 is attachments and recurring templates, 11 is the person's profile (names and picture). Applied migrations are frozen: never edit one. */
/** 14: who may be added, and when automatic sign-in is allowed. Only changes are gated, so a file that already has several people keeps working as it is. */
const SIGN_IN_MIGRATION = `
-- Nobody else can be added while automatic sign-in is on, or while the only user still has no password of their own.
CREATE TRIGGER users_added_only_when_secured BEFORE INSERT ON users
WHEN EXISTS (SELECT 1 FROM company_settings WHERE auto_sign_in_user_id IS NOT NULL)
  OR ((SELECT COUNT(*) FROM users) = 1 AND EXISTS (SELECT 1 FROM users WHERE password_hash IS NULL))
BEGIN SELECT RAISE(ABORT, 'users can be added only after the first user has a password and automatic sign-in is off'); END;
-- Automatic sign-in can only be turned on while there is exactly one user.
CREATE TRIGGER settings_auto_signin_needs_one_user BEFORE UPDATE OF auto_sign_in_user_id ON company_settings
WHEN NEW.auto_sign_in_user_id IS NOT NULL AND NEW.auto_sign_in_user_id IS NOT OLD.auto_sign_in_user_id AND (SELECT COUNT(*) FROM users) > 1
BEGIN SELECT RAISE(ABORT, 'automatic sign-in is allowed only while there is one user'); END;
`;

/** 15: whether the program may use Apple Intelligence (the on-device model) for this company. On by default, which is what every earlier file already did. */
const AI_MIGRATION = `
ALTER TABLE company_settings ADD COLUMN apple_intelligence INTEGER NOT NULL DEFAULT 1 CHECK(apple_intelligence IN (0, 1));
`;

/** 16: which AI the company uses (none, Apple's on-device model, or an outside service) instead of a plain on/off, and who agreed to send text to which outside service. The keys are NOT here: they stay on each computer. */
const AI_CHOICE_MIGRATION = `
ALTER TABLE company_settings ADD COLUMN ai_provider TEXT NOT NULL DEFAULT 'apple' CHECK(ai_provider IN ('none', 'apple', 'anthropic', 'openai'));
ALTER TABLE company_settings ADD COLUMN ai_model TEXT NOT NULL DEFAULT '' CHECK(length(ai_model) <= 100 AND ai_model NOT GLOB '*[^A-Za-z0-9._:-]*');
UPDATE company_settings SET ai_provider = CASE apple_intelligence WHEN 1 THEN 'apple' ELSE 'none' END;
ALTER TABLE company_settings DROP COLUMN apple_intelligence;
CREATE TABLE ai_consents (
  provider TEXT PRIMARY KEY CHECK(provider IN ('anthropic', 'openai')),
  at TEXT NOT NULL,
  by_user TEXT NOT NULL
);
-- An outside service can be chosen only after someone agreed to send text to it, and only with a model.
CREATE TRIGGER ai_outside_needs_consent BEFORE UPDATE OF ai_provider, ai_model ON company_settings
WHEN NEW.ai_provider IN ('anthropic', 'openai') AND NOT EXISTS (SELECT 1 FROM ai_consents WHERE provider = NEW.ai_provider)
BEGIN SELECT RAISE(ABORT, 'an outside AI service can be chosen only after someone agreed to send text to it'); END;
CREATE TRIGGER ai_outside_needs_model BEFORE UPDATE OF ai_provider, ai_model ON company_settings
WHEN NEW.ai_provider IN ('anthropic', 'openai') AND NEW.ai_model = ''
BEGIN SELECT RAISE(ABORT, 'an outside AI service needs a model'); END;
-- The agreement cannot be withdrawn while the service is still the one in use.
CREATE TRIGGER ai_consent_kept_while_used BEFORE DELETE ON ai_consents
WHEN OLD.provider = (SELECT ai_provider FROM company_settings WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'the AI service is still in use'); END;
`;

/** 17: Apple Intelligence (local) and the outside service (remote) are separate settings, not one choice: a switch for the first, and none/Anthropic/OpenAI for the second. Nothing changes for anyone: a company that was using Apple keeps it on, one using an outside service keeps that and has Apple off, one with none has both off. */
const AI_SPLIT_MIGRATION = `
DROP TRIGGER ai_outside_needs_consent;
DROP TRIGGER ai_outside_needs_model;
DROP TRIGGER ai_consent_kept_while_used;
ALTER TABLE company_settings ADD COLUMN apple_intelligence INTEGER NOT NULL DEFAULT 1 CHECK(apple_intelligence IN (0, 1));
ALTER TABLE company_settings ADD COLUMN ai_remote TEXT NOT NULL DEFAULT 'none' CHECK(ai_remote IN ('none', 'anthropic', 'openai'));
UPDATE company_settings SET apple_intelligence = CASE ai_provider WHEN 'apple' THEN 1 ELSE 0 END,
  ai_remote = CASE WHEN ai_provider IN ('anthropic', 'openai') THEN ai_provider ELSE 'none' END;
ALTER TABLE company_settings DROP COLUMN ai_provider;
-- An outside service can be chosen only after someone agreed to send text to it, and only with a model.
CREATE TRIGGER ai_outside_needs_consent BEFORE UPDATE OF ai_remote, ai_model ON company_settings
WHEN NEW.ai_remote <> 'none' AND NOT EXISTS (SELECT 1 FROM ai_consents WHERE provider = NEW.ai_remote)
BEGIN SELECT RAISE(ABORT, 'an outside AI service can be chosen only after someone agreed to send text to it'); END;
CREATE TRIGGER ai_outside_needs_model BEFORE UPDATE OF ai_remote, ai_model ON company_settings
WHEN NEW.ai_remote <> 'none' AND NEW.ai_model = ''
BEGIN SELECT RAISE(ABORT, 'an outside AI service needs a model'); END;
-- The agreement cannot be withdrawn while the service is still the one in use.
CREATE TRIGGER ai_consent_kept_while_used BEFORE DELETE ON ai_consents
WHEN OLD.provider = (SELECT ai_remote FROM company_settings WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'the AI service is still in use'); END;
`;

// One AI at a time: Apple Intelligence and an outside service are alternatives, never both. 'None' of them is the kill switch.
const AI_ONE_MIGRATION = `
UPDATE company_settings SET apple_intelligence = 0 WHERE ai_remote <> 'none';
CREATE TRIGGER ai_one_at_a_time BEFORE UPDATE OF apple_intelligence, ai_remote ON company_settings
WHEN NEW.apple_intelligence = 1 AND NEW.ai_remote <> 'none'
BEGIN SELECT RAISE(ABORT, 'only one AI can be in use: Apple Intelligence or an outside service'); END;
`;

// How many bank lines one search may send to an outside AI service: the company's own ceiling on what a single search can cost.
const AI_LINES_MIGRATION = `
ALTER TABLE company_settings ADD COLUMN ai_max_lines INTEGER NOT NULL DEFAULT 100 CHECK(ai_max_lines BETWEEN 10 AND 500);
`;

// What each outside AI service is allowed to do for this company: its own switch, what it may be sent, and whether the text is cleaned first.
// One row per service that has been connected. The agreement itself stays in ai_consents; this is the day-to-day control over it.
const AI_SERVICE_MIGRATION = `
CREATE TABLE ai_service_settings (
  provider TEXT PRIMARY KEY CHECK(provider IN ('anthropic', 'openai')),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0, 1)),
  send_bank_lines INTEGER NOT NULL DEFAULT 1 CHECK(send_bank_lines IN (0, 1)),
  anonymize INTEGER NOT NULL DEFAULT 1 CHECK(anonymize IN (0, 1)),
  updated_at TEXT NOT NULL
);
-- A service that is switched off, or may be sent nothing, cannot be the one in use...
CREATE TRIGGER ai_in_use_needs_allowed BEFORE UPDATE OF ai_remote ON company_settings
WHEN NEW.ai_remote <> 'none' AND EXISTS (SELECT 1 FROM ai_service_settings WHERE provider = NEW.ai_remote AND (enabled = 0 OR send_bank_lines = 0))
BEGIN SELECT RAISE(ABORT, 'that AI service is switched off or may not be sent bank lines'); END;
-- ...and cannot be switched off while it still is: the company goes back to plain rules first.
CREATE TRIGGER ai_in_use_stays_allowed BEFORE UPDATE OF enabled, send_bank_lines ON ai_service_settings
WHEN (NEW.enabled = 0 OR NEW.send_bank_lines = 0) AND NEW.provider = (SELECT ai_remote FROM company_settings WHERE id = 1)
BEGIN SELECT RAISE(ABORT, 'the AI service is still in use'); END;
`;

// The program used to be called Books and is now called Bookkeeping. A company that still carries the old default product name takes the
// new one; a product name someone chose themselves is left alone.
const PRODUCT_NAME_MIGRATION = `
UPDATE company_settings SET product_name = 'Bookkeeping' WHERE product_name = 'Books';
`;

export const MIGRATIONS: string[] = [...BASE_MIGRATIONS, SALES_MIGRATION, PAYABLES_MIGRATION, REPORTS_MIGRATION, PRODUCTIVITY_MIGRATION, PROFILE_MIGRATION, SECURITY_MIGRATION, BANK_MIGRATION, SIGN_IN_MIGRATION, AI_MIGRATION, AI_CHOICE_MIGRATION, AI_SPLIT_MIGRATION, AI_ONE_MIGRATION, AI_LINES_MIGRATION, AI_SERVICE_MIGRATION, PRODUCT_NAME_MIGRATION, SESSION_DEVICE_MIGRATION, MAIL_MIGRATION, MAIL_SIGNIN_MIGRATION, MAIL_FILING_MIGRATION, MAIL_DRAFT_MIGRATION, MAIL_RECEIPT_MIGRATION, MAIL_OUTSIDE_AI_MIGRATION, MAIL_BANK_DETAIL_MIGRATION, MAIL_BODY_DOCUMENT_MIGRATION, MAIL_ACTION_MIGRATION, MAIL_CLEANUP_MIGRATION, BANK_LINK_MIGRATION, TAX_MIGRATION, TAX_RETURN_MIGRATION, TAX_DOCUMENTS_MIGRATION, INTEGRITY_MIGRATION, MAIL_VIEWER_MIGRATION, DOCUMENT_ENTRY_MIGRATION, MAIL_SENDER_CHECK_MIGRATION, LOGO_MIGRATION, BANK_OFX_MIGRATION, ALLOWANCE_MIGRATION, DISCOUNT_MIGRATION, INCLUSIVE_MIGRATION, DOCUMENT_EMAIL_MIGRATION, BILL_WRITEOFF_MIGRATION, CASH_ACCOUNT_MIGRATION, CHECK_MIGRATION, RECURRING_TIMER_MIGRATION, BANK_RULES_MIGRATION, RECONCILE_MIGRATION, DOCUMENT_ENTRY_RULES_MIGRATION, CONTROL_CLEARING_MIGRATION, MAIL_GAPS_MIGRATION, TAX_STAGE5_MIGRATION, BANK_TRANSFER_LINK_MIGRATION];

/**
 * Every safeguard trigger that exists once all migrations have run. The health check compares the database against this list.
 * Migrations are replayed in order, so a trigger that a later migration drops and recreates is counted once.
 */
export const EXPECTED_TRIGGERS: string[] = (() => {
  const live = new Set<string>();
  for (const m of MIGRATIONS)
    for (const x of m.matchAll(/\b(CREATE|DROP) TRIGGER (\w+)/g)) {
      if (x[1] === 'CREATE') live.add(x[2]); else live.delete(x[2]);
    }
  return [...live];
})();

// ---------------------------------------------------------------- the file's own rules must be this program's rules
const pristineCache = new Map<number, Map<string, string>>();
/** What a file at this version holds, made fresh from the migrations: every table, index, trigger and view, by name, with its text. */
function pristine(version: number): Map<string, string> {
  const hit = pristineCache.get(version);
  if (hit) return hit;
  const raw = new Database(':memory:');
  try {
    for (let i = 0; i < version; i++) raw.exec(MIGRATIONS[i]);
    const m = schemaOf(raw);
    pristineCache.set(version, m);
    return m;
  } finally { raw.close(); }
}
const squash = (sql: string) => sql.replace(/\s+/g, ' ').trim();
function schemaOf(db: Pick<Db, 'prepare'>): Map<string, string> {
  const rows = db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL").all() as { type: string; name: string; sql: string }[];
  return new Map(rows.map((r) => [`${r.type} ${r.name}`, squash(r.sql)]));
}
/**
 * Compares the file's tables, indexes, triggers and views with what this program's migrations make at the file's version. A trigger whose body was
 * weakened under the same name, an extra trigger or view (which could run code of someone else's choosing), a changed table rule: each is listed in
 * plain words. Empty when the file is exactly as made. (docs/PLAN-ADDENDUM.md B1, SEC-7.)
 */
export function schemaProblems(db: Pick<Db, 'prepare'>, version: number): string[] {
  if (version < 1 || version > MIGRATIONS.length) return [];
  const want = pristine(version), have = schemaOf(db);
  const word: Record<string, string> = { trigger: 'safeguard', view: 'view', table: 'table', index: 'index' };
  const out: string[] = [];
  for (const [k, sql] of have) {
    const [type, name] = [k.slice(0, k.indexOf(' ')), k.slice(k.indexOf(' ') + 1)];
    if (!want.has(k)) out.push(`an extra ${word[type] ?? type} named ${name}`);
    else if (want.get(k) !== sql) out.push(`the ${word[type] ?? type} ${name} was changed`);
  }
  for (const k of want.keys()) if (!have.has(k)) out.push(`the ${word[k.slice(0, k.indexOf(' '))] ?? 'item'} ${k.slice(k.indexOf(' ') + 1)} is missing`);
  return out;
}

/**
 * Gives the driver the file password through its own key call, as bytes. Nothing is put into SQL text, so no character in a password (a quote,
 * a semicolon, a comment marker) can change what the statement does. This is the same passphrase the old `PRAGMA key = '...'` set (checked by
 * a test that opens files made the old way), so existing encrypted files open unchanged.
 */
const applyKey = (raw: { pragma(s: string): unknown; key(k: Buffer): unknown }, key: string) => {
  raw.pragma("cipher = 'sqlcipher'");
  raw.pragma('legacy = 4');
  raw.key(Buffer.from(key, 'utf8'));
};

/** True when the file is an encrypted database (a plain SQLite file starts with a fixed header). */
export function isEncryptedFile(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(16);
    const n = readSync(fd, buf, 0, 16, 0);
    return n >= 16 && buf.toString('latin1', 0, 15) !== 'SQLite format 3';
  } finally {
    closeSync(fd);
  }
}

export function openDb(path: string, opts: { key?: string } = {}): Db {
  const db = new Database(path);
  try {
    if (opts.key) {
      applyKey(db, opts.key);
    }
    db.pragma('trusted_schema = OFF'); // a view or trigger of the file may not call anything but plain built-in functions
    db.prepare('SELECT count(*) AS n FROM sqlite_master').get(); // fails if the file is encrypted and the key is missing or wrong
  } catch {
    db.close();
    throw opts.key ? new WrongPasswordError() : new EncryptedFileError();
  }
  db.exec('PRAGMA foreign_keys = ON');
  // Without this, INSERT OR REPLACE deletes rows without firing the delete safeguards. Never remove.
  db.exec('PRAGMA recursive_triggers = ON');
  if (path !== ':memory:') { db.pragma('journal_mode = WAL'); ownerOnlyDatabase(path); } // the file, and the -wal and -shm files SQLite keeps beside it: owner only
  if (path !== ':memory:') {
    const problems = schemaProblems(db, (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (problems.length) { db.close(); throw new TamperedFileError(problems); }
  }
  try { migrate(db, path); } catch (e) { try { db.close(); } catch { /* ignore */ } throw e; }
  return db;
}

/** A consistent copy of a company file, encrypted exactly as the original is. */
export function copyDatabase(db: Db, fromPath: string, toPath: string): void {
  if (fromPath === ':memory:') {
    db.prepare('VACUUM INTO ?').run(toPath);
    ownerOnlyDatabase(toPath);
    return;
  }
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  copyFileSync(fromPath, toPath);
  ownerOnlyDatabase(toPath);
}

/** Sets, changes (newKey given) or removes (newKey null) the file password. */
export function changeKey(db: Db, newKey: string | null): void {
  if (newKey !== null) {
    // Make sure a first-time encryption uses the SQLCipher format, like every other encrypted file here.
    db.exec("PRAGMA cipher = 'sqlcipher'");
    db.exec('PRAGMA legacy = 4');
  }
  (db as unknown as { rekey(k: Buffer): unknown }).rekey(Buffer.from(newKey ?? '', 'utf8'));
  // Push the change into the main file now. Until this happens the file on disk could still be in its old (readable) form.
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
}

/** The company name stored in a file, without opening it for writing. Null if it cannot be read. */
/** Whether a file is books or a tax return, read without opening it as a company; 'books' for a file made before returns existed. */
export function peekCompanyKind(path: string, key?: string): 'books' | 'return' | null {
  let raw: InstanceType<typeof Database> | null = null;
  try {
    raw = new Database(path, { readonly: true });
    if (key) {
      applyKey(raw, key);
    }
    try { return (raw.prepare('SELECT kind FROM company_settings WHERE id = 1').get() as { kind: string } | undefined)?.kind === 'return' ? 'return' : 'books'; }
    catch { return raw.prepare('SELECT 1 FROM company_settings WHERE id = 1').get() ? 'books' : null; } // no kind column yet: an older file
  } catch {
    return null;
  } finally {
    try { raw?.close(); } catch { /* ignore */ }
  }
}

export function peekCompanyName(path: string, key?: string): string | null {
  let raw: InstanceType<typeof Database> | null = null;
  try {
    raw = new Database(path, { readonly: true });
    if (key) {
      applyKey(raw, key);
    }
    const r = raw.prepare('SELECT name FROM company_settings WHERE id = 1').get() as { name: string } | undefined;
    return r?.name ?? null;
  } catch {
    return null;
  } finally {
    try { raw?.close(); } catch { /* ignore */ }
  }
}

/** Opens a copy only to prove it is a healthy database. Returns null when fine, else the problem. */
export function verifyFile(path: string, key?: string): string | null {
  let db: Db | null = null;
  try {
    const raw = new Database(path, { readonly: true });
    db = raw as unknown as Db;
    if (key) {
      applyKey(raw, key);
    }
    const rows = raw.pragma('integrity_check') as { integrity_check: string }[];
    return rows.length === 1 && rows[0].integrity_check === 'ok' ? null : rows.map((r) => r.integrity_check).join('; ');
  } catch (e) {
    return e instanceof Error ? e.message : 'unreadable';
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    // Checking a copy can leave empty journal files beside it. Remove them so backups stay single files.
    for (const extra of [`${path}-wal`, `${path}-shm`]) { try { unlinkSync(extra); } catch { /* not there */ } }
  }
}

/**
 * Proves a file is one of this application's company files, before anything is opened or migrated from it: the right tables, a schema version
 * this program knows, no broken references, and posted entries whose debits equal their credits. A database that is merely a healthy SQLite
 * file (some other program's, or a damaged copy) is refused here instead of being turned into a company file. Returns null when fine, else why not.
 */
export function inspectCompanyFile(path: string, key?: string): string | null {
  let raw: InstanceType<typeof Database> | null = null;
  try {
    raw = new Database(path, { readonly: true });
    if (key) {
      applyKey(raw, key);
    }
    const version = (raw.pragma('user_version') as { user_version: number }[])[0]!.user_version;
    if (version < 1) return 'it is not a company file made by this program';
    if (version > MIGRATIONS.length) return `it was made by a newer version of this program (file version ${version}, this program knows ${MIGRATIONS.length})`;
    const tampered = schemaProblems(raw, version);
    if (tampered.length) return new TamperedFileError(tampered).message.replace(/^This company file was refused: /, '');
    const have = new Set((raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name));
    const missing = ['company_settings', 'users', 'accounts', 'journal_entries', 'journal_lines', 'change_log'].filter((t) => !have.has(t));
    if (missing.length) return `it is not a company file made by this program (missing ${missing.join(', ')})`;
    if (!raw.prepare('SELECT 1 FROM company_settings WHERE id = 1').get()) return 'it has no company settings';
    const broken = raw.pragma('foreign_key_check') as unknown[];
    if (broken.length) return `${broken.length} record(s) point at something that does not exist`;
    const unbalanced = raw.prepare(
      `SELECT COUNT(*) AS n FROM journal_entries e WHERE e.status = 'posted' AND
         (SELECT COALESCE(SUM(debit),0) FROM journal_lines WHERE entry_id = e.id) <> (SELECT COALESCE(SUM(credit),0) FROM journal_lines WHERE entry_id = e.id)`).get() as { n: number };
    if (unbalanced.n) return `${unbalanced.n} posted entr${unbalanced.n === 1 ? 'y has' : 'ies have'} debits that do not equal credits`;
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : 'unreadable';
  } finally {
    try { raw?.close(); } catch { /* ignore */ }
    for (const extra of [`${path}-wal`, `${path}-shm`]) { try { unlinkSync(extra); } catch { /* not there */ } }
  }
}

/** Existing company files are backed up automatically before any structure change. */
function backupBeforeMigration(db: Db, path: string, fromVersion: number): string | null {
  if (path === ':memory:' || fromVersion === 0) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const target = `${path}.backup-v${fromVersion}-${stamp}`;
  copyDatabase(db, path, target);
  return target;
}

function migrate(db: Db, path: string): void {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  if (row.user_version > MIGRATIONS.length) throw new FileTooNewError(row.user_version, MIGRATIONS.length);
  if (row.user_version < MIGRATIONS.length) {
    const b = backupBeforeMigration(db, path, row.user_version);
    if (b) console.log(`Backed up company file before upgrade: ${b}`);
  }
  for (let v = row.user_version; v < MIGRATIONS.length; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}
