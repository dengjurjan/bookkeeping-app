// MI-113: the tax return screens the earlier tests left out, through the real screens and the real engine: the Documents step (a W-2 and an unsupported form picked as
// files), Business income (1099-NEC), Investments & gifts (a stock gift), the answers on Payments, and the report's other two downloads. A person who may not change
// the return is offered none of the controls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, btn, type Flow } from './flow.tsx';
import { it as pdfIt, pdfOf, w2Page } from '../../engine/test/tax-docs-fixtures.ts';

const step = async (w: Flow, label: string) => w.user.click(await screen.findByText(label, { selector: 'span' }).then((x) => x.closest('button')!));
const facts = () => api<any[]>('GET', '/api/tax-return/facts');
const pick = async (w: Flow, ...files: File[]) => w.user.upload(document.querySelector('input[type=file]') as HTMLInputElement, files);
const pdfFile = async (name: string, items: any[]) => new File([new Uint8Array(await pdfOf(items))], name, { type: 'application/pdf' });

test('Documents: a W-2 and an unsupported form are picked, the screen says what was read and what blocks, the engine holds them unconfirmed, a file that is not a PDF is refused in words', async (t) => {
  const w = await start(t, { taxYear: 2025 });
  await api('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' });
  await step(w, 'Documents');
  await shown(/Pick tax forms from this computer/);
  await pick(w, await pdfFile('made-up w2.pdf', w2Page()), await pdfFile('made-up k.pdf', [pdfIt('Payment Card and Third Party Network Transactions', 200, 740), pdfIt('Form 1099-K', 300, 720)]));
  assert.ok((await screen.findAllByText(/waiting for your confirmation on the Review step/)).length >= 1);
  await shown(/Form not computed here/);
  const list = screen.getByRole('table');
  await within(list).findByText('made-up w2.pdf');
  await within(list).findByText('W-2');
  const fs = await facts();
  assert.ok(fs.length > 3 && fs.every((f) => !f.confirmed), 'everything read waits for a person');
  assert.ok(fs.some((f) => f.key === 'w2.0.box1' && f.value === '52000.00'));
  const docs = await api<any[]>('GET', '/api/tax-return/documents');
  assert.deepEqual(docs.map((d) => d.kind).sort(), ['unsupported', 'w2']);
  const blockers = await api<any[]>('GET', '/api/tax-return/blockers');
  assert.deepEqual(blockers.map((b) => [b.form, b.open]), [['Form 1099-K', true]]);
  // the banner on Results says what is left out, and the engine agrees nothing is counted
  await step(w, 'Results');
  await shown(/values? read from documents (is|are) not confirmed and left out/);
  assert.equal((await api<any>('POST', '/api/tax/return-report', { signIns: {} })).calculation.lines.find((l: any) => l.key === '1a')?.value ?? '0', '0');
  // not a PDF: the engine's refusal reaches the person
  await step(w, 'Documents');
  await pick(w, new File([new Uint8Array([1, 2, 3, 4])], 'notes.pdf', { type: 'application/pdf' }));
  await waitFor(() => { if (!screen.queryByText(/notes\.pdf/)) throw new Error('no line for notes.pdf'); });
  const line = screen.getAllByText(/notes\.pdf/).map((x) => x.closest('li')?.textContent ?? '').find(Boolean) ?? '';
  assert.match(line, /^notes\.pdf: \S+ \S+ \S+/);
  assert.doesNotMatch(line, /values? read/);
  assert.equal((await api<any[]>('GET', '/api/tax-return/documents')).length, 2, 'the refused file was not kept');
  assert.ok(w.seenErrors.every((x) => /not confirmed and left out/.test(x)), `a refused file is shown beside the file, not as a banner: ${JSON.stringify(w.seenErrors)}`);
});

test('Business income, Investments & gifts and Payments: what is typed is saved as confirmed facts, shows in the lists, and can be removed', async (t) => {
  const w = await start(t, { taxYear: 2025 });
  await api('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' });
  await step(w, 'Business income');
  await w.user.type(await screen.findByLabelText('1099-NEC box 1 amount'), '12000');
  await w.user.click(btn('Add 1099-NEC'));
  await shown('1099-NEC #1');
  let fs = await facts();
  assert.deepEqual(fs.filter((f) => f.key.startsWith('nec.')).map((f) => [f.key, f.value, f.confirmed]).sort(), [['nec.0.box1', '12000', true], ['nec.0.owner', 'taxpayer', true]]);
  await w.user.click(await screen.findByLabelText('Remove 1099-NEC #1'));
  await waitFor(async () => { if ((await facts()).some((f) => f.key.startsWith('nec.'))) throw new Error('still there'); });
  await waitFor(() => { if (screen.queryByText('1099-NEC #1')) throw new Error('still listed'); });
  // a stock gift
  await step(w, 'Investments & gifts');
  await w.user.type(await screen.findByLabelText('Charity'), 'Made-up Charity');
  await w.user.type(screen.getByLabelText('Ticker'), 'ABC');
  await w.user.type(screen.getByLabelText('Shares'), '10');
  await w.user.click(btn('Add stock gift'));
  await shown('Made-up Charity');
  fs = await facts();
  assert.deepEqual(fs.filter((f) => f.key.startsWith('donation.0.')).map((f) => f.key).sort(), ['donation.0.org', 'donation.0.shares', 'donation.0.ticker', 'donation.0.type']);
  await shown(/Fair market value of all the gifted shares/);
  await w.user.click(await screen.findByLabelText('Remove gift to Made-up Charity'));
  await waitFor(async () => { if ((await facts()).some((f) => f.key.startsWith('donation.'))) throw new Error('still there'); });
  // an answer on Payments: saved on leaving the field, confirmed, shown as saved
  await step(w, 'Payments & withholding');
  const field = await screen.findByLabelText(/Estimated tax payments & other payments/);
  await w.user.type(field, '1500');
  await w.user.tab();
  await waitFor(async () => { if (!(await facts()).some((f) => f.key === 'payments.estimated' && f.value === '1500' && f.confirmed)) throw new Error('not saved'); });
  await shown('saved');
  assert.ok(w.seenErrors.every((x) => /^Needs your answer/.test(x)), `only the unanswered-question notice may have shown: ${JSON.stringify(w.seenErrors)}`);
});

test('the report: the lines and facts spreadsheets download as files with their own names and the engine\'s lines', async (t) => {
  const w = await start(t, { taxYear: 2025 });
  await api('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' });
  await api('PUT', '/api/tax-return/facts', { key: 'w2.0.box1', value: '60000', note: '=cmd|x' });
  await step(w, 'Results');
  await w.user.click(await screen.findByText('Lines (spreadsheet)', { selector: 'button' }));
  await waitFor(() => { if (!w.downloads.length) throw new Error('no download'); });
  assert.equal(w.downloads[0]!.name, 'tax-return-2025-lines.csv');
  assert.match(await w.downloads[0]!.blob.text(), /1a/);
  await w.user.click(screen.getByText('Facts (spreadsheet)', { selector: 'button' }));
  await waitFor(() => { if (w.downloads.length < 2) throw new Error('no second download'); });
  assert.equal(w.downloads[1]!.name, 'tax-return-2025-facts.csv');
  const csv = await w.downloads[1]!.blob.text();
  assert.match(csv, /w2\.0\.box1/);
  assert.doesNotMatch(csv, /(^|,)"?=cmd/m, 'a note that looks like a formula is made safe');
  assert.deepEqual(w.seenErrors, []);
});

test('a viewer on the return: no way to pick documents, add a 1099-NEC or a gift, and the engine refuses the same', async (t) => {
  const w = await start(t, { taxYear: 2025 });
  await api('PUT', '/api/tax-return/filing-status', { filingStatus: 'single' });
  await w.addUser('vera', 'viewer');
  await w.asUser('vera');
  await step(w, 'Documents');
  await shown(/Pick tax forms from this computer/);
  assert.equal(screen.queryByText('Pick documents…'), null);
  assert.equal(document.querySelector('input[type=file]'), null);
  await step(w, 'Business income');
  await shown('Form 1099-NEC');
  assert.equal(screen.queryByText('Add 1099-NEC'), null);
  await step(w, 'Investments & gifts');
  await shown('Stock given to charity');
  assert.equal(screen.queryByText('Add stock gift'), null);
  const refused = await api('POST', '/api/tax-return/documents', { filename: 'x.pdf', contentBase64: 'AAAA' }).catch((e) => e.code);
  assert.equal(refused, 'forbidden');
  assert.equal(await api('PUT', '/api/tax-return/facts', { key: 'w2.0.box1', value: '1', note: '' }).catch((e) => e.code), 'forbidden');
});
