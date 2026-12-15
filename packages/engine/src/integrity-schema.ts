// Migration 37: database safeguards that until now lived only in the engine and the screens (found by the plan-against-code audit,
// docs/PLAN-VS-CODE.md; PLAN.md section 12, "no single layer"). Each rule below was already checked by the engine; the database now refuses it too,
// so a bug or a raw write cannot get round it.
//   - an entry is reversed once, and a reversing entry is never itself reversed
//   - a journal line cannot be changed to an amount over the ceiling or a memo over the length limit (the insert trigger existed, the update did not)
//   - a closed period cannot be reopened without a reason (the closed-fiscal-year case was already refused)
//   - the fiscal year start month cannot change once a fiscal year has been closed
// Applied migrations are frozen: a change goes in a new migration, never in an edit of this one.

export const INTEGRITY_MIGRATION = `
CREATE TRIGGER entries_reverse_once BEFORE INSERT ON journal_entries
WHEN NEW.reversal_of IS NOT NULL AND EXISTS (SELECT 1 FROM journal_entries WHERE reversal_of = NEW.reversal_of)
BEGIN SELECT RAISE(ABORT, 'an entry can only be reversed once'); END;
CREATE TRIGGER entries_reverse_once_update BEFORE UPDATE OF reversal_of ON journal_entries
WHEN NEW.reversal_of IS NOT NULL AND EXISTS (SELECT 1 FROM journal_entries WHERE reversal_of = NEW.reversal_of AND id <> NEW.id)
BEGIN SELECT RAISE(ABORT, 'an entry can only be reversed once'); END;
CREATE TRIGGER entries_reversal_not_reversed BEFORE INSERT ON journal_entries
WHEN NEW.reversal_of IS NOT NULL AND (SELECT reversal_of FROM journal_entries WHERE id = NEW.reversal_of) IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'a reversing entry cannot itself be reversed'); END;
CREATE TRIGGER entries_reversal_not_reversed_update BEFORE UPDATE OF reversal_of ON journal_entries
WHEN NEW.reversal_of IS NOT NULL AND (SELECT reversal_of FROM journal_entries WHERE id = NEW.reversal_of) IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'a reversing entry cannot itself be reversed'); END;

CREATE TRIGGER lines_valid_update BEFORE UPDATE OF debit, credit, memo ON journal_lines
BEGIN
  SELECT RAISE(ABORT, 'the amount is too large') WHERE NEW.debit > 1000000000000000000 OR NEW.credit > 1000000000000000000;
  SELECT RAISE(ABORT, 'the line memo is too long') WHERE length(NEW.memo) > 200;
END;

CREATE TRIGGER periods_reopen_needs_reason BEFORE UPDATE ON periods
WHEN OLD.status = 'closed' AND NEW.status = 'open' AND (NEW.reopen_reason IS NULL OR trim(NEW.reopen_reason) = '')
  AND NOT EXISTS (SELECT 1 FROM fiscal_years WHERE substr(start_date, 1, 7) <= OLD.key AND OLD.key <= substr(end_date, 1, 7)) -- a month of a closed year is refused by its own, earlier rule
BEGIN SELECT RAISE(ABORT, 'reopening a closed period needs a reason'); END;

CREATE TRIGGER settings_fiscal_start_locked BEFORE UPDATE OF fiscal_year_start_month ON company_settings
WHEN NEW.fiscal_year_start_month <> OLD.fiscal_year_start_month AND EXISTS (SELECT 1 FROM fiscal_years)
BEGIN SELECT RAISE(ABORT, 'the fiscal year start month cannot change once a fiscal year has been closed'); END;
`;
