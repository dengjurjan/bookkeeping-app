// Matching an incoming mail or document to an invoice the company issued (MI-109). A suggestion only: the person confirms it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amountsIn, matchInvoices, type InvoiceCandidate } from '../src/match.ts';

const inv = (o: Partial<InvoiceCandidate> & { id: string; label: string }): InvoiceCandidate => ({ number: 1, customerName: 'Northwind Traders', customerEmail: 'ap@northwind.test', total: 120_000_000n, balance: 120_000_000n, ...o });
const A = inv({ id: 'a', label: 'INV-0001', number: 1 });
const B = inv({ id: 'b', label: 'INV-0002', number: 2, customerName: 'Contoso Ltd', customerEmail: 'pay@contoso.test', total: 75_500_000n, balance: 25_500_000n });
const none = { subject: '', text: '', senderAddress: 'x@other.test', senderName: '' };

test('amounts are read into micro-units, in US and European writing, and whole numbers are not taken as money', () => {
  assert.deepEqual(amountsIn('Total $1,234.50 and 99.00 USD'), [1_234_500_000n, 99_000_000n]);
  assert.deepEqual(amountsIn('Gesamt 1.234,50 EUR'), [1_234_500_000n]);
  assert.deepEqual(amountsIn('Invoice 2041 dated 2026-05-02, 3 items'), []);
});

test('the invoice number is the strongest sign, and it is named in the reasons', () => {
  const m = matchInvoices({ ...none, subject: 'Payment for invoice INV-0002' }, [A, B]);
  assert.equal(m.length, 1);
  assert.equal(m[0].invoiceId, 'b');
  assert.match(m[0].reasons.join(' '), /INV-0002/);
});

test('a number inside a longer number is not a match', () => {
  assert.deepEqual(matchInvoices({ ...none, text: 'reference XINV-00012 and INV-000199' }, [A, B]), []);
});

test('amount and customer together are enough without a number, an amount alone is not', () => {
  const both = matchInvoices({ subject: 'Remittance', text: 'We paid 120.00', senderAddress: 'ap@northwind.test', senderName: '' }, [A, B]);
  assert.equal(both[0].invoiceId, 'a');
  assert.equal(both[0].confidence, 'possible');
  assert.deepEqual(matchInvoices({ ...none, text: 'We paid 120.00' }, [A, B]), []);
});

test('the open balance counts as an amount too', () => {
  const m = matchInvoices({ subject: '', text: 'balance 25.50', senderAddress: 'pay@contoso.test', senderName: 'Contoso Ltd' }, [A, B]);
  assert.equal(m[0].invoiceId, 'b');
  assert.match(m[0].reasons.join(' '), /balance/i);
});

test('number, amount and customer together are strong', () => {
  const m = matchInvoices({ subject: 'Invoice INV-0001', text: 'Total 120.00', senderAddress: 'ap@northwind.test', senderName: 'Northwind Traders' }, [A, B]);
  assert.equal(m[0].confidence, 'strong');
});

test('the best match is first, ties are in label order, and at most five are offered', () => {
  const many = Array.from({ length: 9 }, (_v, i) => inv({ id: `i${i}`, label: `INV-${String(i + 10).padStart(4, '0')}`, number: i + 10, total: 50_000_000n, balance: 50_000_000n, customerName: 'Same Customer', customerEmail: 'a@same.test' }));
  const m = matchInvoices({ subject: '', text: 'paid 50.00', senderAddress: 'a@same.test', senderName: '' }, many);
  assert.equal(m.length, 5);
  assert.deepEqual(m.map((x) => x.invoiceId), ['i0', 'i1', 'i2', 'i3', 'i4']);
});

test('a free-mail domain is not a sign of the customer, and a short customer name is not searched for', () => {
  const c = inv({ id: 'c', label: 'INV-0003', number: 3, customerName: 'Al', customerEmail: 'al@gmail.com', total: 10_000_000n, balance: 10_000_000n });
  assert.deepEqual(matchInvoices({ subject: '', text: 'Al paid 10.00 for the work', senderAddress: 'someone@gmail.com', senderName: '' }, [c]), []);
});

test('text from a mail cannot put control characters into a reason', () => {
  const c = inv({ id: 'd', label: 'INV-0009\u0007', number: 9 });
  const m = matchInvoices({ ...none, text: 'INV-0009\u0007 paid' }, [c]);
  for (const x of m) for (const r of x.reasons) assert.doesNotMatch(r, /[\u0000-\u001f\u007f]/);
});
