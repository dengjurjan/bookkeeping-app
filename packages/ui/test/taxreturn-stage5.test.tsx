// MI-110 through the real screens and the real engine: the state step, what blocks a return and how it is set aside, documents grouped on the review step with
// what the reading said, the what-if and the report download. A person who may not change the return is offered no way to set anything aside.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, btn, type Flow } from './flow.tsx';
import { it as pdfIt, pdfOf } from '../../engine/test/tax-docs-fixtures.ts';

const step = async (w: Flow, label: string) => w.user.click(await screen.findByText(label, { selector: 'span' }).then((x) => x.closest('button')!));
const report = () => api<any>('POST', '/api/tax/return-report', { signIns: {} });
const send = async (name: string, bytes: Buffer) => api<any>('POST', '/api/tax-return/documents', { filename: name, contentBase64: bytes.toString('base64') });
const intPdf = () => pdfOf([pdfIt('Form 1099-INT', 300, 740), pdfIt('1 Interest income', 290, 700), pdfIt('$ 250.00', 330, 690), pdfIt('3 Interest on U.S. Savings Bonds', 290, 660), pdfIt('$ 40.00', 330, 650), pdfIt('4 Federal income tax withheld', 290, 620), pdfIt('0.00', 330, 610)]);

test('the state step: the answer makes a blocker the person sets aside with a reason; Home says what blocks; the engine holds the same', async (t) => {
  const w = await start(t, { taxYear: 2025 });
  await api('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' });
  await step(w, 'State return');
  await shown(/Needs your answer: the return is incomplete without it/);
  await shown(/does not say whether a state taxes your income either/);
  await w.user.click(screen.getAllByRole('combobox')[0]!);
  await w.user.click(await screen.findByRole('option', { name: 'Ohio' }));
  await waitFor(async () => { if (!(await api<any[]>('GET', '/api/tax-return/facts')).some((f) => f.key === 'taxpayer.state' && f.value === 'OH')) throw new Error('not saved'); });
  await shown('State return: Ohio');
  assert.equal((await report()).steps.find((s: any) => s.id === 'state').state, 'warn');
  // the reason must be given in words before the button works
  const set = btn('Set aside') as HTMLButtonElement;
  assert.ok(set.disabled, 'no reason, no button');
  await w.user.type(screen.getByLabelText('Reason for setting aside State return: Ohio'), 'short');
  assert.ok((btn('Set aside') as HTMLButtonElement).disabled, 'under ten characters is not a reason');
  await w.user.clear(screen.getByLabelText('Reason for setting aside State return: Ohio'));
  await w.user.type(screen.getByLabelText('Reason for setting aside State return: Ohio'), 'filed in the state software');
  await w.user.click(btn('Set aside'));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/tax-return/blockers'))[0].open) throw new Error('still open'); });
  const b = (await api<any[]>('GET', '/api/tax-return/blockers'))[0];
  assert.deepEqual([b.closedHow, b.closedReason], ['set_aside', 'filed in the state software']);
  assert.equal((await report()).steps.find((s: any) => s.id === 'state').state, 'done');
  assert.deepEqual(w.seenErrors, ['Needs your answer: the return is incomplete without it.'], 'only the unanswered question was ever flagged');
});

test('review: values are grouped by their document with what the reading said; an amount in a box that is not applied blocks, is shown, and counts only after it is set aside', async (t) => {
  const w = await start(t, { taxYear: 2025 });
  await api('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' });
  const r = await send('made-up interest.pdf', await intPdf());
  assert.deepEqual([r.kind, r.stored, r.blockers], ['1099-int', ['int.0.box1', 'int.0.box4'], 1]);
  await w.reload();
  await step(w, 'Review extracted data');
  await shown('made-up interest.pdf');
  await shown(/The documents themselves are not kept in this file/);
  await shown('Form 1099-INT box 3');
  await shown(/Box 3 \(interest on U\.S\. savings bonds and Treasury obligations\) shows 40\.00/);
  assert.equal((await report()).calculation.lines.find((l: any) => l.key === '2b').value, '0', 'unconfirmed: not counted');
  await w.user.click(screen.getByLabelText(/Confirm all 2 values from made-up interest\.pdf/));
  await waitFor(async () => { if ((await api<any[]>('GET', '/api/tax-return/facts')).some((f) => !f.confirmed)) throw new Error('not confirmed'); });
  const rep = await report();
  assert.equal(rep.calculation.lines.find((l: any) => l.key === '2b').value, '250.00');
  assert.equal(rep.calculation.nothingBlocks, false, 'confirmed values do not clear a blocker');
  await step(w, 'Home');
  await shown(/1 open blocker\./);
  await step(w, 'Review extracted data');
  await w.user.type(await screen.findByLabelText('Reason for setting aside Form 1099-INT box 3'), 'amount is zero in reality, misread');
  await w.user.click(btn('Set aside'));
  await waitFor(async () => { if ((await report()).calculation.blockers.some((x: any) => x.open)) throw new Error('still open'); });
  await shown(/Set aside by a person \(1\)/);
  assert.deepEqual(w.seenErrors, []);
});

test('results: the what-if is labelled, moves lines and saves nothing; the report downloads with its blockers and says it is not a return', async (t) => {
  const w = await start(t, { taxYear: 2025 });
  await api('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' });
  await api('PUT', '/api/tax-return/facts', { key: 'w2.0.box1', value: '60000', note: '' });
  await step(w, 'Results');
  await w.user.type(await screen.findByLabelText('What-if fact'), 'w2.0.box1');
  await w.user.type(screen.getByLabelText('What-if value'), '80000');
  await w.user.click(btn('Add to what-if'));
  await w.user.click(btn('Work it out'));
  const region = await screen.findByRole('region', { name: 'What-if result' });
  await within(region).findByText(/WHAT-IF: nothing was saved and this is not your return/);
  const row = within(region).getByText('1a', { selector: 'td' }).closest('tr')!;
  assert.match(row.textContent!, /60,000\.00.*80,000\.00.*20,000\.00/);
  assert.equal((await api<any[]>('GET', '/api/tax-return/facts'))[0].value, '60000', 'nothing was saved');
  // a refused trial shows the engine's reason and no result
  await w.user.click(btn('Clear'));
  await w.user.type(screen.getByLabelText('What-if fact'), 'made.up'); await w.user.type(screen.getByLabelText('What-if value'), '1');
  await w.user.click(btn('Add to what-if')); await w.user.click(btn('Work it out'));
  await shown(/The calculation does not read this fact/);
  assert.equal(screen.queryByRole('region', { name: 'What-if result' }), null);
  // the report
  await w.user.click(screen.getByText('Everything (JSON)', { selector: 'button' }));
  await waitFor(() => { if (!w.downloads.length) throw new Error('no download'); });
  const snap = JSON.parse(await w.downloads[w.downloads.length - 1]!.blob.text());
  assert.match(snap.status, /NOT A FILING-READY RETURN/);
  assert.equal(snap.facts[0].key, 'w2.0.box1');
});

test('a person who may not change the return is offered no way to set a blocker aside', async (t) => {
  const w = await start(t, { taxYear: 2025 });
  await api('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' });
  await send('made-up interest.pdf', await intPdf());
  const id = (await api<any[]>('GET', '/api/tax-return/blockers'))[0].id;
  await w.addUser('vera', 'viewer');
  await w.asUser('vera');
  await step(w, 'Review extracted data');
  await shown('Form 1099-INT box 3');
  assert.equal(screen.queryAllByLabelText(/Reason for setting aside/).length, 0);
  assert.equal(await api('POST', '/api/tax-return/blockers/set-aside', { id, reason: 'a reason that is long enough' }).catch((e) => e.code), 'forbidden');
});
