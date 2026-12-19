// Link-only invoices (MI-10): the mail says the invoice is online. We find the link's host to tell the person where, and never open anything.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkHosts, saysInvoiceIsOnline, cleanLinkHost } from '../src/links.ts';

test('hosts are found in plain text and in the href of a link, and only the host is kept', () => {
  assert.deepEqual(linkHosts('View it at https://Billing.Example.com/i/abc123?token=SECRET&x=1 today', 'text'), ['billing.example.com']);
  assert.deepEqual(linkHosts('<p><a href="https://pay.acme.test:8443/inv/9?k=SECRET">View invoice</a></p>', 'html'), ['pay.acme.test']);
  for (const h of [...linkHosts('https://a.example.com/x?token=SECRET', 'text')]) assert.doesNotMatch(h, /SECRET|\/|\?/);
});

test('only web links count: no mailto, javascript, file or data links', () => {
  assert.deepEqual(linkHosts('<a href="mailto:a@b.com">x</a><a href="javascript:alert(1)">y</a><a href="file:///etc/passwd">z</a><a href="data:text/html,hi">w</a>', 'html'), []);
  assert.deepEqual(linkHosts('ftp://files.example.com/x', 'text'), []);
});

test('a link with a name and password in it, or one that is not a real host, is not kept', () => {
  assert.deepEqual(linkHosts('https://user:pass@evil.example.com/x', 'text'), []); // secret-scan:allow fake test value
  assert.deepEqual(linkHosts('http://[::1]/x http://localhost/x', 'text'), ['localhost']);
  assert.equal(cleanLinkHost('bad host.com'), null);
  assert.equal(cleanLinkHost('a..b.com'), null);
  assert.equal(cleanLinkHost('.example.com'), null);
  assert.equal(cleanLinkHost('x'.repeat(300) + '.com'), null);
  assert.equal(cleanLinkHost('EXAMPLE.com.'), 'example.com');
});

test('the same host is listed once, in the order found, and a huge text does not stall', () => {
  assert.deepEqual(linkHosts('https://b.example.com https://a.example.com https://b.example.com/x', 'text'), ['b.example.com', 'a.example.com']);
  const t = Date.now();
  linkHosts('http://' + 'a'.repeat(200_000), 'text');
  linkHosts('<a href="' + 'h'.repeat(200_000) + '">', 'html');
  assert.ok(Date.now() - t < 2000);
});

test('a mail that says the invoice or bill is online is told apart from a newsletter', () => {
  assert.equal(saysInvoiceIsOnline('Your invoice is ready', 'View your invoice online: https://x.example.com/i/1'), true);
  assert.equal(saysInvoiceIsOnline('New bill', 'Your bill for May is available. Pay now at https://x.example.com'), true);
  assert.equal(saysInvoiceIsOnline('Spring sale', 'Everything 20% off at https://shop.example.com'), false);
  assert.equal(saysInvoiceIsOnline('Lunch', 'See the menu at https://menu.example.com'), false);
});
