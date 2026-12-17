// Migration 45: invoices and credit memos can be entered with the tax already inside each price.
//
// `prices_include_tax` is 0 (tax is added on top of the prices, as before; every existing document) or 1 (each line's amount is what the
// customer pays and the tax is carved out of it). The way a document was entered is part of how its figures were worked out, so once
// the document is posted (and for good after a void) the database refuses to change it. The figures themselves are re-worked from the
// lines, with this setting, by the engine before posting and by Check my books. Applied migrations are frozen: never edit this one.

const rules = (table: string) => `
ALTER TABLE ${table} ADD COLUMN prices_include_tax INTEGER NOT NULL DEFAULT 0 CHECK(prices_include_tax IN (0, 1));
CREATE TRIGGER ${table}_inclusive_frozen BEFORE UPDATE OF prices_include_tax ON ${table}
WHEN OLD.status <> 'draft' AND NEW.prices_include_tax <> OLD.prices_include_tax
BEGIN SELECT RAISE(ABORT, 'a posted document cannot change whether its prices include tax'); END;
`;

export const INCLUSIVE_MIGRATION = rules('invoices') + rules('credit_memos');
