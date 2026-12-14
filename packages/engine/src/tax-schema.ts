// Migration 34: the tax category of every income and expense account (PLAN.md MI-66).
//
// A category says where the account belongs on a tax return, using taxapp's own Schedule C line keys ('income', 'cogs', '8' ... '27a',
// 'exclude') plus personal ones. NULL means "not set yet": the tax-year report lists such an account instead of guessing.
// Only revenue accounts take an income category and only expense accounts take an expense one; balance sheet accounts take none.
// The same rule is in the engine (plain-language refusals) and the screen; this is the layer that holds even if those are bypassed.
// The lists below are written out, not built from the shared list, so this migration never changes when that list grows.
// Applied migrations are frozen: a change goes in a new migration, never in an edit of this one.

const REVENUE_KEYS = `('income','interest','dividends','other_income','exclude')`;
const EXPENSE_KEYS = `('cogs','8','9','10','11','13','14','15','16b','17','18','19','20a','20b','21','22','23','24a','24b','25','26','27a','sa_medical','sa_taxes','sa_mortgage_interest','sa_charity','exclude')`;

/** True (as SQL) when category `c` does not fit account type `t`. */
const INVALID = (c: string, t: string) => `(
  (${t} = 'revenue' AND ${c} NOT IN ${REVENUE_KEYS})
  OR (${t} = 'expense' AND ${c} NOT IN ${EXPENSE_KEYS})
  OR (${t} NOT IN ('revenue','expense')))`;

export const TAX_MIGRATION = `
ALTER TABLE accounts ADD COLUMN tax_category TEXT;
CREATE TRIGGER accounts_tax_category_valid_insert BEFORE INSERT ON accounts
WHEN NEW.tax_category IS NOT NULL AND ${INVALID('NEW.tax_category', 'NEW.type')}
BEGIN SELECT RAISE(ABORT, 'that tax category does not fit this kind of account'); END;
CREATE TRIGGER accounts_tax_category_valid_update BEFORE UPDATE OF tax_category ON accounts
WHEN NEW.tax_category IS NOT NULL AND ${INVALID('NEW.tax_category', 'OLD.type')}
BEGIN SELECT RAISE(ABORT, 'that tax category does not fit this kind of account'); END;
`;
