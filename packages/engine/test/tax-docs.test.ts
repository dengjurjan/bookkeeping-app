// The form readers, on layouts built here with made-up names and amounts (never a real document: personal files stay out of the repository).
// The geometry copies what the readers rely on: PDF points, origin bottom-left, a value printed just above (boxes 1 to 6) or just below (state
// rows) its label.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PdfItem } from '../src/pdf-text.ts';
import { readW2 } from '../src/tax-docs/w2.ts';
import { read1098 } from '../src/tax-docs/f1098.ts';
import { factProblem, toEngineFacts } from '../src/tax-calc/facts.ts';
import { classify } from '../src/tax-docs/index.ts';
import { moneyOf, textOf, wordsOf } from '../src/tax-docs/words.ts';

import { it, w2Page } from './tax-docs-fixtures.ts';
const got = (r: { facts: { key: string; value: string }[] }) => Object.fromEntries(r.facts.map((f) => [f.key, f.value]));

test('W-2: boxes 1 to 6, the box 12 codes and the state and local rows', () => {
  for (const fused of [false, true]) {
    const r = readW2('made-up W-2.pdf', [w2Page({ fused })], 3);
    assert.deepEqual(got(r), {
      'w2.3.box1': '52000.00', 'w2.3.box2': '6100.50', 'w2.3.box3': '52000.00', 'w2.3.box4': '3224.00', 'w2.3.box5': '52000.00', 'w2.3.box6': '754.00',
      'w2.3.box12.d': '2400.00', 'w2.3.box12.w': '1100.00', 'w2.3.box16': '52000.00', 'w2.3.box17': '2100.25', 'w2.3.box18': '52000.00', 'w2.3.box19': '520.00',
    });
    assert.deepEqual(r.warnings, []);
    assert.ok(r.facts.every((f) => /^made-up W-2\.pdf p1 box /.test(f.source)));
  }
});

test('W-2: a figure that disagrees with the printed summary is flagged; a page that is not a W-2 reads nothing', () => {
  const bad = readW2('x.pdf', [w2Page({ summary: ['Total Reported Wages $51,000.00 $52,000.00 $52,000.00', 'Tax Withheld $6,100.50 $3,224.00 $754.00'] })]);
  assert.match(bad.warnings.join(' '), /CHECK FAILED w2\.0\.box1: boxes say 52000\.00, summary says 51000\.00/);
  assert.match(readW2('x.pdf', [w2Page({ summary: [] })]).warnings.join(' '), /not cross-checked/);
  assert.deepEqual(readW2('x.pdf', [[it('Some other page', 10, 10)]]), { facts: [], warnings: [] });
  assert.match(readW2('x.pdf', [[it('Wage and Tax Statement', 10, 10)]]).warnings.join(' '), /layout not recognised/);
});

const page1098 = (acct: string, interest = '4,567.89'): PdfItem[] => [
  it('Form 1098 Mortgage Interest Statement', 20, 760),
  it('1 Mortgage interest received from payer(s)/borrower(s)', 20, 720), it('$', 20, 710), it(interest, 30, 710),
  it('2 Outstanding mortgage principal 3 Mortgage origination date Borrower', 20, 690), it('province, country, and ZIP or foreign postal code', 20, 684),
  it('$', 20, 670), it('123,456.78', 30, 670), it('01/02/20', 90, 670),
  it('Account number (see instructions)', 20, 640), it(acct, 20, 632),
  it('RemainingBalance 120,000.00', 20, 600), it('PropertyTaxes 3,210.00', 20, 590), it('Totalinterestappliedin2025 4,567.89', 20, 580),
];

test('1098: interest, principal, origination date, balance and escrow taxes; a second copy of the same account is skipped', () => {
  const seen = new Map<string, string>();
  const a = read1098('a.pdf', [page1098('ACCT-12345')], 0, seen);
  assert.deepEqual(got(a), { '1098.0.box1': '4567.89', '1098.0.box2': '123456.78', 'mortgage.0.origination_date': '01/02/20', 'mortgage.0.end_balance': '120000.00', 'salt.real_estate': '3210.00' });
  assert.equal(a.used, 1);
  const b = read1098('b.pdf', [page1098('ACCT-12345')], 1, seen);
  assert.deepEqual(b.facts, []); assert.match(b.warnings.join(' '), /already read from a\.pdf.*SKIPPED/);
  const c = read1098('c.pdf', [page1098('ACCT-99999', '1,000.00')], 1, seen);
  assert.equal(got(c)['1098.1.box1'], '1000.00');
  assert.match(read1098('d.pdf', [page1098('ACCT-77777', '999.00')], 0).warnings.join(' '), /CHECK FAILED 1098 box 1 999\.00 vs statement 4,567\.89/);
});

test('words and money', () => {
  assert.deepEqual(wordsOf([it('Wages, tips', 10, 10, 22)]).map((w) => w.text), ['Wages,', 'tips']);
  assert.equal(textOf(wordsOf([it('b', 50, 10), it('a', 10, 10), it('lower', 10, 2)])), 'a b\nlower');
  assert.deepEqual(['$1,023.25', '(5,431.52)', '-7.00', '0,00', '12.00'].map(moneyOf), ['1023.25', '-5431.52', '-7.00', '0.00', '12.00']);
});

test('box 12 codes are stored in lower case (the file only keeps lower case keys) and reach the calculation as the form prints them', () => {
  assert.equal(factProblem('w2.0.box12.w', '1100.00'), null);
  assert.equal(factProblem('w2.0.box12.dd', 'abc'), 'Give an amount in digits, for example 1234.56 (no commas or currency signs).');
  const f = toEngineFacts([{ key: 'w2.0.box12.w', value: '1100.00' }, { key: 'w2.0.box1', value: '5.00' }], 'single');
  assert.deepEqual(Object.keys(f).sort(), ['taxpayer.filing_status', 'w2.0.box1', 'w2.0.box12.W']);
});

test('classify: a W-2 and a 1098 are told apart by their own words, even when the 1098 title is not on one line; anything else is unknown', () => {
  assert.equal(classify([w2Page()]), 'w2');
  const untitled = page1098('ACCT-1').map((i) => (/Mortgage Interest Statement/.test(i.s) ? { ...i, s: 'Form 1098' } : i));
  assert.equal(classify([untitled]), '1098');
  assert.equal(classify([[it('Form 1099-XYZ Something Else', 10, 700)]]), null);
  assert.equal(classify([[it('Form 1099-INT Interest Income', 10, 700)]]), '1099-int', 'a 1099-INT has its own reader now');
});

import { stepStatus } from '../src/tax-calc/steps.ts';
test('steps: a step is done only when its values are confirmed; unconfirmed document values hold the review step open', () => {
  const base = { filingStatus: 'mfj', married: true, hasSpouse: true, documents: 0, facts: [] as { key: string; confirmed: boolean }[] };
  const of = (i: typeof base) => Object.fromEntries(stepStatus(i).map((s) => [s.id, s.state]));
  assert.deepEqual(of({ ...base, filingStatus: null as any, married: false, hasSpouse: false }), { basics: 'todo', documents: 'todo', review: 'todo', business: 'done', payments: 'todo', deductions: 'todo', dependents: 'todo', retirement: 'done', investments: 'todo', state: 'todo', results: 'opt' });
  assert.equal(stepStatus({ ...base, hasSpouse: false })[0].state, 'todo', 'a married return needs the spouse');
  const facts = [{ key: 'w2.0.box1', confirmed: false }, { key: 'w2.0.box12.w', confirmed: true }, { key: '1098.0.box1', confirmed: true }, { key: 'payments.estimated', confirmed: false }, { key: 'salt.state_estimated', confirmed: true }];
  const s = of({ ...base, documents: 2, facts });
  assert.deepEqual([s.documents, s.review, s.payments, s.deductions, s.retirement], ['done', 'warn', 'todo', 'todo', 'todo']);
  const done = of({ ...base, documents: 2, facts: facts.map((f) => ({ ...f, confirmed: true })).concat([{ key: 'w2.0.owner', confirmed: true }, { key: 'mortgage.0.avg_balance', confirmed: true }, { key: 'hsa.coverage', confirmed: true }, { key: 'dependents.children_under_17', confirmed: true }]) });
  assert.deepEqual(Object.values(done), ['done', 'done', 'done', 'done', 'done', 'done', 'done', 'done', 'todo', 'todo', 'opt']);
});

test('steps: on a married return a W-2 with no owner holds the review step open; once its owner is confirmed it closes', () => {
  const base = { filingStatus: 'mfj', married: true, hasSpouse: true, documents: 1 };
  const w2 = [{ key: 'w2.0.box1', confirmed: true }, { key: 'w2.1.box1', confirmed: true }, { key: 'w2.0.owner', confirmed: true }];
  const r = stepStatus({ ...base, facts: w2 }).find((x) => x.id === 'review')!;
  assert.deepEqual([r.state, r.note], ['warn', 'Say whose W-2 it is']);
  assert.equal(stepStatus({ ...base, facts: [...w2, { key: 'w2.1.owner', confirmed: true }] }).find((x) => x.id === 'review')!.state, 'done');
  assert.equal(stepStatus({ ...base, married: false, filingStatus: 'single', facts: w2 }).find((x) => x.id === 'review')!.state, 'done');
});

test('steps: business income needs its expenses said unless the books supply them, and an unread linked company holds the step open (taxapp parity)', () => {
  const base = { filingStatus: 'mfj', married: true, hasSpouse: true, documents: 0 };
  const biz = (facts: { key: string; confirmed: boolean; value?: string }[], books?: { owners: ('taxpayer' | 'spouse')[]; unread: number }) => {
    const b = stepStatus({ ...base, facts, books }).find((x) => x.id === 'business')!; return [b.state, b.note];
  };
  assert.deepEqual(biz([]), ['done', 'No business income found']);
  // receipts without a statement of expenses: the person must answer (even 0)
  assert.deepEqual(biz([{ key: 'nec.0.box1', confirmed: true, value: '5000' }]), ['todo', 'Business expenses']);
  assert.deepEqual(biz([{ key: 'bus.receipts.taxpayer', confirmed: true, value: '100' }]), ['todo', 'Business expenses']);
  assert.deepEqual(biz([{ key: 'bus.receipts.taxpayer', confirmed: true, value: '100' }, { key: 'bus.expenses.taxpayer', confirmed: true, value: '0' }]), ['done', 'Business expenses']);
  // an unconfirmed value does not count
  assert.deepEqual(biz([{ key: 'nec.0.box1', confirmed: false, value: '5000' }]), ['done', 'No business income found']);
  // the spouse's 1099-NEC needs the spouse's expenses, not the taxpayer's
  const spouseNec = [{ key: 'nec.0.box1', confirmed: true, value: '900' }, { key: 'nec.0.owner', confirmed: true, value: 'spouse' }];
  assert.deepEqual(biz([...spouseNec, { key: 'bus.expenses.taxpayer', confirmed: true, value: '0' }]), ['todo', 'Business expenses']);
  assert.deepEqual(biz([...spouseNec, { key: 'bus.expenses.spouse', confirmed: true, value: '50' }]), ['done', 'Business expenses']);
  // books supply the expenses of their owner only
  assert.deepEqual(biz([{ key: 'bus.receipts.taxpayer', confirmed: true, value: '100' }], { owners: ['taxpayer'], unread: 0 }), ['done', 'Business expenses']);
  assert.deepEqual(biz([{ key: 'bus.receipts.spouse', confirmed: true, value: '100' }], { owners: ['taxpayer'], unread: 0 }), ['todo', 'Business expenses']);
  assert.deepEqual(biz([], { owners: ['taxpayer'], unread: 0 }), ['done', 'Business expenses']);
  // a linked company that cannot be read leaves its income out: not done
  assert.deepEqual(biz([], { owners: [], unread: 1 }), ['warn', '1 linked company is not read, so its income is not in the figures']);
  assert.deepEqual(biz([], { owners: [], unread: 2 }), ['warn', '2 linked companies are not read, so their income is not in the figures']);
});

test('steps: investments need the sales and carryover answered (0 counts) and a stock gift needs its fair market value', () => {
  const base = { filingStatus: 'single', married: false, hasSpouse: false, documents: 0 };
  const inv = (facts: { key: string; confirmed: boolean; value?: string }[]) => { const s = stepStatus({ ...base, facts }).find((x) => x.id === 'investments')!; return [s.state, s.note]; };
  const c = (key: string, value = '0', confirmed = true) => ({ key, value, confirmed });
  const all = [c('capgain.short'), c('capgain.long'), c('carryover.capital_loss_short'), c('carryover.capital_loss_long')];
  assert.deepEqual(inv([]), ['todo', 'Sales of investments']);
  assert.deepEqual(inv([c('capgain.short'), c('capgain.long')]), ['todo', 'Capital loss carryover']);
  assert.deepEqual(inv([c('capgain.short', '5', false), ...all.slice(1)]), ['todo', 'Sales of investments'], 'unconfirmed does not count');
  assert.deepEqual(inv(all), ['done', 'Complete']);
  const gift = [c('donation.0.type', 'stock')];
  assert.deepEqual(inv([...all, ...gift]), ['warn', 'Fair market value of the gifted stock']);
  assert.deepEqual(inv([...all, ...gift, c('charity.stock_ltcg_fmv', '900')]), ['done', 'Complete']);
  assert.deepEqual(inv([...all, c('donation.0.type', 'stock', false)]), ['done', 'Complete']);
});
