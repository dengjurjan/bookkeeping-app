// MI-113: the mail intake screens the earlier test left out, through the real screens and engine over a company file filled by the real capture rules: the Review tab
// (held items by sender, trust a sender, mark not financial, confirm with a chosen type; nothing is guessed), the Senders tab (add, change and remove a rule), the
// Documents tab (set a type, mark a flagged item done), and a bookkeeper who is not the connector (no Review or Senders, and the engine refuses what is not offered).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { screen, waitFor, within } from '@testing-library/react';
import { api } from '../src/api.ts';
import { start, shown, gone, btn, type Flow } from './flow.tsx';
import { fillHeld } from './mail-fixture.ts';

const begin = async (t: any, release = false) => {
  process.env.BOOKS_NO_AI = '1';
  t.after(() => { delete process.env.BOOKS_NO_AI; });
  let box = { mailboxId: '' };
  const w = await start(t, { seedLater: async (ws) => { box = await fillHeld(ws, { release }); } });
  return { w, box };
};
const toMail = async (w: Flow, tab: string) => {
  await w.user.click((await screen.findAllByTitle(/^Ingestion/))[0]!);
  await w.user.click(await screen.findByRole('tab', { name: new RegExp(`^${tab}`) }));
};
const captures = async () => (await api<any[]>('GET', '/api/mail/documents').catch(() => [])) as any[];
const held = async (box: string) => (await api<any>('GET', `/api/mail/mailboxes/${box}/held`)).bySender as any[];
const group = (sender: string) => screen.getByText(sender, { selector: 'span.muted' }).closest('.mailgroup') as HTMLElement;

test('Review: held items are grouped by sender; one is marked not financial, a sender is trusted, the rest are confirmed with a type the person chooses', async (t) => {
  const { w, box } = await begin(t);
  await toMail(w, 'Review');
  await shown('Review held items');
  await screen.findByText('billing@vendor.test');
  const before = await held(box.mailboxId);
  assert.deepEqual(before.map((g) => [g.sender, g.items.length]).sort(), [['bank@example.test', 1], ['billing@other.test', 1], ['billing@vendor.test', 2]]);
  assert.ok(before.every((g) => g.items.every((i: any) => i.state === 'held')), 'nothing is released yet');
  // open the vendor group, choose one of its two items, and mark it not financial
  await w.user.click(within(group('billing@vendor.test')).getByLabelText('Show items'));
  await w.user.click(await screen.findByLabelText('Choose inv-1002.pdf'));
  await screen.findByText('1 selected', { selector: 'b' });
  const bar = document.querySelector('.mailbar') as HTMLElement;
  await w.user.click(within(bar).getByLabelText('Not financial'));
  await waitFor(async () => { if ((await held(box.mailboxId)).find((g) => g.sender === 'billing@vendor.test').items.length !== 1) throw new Error('still two'); });
  assert.equal((await captures()).some((c) => c.document?.filename === 'inv-1002.pdf'), false, 'a rejected item is not among the documents');
  // trust the sender: its mark shows and the engine keeps the rule
  await w.user.click(within(group('billing@vendor.test')).getByLabelText('Trust this sender'));
  await within(group('billing@vendor.test')).findByText('Trusted');
  assert.deepEqual((await api<any[]>('GET', `/api/mail/mailboxes/${box.mailboxId}/senders`)).map((s) => [s.address, s.rule]), [['billing@vendor.test', 'trusted']]);
  // confirm the statement's sender group: no type, no button; the type chosen is the type kept
  await w.user.click(within(group('bank@example.test')).getByLabelText('Confirm all 1'));
  const dlg = await screen.findByRole('dialog');
  assert.equal((within(dlg).getByText('Confirm 1', { selector: 'button' }) as HTMLButtonElement).disabled, true, 'Books does not guess the type');
  await w.user.click(within(dlg).getByLabelText('Statement'));
  await w.user.click(within(dlg).getByText('Confirm 1', { selector: 'button' }));
  await shown(/1 confirmed as statement and sent to the bookkeepers\./);
  const docs = await captures();
  const stmt = docs.find((c) => c.document?.filename === 'stmt.pdf');
  assert.deepEqual([stmt.state, stmt.kind], ['released', 'statement']);
  assert.equal(docs.find((c) => c.document?.filename === 'inv-1001.pdf')?.state ?? 'held', 'held', 'the other items are untouched');
  await gone('bank@example.test');
  assert.deepEqual(w.seenErrors, []);
});

test('Senders: a rule is added, changed to never capture and removed after asking; the engine holds each step', async (t) => {
  const { w, box } = await begin(t);
  await toMail(w, 'Senders');
  await shown(/No sender has a rule yet/);
  await w.user.type(screen.getByLabelText('Sender address'), 'Vendor@Mail.Test');
  await w.user.click(screen.getByLabelText('Never capture', { selector: 'button' }));
  await w.user.click(screen.getByLabelText('Save rule'));
  await shown('vendor@mail.test');
  assert.deepEqual((await api<any[]>('GET', `/api/mail/mailboxes/${box.mailboxId}/senders`)).map((s) => [s.address, s.rule]), [['vendor@mail.test', 'never']]);
  await w.user.click(screen.getByLabelText('Change rule to trusted'));
  await waitFor(async () => { if ((await api<any[]>('GET', `/api/mail/mailboxes/${box.mailboxId}/senders`))[0].rule !== 'trusted') throw new Error('not changed'); });
  await w.user.click(await screen.findByLabelText('Remove rule'));
  await w.user.click(await within(document.querySelector('dialog[open]') as HTMLElement).findByText('Remove', { selector: 'button' }));
  await waitFor(async () => { if ((await api<any[]>('GET', `/api/mail/mailboxes/${box.mailboxId}/senders`)).length) throw new Error('not removed'); });
  await shown(/No sender has a rule yet/);
  assert.deepEqual(w.seenErrors, []);
});

test('Documents: a released item of unknown type is typed by a person; a flagged item stays under Needs attention until marked done', async (t) => {
  const { w } = await begin(t, true);
  await toMail(w, 'Documents');
  const row = (await screen.findByText('stmt.pdf')).closest('tr')!;
  assert.equal((await captures()).find((c) => c.document?.filename === 'stmt.pdf').kind, 'unknown');
  await w.user.click(within(row).getByText('Set type', { selector: 'button' }));
  const dlg = await screen.findByRole('dialog');
  await w.user.click(within(dlg).getByLabelText('Receipt'));
  await w.user.click(within(dlg).getByText('Set type', { selector: 'button' }));
  await waitFor(async () => { if ((await captures()).find((c) => c.document?.filename === 'stmt.pdf').kind !== 'receipt') throw new Error('not typed'); });
  // the link-only item is listed as needing attention, and Mark done takes it off the list
  const need = (await screen.findByText('billing.other.test')).closest('tr')!;
  within(need).getByText('Link only');
  await w.user.click(within(need).getByLabelText('Mark done'));
  // the type is still unknown, so the dialog offers to mark it done with or without one; without is allowed
  const done = await screen.findByRole('dialog');
  within(done).getByText('You can also say what this is, so the email is filed by its type.');
  await w.user.click(within(done).getByText('Mark done without a type', { selector: 'button' }));
  await waitFor(async () => { if (!(await captures()).find((c) => c.flag === 'link_only').flagResolvedAt) throw new Error('not resolved'); });
  await waitFor(() => { if (screen.queryByText('billing.other.test')) throw new Error('still listed'); });
  assert.deepEqual(w.seenErrors, []);
});

test('a bookkeeper who is not the connector sees Documents only, and the engine refuses the Review and Senders calls they are not offered', async (t) => {
  const { w, box } = await begin(t, true);
  await w.addUser('bea', 'bookkeeper');
  await w.asUser('bea');
  await w.user.click((await screen.findAllByTitle(/^Ingestion/))[0]!);
  await screen.findByRole('tab', { name: /^Documents/ });
  assert.equal(screen.queryByRole('tab', { name: /^Review/ }), null);
  assert.equal(screen.queryByRole('tab', { name: /^Senders/ }), null);
  await shown('Captured documents');
  const codes = [
    await api('GET', `/api/mail/mailboxes/${box.mailboxId}/held`).catch((e) => e.code),
    await api('GET', `/api/mail/mailboxes/${box.mailboxId}/senders`).catch((e) => e.code),
    await api('POST', `/api/mail/mailboxes/${box.mailboxId}/senders`, { address: 'x@y.test', rule: 'trusted' }).catch((e) => e.code),
  ];
  assert.deepEqual(codes, ['forbidden', 'forbidden', 'forbidden']);
  void btn;
});
