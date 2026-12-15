// SEC-8 / plan addendum D3: reading the sender-authentication result of an email.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { senderAuthentication, type MailHeader } from '../src/mail-auth.ts';

const ar = (value: string, name = 'Authentication-Results'): MailHeader[] => [{ name, value }, { name: 'Received', value: 'from x' }];
const v = (value: string, from = 'billing@vendor.com') => senderAuthentication(ar(value), from);

test('DMARC pass for the sender is verified', () => {
  assert.equal(v('spf=pass smtp.mailfrom=vendor.com; dkim=pass header.d=vendor.com; dmarc=pass action=none header.from=vendor.com;compauth=pass reason=100'), 'verified');
  assert.equal(v('mx.example.net; dmarc=pass (p=reject) header.from=vendor.com'), 'verified');
});

test('an aligned DKIM or SPF pass is verified when there is no DMARC part', () => {
  assert.equal(v('mx; dkim=pass header.d=mail.vendor.com'), 'verified');
  assert.equal(v('mx; spf=pass smtp.mailfrom=bounce@vendor.com'), 'verified');
});

test('passes for some other domain do not count', () => {
  assert.equal(v('mx; dkim=pass header.d=attacker.net; spf=pass smtp.mailfrom=attacker.net'), 'unverified');
  assert.equal(v('mx; dkim=pass header.d=com'), 'unverified');
  assert.equal(v('mx; dkim=pass header.d=notvendor.com'), 'unverified');
  assert.equal(v('mx; dkim=pass header.d=vendor.com.attacker.net'), 'unverified');
});

test('failures, DMARC for another From domain, and anything unclear are unverified', () => {
  assert.equal(v('mx; spf=pass smtp.mailfrom=vendor.com; dmarc=fail header.from=vendor.com'), 'unverified', 'a DMARC failure overrides an aligned SPF pass');
  assert.equal(v('mx; dmarc=pass header.from=attacker.net'), 'unverified');
  assert.equal(v('mx; dkim=fail header.d=vendor.com; spf=softfail smtp.mailfrom=vendor.com'), 'unverified');
  assert.equal(v('mx; dkim=none'), 'unverified');
  assert.equal(v(''), 'unverified');
  assert.equal(v('dmarc=pass header.from=vendor.com', 'nobody'), 'unverified', 'a sender with no domain');
  assert.equal(senderAuthentication(null, 'a@vendor.com'), 'unverified');
  assert.equal(senderAuthentication([], 'a@vendor.com'), 'unverified');
  assert.equal(senderAuthentication([{ name: 'Subject', value: 'dmarc=pass' }], 'a@vendor.com'), 'unverified');
});

test('only the topmost Authentication-Results header counts; one the sender wrote lower down is ignored', () => {
  const headers: MailHeader[] = [
    { name: 'Authentication-Results', value: 'mx; dmarc=fail header.from=vendor.com' },
    { name: 'Received', value: 'from x' },
    { name: 'Authentication-Results', value: 'mx; dmarc=pass header.from=vendor.com' }, // forged by the sender
  ];
  assert.equal(senderAuthentication(headers, 'a@vendor.com'), 'unverified');
  assert.equal(senderAuthentication([...headers].reverse(), 'a@vendor.com'), 'verified', 'the same two in the other order: the top one decides');
});

test('header names are matched without regard to case, and values in comments or quotes do not fool it', () => {
  assert.equal(senderAuthentication(ar('mx; dmarc=pass header.from=vendor.com', 'authentication-results'), 'a@Vendor.COM'), 'verified');
  assert.equal(v('mx; dkim=fail (dmarc=pass header.d=vendor.com) header.d=attacker.net'), 'unverified');
  assert.equal(senderAuthentication(ar('x'.repeat(9000)), 'a@vendor.com'), 'unverified');
});
