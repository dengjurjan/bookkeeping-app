// Migration 9: the cash-flow class of every balance-sheet account.
//
// The cash flow statement needs to know which accounts are cash, and whether the movement in every other account is operating,
// investing or financing. That is a fact about the account, so it is stored on the account, with the same layered protection as
// every other rule: this file (database), the engine (checks and plain-language refusals), the Accounts screen and the health check.
//
// Allowed classes by account type:
//   asset      cash | operating | investing
//   liability  operating | financing
//   equity     financing
//   revenue and expense have none (they reach the statement through net income)
// The four controlled accounts (receivables, customer deposits, payables, vendor prepayments) must stay 'operating'.
// Applied migrations are frozen: a change goes in a new migration, never in an edit of this one.

const CONTROL_IDS = `(SELECT receivables_account_id FROM company_settings
  UNION ALL SELECT deposits_account_id FROM company_settings
  UNION ALL SELECT payables_account_id FROM company_settings
  UNION ALL SELECT prepayments_account_id FROM company_settings)`;

/** True (as SQL) when class value `c` is not allowed for account type `t`. */
const INVALID = (c: string, t: string) => `(
  (${t} = 'asset' AND (${c} IS NULL OR ${c} NOT IN ('cash','operating','investing')))
  OR (${t} = 'liability' AND (${c} IS NULL OR ${c} NOT IN ('operating','financing')))
  OR (${t} = 'equity' AND (${c} IS NULL OR ${c} <> 'financing'))
  OR (${t} IN ('revenue','expense') AND ${c} IS NOT NULL))`;

export const REPORTS_MIGRATION = `
ALTER TABLE accounts ADD COLUMN cash_flow TEXT;

-- Starting point for companies that already exist. Everything here can be changed on the Accounts screen.
UPDATE accounts SET cash_flow = CASE
  WHEN type = 'equity' THEN 'financing'
  WHEN type = 'asset' AND (lower(name) LIKE '%cash%' OR lower(name) LIKE '%bank%' OR lower(name) LIKE '%checking%' OR lower(name) LIKE '%savings%' OR lower(name) LIKE '%petty%') THEN 'cash'
  WHEN type = 'asset' AND lower(name) LIKE '%accumulated%' THEN 'operating'
  WHEN type = 'asset' AND (lower(name) LIKE '%equipment%' OR lower(name) LIKE '%property%' OR lower(name) LIKE '%vehicle%' OR lower(name) LIKE '%building%'
    OR lower(name) LIKE '%land%' OR lower(name) LIKE '%furniture%' OR lower(name) LIKE '%intangible%' OR lower(name) LIKE '%goodwill%' OR lower(name) LIKE '%investment%') THEN 'investing'
  WHEN type = 'asset' THEN 'operating'
  WHEN type = 'liability' AND (lower(name) LIKE '%loan%' OR lower(name) LIKE '%mortgage%' OR lower(name) LIKE '%line of credit%' OR lower(name) LIKE '%long-term%'
    OR lower(name) LIKE '%long term%' OR lower(name) LIKE '%bond%' OR lower(name) LIKE '%notes payable%') THEN 'financing'
  WHEN type = 'liability' THEN 'operating'
  ELSE NULL END;
UPDATE accounts SET cash_flow = 'operating' WHERE id IN ${CONTROL_IDS};

CREATE TRIGGER accounts_cash_flow_valid_insert BEFORE INSERT ON accounts
WHEN NEW.cash_flow IS NOT NULL AND ${INVALID('NEW.cash_flow', 'NEW.type')}
BEGIN SELECT RAISE(ABORT, 'that cash flow class does not fit this kind of account'); END;

CREATE TRIGGER accounts_cash_flow_default_insert AFTER INSERT ON accounts
WHEN NEW.cash_flow IS NULL AND NEW.type IN ('asset','liability','equity')
BEGIN UPDATE accounts SET cash_flow = CASE NEW.type WHEN 'equity' THEN 'financing' ELSE 'operating' END WHERE id = NEW.id; END;

CREATE TRIGGER accounts_cash_flow_valid_update BEFORE UPDATE OF cash_flow ON accounts
WHEN ${INVALID('NEW.cash_flow', 'OLD.type')}
BEGIN SELECT RAISE(ABORT, 'that cash flow class does not fit this kind of account'); END;

CREATE TRIGGER accounts_cash_flow_control_operating BEFORE UPDATE OF cash_flow ON accounts
WHEN NEW.cash_flow IS NOT 'operating' AND OLD.id IN ${CONTROL_IDS}
BEGIN SELECT RAISE(ABORT, 'receivables, customer deposits, payables and vendor prepayments are always operating'); END;

CREATE TRIGGER settings_control_accounts_operating BEFORE UPDATE OF receivables_account_id, deposits_account_id, payables_account_id, prepayments_account_id ON company_settings
WHEN EXISTS (SELECT 1 FROM accounts WHERE id IN (NEW.receivables_account_id, NEW.deposits_account_id, NEW.payables_account_id, NEW.prepayments_account_id) AND cash_flow IS NOT 'operating')
BEGIN SELECT RAISE(ABORT, 'that account must have the cash flow class operating before it can be a receivables, deposits, payables or prepayments account'); END;
`;
