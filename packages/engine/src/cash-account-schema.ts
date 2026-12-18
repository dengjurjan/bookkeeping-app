// Migration 48: money moves through a bank or cash account only (KP-7).
//
// A payment, or a refund, on either side now needs an account that is marked as a bank or cash account: an asset account whose cash flow class is "cash"
// (the marker the cash flow report, the dashboard and the bank importer already use; the Accounts screen sets it). Until now any active asset account was
// accepted. The rule is for NEW payments and refunds only: nothing here looks at rows that already exist, so a file that paid from another asset account
// still opens, reads, reports and voids as before. Applied migrations are frozen: never edit this one.

const IS_CASH = (id: string) => `EXISTS (SELECT 1 FROM accounts WHERE id = ${id} AND type = 'asset' AND cash_flow = 'cash')`;
const MESSAGE = 'money must go through a bank or cash account; mark the account as one on the Accounts screen (cash flow: cash)';

/** A trigger that holds a table's new rows, and its drafts when the account changes, to the rule. */
const rule = (table: string, drafts: boolean) => `
CREATE TRIGGER ${table}_cash_account_insert BEFORE INSERT ON ${table}
WHEN NOT ${IS_CASH('NEW.account_id')}
BEGIN SELECT RAISE(ABORT, '${MESSAGE}'); END;${drafts ? `
CREATE TRIGGER ${table}_cash_account_draft BEFORE UPDATE OF account_id ON ${table}
WHEN OLD.status = 'draft' AND NEW.account_id IS NOT OLD.account_id AND NOT ${IS_CASH('NEW.account_id')}
BEGIN SELECT RAISE(ABORT, '${MESSAGE}'); END;` : ''}`;

export const CASH_ACCOUNT_MIGRATION = `${rule('bill_payments', true)}
${rule('payments', true)}
${rule('vendor_refunds', false)}
${rule('refunds', false)}
`;
