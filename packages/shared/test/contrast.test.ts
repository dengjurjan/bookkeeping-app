import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contrastRatio, luminance, mixHex, accentProblem, accentOnDark, TEXT_CONTRAST, ACCENT_SURFACES } from '../src/contrast.ts';

test('contrast ratios match the WCAG definition', () => {
  assert.equal(luminance('#ffffff'), 1); assert.equal(luminance('#000000'), 0);
  assert.equal(contrastRatio('#000000', '#ffffff'), 21);
  assert.equal(contrastRatio('#ffffff', '#000000'), 21, 'either order');
  assert.ok(Math.abs(contrastRatio('#767676', '#ffffff') - 4.54) < 0.01, 'the well-known grey that just passes 4.5');
  assert.equal(mixHex('#000000', 50, '#ffffff'), '#808080');
});

test('a brand colour is refused when white text on it, links in it, or its tints cannot be read, and the message is plain', () => {
  assert.equal(accentProblem('#2563eb'), null);
  assert.match(accentProblem('#ffcc00')!, /too light to read/);
  assert.match(accentProblem('#ffcc00')!, /Choose a darker color/);
  assert.equal(accentProblem('blue'), 'Use a color like #2563eb');
  assert.equal(accentProblem('#2563eb '), 'Use a color like #2563eb');
});

test('on the dark theme a brand colour is lightened until it reads on the dark card and page', () => {
  for (const c of ['#2563eb', '#0b5cad', '#7a1fa2', '#0b2a5c']) {
    const d = accentOnDark(c);
    assert.ok(contrastRatio(d, ACCENT_SURFACES.dark.card) >= TEXT_CONTRAST && contrastRatio(d, ACCENT_SURFACES.dark.page) >= TEXT_CONTRAST, c);
  }
});
