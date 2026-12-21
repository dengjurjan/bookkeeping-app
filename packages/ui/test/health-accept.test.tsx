// "Check my books" on a company file that was moved to another computer: the notes kept outside the file were signed with the other computer's key.
// The Health screen says what that usually means and lets the owner accept the file as it is: with a reason and their password, recorded in the audit trail.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { ADMIN } from './harness.tsx';
import { start, shown, btn, type Flow } from './flow.tsx';

const checkpointsOf = (dir: string) => join(dir, 'checkpoints', readdirSync(join(dir, 'checkpoints')).find((f) => f.endsWith('.books.json'))!);
/** Administration has no sub-menu: its overview lists the screens. */
const openHealth = async (w: Flow) => { await w.user.click((await screen.findAllByTitle('Administration'))[0]!); await w.user.click((await within(document.querySelector('main')!).findAllByText('Health'))[0]!); };
const load = async (p: string) => import(/* @vite-ignore */ p);
const engineSrc = new URL('../../engine/src/', import.meta.url).pathname;

test('a moved file: the screen explains it, and the owner accepts it with a reason and their password; the check then passes and the audit trail says who and why', async (t) => {
  const w = await start(t, { name: 'Moved Co' });
  const list = checkpointsOf(w.e.dir);
  const file = list.split('/').pop()!.replace(/\.json$/, '');
  assert.ok(JSON.parse(readFileSync(list, 'utf8')).length >= 1, 'opening the file wrote a checkpoint');
  // the file is moved: the same notes, written down with another computer's key
  const { createCheckpointStore } = await load(engineSrc + 'checkpoints.ts');
  const here = createCheckpointStore(w.e.dir, file);
  const there = createCheckpointStore(join(w.e.dir, 'other-computer'), file);
  for (const c of here.load()) there.save(c.rows, c.head, c.at);
  writeFileSync(list, readFileSync(join(w.e.dir, 'other-computer', 'checkpoints', file + '.json')));

  await openHealth(w);
  await shown('What needs attention');
  await shown(/a checkpoint kept outside the company file \(after \d+ records\) was changed/);
  await shown(/usually means the company file was moved here from another computer/);
  await w.user.click(btn('Accept this file as it is…'));
  const reason = await screen.findByRole('dialog', { name: 'Accept this file as it is' });
  await w.user.type(within(reason).getByRole('textbox'), 'moved from the other Mac');
  await w.user.click(within(reason).getByText('Accept', { selector: 'button' }));
  // the password again, then it is done
  const stepUp = await waitFor(() => { const d = w.dialog(); if (!d || !/Confirm it is you/.test(d.textContent ?? '')) throw new Error('no step-up dialog'); return d; });
  await w.user.type(stepUp.querySelector('input') as HTMLInputElement, ADMIN.password);
  await w.user.click(within(stepUp).getByText('Confirm', { selector: 'button' }));
  await shown(/All \d+ checks passed/);
  assert.equal(screen.queryByText('Accept this file as it is…'), null);
  const audit = await api<{ action: string; detail: { reason: string } }[]>('GET', '/api/audit');
  assert.equal(audit.find((r) => r.action === 'accept_outside_checkpoints')?.detail.reason, 'moved from the other Mac');
  assert.deepEqual(w.seenErrors.filter((m) => !/checks? found a problem/.test(m)), [], 'no error other than the failed check itself was ever shown');
});

test('a trail that was cut short is explained, and cannot be accepted', async (t) => {
  const w = await start(t, { name: 'Short Co' });
  const list = checkpointsOf(w.e.dir);
  const notes = JSON.parse(readFileSync(list, 'utf8'));
  const { createCheckpointStore } = await load(engineSrc + 'checkpoints.ts');
  const file = list.split('/').pop()!.replace(/\.json$/, '');
  // a note written down for a point further on than this file reaches (signed properly, so only the length is wrong)
  createCheckpointStore(w.e.dir, file).save(notes[notes.length - 1].rows + 500, 'a'.repeat(64), new Date().toISOString());
  await openHealth(w);
  await shown(/the audit trail was cut short/);
  await shown(/It cannot be accepted as it is/);
  assert.equal(screen.queryByText('Accept this file as it is…'), null, 'no way to accept what contradicts the file');
});
