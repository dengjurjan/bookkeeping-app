// The import screen refuses an incomplete or unreadable first step, field by field, using the engine's own cell rules.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkStatementSetup, type SetupInput, type SetupMapping } from '../../shared/src/index.ts';

const mapping: SetupMapping = { skipRows: 1, dateColumn: 0, dateFormat: 'ymd', descriptionColumns: [1], amount: { kind: 'signed', column: 2 }, balanceColumn: null, numberStyle: 'us' };
const rows = [['Date', 'Description', 'Amount'], ['2026-05-02', 'Gas', '-40.00'], ['2026-05-03', 'Pay', '1,200.00']];
const ok = (over: Partial<SetupInput> = {}): SetupInput => ({ accountId: 'a1', hasFile: true, rows, mapping, opening: '100.00', closing: '1,260.00', balancesRequired: true, ...over });

test('a complete, readable setup has nothing wrong', () => { assert.deepEqual(checkStatementSetup(ok()), {}); });

test('no account and no file are named', () => {
  const r = checkStatementSetup(ok({ accountId: '', hasFile: false }));
  assert.ok(r.account && r.file);
});

test('the skipped rows must be a count that leaves transactions', () => {
  assert.ok(checkStatementSetup(ok({ mapping: { ...mapping, skipRows: -1 } })).skipRows);
  assert.ok(checkStatementSetup(ok({ mapping: { ...mapping, skipRows: 3 } })).skipRows);
  assert.ok(checkStatementSetup(ok({ mapping: { ...mapping, skipRows: 1.5 } })).skipRows);
});

test('columns must exist and must not be shared', () => {
  assert.ok(checkStatementSetup(ok({ mapping: { ...mapping, amount: { kind: 'signed', column: 9 } } })).amount);
  const same = checkStatementSetup(ok({ mapping: { ...mapping, descriptionColumns: [0] } }));
  assert.match(same.descriptionColumn!, /same column as date/);
});

test('the first transaction must read the way the person says it is written', () => {
  assert.ok(checkStatementSetup(ok({ mapping: { ...mapping, dateFormat: 'dmy' } })).dateFormat); // 2026-05-02 is not a day-first date
});

test('a date in the wrong order or an unreadable amount is named', () => {
  const r = checkStatementSetup(ok({ rows: [['Date', 'Description', 'Amount'], ['31/05/2026', 'Gas', 'abc']] }));
  assert.ok(r.dateFormat); assert.ok(r.amount);
  const eu = checkStatementSetup(ok({ mapping: { ...mapping, numberStyle: 'plain' } }));
  assert.equal(eu.amount, undefined); // "-40.00" is plain
  assert.ok(checkStatementSetup(ok({ rows: [['Date', 'Description', 'Amount'], ['2026-05-02', 'Gas', '1,200.00']], mapping: { ...mapping, numberStyle: 'plain' } })).amount);
});

test('split columns need money in one of them', () => {
  const split: SetupMapping = { ...mapping, amount: { kind: 'split', outColumn: 2, inColumn: 3 } };
  const r = checkStatementSetup(ok({ mapping: split, rows: [['Date', 'Description', 'Out', 'In'], ['2026-05-02', 'Gas', '', '']] }));
  assert.ok(r.outColumn);
  assert.deepEqual(checkStatementSetup(ok({ mapping: split, rows: [['Date', 'Description', 'Out', 'In'], ['2026-05-02', 'Gas', '', '5.00']] })), {});
});

test('balances: both when the file has no running balance, and always readable', () => {
  const none = checkStatementSetup(ok({ opening: '', closing: '' }));
  assert.ok(none.opening && none.closing);
  assert.deepEqual(checkStatementSetup(ok({ opening: '', closing: '', balancesRequired: false })), {});
  assert.ok(checkStatementSetup(ok({ opening: 'twelve', balancesRequired: false })).opening);
  assert.deepEqual(checkStatementSetup(ok({ opening: '(50.00)', closing: '1.00' })), {});
});

test('a PDF read as lines has no mapping to check, but its account, file and balances still are', () => {
  const r = checkStatementSetup(ok({ mapping: null, accountId: '', balancesRequired: false, opening: 'x' }));
  assert.ok(r.account && r.opening); assert.equal(r.dateFormat, undefined);
});
