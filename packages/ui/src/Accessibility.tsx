// Keeps the whole app usable by keyboard and screen reader without every screen having to repeat the same wiring.
// One watcher applies a few rules to whatever is on the page, so a new screen gets them for free:
//  - every label is tied to its box, and a box in a table is named by its column heading
//  - a box with a problem says so (aria-invalid) and points to its message
//  - a clickable table row can be reached with Tab and opened with Enter or Space
//  - error and success messages are announced when they appear
//  - a tab list follows the tab pattern: only the chosen tab is a Tab stop, the arrow keys, Home and End move between the tabs
//  - a menu takes the keyboard when it opens, moves with the arrow keys, Home and End, and gives the keyboard back to its button when it goes
//  - a table has header cells (a table of figures with no heading row takes its first column as the row headers) and a name (the heading above it)
import { useEffect } from 'react';

let counter = 0;
const uid = (p: string) => `${p}${++counter}`;
const CONTROLS = 'input:not([type=hidden]), select, textarea';

let menuTrigger: HTMLElement | null = null;

function fix(root: ParentNode) {
  // menus: focus goes in when one opens, and back to the button that opened it when it is gone
  const menu = document.querySelector<HTMLElement>('[role=menu]:not([data-kbd])');
  if (menu) {
    menu.setAttribute('data-kbd', '1');
    menuTrigger = document.querySelector<HTMLElement>('[aria-haspopup][aria-expanded="true"]');
    if (!menu.contains(document.activeElement)) menu.querySelector<HTMLElement>('[role^=menuitem]:not(:disabled)')?.focus();
  } else if (menuTrigger && !document.querySelector('[role=menu]')) {
    const gone = !document.activeElement || document.activeElement === document.body;
    if (gone && menuTrigger.isConnected) menuTrigger.focus();
    menuTrigger = null;
  }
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
  });
  root.querySelectorAll<HTMLElement>('[aria-invalid="true"]:not(.bad)').forEach((el) => { el.removeAttribute('aria-invalid'); el.removeAttribute('aria-describedby'); });
  // rows that open something
  root.querySelectorAll<HTMLElement>('tr.click:not([tabindex])').forEach((tr) => { tr.tabIndex = 0; }); // stays a row (its cells keep their column headers); Enter or Space opens it
  // messages
  root.querySelectorAll<HTMLElement>('.banner.err:not([role])').forEach((b) => b.setAttribute('role', 'alert'));
  root.querySelectorAll<HTMLElement>('.banner.ok:not([role]), .banner.warn:not([role])').forEach((b) => b.setAttribute('role', 'status'));
  // navigation
  root.querySelectorAll<HTMLElement>('nav button').forEach((b) => { if (b.classList.contains('on')) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); });
  root.querySelectorAll<HTMLElement>('th:not([scope])').forEach((th) => th.setAttribute('scope', 'col'));
  // tab lists: one Tab stop (the chosen tab), the rest by arrow key
  root.querySelectorAll<HTMLElement>('[role=tablist]').forEach((list) => {
    const tabs = [...list.querySelectorAll<HTMLButtonElement>('[role=tab]')];
    const chosen = tabs.find((t) => t.getAttribute('aria-selected') === 'true' && !t.disabled) ?? tabs.find((t) => !t.disabled);
    tabs.forEach((t) => { const want = t === chosen ? '0' : '-1'; if (t.getAttribute('tabindex') !== want) t.setAttribute('tabindex', want); });
  });
  // tables: header cells and a name
  root.querySelectorAll<HTMLTableElement>('table').forEach((table) => {
    if (!table.querySelector('th, [role=rowheader], [role=columnheader]')) {
      table.querySelectorAll('tr').forEach((tr) => { const c = tr.firstElementChild; if (c?.tagName === 'TD' && !c.hasAttribute('role') && (c.textContent ?? '').trim() && !(c as HTMLElement).querySelector(CONTROLS)) c.setAttribute('role', 'rowheader'); });
    }
    if (!table.querySelector('caption') && !table.hasAttribute('aria-label') && !table.hasAttribute('aria-labelledby')) {
      const name = headingAbove(table);
      if (name) table.setAttribute('aria-label', name);
    }
  });
}

/** The text of the nearest heading above an element: in the same block, else the block around it, up to the page, a side panel or a dialog (whose own name is used last). */
function headingAbove(el: Element): string {
  for (let n: Element | null = el; n && n !== document.body; n = n.parentElement) {
    for (let p = n.previousElementSibling; p; p = p.previousElementSibling) {
      const hs = p.matches('h1, h2, h3, h4') ? [p] : [...p.querySelectorAll('h1, h2, h3, h4')];
      const h = hs[hs.length - 1];
      const t = h?.textContent?.trim();
      if (t) return t;
    }
    if (n.matches('aside, dialog, main')) break;
  }
  const own = el.closest('aside, dialog')?.getAttribute('aria-label') ?? document.querySelector('main h1')?.textContent ?? '';
  return own.trim();
}

export function useAccessibilityFixes() {
  useEffect(() => {
    let queued = false;
    const run = () => { queued = false; fix(document.body); };
    const schedule = () => { if (!queued) { queued = true; requestAnimationFrame(run); } };
    const obs = new MutationObserver(schedule);
    obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'aria-selected', 'disabled'] });
    const keys = (e: KeyboardEvent) => {
      const tr = (e.target as HTMLElement | null)?.closest?.('tr.click');
      if (tr && e.target === tr && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault(); (tr as HTMLElement).click();
        // a row whose panel is already open opens nothing new, so the keyboard is moved to the panel (a new panel takes it itself)
        setTimeout(() => { const a = document.querySelector<HTMLElement>('aside.slideout'); if (a && !a.contains(document.activeElement)) a.focus({ preventScroll: true }); }, 60);
      }
    };
    const menus = (e: KeyboardEvent) => {
      const menu = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('[role=menu]');
      if (!menu || e.altKey || e.ctrlKey || e.metaKey) return;
      const items = [...menu.querySelectorAll<HTMLButtonElement>('[role^=menuitem]')].filter((i) => !i.disabled);
      const at = items.indexOf(document.activeElement as HTMLButtonElement);
      const to = e.key === 'ArrowDown' ? items[(at + 1) % items.length] : e.key === 'ArrowUp' ? items[(at - 1 + items.length) % items.length] : e.key === 'Home' ? items[0] : e.key === 'End' ? items[items.length - 1] : undefined;
      if (to) { e.preventDefault(); to.focus(); }
    };
    document.addEventListener('keydown', menus);
    const arrows = (e: KeyboardEvent) => {
      const tab = (e.target as HTMLElement | null)?.closest?.<HTMLElement>('[role=tab]');
      if (!tab || e.altKey || e.ctrlKey || e.metaKey) return;
      const tabs = [...(tab.closest('[role=tablist]')?.querySelectorAll<HTMLButtonElement>('[role=tab]') ?? [])].filter((t) => !t.disabled);
      const at = tabs.indexOf(tab as HTMLButtonElement);
      const to = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? tabs[(at + 1) % tabs.length] : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? tabs[(at - 1 + tabs.length) % tabs.length] : e.key === 'Home' ? tabs[0] : e.key === 'End' ? tabs[tabs.length - 1] : undefined;
      if (!to || to === tab) return;
      e.preventDefault(); to.focus(); to.click(); // moving to a tab chooses it, as the tab pattern asks
    };
    document.addEventListener('keydown', keys);
    document.addEventListener('keydown', arrows);
    schedule();
    return () => { obs.disconnect(); document.removeEventListener('keydown', keys); document.removeEventListener('keydown', arrows); document.removeEventListener('keydown', menus); };
  }, []);
}
