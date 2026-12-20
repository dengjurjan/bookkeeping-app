import { test } from 'node:test';
import assert from 'node:assert/strict';
import { merchantCore, sameMerchant, similarLineIds } from '../src/merchant-match.ts';

const out = (description: string) => ({ description, inbound: false });

test('the same merchant gives the same core whatever is added to the description', () => {
  const groups: string[][] = [
    ['SHELL OIL 5512 AUSTIN TX', 'SHELL OIL 8841 DALLAS TX', 'AplPay SHELL OIL 5512', 'POS DEBIT 05/09 SHELL OIL #771', 'shell oil 0042'],
    ['TRADER JOES #123 (512) 555-0147', 'TRADER JOES 0456 AUSTIN TX', 'CHECKCARD 0509 TRADER JOES #88', 'TST* TRADER JOES 2211'],
    ['AMZN MKTP US*2K4XY91', 'AMZN MKTP US*9Z1AB22', 'AMZN MKTP US 8812'],
    ['SQ *BLUE BOTTLE COFFEE SAN FRANCISCO CA', 'SQ *BLUE BOTTLE COFFEE SAN FRANCISCO CA 94103', 'BLUE BOTTLE COFFEE SAN FRANCISCO CA'],
    ['NETFLIX.COM 866-579-7172 CA', 'NETFLIX.COM 800-555-0100 CA', 'NETFLIX.COM'],
    ['PAYPAL *ACME HOSTING 402-935-7733', 'ACME HOSTING INC', 'ACME HOSTING LLC 12/05'],
    ['DD *FRESH NOODLES 5551234567 NY', 'FRESH NOODLES #12 NY'],
    ['Gas-N-Go #4411 PORTLAND OR', 'GAS N GO 90210 SEATTLE WA'],
  ];
  for (const g of groups) {
    const cores = g.map(merchantCore);
    assert.ok(cores[0], `a core for ${g[0]}`);
    for (let i = 1; i < g.length; i++) assert.equal(cores[i], cores[0], `${g[i]} is the same merchant as ${g[0]}`);
  }
});

test('known cores', () => {
  assert.equal(merchantCore('AplPay SHELL OIL 5512'), 'SHELL OIL');
  assert.equal(merchantCore('TST* JOES TACOS #442'), 'JOES TACOS');
  assert.equal(merchantCore('SQ *BLUE BOTTLE COFFEE'), 'BLUE BOTTLE COFFEE');
  assert.equal(merchantCore('AMZN MKTP US*2K4XY91'), 'AMZN MKTP');
  assert.equal(merchantCore('NETFLIX.COM 866-579-7172 CA'), 'NETFLIX');
  assert.equal(merchantCore('2026-05-09 OFFICE DEPOT 0042 TX'), 'OFFICE DEPOT');
});

test('different merchants never match, even when they share a word', () => {
  const pairs: [string, string][] = [
    ['SHELL OIL 5512', 'SHELL BEACH HOTEL 2210'],
    ['UBER EATS 8812', 'UBER TRIP 4411'],
    ['AMAZON PRIME 1234', 'AMAZON WEB SERVICES 4321'],
    ['TARGET 0042', 'TARGET OPTICAL 0042'],
    ['JOES PIZZA', 'JOES TACOS'],
    ['BEST BUY 0042', 'BEST WESTERN 0042'],
    ['SHELL OIL AUSTIN', 'SHELL OIL DALLAS'], // a city with no state: not told apart from a name, so not assumed the same
  ];
  for (const [a, b] of pairs) assert.equal(sameMerchant(out(a), out(b)), false, `${a} is not ${b}`);
});

test('descriptions with no clear merchant match nothing, not even each other', () => {
  for (const d of ['ACH PAYMENT', 'CHECK 1042', 'TRANSFER', 'BANK FEE', 'ATM WITHDRAWAL 0042', '12/05 4411', 'XX', '', '   ', '#12345', 'POS DEBIT 05/09', 'DEPOSIT']) {
    assert.equal(merchantCore(d), '', `no core for "${d}"`);
    assert.equal(sameMerchant(out(d), out(d)), false);
  }
});

test('money going the other way is never the same: a refund is not the purchase', () => {
  assert.equal(sameMerchant({ description: 'SHELL OIL 5512', inbound: false }, { description: 'SHELL OIL 5512', inbound: true }), false);
  assert.equal(sameMerchant({ description: 'SHELL OIL 5512', inbound: true }, { description: 'SHELL OIL 7', inbound: true }), true);
});

test('similarLineIds returns the same merchant in order, never the source, nothing when unsure', () => {
  const lines = [
    { id: 'a', description: 'SHELL OIL 1', inbound: false }, { id: 'b', description: 'JOES TACOS', inbound: false }, { id: 'c', description: 'SQ *SHELL OIL 22', inbound: false },
    { id: 'd', description: 'SHELL OIL 3', inbound: true }, { id: 'e', description: 'CHECK 55', inbound: false }, { id: 'f', description: 'CHECK 56', inbound: false }, { id: 'g', description: 'aplpay shell oil', inbound: false },
  ];
  assert.deepEqual(similarLineIds(lines[0]!, lines), ['c', 'g']);
  assert.deepEqual(similarLineIds(lines[4]!, lines), []);
  assert.deepEqual(similarLineIds(lines[1]!, lines), []);
});

test('it is pure and fast: five thousand lines are matched in well under a second, with the same answer twice', () => {
  const shops = ['SHELL OIL', 'TRADER JOES', 'BLUE BOTTLE COFFEE', 'ACME HOSTING', 'JOES TACOS', 'OFFICE DEPOT'];
  const lines = Array.from({ length: 5000 }, (_, i) => ({ id: `l${i}`, description: `${i % 3 ? 'SQ *' : ''}${shops[i % shops.length]} #${i} AUSTIN TX`, inbound: false }));
  const t0 = performance.now();
  const a = similarLineIds(lines[0]!, lines);
  const ms = performance.now() - t0;
  assert.equal(a.length, 833, 'every sixth line of 5000 is the same shop (the source excluded)');
  assert.deepEqual(similarLineIds(lines[0]!, lines), a);
  assert.ok(ms < 1000, `took ${ms} ms`);
});
