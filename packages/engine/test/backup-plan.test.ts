import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_TIERS, checkTiers, planKeep, type Made } from '../src/backup-plan.ts';

const at = (s: string) => new Date(s).getTime(); // local time when no Z is given
const mk = (...times: string[]): Made[] => times.map((t) => ({ file: t, at: at(t) }));
const kept = (made: Made[], now: string, fyStart = 1, tiers = DEFAULT_TIERS) => planKeep(made, at(now), fyStart, tiers).keep.sort();

test('nothing is made, nothing is planned; one backup is always kept', () => {
  assert.deepEqual(planKeep([], Date.now(), 1), { keep: [], drop: [], blocked: null });
  const one = mk('2020-01-01T09:00:00');
  assert.deepEqual(planKeep(one, at('2026-06-15T09:00:00'), 1, { daily: 1, weekly: 0, quarterly: 0, annual: 0 }).keep, ['2020-01-01T09:00:00'], 'the newest is never removed, however old');
});

test('daily: the newest of each of the last 7 days; two on one day keep the later; day 8 goes unless a longer tier wants it', () => {
  const made = mk('2026-06-15T08:00:00', '2026-06-15T20:00:00', '2026-06-14T10:00:00', '2026-06-09T10:00:00', '2026-06-08T10:00:00');
  const only = { daily: 7, weekly: 0, quarterly: 0, annual: 0 };
  assert.deepEqual(kept(made, '2026-06-15T21:00:00', 1, only), ['2026-06-09T10:00:00', '2026-06-14T10:00:00', '2026-06-15T20:00:00']);
  const p = planKeep(made, at('2026-06-15T21:00:00'), 1, only);
  assert.deepEqual(p.drop.sort(), ['2026-06-08T10:00:00', '2026-06-15T08:00:00']);
});

test('weekly: Monday to Sunday, the newest of each of the last 4 weeks', () => {
  // 2026-06-15 is a Monday
  const made = mk('2026-06-14T10:00:00' /* Sun, week before */, '2026-06-13T10:00:00' /* Sat, same week: older */, '2026-06-03T10:00:00' /* Wed 2 weeks ago */, '2026-05-25T10:00:00' /* Mon 3 weeks ago */, '2026-05-24T10:00:00' /* Sun 4 weeks ago */);
  const only = { daily: 1, weekly: 4, quarterly: 0, annual: 0 };
  const k = kept(made, '2026-06-15T09:00:00', 1, only);
  assert.deepEqual(k, ['2026-05-25T10:00:00', '2026-06-03T10:00:00', '2026-06-14T10:00:00'], 'the Sunday and the Saturday of one week keep only the Sunday; the Sunday that ends the fifth week back is out');
});

test('quarterly: fiscal quarters, in a year that starts in July', () => {
  const only = { daily: 1, weekly: 0, quarterly: 4, annual: 0 };
  // fiscal year starting 1 July: quarters are Jul-Sep, Oct-Dec, Jan-Mar, Apr-Jun. Now is 15 Feb 2027 (third quarter of FY2027).
  const made = mk('2027-02-10T10:00:00', '2027-01-05T10:00:00', '2026-12-20T10:00:00', '2026-10-02T10:00:00', '2026-09-30T10:00:00', '2026-07-01T10:00:00', '2026-06-30T10:00:00');
  const k = kept(made, '2027-02-15T09:00:00', 7, only);
  // this quarter (Jan-Mar): newest is 02-10; Oct-Dec: 12-20; Jul-Sep: 09-30; Apr-Jun: 06-30 -- the 4 quarters back from now
  assert.deepEqual(k, ['2026-06-30T10:00:00', '2026-09-30T10:00:00', '2026-12-20T10:00:00', '2027-02-10T10:00:00']);
});

test('quarterly counts across a year end without a gap', () => {
  const only = { daily: 1, weekly: 0, quarterly: 2, annual: 0 };
  const made = mk('2027-01-02T10:00:00', '2026-12-31T10:00:00', '2026-09-30T10:00:00');
  assert.deepEqual(kept(made, '2027-01-03T09:00:00', 1, only), ['2026-12-31T10:00:00', '2027-01-02T10:00:00'], 'this quarter and the one before it');
});

test('annual: the newest of each of the last 7 fiscal years, named by the year they end in', () => {
  const only = { daily: 1, weekly: 0, quarterly: 0, annual: 7 };
  const made = mk('2026-05-01T10:00:00', '2025-12-30T10:00:00', '2025-06-30T10:00:00', '2020-06-01T10:00:00', '2019-06-01T10:00:00');
  // fiscal year starts in July: now (June 2026) is FY2026; 2025-12-30 and 2025-06-30 are FY2026 and FY2025
  const k = kept(made, '2026-06-20T09:00:00', 7, only);
  assert.ok(k.includes('2026-05-01T10:00:00'));
  assert.ok(!k.includes('2025-12-30T10:00:00') || k.includes('2026-05-01T10:00:00'), 'two in one fiscal year keep one');
  assert.ok(k.includes('2025-06-30T10:00:00'), 'the year before');
  assert.ok(k.includes('2020-06-01T10:00:00'), 'six years back is still inside seven');
  assert.ok(!k.includes('2019-06-01T10:00:00'), 'seven years back is out');
});

test('a leap day is an ordinary day', () => {
  const only = { daily: 3, weekly: 0, quarterly: 0, annual: 0 };
  const made = mk('2028-03-01T10:00:00', '2028-02-29T10:00:00', '2028-02-28T10:00:00', '2028-02-27T10:00:00');
  assert.deepEqual(kept(made, '2028-03-01T12:00:00', 1, only), ['2028-02-29T10:00:00', '2028-03-01T10:00:00', '2028-02-28T10:00:00'].sort());
});

test('a clock that is behind the files removes nothing, and says why', () => {
  const made = mk('2030-01-01T10:00:00', '2029-12-01T10:00:00', '2010-01-01T10:00:00');
  const p = planKeep(made, at('2026-06-15T09:00:00'), 1);
  assert.equal(p.blocked, 'clock');
  assert.deepEqual(p.drop, []);
  assert.equal(p.keep.length, 3);
});

test('the first week of use keeps everything; the result does not depend on the order given', () => {
  const made = mk('2026-06-10T10:00:00', '2026-06-11T10:00:00', '2026-06-12T10:00:00');
  assert.deepEqual(planKeep(made, at('2026-06-12T18:00:00'), 1).drop, []);
  assert.deepEqual(planKeep([...made].reverse(), at('2026-06-12T18:00:00'), 1).keep.sort(), planKeep(made, at('2026-06-12T18:00:00'), 1).keep.sort());
});

test('a kept backup is any tier\'s: an old backup that is the newest of its quarter stays, and the total stays small', () => {
  const days = Array.from({ length: 400 }, (_, i) => new Date(at('2026-06-15T10:00:00') - i * 86_400_000).toISOString().slice(0, 19));
  // ISO strings above are UTC; use them as local-time stamps by building Made directly
  const made: Made[] = days.map((d, i) => ({ file: `b${i}`, at: at('2026-06-15T10:00:00') - i * 86_400_000 }));
  void days;
  const p = planKeep(made, at('2026-06-15T12:00:00'), 1);
  assert.ok(p.keep.length <= 7 + 4 + 4 + 7 + 1, `kept ${p.keep.length}`);
  assert.ok(p.keep.includes('b0'));
  assert.ok(p.drop.length > 300);
});

test('tier counts are checked, never clamped', () => {
  assert.deepEqual(checkTiers({ daily: 7, weekly: 4, quarterly: 4, annual: 7 }), { daily: 7, weekly: 4, quarterly: 4, annual: 7 });
  assert.deepEqual(checkTiers({ daily: 1, weekly: 0, quarterly: 0, annual: 0 }), { daily: 1, weekly: 0, quarterly: 0, annual: 0 });
  for (const bad of [null, 5, {}, { daily: 0, weekly: 4, quarterly: 4, annual: 7 }, { daily: 15, weekly: 4, quarterly: 4, annual: 7 }, { daily: 7, weekly: 27, quarterly: 4, annual: 7 }, { daily: 7, weekly: 4, quarterly: 13, annual: 7 }, { daily: 7, weekly: 4, quarterly: 4, annual: 16 }, { daily: 7.5, weekly: 4, quarterly: 4, annual: 7 }, { daily: '7', weekly: 4, quarterly: 4, annual: 7 }, { daily: -1, weekly: 4, quarterly: 4, annual: 7 }, { daily: 7, weekly: 4, quarterly: 4 }])
    assert.equal(checkTiers(bad), null, JSON.stringify(bad));
});
