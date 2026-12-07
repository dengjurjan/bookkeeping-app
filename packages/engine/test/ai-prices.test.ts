// The price shown next to each outside model: found by the model's name (dated and "latest" names too), never guessed, and the estimate is
// plain arithmetic that can be checked by hand.
import test from 'node:test';
import assert from 'node:assert/strict';
import { per100Lines, priceList, priceOf, PRICES_AS_OF, TOKENS_PER_100_LINES } from '../src/ai-prices.ts';

test('a model is priced by its name, dated names included, and an unknown one has no price instead of a guess', () => {
  assert.deepEqual(priceOf('openai', 'gpt-4.1-mini'), { in: 0.4, out: 1.6 });
  assert.deepEqual(priceOf('openai', 'gpt-4.1-mini-2025-04-14'), { in: 0.4, out: 1.6 }, 'a dated name finds its model, not the bigger one');
  assert.deepEqual(priceOf('openai', 'gpt-4.1-2025-04-14'), { in: 2, out: 8 });
  assert.deepEqual(priceOf('anthropic', 'claude-haiku-4-5-20251001'), { in: 1, out: 5 });
  assert.deepEqual(priceOf('anthropic', 'claude-sonnet-5-5'), { in: 2, out: 10 });
  assert.equal(priceOf('openai', 'gpt-9-imaginary'), null);
  assert.equal(priceOf('anthropic', 'gpt-4.1'), null, 'a name is looked up only among its own service’s models');
  assert.equal(priceOf('openai', 'gpt-4.1-mini-experimental'), null, 'only date and "latest" endings are ignored');
  assert.match(PRICES_AS_OF, /^\d{4}-\d{2}-\d{2}$/);
});

test('the estimate for 100 bank lines is plain arithmetic', () => {
  const p = { in: 0.4, out: 1.6 };
  const by_hand = (TOKENS_PER_100_LINES.in * 0.4 + TOKENS_PER_100_LINES.out * 1.6) / 1_000_000;
  assert.equal(per100Lines(p), by_hand);
  assert.ok(Math.abs(per100Lines(p) - 0.00768) < 1e-9, 'about three quarters of a cent');
  const list = priceList('openai', ['gpt-4.1-mini', 'gpt-9-imaginary']);
  assert.equal(list['gpt-4.1-mini']!.per100, by_hand);
  assert.equal(list['gpt-9-imaginary'], null);
  for (const prov of ['anthropic', 'openai'] as const) for (const [, v] of Object.entries(priceList(prov, ['x']))) assert.equal(v, null);
});

import { curateModels, versionOf } from '../src/ai-cloud.ts';
import { cheapestOf } from '../src/ai-prices.ts';

test('the model list is newest first and limited to the current and the one previous line-up', () => {
  const openai = ['gpt-4o', 'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-mini-2025-04-14', 'gpt-5', 'gpt-5-mini', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5.4-mini-2026-03-01', 'gpt-6-luna', 'gpt-6.2-sol', 'gpt-3.5-turbo', 'o3', 'chatgpt-4o-latest'];
  assert.deepEqual(curateModels('openai', openai), ['gpt-6.2-sol', 'gpt-6-luna', 'gpt-5.4', 'gpt-5.4-mini', 'gpt-5', 'gpt-5-mini'], 'generations 6 and 5, newest first; dated copies, older generations and unnamed ones are gone');
  const anthropic = ['claude-haiku-4-5-20251001', 'claude-haiku-4-5', 'claude-opus-4-1-20250805', 'claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5', 'claude-fable-5-2', 'claude-sonnet-4-6', 'claude-3-5-sonnet-20241022', 'claude-mythos-preview'];
  assert.deepEqual(curateModels('anthropic', anthropic), ['claude-haiku-5-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2', 'claude-sonnet-4-6', 'claude-haiku-4-5', 'claude-opus-4-1-20250805'], 'newest generation first, then by version, then by name');
  assert.ok(!curateModels('anthropic', anthropic).includes('claude-3-5-sonnet-20241022'), 'a generation older than the previous one is not offered');
  assert.ok(!curateModels('anthropic', anthropic).includes('claude-haiku-4-5-20251001'), 'a dated copy is hidden when the plain name is listed');
  assert.ok(curateModels('anthropic', anthropic).includes('claude-opus-4-1-20250805'), 'a dated name with no plain twin stays');
  assert.deepEqual(curateModels('openai', ['gpt-4o-mini', 'gpt-3.5-turbo'], 'gpt-3.5-turbo'), ['gpt-4o-mini', 'gpt-3.5-turbo'], 'the model already in use is always kept');
  assert.deepEqual(curateModels('openai', []), []);
  assert.deepEqual(versionOf('openai', 'gpt-5.4-mini'), { major: 5, minor: 4 });
  assert.deepEqual(versionOf('anthropic', 'claude-haiku-4-5-20251001'), { major: 4, minor: 5 });
  assert.equal(versionOf('openai', 'o3'), null);
});

test('the cheapest model is the one with the lowest known cost, and none when nothing is priced', () => {
  assert.equal(cheapestOf('openai', ['gpt-5.4', 'gpt-5-mini', 'gpt-5-nano', 'gpt-4.1']), 'gpt-5-nano');
  assert.equal(cheapestOf('anthropic', ['claude-opus-5-5', 'claude-haiku-5-5', 'claude-sonnet-5-5']), 'claude-haiku-5-5');
  assert.equal(cheapestOf('openai', ['gpt-9-imaginary', 'gpt-5']), 'gpt-5', 'a model with no known price is never "cheapest"');
  assert.equal(cheapestOf('openai', ['gpt-9-imaginary']), null);
  assert.equal(cheapestOf('openai', []), null);
});
