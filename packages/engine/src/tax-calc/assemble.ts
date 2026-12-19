// A return's calculation, put together from what the return file holds and what the linked companies' books say. Pure.
//
// The result always carries its own caveats, because a figure is only as sound as its inputs:
//   - `params`: whether the tax parameters for the year have been checked against the primary sources (they have not, yet);
//   - `notModeled`: rules of the tax law this calculation does not apply, so a person is never told the return is complete when it is not;
//   - `incomplete`: linked companies that could not be read, whose income and expenses are therefore NOT in the figures.
import { calc, type Business } from './calc.ts';
import { D } from './decimal.ts';
import { toEngineFacts } from './facts.ts';
import * as params from './params.ts';
import { rows as form1040Rows, layoutNote, type Layout, type Row } from './form1040.ts';

export type LinkInput = {
  file: string; name: string | null; filerRole: 'taxpayer' | 'spouse'; filerName: string;
  status: 'ok' | 'sign_in_needed' | 'not_allowed' | 'not_open';
  report?: { company: { currency: string }; totals: { businessIncome: string; cogs: string; businessExpenses: string; personalIncome: string; personalDeductions: string } };
};

/** Rules of the tax law that this calculation does not apply (from taxapp's own list of what it leaves out). */
export const NOT_MODELED: string[] = [
  'Alternative minimum tax (Form 6251)',
  'Refundable credits: earned income, additional child tax credit, education credits (Form 1040 lines 27 to 32)',
  'Nonrefundable credits other than the child tax credit and credit for other dependents (Schedule 3): child and dependent care, education, saver\'s, energy',
  'Taxable Social Security benefits and tax-exempt interest',
  'Estimated tax penalty (Form 2210) and excess Social Security tax withheld by several employers',
  'Depreciation, home office and vehicle detail for Schedule C (Form 4562): enter their total as business expenses',
  'Business losses are taken in full (no at-risk, passive activity or hobby-loss limits); rental and partnership (K-1) income',
  'HSA distributions (Form 1099-SA) and qualified-expense use',
  'Mortgage debt from before 12/16/2017 and home-equity use of proceeds; the Schedule A phase-out for high incomes beyond the SALT cap',
  'State and local income tax returns (the state is a blocker until a person sets it aside)',
  'Lot-by-lot sales (Form 8949 and Schedule D detail): only each account\'s net short-term and long-term gain or loss is taken, as the broker prints it; wash sales, adjustments and basis the broker did not report are the person\'s to check',
  'Foreign tax credit, the 28% rate on collectibles gains, the 25% rate on unrecaptured section 1250 gain, qualified business income from section 199A dividends, tax-exempt interest, nondividend distributions and every other amount in a 1099 box that is not applied: each is a blocker when a document shows it',
  'The standard deduction of a dependent counts only wages and business profit as earned income (scholarships, other Schedule 1 income and adjustments are not read); a person whose spouse itemizes on a separate return is told through a yes/no fact, not found out from the other return',
  'Schedule 1-A (tips, overtime, vehicle loan interest, seniors) takes the qualified amounts as entered: it does not check that the work is on the tipped-occupation list, that overtime is the FLSA premium, or that the vehicle qualifies; it does not take tips of a self-employed person or contractor overtime, and adds no excluded foreign or Puerto Rico income to the income used for the limits',
  'Whether each dependent qualifies for the child tax credit (age, relationship, residency, valid Social Security number); the number of children and other dependents is taken as entered',
  'Qualified business income from REIT dividends and publicly traded partnerships; a Schedule C business with separate wage limits',
  'Spouses who each have their own self-only HSA coverage (each has a separate limit), and Social Security tips (W-2 box 7) counted against the self-employment tax base',
  'Whether a person really qualifies as a surviving spouse (spouse died in one of the two previous years, no remarriage, a dependent child); the filing status is taken as chosen',
];

export type BlockerInfo = { id: string; kind: 'form' | 'amount' | 'state'; form: string; detail: string; source: string; open: boolean; closedHow: 'set_aside' | 'withdrawn' | null; closedReason: string | null; closedBy: string | null; closedAt: string | null };

export type Calculation = {
  /** False while anything blocks the return: an open blocker, a linked company not read, an error. A return is never called complete by this program; this says only whether nothing known stops it. */
  nothingBlocks: boolean;
  blockers: BlockerInfo[];
  taxYear: number;
  params: params.ParamStatus;
  notModeled: string[];
  layoutNote: string;
  /** Linked companies whose figures are NOT in this calculation, and why. */
  incomplete: string[];
  /** Amounts in the linked companies that are shown elsewhere but do not feed this calculation yet. */
  notUsed: string[];
  error: string | null;
  lines: { key: string; value: string; how: string }[];
  rows: { section: string; line: string; label: string; value: string | null; how: string; status: string }[];
  warnings: string[];
};

const WHY: Record<string, string> = { sign_in_needed: 'you are not signed in to it here', not_allowed: 'you are not allowed to read its reports', not_open: 'it is not open' };

export function calculateReturn(input: { taxYear: number; filingStatus: string | null; facts: { key: string; value: string }[]; links: LinkInput[]; blockers?: BlockerInfo[] }): Calculation {
  const out: Calculation = { nothingBlocks: false, blockers: input.blockers ?? [], taxYear: input.taxYear, params: params.status(input.taxYear), layoutNote: '', notModeled: [...NOT_MODELED, ...(Array.isArray((params.load(input.taxYear) as any).not_modeled) ? (params.load(input.taxYear) as any).not_modeled : [])], incomplete: [], notUsed: [], error: null, lines: [], rows: [], warnings: [] };
  const biz: Business = { owners: {}, notes: [] };
  const personal = { income: D(0), deductions: D(0) };
  for (const l of input.links) {
    const label = l.name ?? l.file;
    if (l.status !== 'ok' || !l.report) { out.incomplete.push(`${label} (${l.filerName}): ${WHY[l.status] ?? l.status}, so its income and expenses are not in these figures.`); continue; }
    if (l.report.company.currency !== 'USD') { out.incomplete.push(`${label} (${l.filerName}): kept in ${l.report.company.currency}, and a return is in US dollars, so it is not in these figures.`); continue; }
    const t = l.report.totals;
    const cur = biz.owners[l.filerRole] ?? { income: D(0), cogs: D(0), deductible: D(0) };
    biz.owners[l.filerRole] = { income: cur.income.add(D(t.businessIncome)), cogs: cur.cogs.add(D(t.cogs)), deductible: cur.deductible.add(D(t.businessExpenses)) };
    personal.income = personal.income.add(D(t.personalIncome)); personal.deductions = personal.deductions.add(D(t.personalDeductions));
  }
  if (!input.filingStatus) { out.error = 'Choose the filing status first: the brackets, standard deduction and limits all depend on it.'; return out; }
  if (!personal.income.isZero()) out.notUsed.push(`Interest, dividends and other personal income in the linked companies (${personal.income.toFixed(2)}) are not used yet: enter them as facts from the tax forms (1099-INT, 1099-DIV).`);
  if (!personal.deductions.isZero()) out.notUsed.push(`Itemized-deduction amounts in the linked companies (${personal.deductions.toFixed(2)}) are not used yet: enter them as facts (mortgage interest from Form 1098, charity, medical, state and local taxes).`);
  try {
    const { lines, warnings } = calc(toEngineFacts(input.facts, input.filingStatus), input.taxYear, Object.keys(biz.owners).length ? biz : undefined);
    out.lines = [...lines].map(([key, l]) => ({ key, value: l.value.toString(), how: l.how }));
    const layout: Layout = input.taxYear === 2025 || input.taxYear === 2026 ? input.taxYear : 'taxapp';
    out.layoutNote = layoutNote(layout);
    out.rows = form1040Rows(lines, toEngineFacts(input.facts, input.filingStatus), layout).map((r: Row) => ({ section: r.section, line: r.line, label: r.label, value: r.value === null ? null : r.value.toString(), how: r.how, status: r.status }));
    out.warnings = warnings;
  } catch (e) {
    if (e instanceof RangeError) out.error = e.message; else throw e;
  }
  out.nothingBlocks = out.error === null && out.incomplete.length === 0 && !out.blockers.some((b) => b.open);
  return out;
}
