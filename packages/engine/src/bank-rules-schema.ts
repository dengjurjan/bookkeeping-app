// Migration 51 (KP-12 part A): matching rules for bank lines, and the guard for a line whose entry was reversed.
//
// A matching rule is the person's own plain instruction: when a waiting line's description contains, starts with or is exactly some text (and
// optionally goes the stated way, has a size in a range, and belongs to one bank account), suggest this account. A rule only SUGGESTS: the
// engine offers it in the proposals, and a person still turns it into a draft entry, which stays a draft until posted. There is no regular
// expression kind and nothing typed here is ever run as a pattern; the text is compared as text in the engine.
//
// What the database refuses on its own (the engine checks it first and says why in plain words):
//  - a kind other than contains, starts_with or equals; a text shorter than 2 or longer than 100 characters, or with spaces around it
//  - a direction other than any, in or out; an amount range that is negative or backwards
//  - a target account that is archived or kept by sales and purchase documents; a bank account that is not an asset or a liability
//  - two rules in the same place of the order; more than 200 rules
// And for part (1): a bank line cannot let go of an entry that is posted and not reversed (unless it is a receipt's entry, which belongs to the
// receipt); it may let go of a draft (the draft is being deleted) and of an entry that has been reversed, which is the person's release.
// Applied migrations are frozen: never edit this one.

const CONTROL = `(SELECT receivables_account_id FROM company_settings), (SELECT deposits_account_id FROM company_settings), (SELECT payables_account_id FROM company_settings), (SELECT prepayments_account_id FROM company_settings)`;

export const BANK_RULES_MIGRATION = `
CREATE TABLE bank_rules(
  id TEXT PRIMARY KEY,
  position INTEGER NOT NULL UNIQUE CHECK(position >= 1),
  name TEXT NOT NULL CHECK(length(trim(name)) BETWEEN 1 AND 80),
  match_kind TEXT NOT NULL CHECK(match_kind IN ('contains','starts_with','equals')),
  match_text TEXT NOT NULL CHECK(length(match_text) = length(trim(match_text)) AND length(match_text) BETWEEN 2 AND 100),
  direction TEXT NOT NULL DEFAULT 'any' CHECK(direction IN ('any','in','out')),
  min_amount INTEGER CHECK(min_amount IS NULL OR min_amount >= 0),
  max_amount INTEGER CHECK(max_amount IS NULL OR max_amount >= 0),
  bank_account_id TEXT REFERENCES accounts(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  created_by TEXT NOT NULL REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK(min_amount IS NULL OR max_amount IS NULL OR min_amount <= max_amount));

CREATE TRIGGER bank_rule_not_too_many BEFORE INSERT ON bank_rules
WHEN (SELECT COUNT(*) FROM bank_rules) >= 200
BEGIN SELECT RAISE(ABORT, 'there can be at most 200 matching rules; delete one you no longer use'); END;

CREATE TRIGGER bank_rule_account_insert BEFORE INSERT ON bank_rules
WHEN NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND archived = 0)
BEGIN SELECT RAISE(ABORT, 'a rule suggests an account that exists and is not archived'); END;
CREATE TRIGGER bank_rule_account_update BEFORE UPDATE OF account_id ON bank_rules
WHEN NEW.account_id IS NOT OLD.account_id AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.account_id AND archived = 0)
BEGIN SELECT RAISE(ABORT, 'a rule suggests an account that exists and is not archived'); END;

CREATE TRIGGER bank_rule_control_insert BEFORE INSERT ON bank_rules
WHEN NEW.account_id IN (${CONTROL})
BEGIN SELECT RAISE(ABORT, 'that account is kept by sales and purchase documents; a rule cannot suggest it'); END;
CREATE TRIGGER bank_rule_control_update BEFORE UPDATE OF account_id ON bank_rules
WHEN NEW.account_id IS NOT OLD.account_id AND NEW.account_id IN (${CONTROL})
BEGIN SELECT RAISE(ABORT, 'that account is kept by sales and purchase documents; a rule cannot suggest it'); END;

CREATE TRIGGER bank_rule_bank_insert BEFORE INSERT ON bank_rules
WHEN NEW.bank_account_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.bank_account_id AND type IN ('asset','liability'))
BEGIN SELECT RAISE(ABORT, 'a rule can be limited to a bank, cash or card account (an asset or a liability) only'); END;
CREATE TRIGGER bank_rule_bank_update BEFORE UPDATE OF bank_account_id ON bank_rules
WHEN NEW.bank_account_id IS NOT NULL AND NEW.bank_account_id IS NOT OLD.bank_account_id AND NOT EXISTS (SELECT 1 FROM accounts WHERE id = NEW.bank_account_id AND type IN ('asset','liability'))
BEGIN SELECT RAISE(ABORT, 'a rule can be limited to a bank, cash or card account (an asset or a liability) only'); END;

-- ---- a line lets go of a posted entry only when that entry was reversed (a person's release), or when it is a receipt's entry
CREATE TRIGGER bank_line_keeps_posted_entry BEFORE UPDATE OF entry_id ON bank_lines
WHEN OLD.entry_id IS NOT NULL AND NEW.entry_id IS NULL
 AND EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = OLD.entry_id AND e.status = 'posted' AND e.reversal_of IS NULL
             AND NOT EXISTS (SELECT 1 FROM journal_entries r WHERE r.reversal_of = e.id))
 AND NOT EXISTS (SELECT 1 FROM mail_entry_drafts d WHERE d.entry_id = OLD.entry_id)
BEGIN SELECT RAISE(ABORT, 'the entry made from this line is posted; reverse that entry first, then release the line'); END;
`;
