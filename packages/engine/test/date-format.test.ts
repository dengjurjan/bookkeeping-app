// The company's date format is how dates are shown and typed; storage and the API stay ISO.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readTypedDate, showDate } from '../../shared/src/index.ts';

test('an ISO date is shown in each of the three company formats', () => {
  assert.equal(showDate('2026-05-09', 'YYYY-MM-DD'), '2026-05-09');
  assert.equal(showDate('2026-05-09', 'MM/DD/YYYY'), '05/09/2026');
  assert.equal(showDate('2026-05-09', 'DD/MM/YYYY'), '09/05/2026');
});

test('empty and non-ISO values are never turned into something else', () => {
  assert.equal(showDate('', 'MM/DD/YYYY'), '');
  assert.equal(showDate(null, 'MM/DD/YYYY'), '');
  assert.equal(showDate('today', 'MM/DD/YYYY'), 'today');
});

test('typed text is read in the company order, so 03/04 is the day the company means', () => {
  assert.equal(readTypedDate('03/04/2026', 'MM/DD/YYYY'), '2026-03-04');
  assert.equal(readTypedDate('03/04/2026', 'DD/MM/YYYY'), '2026-04-03');
  assert.equal(readTypedDate('2026-03-04', 'YYYY-MM-DD'), '2026-03-04');
  assert.equal(readTypedDate('3.4.2026', 'MM/DD/YYYY'), '2026-03-04');
});

test('text that is not a real date in that order is refused, never guessed', () => {
  assert.equal(readTypedDate('13/45/2026', 'MM/DD/YYYY'), null);
  assert.equal(readTypedDate('02/30/2026', 'MM/DD/YYYY'), null);
  assert.equal(readTypedDate('2026-03-04', 'MM/DD/YYYY'), null);
  assert.equal(readTypedDate('', 'MM/DD/YYYY'), null);
  assert.equal(readTypedDate('hello', 'DD/MM/YYYY'), null);
});

test('showing then typing round-trips in every format', () => {
  for (const f of ['YYYY-MM-DD', 'MM/DD/YYYY', 'DD/MM/YYYY']) assert.equal(readTypedDate(showDate('2026-12-31', f), f), '2026-12-31');
});
