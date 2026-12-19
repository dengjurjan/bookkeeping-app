// The document-type detector (MI-8): plain rules, each one named and each one explained. It only suggests; it has no way to post, confirm or change anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectType, suggestedKind, DETECTOR_RULES, DOC_TYPES } from '../src/detect.ts';

test('an invoice says so, and says why', () => {
  const d = detectType({ subject: 'Invoice INV-2041 from Acme Supplies', text: 'INVOICE\nInvoice number: INV-2041\nBill to: Example Co\nPayment terms: Net 30\nTotal 120.00' });
  assert.equal(d.type, 'invoice');
  assert.ok(d.reasons.length >= 2);
  assert.ok(d.reasons.every((r) => r.length > 5 && r.length < 200));
});

test('a utility bill, a receipt, a statement and a tax form each come out as themselves', () => {
  assert.equal(detectType({ subject: 'Your bill is ready', text: 'Billing period 1 May to 31 May. Amount due $84.10. Pay by 15 June. Account number 12345.' }).type, 'bill');
  assert.equal(detectType({ subject: 'Receipt for your payment', text: 'Thank you for your purchase. Payment received. Amount paid $12.00' }).type, 'receipt');
  assert.equal(detectType({ subject: 'Your June statement', text: 'Statement period 1 June to 30 June. Opening balance 100.00. Closing balance 250.00' }).type, 'statement');
  assert.equal(detectType({ filename: 'form-1099-int-2026.pdf', text: 'Form 1099-INT Interest Income. Department of the Treasury Internal Revenue Service' }).type, 'tax_form');
});

test('a document with no clear type is "other", never a guess', () => {
  const d = detectType({ subject: 'Lunch on Friday?', text: 'Are you free for lunch? Let me know.' });
  assert.equal(d.type, 'other');
  assert.match(d.reasons.join(' '), /no clear/i);
  assert.equal(detectType({}).type, 'other');
});

test('two types with the same strength are "other": a tie is not decided by the program', () => {
  const d = detectType({ text: 'receipt invoice' });
  assert.equal(d.type, 'other');
});

test('the same words give the same answer every time, whatever the case', () => {
  const a = detectType({ subject: 'INVOICE 7', text: 'invoice number 7 bill to someone net 30' });
  const b = detectType({ subject: 'invoice 7', text: 'INVOICE NUMBER 7 BILL TO SOMEONE NET 30' });
  assert.equal(a.type, b.type);
  assert.equal(a.score, b.score);
});

test('only the first part of a long text is read, and a huge text does not stall', () => {
  const t = Date.now();
  const d = detectType({ text: 'x '.repeat(2_000_000) + 'invoice number 1 bill to net 30' });
  assert.ok(Date.now() - t < 2000);
  assert.equal(d.type, 'other');
});

test('every rule has an id, a type, a weight and a plain reason, and ids are unique', () => {
  const ids = new Set<string>();
  for (const r of DETECTOR_RULES) {
    assert.ok(r.id && !ids.has(r.id)); ids.add(r.id);
    assert.ok(DOC_TYPES.includes(r.type));
    assert.ok(r.weight >= 1 && r.weight <= 4);
    assert.ok(r.why.length > 5);
    assert.equal(r.pattern.global, false, 'a global pattern keeps state between calls');
  }
});

test('the type a person confirms is suggested from the detected one, and a tax form or other suggests nothing', () => {
  assert.equal(suggestedKind('bill'), 'invoice');
  assert.equal(suggestedKind('invoice'), 'invoice');
  assert.equal(suggestedKind('receipt'), 'receipt');
  assert.equal(suggestedKind('statement'), 'statement');
  assert.equal(suggestedKind('tax_form'), null);
  assert.equal(suggestedKind('other'), null);
});

test('text from a mail cannot put control characters or a long quote into the reasons', () => {
  const d = detectType({ subject: 'invoice\u0000\u0007', text: 'invoice number ' + 'A'.repeat(500) + ' bill to net 30' });
  for (const r of d.reasons) { assert.doesNotMatch(r, /[\u0000-\u001f\u007f]/); assert.ok(r.length <= 160); }
});
