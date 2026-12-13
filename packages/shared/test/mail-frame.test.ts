import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FRAME_POLICY, frameDocument } from '../src/mail-frame.ts';

test('the policy comes before any of the email, allows no network, and cannot be left out', () => {
  assert.match(FRAME_POLICY, /default-src 'none'/);
  assert.match(FRAME_POLICY, /img-src 'none'/);
  assert.match(FRAME_POLICY, /connect-src 'none'/);
  for (const policy of [undefined, '', '   ', FRAME_POLICY]) {
    const d = frameDocument({ html: '<p>hi</p>', text: '', policy });
    assert.ok(d.indexOf('Content-Security-Policy') < d.indexOf('<p>hi</p>'));
    assert.ok(d.includes("default-src &#39;none&#39;") || d.includes("default-src 'none'"));
  }
});

test('a plain-text email is escaped, never taken as markup', () => {
  const d = frameDocument({ html: null, text: '<script>alert(1)</script> & more' });
  assert.ok(!d.includes('<script>'));
  assert.match(d, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; more/);
});

test('a policy with a quote in it cannot close the tag early', () => {
  const d = frameDocument({ html: '<p>x</p>', text: '', policy: `default-src 'none'" onload="x` });
  assert.ok(!/content="[^"]*"\s*onload/.test(d));
});
