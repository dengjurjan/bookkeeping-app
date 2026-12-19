// The personal starter chart of accounts (MI-39): a personal file is the same engine with household accounts instead of a small business's.
// What is proved: the chart is what a household needs, the engine's own special accounts are still made and still work, personal spending is never given a
// business tax line, the company's books check passes, and the rules about codes that other features rely on still hold.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';
import { newCompanyInput } from '../../shared/src/schemas.ts';
import { defaultCashFlow } from '../src/reports.ts';

const make = (template: 'personal' | 'standard' | 'empty') => createService(openDb(':memory:'), { init: { name: 'Our Household', template } });
const accounts = (svc: ReturnType<typeof make>) => svc.listAccounts() as { code: string; name: string; type: string; cashFlow: string | null; taxCategory: string | null }[];

test('a personal file starts with household accounts and none of a small business', () => {
  const a = accounts(make('personal'));
  const names = a.map((x) => x.name);
  for (const must of ['Checking Account', 'Savings Account', 'Credit Card', 'Mortgage', 'Salary and Wages', 'Groceries', 'Utilities', 'Medical and Dental', 'Interest Income'])
    assert.ok(names.includes(must), `missing ${must}`);
  for (const not of ['Sales Revenue', 'Cost of Goods Sold', 'Wages and Salaries', 'Advertising', 'Inventory', "Owner's Draws"])
    assert.ok(!names.includes(not), `${not} is a business account`);
  assert.equal(new Set(a.map((x) => x.code)).size, a.length, 'codes are unique');
});

test('the program’s own special accounts are still made, with the codes the other features rely on left free', () => {
  const svc = make('personal');
  const a = accounts(svc);
  assert.ok(a.some((x) => x.name === 'Accounts Receivable' && x.type === 'asset'));
  assert.ok(a.some((x) => x.name === 'Accounts Payable' && x.type === 'liability'));
  assert.ok(a.some((x) => x.name === 'Retained Earnings' && x.type === 'equity'));
  for (const reserved of ['3900', '4990', '6990']) assert.ok(!a.some((x) => x.code === reserved && !/Opening|clearing|Miscellaneous/i.test(x.name)), `${reserved} is kept free for balances brought forward`);
  assert.equal(svc.checkBooks().ok, true);
});

test('the types and the cash-flow classes make sense: money accounts are cash, loans are financing', () => {
  const by = Object.fromEntries(accounts(make('personal')).map((x) => [x.name, x]));
  assert.equal(by['Checking Account'].type, 'asset'); assert.equal(by['Checking Account'].cashFlow, 'cash');
  assert.equal(by['Savings Account'].cashFlow, 'cash'); assert.equal(by['Cash on Hand'].cashFlow, 'cash');
  assert.equal(by['Credit Card'].type, 'liability');
  assert.equal(by['Mortgage'].cashFlow, 'financing'); assert.equal(by['Car Loan'].cashFlow, 'financing');
  assert.equal(by['Salary and Wages'].type, 'revenue'); assert.equal(by['Groceries'].type, 'expense');
  assert.equal(defaultCashFlow('asset', 'Checking Account'), 'cash');
});

test('household spending is never given a business tax line, and interest and dividends keep theirs', () => {
  const a = accounts(make('personal'));
  for (const x of a.filter((y) => y.type === 'expense')) assert.equal(x.taxCategory, null, `${x.name} must not carry a business tax line`);
  assert.equal(a.find((x) => x.name === 'Interest Income')!.taxCategory, 'interest');
  assert.equal(a.find((x) => x.name === 'Dividend Income')!.taxCategory, 'dividends');
  assert.equal(a.find((x) => x.name === 'Insurance')!.taxCategory, null);
});

test('the standard and empty charts are unchanged, and a personal file works like any other', () => {
  assert.ok(accounts(make('standard')).some((x) => x.name === 'Sales Revenue' && x.taxCategory === 'income'));
  assert.deepEqual(accounts(make('empty')).filter((x) => x.type === 'expense').map((x) => x.name), ['Bad Debt Expense'], 'only what the program itself needs');
  const svc = make('personal');
  const a = accounts(svc);
  const id = (n: string) => (svc.listAccounts() as any[]).find((x) => x.name === n).id;
  const e = svc.createDraft({ date: '2026-03-01', memo: 'Weekly shop', lines: [{ accountId: id('Groceries'), debit: '82.40', credit: '0' }, { accountId: id('Checking Account'), debit: '0', credit: '82.40' }] }) as any;
  svc.postEntry(e.id);
  assert.equal(svc.checkBooks().ok, true);
  assert.ok(a.length > 30);
});

test('the choice is accepted when a company is made, and nothing else is', () => {
  assert.equal(newCompanyInput.parse({ name: 'Home', template: 'personal' }).template, 'personal');
  assert.equal(newCompanyInput.parse({ name: 'Home' }).template, 'standard');
  assert.throws(() => newCompanyInput.parse({ name: 'Home', template: 'business-plus' }));
});
