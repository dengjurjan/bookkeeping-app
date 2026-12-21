// A dropped statement is identified before it is imported: bank or card, which bank, which account. Wrong guesses cost the person a
// glance, but a wrong kind (a card offered as a bank account) would make the import fail, so those are tested hardest.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import PDFDocument from 'pdfkit';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { addModelHints, rankAccounts, readHints, suggestedAccountName } from '../src/bank-detect.ts';

const BANK_CSV = 'Date,Description,Amount,Balance\n2026-05-02,Opening deposit,1000.00,1000.00\n';

test('hints: a checking statement names its bank and its last four digits', () => {
  const h = readHints('Chase Business Checking\nAccount Number: 000123451234\nBeginning Balance 1,000.00\nEnding Balance 1,157.50', 'stmt.pdf');
  assert.deepEqual(h, { kind: 'bank', institution: 'Chase', last4: '1234' });
});

test('hints: a card statement is a card, whatever else it says', () => {
  const h = readHints('American Express\nCard ending in 4321\nMinimum Payment Due 35.00\nPayment Due Date 06/25/2026\nNew Balance 812.00', 'amex.pdf');
  assert.equal(h.kind, 'card');
  assert.equal(h.institution, 'American Express');
  assert.equal(h.last4, '4321');
});

test('hints: nothing is invented from a bare CSV; a file name can still say which account', () => {
  assert.deepEqual(readHints(BANK_CSV, 'export.csv'), { kind: 'bank', institution: null, last4: null });
  assert.equal(readHints(BANK_CSV, 'checking_x9876.csv').last4, '9876');
  assert.equal(readHints(BANK_CSV, 'statement_2026.csv').last4, null, 'a year is not an account number');
  assert.equal(readHints('Account activity for 2026', 'a.pdf').last4, null);
});

test('hints: an unknown "<Name> Bank" in the first lines is taken as the institution', () => {
  assert.equal(readHints('Harbor Light Community Bank\nStatement period May 2026', 'a.pdf').institution, 'Harbor Light Community Bank');
});

const ACCTS = [
  { id: 'a', code: '1000', name: 'Cash and Bank', type: 'asset', cashFlow: 'cash' },
  { id: 'b', code: '1010', name: 'Chase account (1234)', type: 'asset', cashFlow: 'cash' },
  { id: 'c', code: '1020', name: 'Savings', type: 'asset', cashFlow: 'cash' },
  { id: 'i', code: '1200', name: 'Inventory', type: 'asset', cashFlow: 'operating' },
  { id: 'd', code: '2300', name: 'Credit Card', type: 'liability', cashFlow: 'operating' },
  { id: 'l', code: '2500', name: 'Loans Payable', type: 'liability', cashFlow: 'financing' },
  { id: 'p', code: '2510', name: 'Amex Platinum', type: 'liability', cashFlow: 'operating' },
];

test('ranking: only the right kind is offered, and the digits or the bank put an account first', () => {
  const bank = rankAccounts({ kind: 'bank', institution: 'Chase', last4: '1234' }, ACCTS);
  assert.deepEqual(bank.map((r) => r.id), ['b', 'a', 'c'], 'inventory is not a bank account');
  assert.equal(bank[0]!.score, 5);
  const card = rankAccounts({ kind: 'card', institution: null, last4: null }, ACCTS);
  assert.deepEqual(card.map((r) => r.id), ['d', 'p'], 'a loan is not a card');
  assert.deepEqual(rankAccounts({ kind: 'card', institution: null, last4: '7777' }, ACCTS.concat({ id: 'z', code: '2600', name: 'Business line 7777', type: 'liability', cashFlow: 'operating' })).map((r) => r.id)[0], 'z', 'digits in the name outrank everything');
  assert.deepEqual(rankAccounts({ kind: 'card', institution: null, last4: null }, ACCTS.filter((a) => a.type === 'asset')), [], 'a card with no card account offers nothing');
});

test('suggested name carries the digits so the next statement finds the account', () => {
  assert.equal(suggestedAccountName({ kind: 'bank', institution: 'Chase', last4: '1234' }), 'Chase account (1234)');
  assert.equal(suggestedAccountName({ kind: 'card', institution: 'American Express', last4: '4321' }), 'American Express card (4321)');
  assert.equal(suggestedAccountName({ kind: 'bank', institution: null, last4: null }), 'Bank account');
  assert.equal(suggestedAccountName({ kind: 'card', institution: null, last4: '4321' }), 'Credit card (4321)');
});

process.env.BOOKS_NO_AI = '1';

test('the model only fills gaps, and only with what the statement says', () => {
  const base = { kind: 'bank' as const, institution: null, last4: null };
  const text = 'Mercury statement. Account ****4821. Period May 2026';
  const got = addModelHints(base, { institution: 'Mercury', last4: '4821', kind: 'card' }, text, 'may.pdf');
  assert.equal(got.institution, 'Mercury'); assert.equal(got.last4, '4821'); assert.equal(got.kind, 'card'); // the text has no card or bank words, so the kind follows the model
  assert.equal(addModelHints(base, { kind: 'card' }, 'Checking account, beginning balance', 'x').kind, 'bank'); // but never against the text's own words
  const lies = addModelHints(base, { institution: 'Chase', last4: '9999' }, text, 'may.pdf');
  assert.equal(lies.institution, null); assert.equal(lies.last4, null); // not in the text
  assert.equal(addModelHints({ ...base, institution: 'Wells Fargo' }, { institution: 'Mercury' }, text, 'x').institution, 'Wells Fargo');
  assert.equal(addModelHints(base, null, text, 'x'), base);
});

test('the engine answers for a CSV and for a PDF, saves nothing, and never offers a control account', async () => {
  const svc = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  const before = svc.listStatements({}).length;
  const csv = await svc.detectStatement({ filename: 'checking_x1234.csv', csv: BANK_CSV }) as any;
  assert.equal(csv.kind, 'bank');
  assert.equal(csv.suggestedType, 'asset');
  assert.ok(csv.candidates.length >= 1);
  const settings = svc.getSettings() as any;
  assert.ok(!csv.candidates.some((c: any) => [settings.receivablesAccountId, settings.depositsAccountId, settings.prepaymentsAccountId].includes(c.id)));

  const pdf: Buffer = await new Promise((resolve) => {
    const d = new PDFDocument({ size: 'A4', margin: 40 }); const ch: Buffer[] = [];
    d.on('data', (c: Buffer) => ch.push(c)); d.on('end', () => resolve(Buffer.concat(ch)));
    d.fontSize(14).text('Visa credit card statement', 40, 40); d.fontSize(10).text('Card ending in 7777  Minimum Payment Due 25.00  New Balance 400.00', 40, 70);
    d.text('Padding text so that the page has a text layer worth reading, with enough words to pass the threshold.', 40, 100); d.end();
  });
  const p = await svc.detectStatement({ filename: 'card.pdf', pdfBase64: pdf.toString('base64') }) as any;
  assert.equal(p.kind, 'card');
  assert.equal(p.last4, '7777');
  assert.equal(p.suggestedType, 'liability');
  assert.equal(svc.listStatements({}).length, before);
  await assert.rejects(async () => svc.detectStatement({ filename: 'x' }), /not valid/);
});

test('a file name alone can say card, issuer and digits', () => {
  const h = readHints('Date,Description,Amount\n', 'Amex_card_x4321_statement.csv');
  assert.deepEqual(h, { kind: 'card', institution: 'American Express', last4: '4321' });
});

test('every other bank, cash, card and liability account stays choosable, so a statement read as the wrong kind can still be put on the right account', async () => {
  const svc = createService(openDb(':memory:'), { today: () => '2026-06-30' });
  svc.createAccount({ code: '2310', name: 'Test Card 4444', type: 'liability' });
  const csv = await svc.detectStatement({ filename: 'checking_x1234.csv', csv: BANK_CSV }) as any;
  const settings = svc.getSettings() as any;
  const control = [settings.receivablesAccountId, settings.depositsAccountId, settings.payablesAccountId, settings.prepaymentsAccountId];
  const all = [...csv.candidates, ...csv.others];
  assert.equal(new Set(all.map((a: any) => a.id)).size, all.length, 'no account is in both lists');
  assert.ok(csv.others.some((a: any) => a.type === 'liability' && a.code === '2310'), 'a card is offered even though this reads as a bank statement');
  assert.ok(csv.others.every((a: any) => ['asset', 'liability'].includes(a.type) && !control.includes(a.id)));
  assert.ok(all.some((a: any) => a.type === 'asset'));
});
