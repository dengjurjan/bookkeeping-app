// LP-2: "Cannot reach the engine" was seen once on the Tax page and never reproduced. The likely cause is a dropped connection that was reused; a
// reading is therefore asked again once, quietly, and a writing is never repeated. Two failures in a row are still told to the person.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startEngine } from './harness.tsx';
import { api } from '../src/api.ts';

async function drops(t: any, times: number) {
  const e = await startEngine();
  const real = globalThis.fetch;
  const calls: string[] = [];
  let left = times;
  globalThis.fetch = ((input: any, init?: any) => { calls.push(`${init?.method ?? 'GET'} ${String(input)}`); if (left > 0) { left--; return Promise.reject(new TypeError('fetch failed')); } return real(input, init); }) as typeof fetch;
  t.after(async () => { globalThis.fetch = real; await e.close(); });
  return calls;
}

test('a reading whose connection dropped once is asked again and works', async (t) => {
  const calls = await drops(t, 1);
  const r = await api<any>('GET', '/api/session');
  assert.equal(typeof r, 'object');
  assert.equal(calls.length, 2);
});

test('two drops in a row are told to the person', async (t) => {
  const calls = await drops(t, 2);
  await assert.rejects(() => api('GET', '/api/session'), (e: any) => e.code === 'offline' && /Cannot reach the engine/.test(e.message));
  assert.equal(calls.length, 2);
});

test('a writing is never repeated', async (t) => {
  const calls = await drops(t, 1);
  await assert.rejects(() => api('POST', '/api/customers', { name: 'Once' }), (e: any) => e.code === 'offline');
  assert.equal(calls.length, 1);
});
