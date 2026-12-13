// Reading where an invoice asks to be paid: found by code in the document's own text, and only when check digits and context say it is a bank detail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ibanValid, readBankDetails, routingValid } from '../src/bank-details.ts';

const shown = (t: string) => readBankDetails(t).map((d) => d.shown).sort();

test('an IBAN counts only when its check digits are right, with or without spaces', () => {
  assert.equal(ibanValid('GB82WEST12345698765432'), true);
  assert.equal(ibanValid('GB82WEST12345698765433'), false, 'one digit off');
  assert.deepEqual(shown('Pay to IBAN GB82 WEST 1234 5698 7654 32 by Friday'), ['IBAN ending 5432']);
  assert.deepEqual(shown('IBAN: GB82WEST12345698765432'), ['IBAN ending 5432']);
  assert.deepEqual(shown('IBAN: GB82 WEST 1234 5698 7654 33'), [], 'a misread digit is not taken for an IBAN');
});

test('a US routing number needs the check, and an account number needs a bank context', () => {
  assert.equal(routingValid('021000021'), true);
  assert.equal(routingValid('021000022'), false);
  assert.deepEqual(shown('Remit by ACH\nRouting: 021000021   Account No: 123456789012'), ['account ending 9012', 'routing number 021000021']);
  assert.deepEqual(shown('Routing: 021000022'), [], 'fails its check');
  assert.deepEqual(shown('Customer account number: 884411\nThank you for your business'), [], 'a customer account number is not a bank detail');
  assert.deepEqual(shown('Bank transfer details\nSort code: 20-45-67\nAccount number: 12345678'), ['account ending 5678', 'sort code 20-45-67']);
});

test('the same details give the same key however they are written, and different ones do not', () => {
  const a = readBankDetails('Wire\nIBAN GB82 WEST 1234 5698 7654 32')[0]!;
  const b = readBankDetails('IBAN: GB82WEST12345698765432')[0]!;
  const c = readBankDetails('IBAN: DE89370400440532013000')[0]!;
  assert.equal(a.keyHash, b.keyHash);
  assert.notEqual(a.keyHash, c.keyHash);
  assert.match(a.keyHash, /^[0-9a-f]{64}$/);
});
