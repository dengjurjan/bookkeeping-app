// The accessibility rules the tests check on what is on screen (WCAG 2.1 A and AA, the parts a program can check without a person):
// every control has a name, pictures have alt text, tables have headers and a name, headings are in order, nothing is tab-ordered by hand,
// problems are tied to their field, ids are unique and every id a label points to exists. Used by a11y-screens and a11y-keyboard.
const visible = (el: Element) => !el.closest('[hidden], [aria-hidden="true"], [inert]') && (el as HTMLElement).style?.display !== 'none';
const text = (el: Element): string => (el.textContent ?? '').replace(/\s+/g, ' ').trim();
const byId = (id: string) => document.getElementById(id);

/** The name a screen reader would speak for an element (text, aria-label, aria-labelledby, title, a wrapping or `for` label, an image's alt). */
export function nameOf(el: Element): string {
  const lb = el.getAttribute('aria-labelledby');
  if (lb) { const t = lb.split(/\s+/).map((i) => byId(i)).filter(Boolean).map((n) => text(n!)).join(' ').trim(); if (t) return t; }
  const al = el.getAttribute('aria-label')?.trim(); if (al) return al;
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName)) {
    const id = el.getAttribute('id');
    const l = (id && document.querySelector(`label[for="${id.replace(/"/g, "\\\"")}"]`)) || el.closest('label');
    if (l) { const t = text(l); if (t) return t; }
    const inp = el as HTMLInputElement; if (el.tagName === 'INPUT' && /^(button|submit|reset)$/.test(inp.type) && inp.value) return inp.value;
  }
  if (el.tagName === 'TABLE') return text(el.querySelector('caption') ?? document.createElement('i'));
  if (/^(ASIDE|NAV|DIALOG|DIV|UL|OL|SECTION|MAIN|FORM)$/.test(el.tagName) && !/^(button|link|tab|menuitem)$/.test(el.getAttribute('role') ?? '')) return el.getAttribute('title')?.trim() ?? '';
  const visibleText = [...el.childNodes].map((n) => (n.nodeType === 3 ? n.textContent ?? '' : n instanceof Element && visible(n) ? text(n) : '')).join(' ').replace(/\s+/g, ' ').trim();
  if (visibleText) return visibleText;
  const img = el.querySelector('img[alt]:not([alt=""])'); if (img) return img.getAttribute('alt')!;
  return el.getAttribute('title')?.trim() ?? '';
}

const WIDGETS = 'button, a[href], summary, [role=button], [role=link], [role=tab], [role=menuitem], [role=switch], [role=checkbox]';
const FIELDS = 'input:not([type=hidden]), select, textarea, [role=combobox]';

/** Everything wrong under `root`, one plain sentence each. `where` names the screen. */
export function scan(root: ParentNode, where: string, opts: { page?: boolean } = {}): string[] {
  const bad: string[] = [];
  const say = (el: Element | null, msg: string) => bad.push(`${where}: ${msg}${el ? ` <${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''}> "${text(el).slice(0, 40)}"` : ''}`);
  const all = (sel: string) => [...root.querySelectorAll(sel)].filter(visible);

  for (const img of all('img')) if (!img.hasAttribute('alt')) say(img, 'picture without alt text');
  for (const svg of all('svg')) if (!svg.closest('button, a, [role=button]') && svg.getAttribute('role') === 'img' && !nameOf(svg)) say(svg, 'drawing that claims to be a picture has no name');
  for (const w of all(WIDGETS)) if (!nameOf(w)) say(w, 'button or link without a name');
  for (const f of all(FIELDS)) { if (f.tagName === 'INPUT' && (f as HTMLInputElement).type === 'file' && f.closest('label')) continue; if (!nameOf(f) && !f.hasAttribute('aria-hidden')) say(f, 'field without a name'); }
  for (const t of all('[tabindex]')) { const n = Number(t.getAttribute('tabindex')); if (n > 0) say(t, `positive tabindex ${n}`); }
  for (const t of all('table')) {
    if (!t.querySelector('th, [role=rowheader], [role=columnheader]')) say(t, 'table without header cells');
    if (!t.querySelector('caption') && !nameOf(t)) say(t, 'table without a caption or aria-label');
    for (const th of t.querySelectorAll('th')) if (!th.getAttribute('scope') && !th.hasAttribute('colspan')) say(th, 'header cell without scope');
  }
  const ids = new Map<string, number>();
  root.querySelectorAll('[id]').forEach((e) => ids.set(e.id, (ids.get(e.id) ?? 0) + 1));
  for (const [id, n] of ids) if (n > 1 && id) bad.push(`${where}: id "${id}" used ${n} times`);
  for (const attr of ['aria-labelledby', 'aria-describedby', 'aria-controls', 'aria-activedescendant']) {
    for (const e of all(`[${attr}]`)) for (const id of e.getAttribute(attr)!.split(/\s+/).filter(Boolean)) if (!byId(id)) say(e, `${attr} points to "${id}", which is not on the page`);
  }
  for (const f of all('[aria-invalid="true"]')) if (!f.getAttribute('aria-describedby')) say(f, 'field marked invalid without a message tied to it (aria-describedby)');
  for (const c of all('.chip')) if (!text(c)) say(c, 'status chip without text (colour would be the only meaning)');
  for (const b of all('.banner.err')) if (b.getAttribute('role') !== 'alert') say(b, 'error banner not announced (role=alert)');
  for (const b of all('.banner.ok, .banner.warn')) if (!b.getAttribute('role')) say(b, 'message banner not announced (role=status)');
  if (opts.page) {
    const hs = all('h1, h2, h3, h4, h5, h6').filter((h) => !h.closest('dialog'));
    const h1 = hs.filter((h) => h.tagName === 'H1');
    if (h1.length !== 1) bad.push(`${where}: ${h1.length} h1 headings (needs exactly one)`);
    let last = 0;
    for (const h of hs) { const lv = Number(h.tagName[1]); if (last && lv > last + 1) say(h, `heading jumps from h${last} to h${lv}`); last = lv; }
    if (all('main, [role=main]').length !== 1) bad.push(`${where}: needs exactly one main landmark`);
    const navs = all('nav'); if (navs.length > 1 && navs.some((n) => !nameOf(n))) bad.push(`${where}: several nav landmarks and one has no name`);
  }
  for (const a of all('aside, [role=complementary]')) if (!nameOf(a)) say(a, 'side panel without a name');
  for (const tl of all('[role=tablist]')) { const tabs = [...tl.querySelectorAll('[role=tab]')]; if (tabs.length && !tabs.some((x) => x.getAttribute('aria-selected') === 'true')) say(tl, 'tab list with no tab selected'); if (tabs.filter((x) => x.getAttribute('tabindex') !== '-1' && !(x as HTMLButtonElement).disabled).length !== 1) say(tl, 'tab list must have exactly one Tab stop'); }
  for (const d of all('dialog[open]')) {
    if (!nameOf(d)) say(d, 'dialog without a name');
    if (d.getAttribute('aria-modal') !== 'true') say(d, 'dialog not marked aria-modal');
  }
  return bad;
}
