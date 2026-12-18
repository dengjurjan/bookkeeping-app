// The Company screen's two guarded actions through the real screens and engine: a new recovery seed (nothing is replaced until two groups are typed back, a wrong
// current seed is refused with the engine's words, cancelling leaves the old seed working), and the full export (it asks for the person's own password again,
// a wrong one is refused and asked for again, cancelling downloads nothing, and what comes down is a real ZIP, or sealed when a password was given).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { ADMIN } from './harness.tsx';
import { start, btn, enabled, shown, PW, type Flow } from './flow.tsx';

const seedGroups = (w: Flow) => waitFor(() => {
  const g = document.querySelector('[role=group][aria-label="New recovery seed"]');
  const words = [...(g?.children ?? [])].map((c) => c.lastChild?.textContent ?? '').filter((x) => /^[A-Z2-7]{4}$/.test(x));
  if (words.length !== 8) throw new Error('the seed is not shown yet: ' + JSON.stringify(w.seenErrors) + (w.dialog()?.textContent ?? ''));
  return words;
}, { timeout: 8000 });
/** The password question that comes over any dialog: answered with the person's own password. */
const stepUpDialog = () => waitFor(() => { const d = [...document.querySelectorAll('dialog[open]')].find((x) => /Confirm it is you/.test(x.textContent ?? '')) as HTMLElement | undefined; if (!d) throw new Error('no step-up dialog'); return d; });
const answerStepUp = async (w: Flow, pw: string) => { const d = await stepUpDialog(); await w.user.type((d.querySelector('input[type=password], input') as HTMLInputElement), pw); await w.user.click(within(d).getByText('Confirm', { selector: 'button' })); };
const openDialog = (w: Flow) => waitFor(() => { const d = w.dialog(); if (!d || !/New recovery seed/.test(d.textContent ?? '')) throw new Error('no seed dialog'); return d; });

async function toEncryption(w: Flow) {
  await w.user.click((await screen.findAllByTitle('Administration'))[0]!);
  await w.user.click(await screen.findByText('Company', { selector: 'b' }));
  await w.user.click(await screen.findByRole('tab', { name: /^Encryption/ }));
  await screen.findByText('New recovery seed…', { selector: 'button' });
}

test('a new recovery seed: nothing changes until two groups are typed back; a wrong current seed is refused; cancelling keeps the old seed', async (t) => {
  const w = await start(t, { name: 'Seed Co' });
  assert.equal(w.e.workspace.hasRecovery(), false, 'no seed yet');
  await toEncryption(w);

  // first seed (none before): shown once, hidden when checked, wrong groups do not pass
  await w.user.click(btn('New recovery seed…'));
  let dlg = await openDialog(w);
  await w.user.click(within(dlg).getByText('Make a new seed', { selector: 'button' }));
  await answerStepUp(w, 'not my password at all 1');
  await shown('That is not your password.');
  assert.equal(document.querySelector('[role=group][aria-label="New recovery seed"]'), null, 'a wrong password made no seed');
  { const d = await stepUpDialog(); const f = (d.querySelector('input[type=password], input') as HTMLInputElement) as HTMLInputElement; await w.user.clear(f); await w.user.type(f, ADMIN.password); await w.user.click(within(d).getByText('Confirm', { selector: 'button' })); }
  const first = await seedGroups(w);
  assert.equal(w.e.workspace.hasRecovery(), false, 'making the seed changes nothing yet');
  await w.user.click(within(dlg).getByText('I have saved it', { selector: 'button' }));
  await screen.findByLabelText('Group 3');
  assert.ok(!document.body.textContent!.includes(first.join('-')) && !first.some((g) => document.querySelector('[role=group][aria-label="New recovery seed"]')?.textContent?.includes(g)), 'the seed is off the screen while it is checked');
  const replace = within(dlg).getByText('Replace the seed', { selector: 'button' }) as HTMLButtonElement;
  assert.ok(replace.disabled);
  await w.user.type(screen.getByLabelText('Group 3'), first[5]!); await w.user.type(screen.getByLabelText('Group 6'), first[2]!); // swapped
  assert.ok(replace.disabled, 'the right groups in the wrong places do not pass');
  await w.user.clear(screen.getByLabelText('Group 3')); await w.user.clear(screen.getByLabelText('Group 6'));
  await w.user.type(screen.getByLabelText('Group 3'), first[2]!.toLowerCase()); await w.user.type(screen.getByLabelText('Group 6'), first[5]!);
  await enabled(replace, 'Replace the seed');
  await w.user.click(replace);
  await shown(/The new seed is now the only one that works/);
  assert.equal(w.e.workspace.hasRecovery(), true);
  assert.doesNotThrow(() => w.e.workspace.newRecoverySeed({ oldSeed: first.join('-'), dryRun: true }), 'the shown seed is the one that works');
  await w.user.click(within(dlg).getByText('Done', { selector: 'button' }));
  await waitFor(() => { if (w.dialog()) throw new Error('still open'); });

  // a second seed: a wrong current seed is refused and nothing is made
  await w.user.click(btn('New recovery seed…'));
  dlg = await openDialog(w);
  await w.user.type(within(dlg).getByLabelText('Current recovery seed (optional)'), 'AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA');
  await w.user.click(within(dlg).getByText('Make a new seed', { selector: 'button' }));
  await shown(/That is not the current recovery seed for this computer/);
  assert.equal(document.querySelector('[role=group][aria-label="New recovery seed"]'), null, 'no seed was made');
  // the right one: a new seed is made, and cancelling at the check step leaves the old one working
  const old = within(dlg).getByLabelText('Current recovery seed (optional)') as HTMLInputElement;
  await w.user.clear(old); await w.user.type(old, first.join('-'));
  await w.user.click(within(dlg).getByText('Make a new seed', { selector: 'button' }));
  await answerStepUp(w, ADMIN.password);
  const second = await seedGroups(w);
  assert.notDeepEqual(second, first);
  await w.user.click(within(dlg).getByText('I have saved it', { selector: 'button' }));
  await screen.findByLabelText('Group 3');
  await w.user.click(within(dlg).getByText('Cancel', { selector: 'button' }));
  await waitFor(() => { if (w.dialog()) throw new Error('still open'); });
  assert.deepEqual(w.e.workspace.newRecoverySeed({ oldSeed: first.join('-'), dryRun: true }).hadSeed, true, 'the first seed still works');
});

test('the full export asks for the person\'s own password: wrong is refused and asked again, cancel downloads nothing, right gives a real ZIP; with a password it is sealed', async (t) => {
  const w = await start(t, { name: 'Export Co' });
  await api('POST', '/api/customers', { name: 'Acme Ltd' });
  await w.user.click((await screen.findAllByTitle('Administration'))[0]!);
  await w.user.click(await screen.findByText('Import & export', { selector: 'b' }));
  await w.user.click(await screen.findByRole('tab', { name: 'Full export' }));
  const download = () => screen.getByText(/^Download (the full|protected) export$/, { selector: 'button' }) as HTMLButtonElement;
  const stepUp = () => waitFor(() => { const d = w.dialog(); if (!d || !/Confirm it is you/.test(d.textContent ?? '')) throw new Error('no step-up dialog'); return d; });
  const bytes = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

  // cancel: nothing downloads and the screen says nothing was changed
  await w.user.click(download());
  let d = await stepUp();
  await w.user.click(within(d).getByText('Cancel', { selector: 'button' }));
  await shown('Cancelled. Nothing was done.');
  assert.equal(w.downloads.length, 0);

  // wrong password: refused, asked again with the reason; the right one then downloads
  await w.user.click(download());
  d = await stepUp();
  assert.ok((within(d).getByText('Confirm', { selector: 'button' }) as HTMLButtonElement).disabled, 'nothing typed, nothing to confirm');
  await w.user.type((d.querySelector('input[type=password], input') as HTMLInputElement), 'not my password at all 1');
  await w.user.click(within(d).getByText('Confirm', { selector: 'button' }));
  await shown('That is not your password.');
  assert.equal(w.downloads.length, 0, 'nothing downloaded after a wrong password');
  const again = (w.dialog()!.querySelector('input[type=password], input') as HTMLInputElement) as HTMLInputElement;
  await w.user.clear(again); await w.user.type(again, ADMIN.password);
  await w.user.click(within(w.dialog()).getByText('Confirm', { selector: 'button' }));
  await waitFor(() => { if (w.downloads.length !== 1) throw new Error('no download yet'); });
  const zip = await bytes(w.downloads[0]!.blob);
  assert.deepEqual([...zip.slice(0, 2)], [0x50, 0x4b], 'a ZIP starts with PK');
  assert.ok(Buffer.from(zip).includes('customers.csv'), 'it holds the records as CSV');
  await waitFor(() => { if (w.dialog()) throw new Error('the dialog is still open'); });

  // with a password: a weak one is refused on screen; a good one gives a sealed file that is not a ZIP and does not hold the records in plain text
  const pw = screen.getByPlaceholderText('Leave empty for an unprotected ZIP') as HTMLInputElement;
  await w.user.type(pw, 'short');
  await waitFor(() => { if (!download().disabled) throw new Error('a weak password is still offered'); });
  await w.user.clear(pw); await w.user.type(pw, PW);
  await shown(/The file is sealed with this password/);
  await w.user.click(download());
  d = await stepUp();
  await w.user.type((d.querySelector('input[type=password], input') as HTMLInputElement), ADMIN.password);
  await w.user.click(within(d).getByText('Confirm', { selector: 'button' }));
  await waitFor(() => { if (w.downloads.length !== 2) throw new Error('no sealed download yet'); });
  const sealed = await bytes(w.downloads[1]!.blob);
  assert.notDeepEqual([...sealed.slice(0, 2)], [0x50, 0x4b], 'a sealed file is not a plain ZIP');
  assert.ok(!Buffer.from(sealed).includes('customers.csv') && !Buffer.from(sealed).includes('Acme Ltd'), 'nothing readable in it');
  assert.deepEqual(w.seenErrors.filter((x) => !/not your password|Cancelled/.test(x)), [], 'no other error showed');
});
