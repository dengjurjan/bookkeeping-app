// Every visible label names its field for a screen reader (labels.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import './harness.tsx';
import { tieLabels } from '../src/labels.ts';

const page = (html: string) => { document.body.innerHTML = html; tieLabels(); return document.body; };
const nameOf = (el: Element) => { const id = el.id; return id ? document.querySelector(`label[for="${id}"]`)?.textContent ?? null : null; };

test('a label above its field names it, also when the field sits inside a wrapper', () => {
  const b = page('<div><label class="f">Sign-in name</label><span><input id="" /></span></div><div><label>Notes</label><textarea></textarea></div><div><label>Role</label><div role="combobox"></div></div>');
  assert.equal(nameOf(b.querySelector('input')!), 'Sign-in name');
  assert.equal(nameOf(b.querySelector('textarea')!), 'Notes');
  assert.equal(nameOf(b.querySelector('[role=combobox]')!), 'Role');
});

test('each label takes its own field, in order, and never a field in another block', () => {
  const b = page('<div><label>One</label><input /></div><div><label>Two</label></div><div><input /></div>');
  const inputs = b.querySelectorAll('input');
  assert.equal(nameOf(inputs[0]!), 'One');
  assert.equal(nameOf(inputs[1]!), null, 'a field in a different block is not taken by a label with no field of its own');
  const c = page('<div><label>First</label><input /><label>Second</label><input /></div>');
  const two = c.querySelectorAll('input');
  assert.equal(nameOf(two[0]!), 'First'); assert.equal(nameOf(two[1]!), 'Second');
});

test('labels that already work are left alone', () => {
  const b = page('<div><label for="a">Has for</label><input id="a" /></div><div><label>Wraps <input /></label></div><div><label>Named already</label><input aria-label="Own name" /></div>');
  assert.equal(b.querySelector('label[for="a"]')!.getAttribute('for'), 'a');
  assert.equal(b.querySelectorAll('label[for]').length, 1, 'only the one that had a for');
  assert.equal(b.querySelectorAll('input')[2]!.id, '', 'a field with its own name is not renamed');
});

test('running it again ties nothing new, and checkboxes and hidden fields are not taken', () => {
  const b = page('<div><label>Agree</label><input type="checkbox" /><input type="hidden" /><input /></div>');
  assert.equal(nameOf(b.querySelector('input:not([type])')!), 'Agree', 'the text field after the checkbox');
  assert.equal(tieLabels(), 0);
});
