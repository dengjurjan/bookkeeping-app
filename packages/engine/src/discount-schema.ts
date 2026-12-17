// Migration 44: line discounts on invoices and credit memos.
//
// A line carries a discount in parts per million (0 to 1,000,000, so 100% is allowed and makes the line free). The line's net is
// quantity x unit price x (1 - discount), rounded once to the company's decimals; tax is charged on that net. Existing lines get 0.
// The database refuses a line whose net is more than its quantity times price after the discount (a loose bound, in floating point, only
// to catch a figure that cannot be right; the exact figure is the engine's and is re-worked before posting and by Check my books).
// Applied migrations are frozen: never edit this one.

const rules = (lines: string) => `
ALTER TABLE ${lines} ADD COLUMN discount_ppm INTEGER NOT NULL DEFAULT 0 CHECK(discount_ppm BETWEEN 0 AND 1000000);
CREATE TRIGGER ${lines}_discount_insert BEFORE INSERT ON ${lines}
BEGIN
  SELECT RAISE(ABORT, 'a discounted line cannot be worth more than its quantity times its price less the discount')
    WHERE NEW.net * 1.0 > (NEW.quantity * 1.0 * NEW.unit_price / 1000000.0) * (1.0 - NEW.discount_ppm / 1000000.0) * 1.000001 + 1000000;
  SELECT RAISE(ABORT, 'a line with a 100% discount must be for nothing') WHERE NEW.discount_ppm = 1000000 AND NEW.net <> 0;
END;
CREATE TRIGGER ${lines}_discount_update BEFORE UPDATE ON ${lines}
BEGIN
  SELECT RAISE(ABORT, 'a discounted line cannot be worth more than its quantity times its price less the discount')
    WHERE NEW.net * 1.0 > (NEW.quantity * 1.0 * NEW.unit_price / 1000000.0) * (1.0 - NEW.discount_ppm / 1000000.0) * 1.000001 + 1000000;
  SELECT RAISE(ABORT, 'a line with a 100% discount must be for nothing') WHERE NEW.discount_ppm = 1000000 AND NEW.net <> 0;
END;
`;

export const DISCOUNT_MIGRATION = rules('invoice_lines') + rules('credit_memo_lines');
