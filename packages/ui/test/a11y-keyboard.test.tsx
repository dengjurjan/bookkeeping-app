// Phase E5, keyboard and ARIA patterns, one by one, on the program's own components (the screens are scanned in a11y-screens): dialogs, the confirmation box, the
// drop-down (Combobox), tab lists, menus, and a scan of the source for things no screen should do (positive tabindex, a click on something a keyboard cannot reach,
// a picture without alt text, a dialog that does not go through Modal) and of the page and CSS for motion and zoom.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { useState } from 'react';
import './harness.tsx';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { Modal } from '../src/Modal.tsx';
import { confirmBox } from '../src/Confirm.tsx';
import { Combobox } from '../src/Combobox.tsx';
import { Slideout } from '../src/Slideout.tsx';
import { useAccessibilityFixes } from '../src/Accessibility.tsx';
import { scan } from './a11y.ts';

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const key = (el: Element, k: string) => fireEvent.keyDown(el, { key: k, bubbles: true });
const escape = (d: Element) => fireEvent(d, new Event('cancel', { cancelable: true, bubbles: false })); // what a browser does for Escape on a modal dialog

function Opener({ dismissible = true, withField = false }: { dismissible?: boolean; withField?: boolean }) {
  const [open, setOpen] = useState(false);
  return <><button onClick={() => setOpen(true)}>Open it</button>
    {open && <Modal title="Edit customer" dismissible={dismissible} onClose={() => setOpen(false)}>
      {withField && <input aria-label="Name" autoFocus />}<button onClick={() => setOpen(false)}>Cancel</button></Modal>}</>;
}

test('a dialog is opened as a modal, has a name, closes on Escape and gives the keyboard back to its button', async () => {
  let modalCalls = 0;
  const proto = (HTMLDialogElement as any).prototype; const was = proto.showModal;
  proto.showModal = function (this: any) { modalCalls++; return was.call(this); };
  try {
    for (const withField of [false, true]) {
      render(<Opener withField={withField} />);
      const opener = screen.getByText('Open it'); opener.focus();
      fireEvent.click(opener); await pause(20);
      const d = document.querySelector('dialog')!;
      assert.ok(d.hasAttribute('open'), 'it is open');
      assert.equal(d.getAttribute('aria-modal'), 'true');
      assert.equal(d.getAttribute('aria-label'), 'Edit customer');
      assert.ok(document.querySelector('dialog h2')?.textContent === 'Edit customer', 'a visible heading too');
      assert.deepEqual(scan(d, 'dialog'), []);
      escape(d); await pause(20);
      assert.ok(!document.querySelector('dialog'), 'Escape closes it');
      assert.equal(document.activeElement, opener, withField ? 'with a field that took focus (autoFocus) the keyboard still goes back to the button' : 'the keyboard goes back to the button');
      cleanup();
    }
    assert.equal(modalCalls, 2, 'showModal (the browser traps the keyboard inside) and never show()');
  } finally { proto.showModal = was; }
});

test('a dialog that must not lose what was typed ignores Escape and offers its own Cancel', async () => {
  render(<Opener dismissible={false} />);
  fireEvent.click(screen.getByText('Open it')); await pause(20);
  const d = document.querySelector('dialog')!;
  const ev = new Event('cancel', { cancelable: true, bubbles: false }); fireEvent(d, ev); await pause(20);
  assert.ok(ev.defaultPrevented && document.querySelector('dialog'), 'Escape did nothing');
  assert.ok(!d.querySelector('button[aria-label=Close]'), 'no close cross');
  fireEvent.click(screen.getByText('Cancel')); await pause(20);
  assert.ok(!document.querySelector('dialog'));
  cleanup();
});

test('the confirmation box: Cancel has the keyboard, Escape means no, and the keyboard goes back', async () => {
  render(<button>Delete it</button>);
  const opener = screen.getByText('Delete it'); opener.focus();
  const answer = confirmBox('Delete this thing?'); await pause(30);
  const d = document.querySelector('dialog')!;
  assert.equal(d.getAttribute('aria-modal'), 'true'); assert.ok(d.getAttribute('aria-label'));
  assert.equal(document.activeElement?.textContent, 'Cancel', 'the safe choice has the keyboard');
  escape(d);
  assert.equal(await answer, false);
  await pause(30);
  assert.equal(document.activeElement, opener);
  cleanup();
});

test('the drop-down follows the combobox pattern: roles, expanded, active option, arrow keys, Enter, Escape', async () => {
  const seen: string[] = [];
  function Pick() { const [v, setV] = useState('b'); seen.push(v); return <Combobox ariaLabel="Account" value={v} onChange={setV} options={[{ value: 'a', label: 'Cash' }, { value: 'b', label: 'Sales', group: 'Income' }, { value: 'c', label: 'Archived', disabled: true }, { value: 'd', label: 'Rent' }]} />; }
  render(<Pick />);
  const box = screen.getByRole('combobox', { name: 'Account' });
  assert.equal(box.getAttribute('aria-expanded'), 'false');
  assert.equal(box.getAttribute('aria-controls'), null, 'nothing is controlled while the list is closed');
  assert.equal(box.getAttribute('aria-haspopup'), 'listbox');
  assert.equal(box.getAttribute('aria-autocomplete'), 'list');
  act(() => { (box as HTMLInputElement).focus(); }); await pause(20);
  assert.equal(box.getAttribute('aria-expanded'), 'true');
  const list = document.getElementById(box.getAttribute('aria-controls')!)!;
  assert.equal(list.getAttribute('role'), 'listbox');
  const options = [...list.querySelectorAll('[role=option]')];
  assert.equal(options.length, 4);
  assert.equal(options.filter((o) => o.getAttribute('aria-selected') === 'true').map((o) => o.textContent).join(), 'Sales');
  assert.ok(options.every((o) => o.id), 'every option has an id');
  assert.equal(box.getAttribute('aria-activedescendant'), options[1]!.id, 'the active option starts on the chosen one');
  key(box, 'ArrowDown');
  assert.equal(box.getAttribute('aria-activedescendant'), options[3]!.id, 'the arrow key skips the disabled option');
  key(box, 'ArrowUp'); key(box, 'ArrowUp');
  assert.equal(box.getAttribute('aria-activedescendant'), options[0]!.id);
  assert.equal(options[2]!.getAttribute('aria-disabled'), 'true');
  key(box, 'Enter'); await pause(20);
  assert.equal(seen[seen.length - 1], 'a', 'Enter chooses');
  assert.equal(box.getAttribute('aria-expanded'), 'false');
  // Escape closes and keeps the value; it does not reach the dialog around it
  act(() => { (box as HTMLInputElement).blur(); (box as HTMLInputElement).focus(); }); await pause(20);
  let reached = false; document.addEventListener('keydown', () => { reached = true; }, { once: true });
  const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }); box.dispatchEvent(esc); await pause(20);
  assert.equal(box.getAttribute('aria-expanded'), 'false'); assert.ok(esc.defaultPrevented); assert.equal(reached, false, 'Escape stopped here, so a dialog around the drop-down stays open');
  assert.equal(seen[seen.length - 1], 'a');
  cleanup();
});

function Fixes({ children }: { children: React.ReactNode }) { useAccessibilityFixes(); return <>{children}</>; }

test('a tab list has one Tab stop and the arrow keys, Home and End move between its tabs', async () => {
  function Tabs() { const [t, setT] = useState('a'); return <div role="tablist" aria-label="Show">{['a', 'b', 'c'].map((x) => <button key={x} role="tab" aria-selected={t === x} onClick={() => setT(x)}>{x.toUpperCase()}</button>)}</div>; }
  render(<Fixes><Tabs /></Fixes>); await pause(80);
  const tabs = screen.getAllByRole('tab');
  assert.deepEqual(tabs.map((x) => x.getAttribute('tabindex')), ['0', '-1', '-1']);
  tabs[0]!.focus(); key(tabs[0]!, 'ArrowRight'); await pause(80);
  assert.equal(document.activeElement, tabs[1]); assert.equal(tabs[1]!.getAttribute('aria-selected'), 'true');
  assert.deepEqual(tabs.map((x) => x.getAttribute('tabindex')), ['-1', '0', '-1'], 'the Tab stop follows the chosen tab');
  key(tabs[1]!, 'End'); await pause(20); assert.equal(document.activeElement, tabs[2]);
  key(tabs[2]!, 'ArrowRight'); await pause(20); assert.equal(document.activeElement, tabs[0], 'it wraps');
  key(tabs[0]!, 'ArrowLeft'); await pause(20); assert.equal(document.activeElement, tabs[2]);
  key(tabs[2]!, 'Home'); await pause(20); assert.equal(document.activeElement, tabs[0]);
  cleanup();
});

test('a side panel takes the keyboard when it opens, its tabs are tied to their panel, Escape closes it and the row gets the keyboard back', async () => {
  function Page() {
    const [open, setOpen] = useState(false); const [tab, setTab] = useState('one');
    return <Fixes><button id="row" onClick={() => setOpen(true)}>Row</button>
      {open && <Slideout title="Invoice INV-1" tabs={[{ id: 'one', label: 'Details' }, { id: 'two', label: 'Files' }]} tab={tab} onTab={setTab} onClose={() => setOpen(false)}>content</Slideout>}</Fixes>;
  }
  render(<Page />);
  const row = document.getElementById('row')!; row.focus(); fireEvent.click(row); await pause(80);
  const panel = document.querySelector('aside')!;
  assert.equal(panel.getAttribute('aria-label'), 'Invoice INV-1');
  assert.ok(panel.contains(document.activeElement), 'the keyboard is in the panel');
  assert.deepEqual(scan(panel, 'panel'), []);
  const [t1, t2] = screen.getAllByRole('tab');
  assert.equal(document.getElementById(t1!.getAttribute('aria-controls')!)?.getAttribute('role'), 'tabpanel');
  assert.equal(document.getElementById(t1!.getAttribute('aria-controls')!)?.getAttribute('aria-labelledby'), t1!.id);
  assert.equal(t2!.getAttribute('tabindex'), '-1');
  key(document.activeElement ?? panel, 'Escape'); await pause(30);
  assert.ok(!document.querySelector('aside'));
  assert.equal(document.activeElement, row);
  cleanup();
});

test('a menu takes the keyboard, moves with the arrow keys, and gives it back to its button when it closes', async () => {
  function Menu() {
    const [open, setOpen] = useState(false);
    return <Fixes><button aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>Menu</button>
      {open && <div role="menu" aria-label="Things">{['One', 'Two', 'Three'].map((x) => <button key={x} role="menuitem" onClick={() => setOpen(false)}>{x}</button>)}<button role="menuitem" disabled>Off</button></div>}</Fixes>;
  }
  render(<Menu />);
  const trigger = screen.getByText('Menu'); trigger.focus(); fireEvent.click(trigger); await pause(80);
  const items = screen.getAllByRole('menuitem');
  assert.equal(document.activeElement, items[0], 'the first item has the keyboard');
  key(items[0]!, 'ArrowDown'); assert.equal(document.activeElement, items[1]);
  key(items[1]!, 'End'); assert.equal(document.activeElement, items[2], 'a disabled item is skipped');
  key(items[2]!, 'ArrowDown'); assert.equal(document.activeElement, items[0], 'it wraps');
  key(items[0]!, 'ArrowUp'); assert.equal(document.activeElement, items[2]);
  fireEvent.click(items[1]!); await pause(80);
  assert.ok(!document.querySelector('[role=menu]'));
  assert.equal(document.activeElement, trigger, 'the keyboard is back on the button');
  cleanup();
});

// ---------------------------------------------------------------- what the source and the page may not contain
const src = new URL('../src/', import.meta.url);
const files = readdirSync(src).filter((f) => f.endsWith('.tsx') || f.endsWith('.ts')).map((f) => [f, readFileSync(new URL(f, src), 'utf8')] as const);

test('no screen sets tabindex above 0, draws a picture without alt, opens a dialog of its own, or puts a click on something a keyboard cannot reach', () => {
  const bad: string[] = [];
  for (const [f, text] of files) {
    text.split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return; // comments
      const at = `${f}:${i + 1}`;
      if (/tabIndex=\{\s*[1-9]|tabindex="[1-9]/i.test(line)) bad.push(`${at} positive tabindex`);
      if (/<img\b(?![^>]*\balt=)/.test(line)) bad.push(`${at} <img> without alt`);
      if (/<dialog\b/.test(line) && !/^(Modal|Confirm)\.tsx$/.test(f)) bad.push(`${at} a dialog that does not go through Modal`);
      for (const m of line.matchAll(/<(div|span|li|td|p|b|i|svg|section|article|header|h[1-6])\b[^<>]*?\bonClick=/g)) {
        if (!/\brole=/.test(line.slice(m.index, m.index! + 400)) || !/tabIndex=/.test(line.slice(m.index, m.index! + 400))) bad.push(`${at} onClick on <${m[1]}> without role and tabIndex`);
      }
      for (const m of line.matchAll(/<tr\b[^<>]*?\bonClick=/g)) if (!/click/.test(line.slice(m.index, m.index! + 250))) bad.push(`${at} clickable row that is not a keyboard row (class click)`);
    });
  }
  assert.deepEqual(bad, []);
});

test('the page allows zoom, says its language, and every motion has a reduced-motion switch', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<html lang="en"/);
  assert.match(html, /name="viewport" content="width=device-width, initial-scale=1\.0"/, 'zoom is not blocked');
  assert.doesNotMatch(html, /user-scalable|maximum-scale/);
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{ \* \{ animation: none !important; transition: none !important; \} \}/, 'one rule stops every animation and transition');
  const motion = css.split('\n').filter((l) => /\banimation:|\btransition:/.test(l) && !/animation: none|transition: none/.test(l));
  assert.ok(motion.length > 0);
  for (const f of ['Toast.tsx', 'Dashboard.tsx']) assert.doesNotMatch(readFileSync(new URL(f, src), 'utf8'), /requestAnimationFrame\([^)]*scroll/, 'no scripted smooth scrolling');
  assert.doesNotMatch(css, /scroll-behavior:\s*smooth(?![^}]*reduce)/);
});

test('the layout reflows: the menu folds on a narrow window and nothing is a fixed width wider than a phone', () => {
  const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /\(max-width: 760px\)/, 'the menu folds to its icon column on a narrow window (App.tsx)');
  assert.match(css, /@media \(max-width: 760px\) \{ \.setrow \{ grid-template-columns: 1fr/);
  assert.match(css, /\.modal \{[^}]*width: min\(560px, calc\(100vw - 32px\)\)/, 'a dialog is never wider than the window');
  assert.match(css, /\.slideout \{[^}]*width: min\(780px, 100vw\)/, 'a side panel is never wider than the window');
  assert.match(css, /\.app \{ display: grid; grid-template-columns: 264px minmax\(0, 1fr\)/, 'the page column can shrink');
});
