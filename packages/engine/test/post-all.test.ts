// "Post all": every draft goes through exactly the checks of posting one, each on its own; one that cannot be posted stays a draft and is reported.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/db.ts';
import { createService } from '../src/service.ts';

function setup() {
  const svc = createService(openDb(':memory:'), { today: () => '2026-06-15' });
  const id = (c: string) => svc.listAccounts().find((a) => a.code === c)!.id;
  const draft = (date: string, amt: string, memo: string) => svc.createDraft({ date, memo, lines: [
    { accountId: id('1000'), debit: amt, credit: '0' }, { accountId: id('4000'), debit: '0', credit: amt }] });
  return { svc, id, draft };
}

test('posts every draft, oldest date first, and numbers follow', () => {
  const { svc, draft } = setup();
  draft('2026-05-20', '30', 'c'); draft('2026-05-01', '10', 'a'); draft('2026-05-10', '20', 'b');
  const r = svc.postAllDrafts();
  assert.deepEqual(r.posted.map((p) => [p.memo, p.number]), [['a', 1], ['b', 2], ['c', 3]]);
  assert.equal(r.skipped.length, 0);
  assert.equal(svc.listEntries('draft').length, 0);
  assert.equal(svc.listEntries('posted').length, 3);
});

test('a draft in a closed period stays a draft with its reason, and the others are still posted', () => {
  const { svc, draft } = setup();
  svc.closePeriod('2026-04'); // closing is refused while a draft is dated in the month, so the month closes first and the draft is made after
  const late = draft('2026-04-10', '10', 'closed month'); draft('2026-05-10', '20', 'open month');
  const r = svc.postAllDrafts();
  assert.deepEqual(r.posted.map((p) => p.memo), ['open month']);
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0]!.id, (late as any).id);
  assert.match(r.skipped[0]!.reason, /closed/i);
  assert.equal(svc.loadEntry((late as any).id).status, 'draft');
});

test('a draft that is not balanced is left alone and named', () => {
  const { svc, id, draft } = setup();
  draft('2026-05-01', '10', 'fine');
  const bad = svc.createDraft({ date: '2026-05-02', memo: 'off', lines: [
    { accountId: id('1000'), debit: '10', credit: '0' }, { accountId: id('4000'), debit: '0', credit: '9' }] });
  const r = svc.postAllDrafts();
  assert.equal(r.posted.length, 1);
  assert.equal(r.skipped[0]!.id, (bad as any).id);
  assert.match(r.skipped[0]!.reason, /balanced/i);
});

test('with no drafts it does nothing, and posting twice is harmless', () => {
  const { svc, draft } = setup();
  assert.deepEqual(svc.postAllDrafts(), { posted: [], skipped: [] });
  draft('2026-05-01', '10', 'a');
  assert.equal(svc.postAllDrafts().posted.length, 1);
  assert.equal(svc.postAllDrafts().posted.length, 0);
  assert.equal(svc.listEntries('posted').length, 1);
});

test('"which drafts could post" counts exactly the ones Post all would post', () => {
  const { svc, id, draft } = setup();
  svc.closePeriod('2026-04');
  draft('2026-04-10', '10', 'closed month');
  svc.createDraft({ date: '2026-05-02', memo: 'off', lines: [{ accountId: id('1000'), debit: '10', credit: '0' }, { accountId: id('4000'), debit: '0', credit: '9' }] });
  assert.equal(svc.postableDrafts().count, 0, 'none of these can post, so the button stays disabled');
  const ok = draft('2026-05-03', '5', 'fine');
  assert.deepEqual(svc.postableDrafts(), { count: 1, ids: [(ok as any).id] });
  assert.equal(svc.postAllDrafts().posted.length, 1);
  assert.equal(svc.postableDrafts().count, 0);
});

test('posting chosen drafts leaves every other draft alone, and naming none posts none', () => {
  const { svc, draft } = setup();
  const a = draft('2026-05-01', '10', 'a') as { id: string }; draft('2026-05-02', '20', 'b');
  assert.deepEqual(svc.postChosenDrafts({ ids: [] }).posted, []);
  assert.throws(() => svc.postChosenDrafts({}), /not valid/, 'no list is not "all of them"');
  assert.deepEqual(svc.postChosenDrafts({ ids: [a.id, 'unknown'] }).posted.map((p) => p.memo), ['a']);
  assert.deepEqual(svc.listEntries('draft').map((e) => e.memo), ['b']);
});
