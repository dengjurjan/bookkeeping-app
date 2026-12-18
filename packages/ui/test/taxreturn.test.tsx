// The tax return screens through the real engine (rule: tax must conform; a figure is never shown as correct when it is not): before a filing status is chosen no
// figure is shown, only the way to set it; a typed fact is the engine's own input and the figure on screen is the engine's, always with what it is not; a refused
// fact shows the engine's reason and is not stored; and a person without the right to change the return is offered no way to change it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, btn, type Flow } from './flow.tsx';

const report = () => api<any>('POST', '/api/tax/return-report', { signIns: {} });
const step = async (w: Flow, label: string) => w.user.click(await screen.findByText(label, { selector: 'span' }).then((x) => x.closest('button')!));
const tiles = () => [...document.querySelectorAll('.rtile')].map((t) => t.textContent ?? '');

test('no figure is shown before a filing status is chosen; then a typed fact moves the engine\'s figure onto the screen with what it leaves out', async (t) => {
  const w = await start(t, { taxYear: 2025 });
  // Home, nothing chosen yet
  await screen.findByText(/Progress: \d+ of \d+ steps complete/);
  const first = await report();
  assert.ok(first.calculation.error, 'the engine has no calculation without a filing status');
  await shown(first.calculation.error);
  assert.equal(tiles().length, 0, 'no figure tile while there is no calculation');
  await w.user.click(btn('Set filing status'));
  await screen.findByText('Who is on the return');

  // choose a status: the engine keeps it and says so
  await w.user.click(screen.getAllByRole('combobox')[0]!);
  await w.user.click(await screen.findByRole('option', { name: 'Single' }));
  await waitFor(async () => { if ((await api<any>('GET', '/api/tax-return')).filingStatus !== 'single') throw new Error('not saved'); });
  const second = await report();
  assert.equal(second.calculation.error, null);

  // an invalid value is refused with the engine's reason, shown at the field, and nothing is stored
  await step(w, 'All facts');
  await w.user.type(await screen.findByLabelText('Fact'), 'w2.0.box1');
  await w.user.type(screen.getByLabelText('Value'), '60,000');
  await w.user.click(btn('Save fact'));
  const refused = await api<any>('PUT', '/api/tax-return/facts', { key: 'w2.0.box1', value: '60,000', note: '' }).then(() => null, (e) => e);
  assert.ok(refused?.issues?.[0]?.message, 'the engine refuses a number with a comma');
  await waitFor(() => { if (!document.body.textContent!.includes(refused.issues[0].message)) throw new Error('the engine\'s reason is not on screen'); });
  assert.equal((await api<any[]>('GET', '/api/tax-return/facts')).length, 0, 'nothing stored');

  // a real fact, typed: confirmed by definition, shows as typed in by a person
  await w.user.clear(screen.getByLabelText('Value')); await w.user.type(screen.getByLabelText('Value'), '60000');
  await w.user.type(screen.getByLabelText('Note'), 'from the paper W-2');
  await w.user.click(btn('Save fact'));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/tax-return/facts')).length !== 1) throw new Error('not stored'); });
  await screen.findByText('typed in by a person', { exact: false });
  await screen.findByText('from the paper W-2');

  // Home now shows the engine's figures, labelled as working figures
  await step(w, 'Home');
  const calc = (await report()).calculation;
  const line9 = calc.lines.find((l: any) => l.key === '9');
  assert.ok(line9, 'the engine worked out total income');
  const expected = Number(line9.value).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  await waitFor(() => { const x = tiles().find((t) => /Total income/.test(t)); if (!x?.includes(expected)) throw new Error(`the tile is not the engine's figure ${expected} (${line9.value}): ${x}`); });
  await screen.findByText(/Working figures only, not a filing-ready return/);

  // Results: always with what it is not, and what it leaves out, as the engine lists them
  await step(w, 'Results');
  await screen.findByText(/Not a filing-ready return\./);
  await screen.findByText(new RegExp(`Rules of the tax law this calculation does not apply \\(${calc.notModeled.length}\\)`));
  if (calc.params.provisional) await shown(new RegExp(calc.params.provisional.slice(0, 30).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  for (const m of calc.incomplete) await shown(m);
  for (const m of calc.notUsed) await shown(m);
  assert.deepEqual(w.seenErrors, ['ErrorSome fields are not valid'], 'the one refusal above, and no other error');
});

test('a person who may not change the return is offered no way to: fields are off and the fact form is not there', async (t) => {
  const w = await start(t, { taxYear: 2025 });
  await api('PUT', '/api/tax-return/facts', { key: 'w2.0.box1', value: '1000', note: '' });
  await w.addUser('kim', 'bookkeeper');
  await w.addUser('vera', 'viewer');
  for (const who of ['kim', 'vera']) {
    await w.asUser(who);
    await screen.findByText(/Progress: \d+ of \d+ steps complete/);
    await step(w, 'All facts');
    await screen.findByText('w2.0.box1');
    assert.equal(screen.queryAllByLabelText('Fact').length, 0, `${who}: no form to add a fact`);
    const rm = screen.getByLabelText('Remove w2.0.box1') as HTMLButtonElement;
    assert.ok(rm.disabled, `${who}: Remove is off`);
    await step(w, 'Home');
    assert.equal(await api('PUT', '/api/tax-return/facts', { key: 'w2.0.box1', value: '2', note: '' }).catch((e) => e.code), 'forbidden', `${who}: the engine refuses what the screen does not offer`);
    assert.equal(await api('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' }).catch((e) => e.code), 'forbidden');
  }
  assert.equal((await api<any[]>('GET', '/api/tax-return/facts'))[0].value, '1000');
});
