// Tax categories (PLAN.md MI-66). Every income and expense account can say where it belongs on a tax return.
//
// The business keys are the SAME keys taxapp uses for Schedule C (taxapp/books.py TARGETS: 'income', 'cogs', '8' ... '27a', 'exclude'),
// so the books and the tax application meet on one list and nothing has to be guessed from account names. The personal keys are
// Schedule A items and other personal income. A category can only go on an account of the right type: the database refuses anything else.

export type TaxGroup = 'business_income' | 'cogs' | 'business_expense' | 'personal_income' | 'personal_deduction' | 'excluded';

/** The groups a return reads in, in order. */
export const TAX_GROUPS: { group: TaxGroup; label: string }[] = [
  { group: 'business_income', label: 'Business income' },
  { group: 'cogs', label: 'Cost of goods sold' },
  { group: 'business_expense', label: 'Business expenses' },
  { group: 'personal_income', label: 'Interest, dividends and other income' },
  { group: 'personal_deduction', label: 'Personal deductions (Schedule A)' },
  { group: 'excluded', label: 'Left off the return' },
];

export type TaxCategory = { key: string; label: string; group: TaxGroup; types: ('revenue' | 'expense')[] };

export const TAX_CATEGORIES: readonly TaxCategory[] = [
  // Income accounts
  { key: 'income', label: 'Gross receipts (Schedule C line 1)', group: 'business_income', types: ['revenue'] },
  { key: 'interest', label: 'Interest income', group: 'personal_income', types: ['revenue'] },
  { key: 'dividends', label: 'Dividends', group: 'personal_income', types: ['revenue'] },
  { key: 'other_income', label: 'Other income', group: 'personal_income', types: ['revenue'] },
  // Cost of goods sold and business expense accounts: taxapp's Schedule C lines
  { key: 'cogs', label: 'Cost of goods sold (line 4)', group: 'cogs', types: ['expense'] },
  { key: '8', label: 'Advertising (8)', group: 'business_expense', types: ['expense'] },
  { key: '9', label: 'Car and truck (9)', group: 'business_expense', types: ['expense'] },
  { key: '10', label: 'Commissions and fees (10)', group: 'business_expense', types: ['expense'] },
  { key: '11', label: 'Contract labor (11)', group: 'business_expense', types: ['expense'] },
  { key: '13', label: 'Depreciation (13)', group: 'business_expense', types: ['expense'] },
  { key: '14', label: 'Employee benefit programs (14)', group: 'business_expense', types: ['expense'] },
  { key: '15', label: 'Insurance, not health (15)', group: 'business_expense', types: ['expense'] },
  { key: '16b', label: 'Interest, other (16b)', group: 'business_expense', types: ['expense'] },
  { key: '17', label: 'Legal and professional (17)', group: 'business_expense', types: ['expense'] },
  { key: '18', label: 'Office expense (18)', group: 'business_expense', types: ['expense'] },
  { key: '19', label: 'Pension / profit-sharing (19)', group: 'business_expense', types: ['expense'] },
  { key: '20a', label: 'Rent: vehicles, equipment (20a)', group: 'business_expense', types: ['expense'] },
  { key: '20b', label: 'Rent: other business property (20b)', group: 'business_expense', types: ['expense'] },
  { key: '21', label: 'Repairs and maintenance (21)', group: 'business_expense', types: ['expense'] },
  { key: '22', label: 'Supplies (22)', group: 'business_expense', types: ['expense'] },
  { key: '23', label: 'Taxes and licenses (23)', group: 'business_expense', types: ['expense'] },
  { key: '24a', label: 'Travel (24a)', group: 'business_expense', types: ['expense'] },
  { key: '24b', label: 'Meals, 50% deductible (24b)', group: 'business_expense', types: ['expense'] },
  { key: '25', label: 'Utilities (25)', group: 'business_expense', types: ['expense'] },
  { key: '26', label: 'Wages (26)', group: 'business_expense', types: ['expense'] },
  { key: '27a', label: 'Other expenses (27a)', group: 'business_expense', types: ['expense'] },
  // Personal deductions (Schedule A)
  { key: 'sa_medical', label: 'Medical and dental (Schedule A)', group: 'personal_deduction', types: ['expense'] },
  { key: 'sa_taxes', label: 'State and local taxes (Schedule A)', group: 'personal_deduction', types: ['expense'] },
  { key: 'sa_mortgage_interest', label: 'Home mortgage interest (Schedule A)', group: 'personal_deduction', types: ['expense'] },
  { key: 'sa_charity', label: 'Gifts to charity (Schedule A)', group: 'personal_deduction', types: ['expense'] },
  // Deliberately left off the return
  { key: 'exclude', label: 'Not on the return (draws, transfers, personal, income tax)', group: 'excluded', types: ['revenue', 'expense'] },
];

export const TAX_CATEGORY_KEYS: readonly string[] = TAX_CATEGORIES.map((c) => c.key);

export const taxCategoryLabel = (key: string | null | undefined): string => TAX_CATEGORIES.find((c) => c.key === key)?.label ?? 'No category';

/** The categories an account of this type can take (empty for balance sheet accounts). */
export const taxCategoriesFor = (type: string): TaxCategory[] => TAX_CATEGORIES.filter((c) => (c.types as string[]).includes(type));

/** Why this category does not fit this account type, or null. One rule for the screen, the engine and (as triggers) the database. */
export function taxCategoryProblem(type: string, key: string): string | null {
  const c = TAX_CATEGORIES.find((x) => x.key === key);
  if (!c) return 'That is not a tax category';
  if (type !== 'revenue' && type !== 'expense') return `A ${type} account has no place on a tax return`;
  return (c.types as string[]).includes(type) ? null : `A ${type} account cannot be "${c.label}"`;
}

// What a NEW account starts with: only when the name says it plainly (taxapp's own wording, so both applications agree); otherwise
// no category, and the report lists the account as not yet categorised instead of guessing.
const EXPENSE_RULES: [string, RegExp][] = [
  ['cogs', /cost of (goods|sales)|\bcogs\b/i],
  ['8', /advertis|marketing|promotion/i], ['9', /vehicle|\bauto\b|automobile|\bcar\b|mileage|fuel|gasoline|truck/i],
  ['10', /commission/i], ['11', /contract labor|subcontract|freelanc/i], ['13', /depreciat|amortiz/i],
  ['14', /employee benefit/i], ['15', /insurance/i], ['16b', /interest/i], ['17', /legal|professional|accounting|bookkeep|attorney/i],
  ['18', /office|postage|printing|stationery/i], ['19', /pension|profit.sharing/i], ['20b', /\brent\b|\blease\b/i],
  ['21', /repair|maintenance/i], ['22', /suppl|materials/i], ['23', /licen|permit/i],
  ['24b', /\bmeals?\b/i], ['24a', /travel|airfare|airline|hotel|lodging/i], ['25', /utilit|telephone|phone|internet|electric/i],
  ['26', /payroll|wages|salar/i],
];
export function defaultTaxCategory(type: string, name: string): string | null {
  if (type === 'revenue') {
    if (/\binterest\b/i.test(name)) return 'interest';
    if (/\bdividend/i.test(name)) return 'dividends';
    if (/\bother income\b/i.test(name)) return 'other_income';
    return /\b(sales|revenue|service|fees earned|consulting)\b/i.test(name) ? 'income' : null;
  }
  if (type !== 'expense') return null;
  // "Travel and Meals" and similar mixed names are left for a person: two lines claim them
  const hits = EXPENSE_RULES.filter(([, rx]) => rx.test(name));
  return hits.length === 1 ? hits[0][0] : null;
}
