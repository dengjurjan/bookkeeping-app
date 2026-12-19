// MI-110: the readers of Forms 1099-INT, 1099-DIV, 1099-R, a broker's composite statement, a gift letter, and the recogniser of forms this program cannot compute.
// All layouts are made up here (names, amounts and positions): no real document is in the repository.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { PdfItem } from '../src/pdf-text.ts';
import { read1099 } from '../src/tax-docs/f1099.ts';
import { read1099R } from '../src/tax-docs/f1099r.ts';
import { readSchwab, readUbs } from '../src/tax-docs/composite.ts';
import { isGiftLetter, readGiftLetter } from '../src/tax-docs/gift.ts';
import { unsupportedForms } from '../src/tax-docs/unsupported.ts';
import { classify } from '../src/tax-docs/index.ts';
import { moneyWord } from '../src/tax-docs/boxes.ts';
import { it } from './tax-docs-fixtures.ts';

const got = (r: { facts: { key: string; value: string }[] }) => Object.fromEntries(r.facts.map((f) => [f.key, f.value]));
/** Text lines as one page: one piece of text per line, a line below the last. */
const lines = (ls: string[]): PdfItem[] => ls.map((s, i) => it(s, 20, 760 - 12 * i));
const box = (label: string, x: number, y: number, value: string | null): PdfItem[] => [it(label, x, y), ...(value === null ? [] : [it('$', x, y - 10), it(value, x + 40, y - 10)])];

function intPage(v: Record<string, string | null> = {}, o: { numberless?: boolean; junk?: boolean; extra?: PdfItem[] } = {}): PdfItem[] {
  const n = (b: string, t: string) => (o.numberless && b === '1' ? t : `${b} ${t}`);
  const val = (b: string, d: string) => (v[b] === undefined ? d : v[b]);
  return [it('Form 1099-INT', 300, 760), ...box(n('1', 'Interest income'), 290, 700, val('1', '1,023.25')), ...box('2 Early withdrawal penalty', 290, 670, val('2', '0.00')),
    ...box('3 Interest on U.S. Savings Bonds', 290, 640, val('3', '0.00')), ...box('4 Federal income tax withheld', 290, 610, o.junk ? '12.00S' : val('4', '12.00')),
    ...box('5 Investment expenses', 400, 610, val('5', '0.00')), ...box('6 Foreign tax paid', 290, 580, val('6', '0.00')), ...box('8 Tax-exempt interest', 290, 550, val('8', '0.00')),
    ...(o.extra ?? [])];
}
function divPage(v: Record<string, string | null> = {}): PdfItem[] {
  const val = (b: string, d: string | null) => (v[b] === undefined ? d : v[b]);
  return [it('Form 1099-DIV', 300, 760), ...box('1a Total ordinary dividends', 290, 700, val('1a', '1,005.00')), ...box('1b Qualified dividends', 290, 670, val('1b', '900.00')),
    ...box('2a Total capital gain distr.', 290, 640, val('2a', null)), ...box('2b Unrecap. Sec. 1250 gain', 400, 640, val('2b', null)),
    ...box('2d Collectibles (28%) gain', 400, 610, val('2d', null)), ...box('3 Nondividend distributions', 290, 580, val('3', null)),
    ...box('4 Federal income tax withheld', 400, 580, val('4', '5.50')), ...box('7 Foreign tax paid', 290, 550, val('7', null))];
}

test('1099-INT: boxes 1 and 4 are proposed, the rest are zero and say nothing; the source names the page and the box', () => {
  const r = read1099('INT', 'made-up int.pdf', [intPage()], 0);
  assert.deepEqual(got(r), { 'int.0.box1': '1023.25', 'int.0.box4': '12.00' });
  assert.deepEqual([r.warnings, r.blockers], [[], []]);
  assert.ok(r.facts.every((f) => /^made-up int\.pdf p1 Form 1099-INT box (1|4)$/.test(f.source)));
});

test('1099-INT: an amount in a box the calculation does not apply is a blocker that names the box and the amount, never dropped', () => {
  const r = read1099('INT', 'x.pdf', [intPage({ '2': '40.00', '3': '75.25', '6': '3.10', '8': '9.00' })], 0);
  assert.deepEqual(got(r), { 'int.0.box1': '1023.25', 'int.0.box4': '12.00' });
  const text = r.blockers.map((b) => `${b.form}: ${b.detail}`).join('\n');
  for (const [box, amount, what] of [['2', '40.00', 'early withdrawal penalty'], ['3', '75.25', 'savings bonds'], ['6', '3.10', 'foreign tax paid'], ['8', '9.00', 'tax-exempt interest']])
    assert.match(text, new RegExp(`box ${box}: Box ${box} \\([^)]*${what}[^)]*\\) shows ${amount.replace('.', '\\.')}`), `box ${box}`);
  assert.equal(r.blockers.length, 4);
  assert.ok(r.blockers.every((b) => b.kind === 'amount' && /cannot be called complete/.test(b.detail)));
});

test('1099-INT from a scan: a lost box number, a dollar sign read as a letter, and an amount that sits under no box', () => {
  const r = read1099('INT', 'scan.pdf', [intPage({}, { numberless: true, junk: true })], 0, 'scan');
  assert.deepEqual(got(r), { 'int.0.box1': '1023.25', 'int.0.box4': '12.00' });
  assert.ok(r.facts.every((f) => /read from a scan: check every digit/.test(f.source)));
  // an amount nobody can place (a box this reader does not know) is not lost: it blocks
  const stray = read1099('INT', 'scan.pdf', [intPage({}, { extra: [it('617.40', 100, 300)] })], 0, 'scan');
  assert.equal(stray.blockers.length, 1);
  assert.match(stray.blockers[0].detail, /amount of 617\.40 was found on the page that could not be matched to a box/);
  // the same amount printed again (a bank's own statement repeats the interest) is not a stray
  assert.deepEqual(read1099('INT', 's.pdf', [intPage({}, { extra: [it('1,023.25', 100, 300)] })], 0).blockers, []);
  // box 1 not found at all: nothing is read from the page and it is said
  const none = read1099('INT', 'n.pdf', [[it('Form 1099-INT', 300, 760)]], 0);
  assert.deepEqual([none.facts, none.warnings.length], [[], 1]);
});

test('1099-INT: a bank statement printed on the page must agree with box 1; a second copy of the same form is skipped; a second form is numbered on', () => {
  const stmt = (v: string): PdfItem[] => [it('INTEREST EARNED', 40, 200), it(`Savings 7954433 ${v}`, 40, 188)];
  assert.match(read1099('INT', 'x.pdf', [[...intPage(), ...stmt('1,000.00')]], 0).warnings.join(' '), /CHECK FAILED box 1 1023\.25 vs the interest statement on the page 1,000\.00/);
  assert.deepEqual(read1099('INT', 'x.pdf', [[...intPage(), ...stmt('1,023.25')]], 0).warnings, []);
  const two = read1099('INT', 'x.pdf', [intPage(), intPage(), intPage({ '1': '5.00', '4': '0.00' })], 3);
  assert.deepEqual(Object.keys(got(two)), ['int.3.box1', 'int.3.box4', 'int.4.box1', 'int.4.box4']);
  assert.match(two.warnings.join(' '), /p2: this page shows the same amounts as page 1 and was SKIPPED/);
});

test('1099-DIV: boxes 1a, 1b, 2a, 4; a value in the right-hand column is not taken by the box beside it; every other nonzero box blocks', () => {
  const r = read1099('DIV', 'd.pdf', [divPage({ '2a': null, '2b': '8.00', '2d': '12.19', '3': '12.20', '7': '456.62' })], 0);
  assert.deepEqual(got(r), { 'div.0.box1a': '1005.00', 'div.0.box1b': '900.00', 'div.0.box4': '5.50' }, 'an empty 2a stays empty; the 8.00 under 2b is not 2a');
  const text = r.blockers.map((b) => b.form).sort();
  assert.deepEqual(text, ['Form 1099-DIV box 2b', 'Form 1099-DIV box 2d', 'Form 1099-DIV box 3', 'Form 1099-DIV box 7']);
  assert.match(r.blockers.find((b) => b.form.endsWith('2d'))!.detail, /collectibles \(28%\) gain\) shows 12\.19/);
  const withGain = read1099('DIV', 'd.pdf', [divPage({ '2a': '77.00' })], 0);
  assert.equal(got(withGain)['div.0.box2a'], '77.00');
  assert.match(read1099('DIV', 'd.pdf', [divPage({ '1b': '2,000.00' })], 0).warnings.join(' '), /CHECK FAILED box 1b \(qualified dividends 2000\.00\) is more than box 1a \(1005\.00\)/);
});

test('moneyWord drops only a symbol stuck to an amount, never a digit', () => {
  const w = (text: string) => ({ text, x0: 0, x1: 1, top: 0, bottom: 1 });
  assert.deepEqual(['$1,005.00', '0.00S', '12.00$', '1005.00', '(12.20)', 'S5.00x', 'abc', '12'].map((t) => moneyWord(w(t))), ['1005.00', '0.00', '12.00', '1005.00', '-12.20', null, null, null]);
});

// ------------------------------------------------------------------------------------------------ 1099-R
function rPage(o: { gross?: string; taxable?: string | null; wh?: string | null; code?: string | null; docId?: string; copies?: number; five?: string } = {}): PdfItem[] {
  const one = (dy: number): PdfItem[] => [
    it('2025 Form 1099-R Distributions From Pensions, Annuities, Retirement or Profit-Sharing Plans, IRAs, Insurance Contracts, etc.', 20, 760 - dy),
    it(`Copy B Document ID: ${o.docId ?? 'AB12 CD3 EF45'}`, 20, 748 - dy),
    it('1 Gross distribution', 20, 700 - dy), it(`$${o.gross ?? '7,000.00'}`, 160, 700 - dy),
    it('2a Taxable amount', 20, 688 - dy), ...(o.taxable === null ? [] : [it(`$${o.taxable ?? '7,000.00'}`, 160, 688 - dy)]),
    it('4 Federal income tax withheld', 20, 640 - dy), ...(o.wh === null ? [] : [it(`$${o.wh ?? '350.00'}`, 160, 640 - dy)]),
    it('5 Employee contributions/ Designated Roth', 20, 628 - dy), ...(o.five ? [it(`$${o.five}`, 160, 628 - dy)] : []),
    ...(o.code === null ? [] : [it(`7 Distribution code(s) ${o.code ?? '7'}`, 20, 600 - dy)]),
  ];
  return Array.from({ length: o.copies ?? 1 }, (_, i) => one(i * 300)).flat();
}

test('1099-R: gross, taxable, withheld and the code; the check boxes are not read; a copy of the same form is taken once', () => {
  const r = read1099R('r.pdf', [rPage({ copies: 2 })], 0);
  assert.deepEqual(got(r), { 'r.0.box1': '7000.00', 'r.0.box2a': '7000.00', 'r.0.box4': '350.00', 'r.0.code': '7' });
  assert.deepEqual(r.blockers, []);
  assert.match(r.warnings.join('\n'), /second copy of the Form 1099-R already read/);
  assert.match(r.warnings.join('\n'), /check boxes of Form 1099-R .* are not read from a document/);
  const dated = read1099R('r.pdf', [rPage(), [it('Detail for Distributions', 20, 700), it('12/03/2025 7,000.00', 20, 680)]], 0);
  assert.equal(got(dated)['r.0.date'], '2025-12-03');
});

test('1099-R: a code the calculation does not treat, a blank taxable amount and amounts in other boxes all block', () => {
  const odd = read1099R('r.pdf', [rPage({ code: 'P' })], 0);
  assert.equal(odd.blockers.length, 1); assert.match(odd.blockers[0].detail, /Distribution code P\. This program applies only codes 1/);
  assert.equal(read1099R('r.pdf', [rPage({ code: 'G' })], 0).blockers.length, 0);
  const blank = read1099R('r.pdf', [rPage({ taxable: null })], 0);
  assert.equal(got(blank)['r.0.box2a'], undefined);
  assert.match(blank.blockers.map((b) => b.detail).join(' '), /Box 2a \(taxable amount\) is blank or could not be read/);
  assert.match(read1099R('r.pdf', [rPage({ five: '500.00' })], 0).blockers.map((b) => b.detail).join(' '), /Box 5 \(employee contributions or designated Roth contributions\) shows 500\.00/);
  assert.match(read1099R('r.pdf', [rPage({ code: null })], 0).blockers[0].detail, /distribution code in box 7 was not found/);
  assert.match(read1099R('r.pdf', [rPage({ code: '1' })], 0).warnings.join(' '), /10% additional tax is computed unless an exception/);
  assert.match(read1099R('r.pdf', [rPage({ code: '2' })], 0).warnings.join(' '), /No 10% additional tax is computed/);
});

// ------------------------------------------------------------------------------------------------ composites
const schwabDiv = (o: { box3?: string; qual?: string } = {}): string[] => [
  'FORM 1099 COMPOSITE', 'CHARLES SCHWAB & CO., INC.', 'Dividends and Distributions 2025 Form 1099-DIV', 'Box Description Amount Total',
  '1a Total Ordinary Dividends $ 50.33', '(Includes amounts shown in boxes 1b, 2e, and 5)', `1b Qualified Dividends $ ${o.qual ?? '50.33'}`, '2a Total Capital Gain Distributions $ 0.00',
  '2d Collectibles (28%) Gain $ 0.00', `3 Nondividend Distributions $ ${o.box3 ?? '0.00'}`, '4 Federal Income Tax Withheld $ 1.00', '7 Foreign Tax Paid $ 0.00', '8 Foreign Country or U.S. Possession',
];
const schwabGains = (o: { st?: string; lt?: string; unc?: boolean } = {}): string[] => [
  'TOTAL REALIZED GAIN OR (LOSS)',
  'Total Short-Term Realized Gain or (Loss) (Cost basis is reported to the IRS) $ 721.68 $ 647.93 -- $ 73.75',
  'Total Short-Term Realized Gain or (Loss) (Transactions are not reported on Form 1099-B $ 1.69 $ 3.65 -- $ (1.96)',
  `Total Short-Term Realized Gain or (Loss) $ 723.37 $ 651.58 -- $ ${o.st ?? '71.79'}`,
  'Total Long-Term Realized Gain or (Loss) (Cost basis is reported to the IRS) $ 5,090.39 $ 6,194.24 -- $ (1,103.85)',
  'Total Long-Term Realized Gain or (Loss) (Transactions are not reported on Form 1099-B $ 8.93 $ 301.78 -- $ (292.85)',
  `Total Long-Term Realized Gain or (Loss) $ 5,099.32 $ 6,496.02 -- $ ${o.lt ?? '(1,396.70)'}`,
];
test('Schwab composite: dividends, the year-end totals of gains, and a nondividend distribution that blocks', () => {
  const ok = readSchwab('s.pdf', [lines(schwabDiv()), lines(schwabGains())], 0);
  assert.deepEqual(got(ok), { 'div.0.box1a': '50.33', 'div.0.box1b': '50.33', 'div.0.box2a': '0.00', 'div.0.box4': '1.00', 'b.0.short_net': '71.79', 'b.0.long_net': '-1396.70' });
  assert.deepEqual(ok.blockers, []);
  assert.match(ok.warnings.join(' '), /include sales NOT reported to the IRS \(short-term -1\.96, long-term -292\.85\)/);
  const nd = readSchwab('s.pdf', [lines(schwabDiv({ box3: '12.20' })), lines(schwabGains())], 0);
  assert.equal(nd.blockers.length, 1); assert.match(nd.blockers[0].detail, /Box 3 \(nondividend distributions .*\) shows 12\.20/);
  // a total that does not equal reported + not reported says so
  assert.match(readSchwab('s.pdf', [lines(schwabDiv()), lines(schwabGains({ st: '70.00' }))], 0).warnings.join(' '), /CHECK FAILED Schwab sales reported to the IRS plus those not reported do not add up/);
  // nothing found: nothing invented
  const none = readSchwab('s.pdf', [lines(['FORM 1099 COMPOSITE', 'CHARLES SCHWAB'])], 0);
  assert.deepEqual([none.facts, none.used], [[], 0]);
  // another form printed inside the statement is a blocker
  assert.match(readSchwab('s.pdf', [lines(schwabDiv()), lines(['Original Issue Discount 2025 Form 1099-OID'])], 0).blockers.map((b) => b.form).join(), /Form 1099-OID/);
});

const ubsPage = (acct: string, o: { div?: Record<string, string>; short?: string; longE?: string; undet?: string; royalties?: string } = {}): string[][] => [[
  `UBS FINANCIAL SERVICES INC. Account ${acct} Document ID: 1X91`, 'DIVIDENDS AND DISTRIBUTIONS 2025 1099-DIV* OMB No. 1545-0110 MISCELLANEOUS INFORMATION 2025 1099-MISC*',
  `1a- Total ordinary dividends (includes lines 1b, 5, 2e) ${o.div?.['1a'] ?? '116,270.50'} 2- Royalties ${o.royalties ?? '0.00'}`, `1b- Qualified dividends ${o.div?.['1b'] ?? '107,565.60'} 3- Other income 0.00`,
  `2a- Total capital gain distributions (includes lines 2b, 2c, 2d, 2f) 0.00 4- Federal income tax withheld 0.00`, `2d- Collectibles (28%) gain ${o.div?.['2d'] ?? '0.00'} SECTION 1256 CONTRACTS 2025 1099-B*`,
  `5- Section 199A dividends ${o.div?.['5'] ?? '0.00'} 11- Aggregate profit or (loss) on contracts 0.00`, `8- Foreign country or US possession: 7- Foreign tax paid: ${o.div?.['7'] ?? '0.00'}`,
  'SUMMARY OF PROCEEDS, GAINS & LOSSES, ADJUSTMENTS AND WITHHOLDING', 'Term Form 8949 type Proceeds Cost basis Market discount Wash sale loss disallowed Net gain or loss(-)',
  'Short A (basis reported to the IRS) 0.00 0.00 0.00 0.00 0.00', `Short B (basis not reported to the IRS) 0.00 0.00 0.00 0.00 ${o.short ?? '-5,431.52'}`, `Total Short-term 0.00 0.00 0.00 0.00 ${o.short ?? '-5,431.52'}`,
  'Long D (basis reported to the IRS) 0.00 0.00 0.00 0.00 0.00', `Long E (basis not reported to the IRS) 122,893.84 1,015.70 0.00 0.00 ${o.longE ?? '121,878.14'}`, 'Total Long-term 122,893.84 1,015.70 0.00 0.00 121,878.14',
  `Undetermined B or E (basis not reported to the IRS) ${o.undet ?? '0.00'} 0.00 0.00 0.00 0.00`,
], [
  `INTEREST INCOME 2025 1099-INT`, '1- Interest income (not included in line 3) 6,132.52 Acquisition premium (covered lots) 0.00', '2- Early withdrawal penalty 0.00', '3- Interest on US Savings Bonds & Treasury obligations 0.00',
  '4- Federal income tax withheld 0.00', '7- Foreign country or U.S. territory: 6- Foreign tax paid: 0.00', 'Fees & Expenses- Margin interest 8.66',
]];
test('UBS statement: per account dividends, interest and net gains; every unapplied amount and every unknown sale blocks; a copy of an account is skipped', () => {
  const r = readUbs('u.pdf', [...ubsPage('WL 04995')].map((p) => lines(p)), 0);
  assert.deepEqual(got(r), { 'div.0.box1a': '116270.50', 'div.0.box1b': '107565.60', 'int.0.box1': '6132.52', 'b.0.short_net': '-5431.52', 'b.0.long_net': '121878.14' });
  assert.match(r.blockers.map((b) => b.form + ' ' + b.detail).join('\n'), /Margin interest.*8\.66.*Form 4952/);
  assert.equal(r.blockers.length, 1);
  const bad = readUbs('u.pdf', [...ubsPage('WL 1', { div: { '2d': '12.19', '5': '11.56', '7': '456.62' }, undet: '7,307.20', royalties: '9.00' })].map((p) => lines(p)), 0);
  const forms = bad.blockers.map((b) => b.form);
  for (const f of ['Form 1099-DIV box 2d', 'Form 1099-DIV box 5', 'Form 1099-DIV box 7', 'Form 1099-B', 'Form 1099-MISC box 2 (royalties)']) assert.ok(forms.includes(f), f);
  assert.match(bad.blockers.find((b) => b.form === 'Form 1099-B')!.detail, /Undetermined B or E: 7307\.20 of sale proceeds have no known holding period or basis, so their gain is NOT in the return/);
  const two = readUbs('u.pdf', [...ubsPage('WL 04995'), ...ubsPage('WL 67673'), ...ubsPage('WL 04995')].map((p) => lines(p)), 0);
  assert.deepEqual(Object.keys(got(two)).filter((k) => /box1a$/.test(k)), ['div.0.box1a', 'div.1.box1a']);
  assert.match(two.warnings.join(' '), /second summary for an account already read .* SKIPPED/);
  assert.match(readUbs('u.pdf', [lines(ubsPage('WL 5', { short: '-5,000.00' })[0].map((l) => l.replace('Short B (basis not reported to the IRS) 0.00 0.00 0.00 0.00 -5,000.00', 'Short B (basis not reported to the IRS) 0.00 0.00 0.00 0.00 -4,000.00'))), lines(ubsPage('WL 5')[1])], 0).warnings.join(' '), /CHECK FAILED UBS Total Short-term net/);
});

// ------------------------------------------------------------------------------------------------ gift letters
const letter = (body: string) => [lines(['December 12, 2025', 'GIFT RECEIPT', ...body.split('\n'), 'Contributions are tax deductible to the extent allowed by law.'])];
test('gift letter: shares, symbol, date and goods and services are read when stated; the value is the charity\'s, not the deduction; an unclear letter is not guessed', () => {
  const ok = letter('Thank you for your gift of 7 shares of Example Financial Corp (EXFC) stock. The shares were deposited into our brokerage account on 12/3/2025 with a total value of $1,139.85 at the time.\nNo goods or services were received in return for this gift.');
  assert.equal(isGiftLetter(ok), true);
  const r = readGiftLetter('g.pdf', ok, 0);
  assert.deepEqual(got(r), { 'donation.0.type': 'stock', 'donation.0.shares': '7', 'donation.0.ticker': 'EXFC', 'donation.0.date': '2025-12-03', 'donation.0.stated_value': '1139.85', 'donation.0.goods_services': 'none' });
  assert.match(r.warnings.join(' '), /received value\. It is not necessarily the fair market value/);
  assert.match(r.warnings.join(' '), /organisation's name was not read/);
  // no value, no goods statement, an ambiguous symbol: left out and said
  const vague = readGiftLetter('g.pdf', letter('We thank you for your gift of 10 shares of stock (ABC) and (XYZ), transferred on 12/3/25 and again on 12/5/25.'), 0);
  assert.deepEqual(got(vague), { 'donation.0.type': 'stock', 'donation.0.shares': '10' });
  assert.match(vague.warnings.join(' '), /stock symbol is ambiguous/); assert.match(vague.warnings.join(' '), /date of the gift is ambiguous/);
  assert.match(vague.warnings.join(' '), /no single value of the gift/); assert.match(vague.warnings.join(' '), /does not plainly say that no goods or services were received/);
  // a cash letter is not a stock letter, and two share counts are refused
  assert.equal(isGiftLetter(letter('Thank you for your gift of $500.00. Your gift is tax deductible.')), false);
  assert.match(readGiftLetter('g.pdf', letter('your gift of 3 shares of A and 4 shares of B'), 0).warnings.join(' '), /more than one number of shares/);
  // a day that does not exist is not a date
  assert.equal(got(readGiftLetter('g.pdf', letter('your gift of 3 shares of ABC stock was transferred on 2/31/2025.'), 0))['donation.0.date'], undefined);
});

// ------------------------------------------------------------------------------------------------ unsupported forms and the classifier
test('forms this program cannot compute are recognised by their own title; an unknown page is not called a form', () => {
  const page = (t: string) => [lines([t])];
  const cases: [string, string][] = [['Payment Card and Third Party Network Transactions', 'Form 1099-K'], ['Certain Government Payments', 'Form 1099-G'], ['Social Security Benefit Statement', 'Form SSA-1099'],
    ["Partner's Share of Income, Deductions, Credits, etc.", 'Schedule K-1'], ['Distributions From an HSA, Archer MSA, or Medicare Advantage MSA', 'Form 1099-SA'], ['Form 1099-MISC Miscellaneous Information', 'Form 1099-MISC'],
    ['Tuition Statement', 'Form 1098-T'], ['Cancellation of Debt', 'Form 1099-C'], ['Health Insurance Marketplace Statement', 'Form 1095-A']];
  for (const [t, f] of cases) assert.deepEqual(unsupportedForms(page(t)), [f], t);
  assert.deepEqual(unsupportedForms(page('A letter about something else')), []);
  assert.equal(classify(page('A letter about something else')), null);
});

test('classify: INT, DIV, R and a page of each together; a broker composite is told by its own words', () => {
  assert.equal(classify([intPage()]), '1099-int');
  assert.equal(classify([divPage()]), '1099-div');
  assert.equal(classify([rPage()]), '1099-r');
  assert.equal(classify([intPage(), divPage()]), 'composite');
  assert.equal(classify([lines(schwabDiv())]), 'composite');
  assert.equal(classify(ubsPage('WL 1').map((p) => lines(p))), 'composite');
  assert.equal(classify(letter('your gift of 7 shares of Example Corp (EXMP) stock.')), 'donation');
});
