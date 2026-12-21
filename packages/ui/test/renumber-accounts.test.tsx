// "Renumber accounts" on the Accounts screen: the owner sees every old and new code before anything changes, can set a code by hand (a clash is flagged as
// they type), and applies it with a reason and their password. Balances stay; the list then shows 8-digit codes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { ADMIN } from './harness.tsx';
import { start, shown, btn } from './flow.tsx';

const wide = (c: string) => c.slice(0, 2) + '0'.repeat(8 - c.length) + c.slice(2);

test('the owner renumbers the chart to 8 digits: plan first, a clash is flagged and blocks, then reason and password apply it; balances are the same', async (t) => {
  const w = await start(t, { name: 'Wide Co' });
  const before = await api<any[]>('GET', '/api/accounts');
  const tbBefore = JSON.stringify(((await api<any>('GET', '/api/reports/trial-balance')).accounts ?? []).map((a: any) => [a.name, a.balance]));
  await w.go('Accounting', 'Accounts');
  await w.user.click(await screen.findByRole('button', { name: 'Renumber accounts…' }));
  const dlg = await screen.findByRole('dialog', { name: 'Renumber accounts' });
  const first = before[0]!;
  const box = await within(dlg).findByLabelText(`New code for ${first.code} ${first.name}`) as HTMLInputElement;
  assert.equal(box.value, wide(first.code), 'the plan puts zeros in after the first two digits');
  assert.equal(before.length, (await within(dlg).findAllByRole('row')).length - 1, 'every account is in the plan');
  const go = () => within(dlg).getByRole('button', { name: /^Renumber \d+ accounts$/ }) as HTMLButtonElement;
  await w.user.type(within(dlg).getByLabelText('Reason'), 'room to grow');
  await waitFor(() => assert.equal(go().disabled, false));

  // a clash: the first account typed onto the second one's new code
  const second = before[1]!;
  await w.user.clear(box);
  await w.user.type(box, wide(second.code));
  await waitFor(() => assert.match(dlg.textContent ?? '', /would be used by more than one account/));
  assert.equal(go().disabled, true, 'a clash blocks the button');
  assert.deepEqual((await api<any[]>('GET', '/api/accounts')).map((a) => a.code), before.map((a) => a.code), 'nothing changed while editing');
  // put it right again
  await w.user.clear(box);
  await w.user.type(box, wide(first.code));
  await waitFor(() => assert.equal(go().disabled, false));

  await w.user.click(go());
  // the password dialog opens over this one
  const stepUp = await waitFor(() => { const d = Array.from(document.querySelectorAll('dialog')).find((x) => /Confirm it is you/.test(x.textContent ?? '')); if (!d) throw new Error('no step-up dialog'); return d as HTMLElement; });
  await w.user.type(stepUp.querySelector('input') as HTMLInputElement, ADMIN.password);
  await w.user.click(within(stepUp).getByText('Confirm', { selector: 'button' }));
  await shown(/Renumbered \d+ accounts to 8 digits/);
  await waitFor(() => assert.equal(screen.queryByRole('dialog', { name: 'Renumber accounts' }), null));
  const after = await api<any[]>('GET', '/api/accounts');
  assert.ok(after.every((a) => /^[0-9]{8}$/.test(a.code)));
  assert.equal(after.find((a) => a.id === first.id).code, wide(first.code));
  assert.equal(JSON.stringify(((await api<any>('GET', '/api/reports/trial-balance')).accounts ?? []).map((a: any) => [a.name, a.balance])), tbBefore, 'balances are as they were');
  const audit = await api<{ action: string; detail: { reason: string } }[]>('GET', '/api/audit');
  assert.equal(audit.find((r) => r.action === 'renumber')?.detail.reason, 'room to grow');
  assert.deepEqual(w.seenErrors, []);
});
