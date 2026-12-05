// Keeps the whole app usable by keyboard and screen reader without every screen having to repeat the same wiring.
// One watcher applies a few rules to whatever is on the page, so a new screen gets them for free:
//  - every label is tied to its box, and a box in a table is named by its column heading
//  - a box with a problem says so (aria-invalid) and points to its message
//  - a clickable table row can be reached with Tab and opened with Enter or Space
//  - error and success messages are announced when they appear
import { useEffect } from 'react';

let counter = 0;
const uid = (p: string) => `${p}${++counter}`;
const CONTROLS = 'input:not([type=hidden]), select, textarea';

function fix(root: ParentNode) {
  // labels -> boxes (a label is followed by its box, possibly inside the same wrapper)
  root.querySelectorAll<HTMLLabelElement>('label:not([for])').forEach((label) => {
    if (label.querySelector(CONTROLS)) return;
    let n: Element | null = label.nextElementSibling;
    let box: HTMLElement | null = null;
    while (n && !box) { box = n.matches(CONTROLS) ? (n as HTMLElement) : n.querySelector<HTMLElement>(CONTROLS); n = n.nextElementSibling; if (!n) break; }
    box ??= label.parentElement?.querySelector<HTMLElement>(CONTROLS) ?? null;
    if (!box) return;
    if (!box.id) box.id = uid('f');
    if (!document.querySelector(`label[for="${box.id}"]`)) label.htmlFor = box.id;
  });
  // anything still unnamed
  root.querySelectorAll<HTMLElement>(CONTROLS).forEach((el) => {
    if (el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return;
    if (el.id && document.querySelector(`label[for="${CSS.escape(el.id)}"]`)) return;
    if (el.closest('label')) return;
    const td = el.closest('td');
    const table = el.closest('table');
    let name = '';
    if (td && table) {
      const idx = [...(td.parentElement?.children ?? [])].indexOf(td);
      const th = table.querySelectorAll('thead th')[idx];
      const row = td.parentElement ? [...(td.parentElement.parentElement?.children ?? [])].indexOf(td.parentElement) + 1 : 0;
      name = [th?.textContent?.trim(), row ? `row ${row}` : ''].filter(Boolean).join(', ');
    }
    name ||= el.getAttribute('title') || el.getAttribute('placeholder') || '';
    if (name) el.setAttribute('aria-label', name);
  });
  // problems
  root.querySelectorAll<HTMLElement>('input.bad, select.bad, textarea.bad').forEach((el) => {
    el.setAttribute('aria-invalid', 'true');
    const msg = el.parentElement?.querySelector<HTMLElement>('.fielderr');
    if (msg) { if (!msg.id) msg.id = uid('e'); el.setAttribute('aria-describedby', msg.id); }
  });
  root.querySelectorAll<HTMLElement>('[aria-invalid="true"]:not(.bad)').forEach((el) => { el.removeAttribute('aria-invalid'); el.removeAttribute('aria-describedby'); });
  // rows that open something
  root.querySelectorAll<HTMLElement>('tr.click:not([tabindex])').forEach((tr) => { tr.tabIndex = 0; tr.setAttribute('role', 'link'); });
  // messages
  root.querySelectorAll<HTMLElement>('.banner.err:not([role])').forEach((b) => b.setAttribute('role', 'alert'));
  root.querySelectorAll<HTMLElement>('.banner.ok:not([role]), .banner.warn:not([role])').forEach((b) => b.setAttribute('role', 'status'));
  // navigation
  root.querySelectorAll<HTMLElement>('nav button').forEach((b) => { if (b.classList.contains('on')) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  root.querySelectorAll<HTMLElement>('th:not([scope])').forEach((th) => th.setAttribute('scope', 'col'));
}

export function useAccessibilityFixes() {
  useEffect(() => {
    let queued = false;
    const run = () => { queued = false; fix(document.body); };
    const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(run); } };
    const obs = new MutationObserver(schedule);
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] });
    const keys = (e: KeyboardEvent) => {
      const tr = (e.target as HTMLElement | null)?.closest?.('tr.click');
      if (tr && e.target === tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); (tr as HTMLElement).click(); }
    };
    document.addEventListener('keydown', keys);
    schedule();
    return () => { obs.disconnect(); document.removeEventListener('keydown', keys); };
  }, []);
}
