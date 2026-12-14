// Form 1040 laid out line by line, filled from the calculation's traced lines (ported from taxapp's form1040.py). Pure functions.
// This is a WORKING VIEW in the form's order and numbering, not a filing-ready form: line numbers follow the 2024 layout and must be
// checked against the form for the year being prepared. A line the calculation does not compute is shown as such, never as zero.
import { D, Dec } from './decimal.ts';
import type { Facts, Lines } from './calc.ts';

export const LAYOUT_NOTE = "Line numbers follow the 2024 Form 1040 layout; check them against the current year's form before using any number on a filed return. Lines marked 'not computed' are outside what this app supports and are NOT zero.";

// [section, form line, description, calculation line key | null, how it relates]
const ROWS: [string, string, string, string | null, string][] = [
  ['Income', '1a', 'Wages, salaries, tips (W-2 box 1)', '1a', ''],
  ['Income', '1z', 'Total of lines 1a–1h', '1a', 'only line 1a is computed'],
  ['Income', '2a', 'Tax-exempt interest', null, ''],
  ['Income', '2b', 'Taxable interest', '2b', ''],
  ['Income', '3a', 'Qualified dividends', '3a', ''],
  ['Income', '3b', 'Ordinary dividends', '3b', ''],
  ['Income', '4a/5a', 'IRA and pension distributions (gross)', null, ''],
  ['Income', '4b/5b', 'IRA and pension distributions (taxable)', '4b/5b', 'IRA (4b) and pension (5b) are not split'],
  ['Income', '6b', 'Social security benefits (taxable)', null, ''],
  ['Income', '7', 'Capital gain or (loss)', '7', 'Schedule D'],
  ['Income', '8', 'Additional income from Schedule 1', '8', 'Schedule C profit, HSA excess'],
  ['Income', '9', 'Total income', '9', ''],
  ['Adjusted gross income', '10', 'Adjustments to income (Schedule 1)', '10', 'deductible half of self-employment tax'],
  ['Adjusted gross income', '11', 'Adjusted gross income', '11', ''],
  ['Deductions', '12', 'Standard or itemized deduction', '12', 'Schedule A if itemized'],
  ['Deductions', '13', 'Qualified business income deduction', '13', 'Form 8995 / 8995-A'],
  ['Deductions', '15', 'Taxable income', '15', ''],
  ['Tax and credits', '16', 'Tax', '16', 'Tax Table / rate schedules / qualified dividends and capital gain worksheet'],
  ['Tax and credits', '17', 'Amount from Schedule 2, line 3 (AMT, etc.)', null, ''],
  ['Tax and credits', '19', 'Child tax credit and credit for other dependents', '19', 'nonrefundable part only'],
  ['Tax and credits', '20', 'Amount from Schedule 3, line 8', null, ''],
  ['Tax and credits', '23', 'Other taxes (Schedule 2, line 21)', '@other_taxes', 'self-employment tax, NIIT, additional Medicare tax, early-distribution and HSA taxes'],
  ['Tax and credits', '24', 'Total tax', '24', ''],
  ['Payments', '25', 'Federal income tax withheld', '25', 'W-2, 1099 and 1099-R withholding'],
  ['Payments', '26', 'Estimated tax payments', '@estimated', 'user-provided'],
  ['Payments', '27-32', 'Refundable credits (EIC, ACTC, education, etc.)', null, ''],
  ['Payments', '33', 'Total payments', '33', ''],
  ['Refund or amount you owe', '34', 'Overpayment', '34', ''],
  ['Refund or amount you owe', '37', 'Amount you owe', '37', ''],
];

export type Layout = 'taxapp' | 2025 | 2026;

/** Which form the line numbers follow: taxapp's (2024) layout for the parity proof, or the real form for a year this app prepares. */
export function layoutNote(layout: Layout): string {
  if (layout === 'taxapp') return LAYOUT_NOTE;
  return layout === 2025
    ? 'Line numbers follow the 2025 Form 1040 (Created 9/5/25): adjusted gross income on 11b, deductions on 12e, 13a (qualified business income) and 13b (Schedule 1-A), added on line 14. Lines marked not computed are outside what this app supports.'
    : 'Line numbers follow the 2026 Form 1040 as the IRS posted it on 12/1/2026 (Created 11/17/26): 12e, 12f (charity for people who do not itemize), 13a (Schedule 1-A), 13b (qualified business income), added on line 14. The IRS may still change it. Lines marked not computed are outside what this app supports.';
}

/** The rows for a layout: the 2024 rows renumbered and extended to the form of the year, with the Schedule 1-A and non-itemizer lines. */
function layoutRows(layout: Layout): typeof ROWS {
  if (layout === 'taxapp') return ROWS;
  const y26 = layout === 2026;
  const out: typeof ROWS = [];
  for (const r of ROWS) {
    const row = [...r] as typeof r;
    if (r[1] === '11') row[1] = '11b';
    if (r[1] === '24') row[1] = y26 ? '24a' : '24';
    if (r[1] === '25') row[1] = '25d';
    if (r[1] === '27-32') row[1] = y26 ? '27a–32c' : '27a–32';
    if (r[1] === '12') {
      row[1] = '12e'; out.push(row);
      if (y26) out.push(['Deductions', '12f', 'Charitable contribution deduction for non-itemizers', '12f', 'cash gifts to public charities, at most 1,000 (2,000 joint)']);
      continue;
    }
    if (r[1] === '13') {
      const qbi: typeof r = ['Deductions', y26 ? '13b' : '13a', 'Qualified business income deduction', '13', 'Form 8995 / 8995-A'];
      const s1a: typeof r = ['Deductions', y26 ? '13a' : '13b', 'Additional deductions (Schedule 1-A, line ' + (y26 ? '44' : '38') + ')', '13b', 'qualified tips, qualified overtime, vehicle loan interest, deduction for seniors'];
      out.push(...(y26 ? [s1a, qbi] : [qbi, s1a]));
      out.push(['Deductions', '14', 'Add lines 12e' + (y26 ? ', 12f' : '') + ', 13a and 13b', '@14', 'derived']);
      continue;
    }
    out.push(row);
  }
  return out;
}

export type Row = { section: string; line: string; label: string; value: Dec | null; how: string; status: 'computed' | 'not computed' };

export function rows(lines: Lines, facts: Facts = {}, layout: Layout = 'taxapp'): Row[] {
  const out: Row[] = [];
  for (const [sec, ln, label, key, rel] of layoutRows(layout)) {
    let v: Dec | null = null, how = '';
    if (key === '@14') {
      if (lines.has('12')) { v = ['12', '12f', '13', '13b'].reduce((t, k) => (lines.has(k) ? t.add(lines.get(k)!.value) : t), D(0)); how = 'derived: 12e + 12f + 13a + 13b'; }
    } else if (key === '@other_taxes' && lines.has('24') && lines.has('16')) {
      v = lines.get('24')!.value.sub(lines.get('16')!.value.sub(lines.has('19') ? lines.get('19')!.value : D(0)));
      how = 'derived: line 24 − (line 16 − line 19)';
    } else if (key === '@estimated' && 'payments.estimated' in facts) {
      v = D(String(facts['payments.estimated'])); how = 'payments.estimated';
    } else if (key && lines.has(key)) {
      v = lines.get(key)!.value; how = lines.get(key)!.how;
    }
    if (v !== null && ln === '1z') how = 'line 1a only';
    out.push({ section: sec, line: ln, label, value: v, how: how || rel, status: v !== null ? 'computed' : 'not computed' });
  }
  return out;
}

const csvCell = (s: string) => (/[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
export function toCsv(rs: Row[]): string {
  const lines = [['line', 'description', 'amount', 'status', 'derivation'].join(',')];
  for (const r of rs) lines.push([r.line, r.label, r.value === null ? '' : r.value.toPlain(), r.status, r.how].map(csvCell).join(','));
  return lines.join('\n') + '\n';
}
