// Showing an email safely in the mail client (PLAN.md Phase 4). An email is hostile input (MI-30): this turns its HTML into a tidier, quieter HTML, but it does
// NOT depend on getting that right. The screen shows the result in a frame with every permission off (no scripts, no forms, no navigation) and a content
// policy that allows no network at all, so even markup this missed can do nothing. Remote pictures are never loaded (loading one tells the sender the mail was
// opened), and links are shown but cannot be followed from inside the frame.

const DROP_WITH_CONTENT = ['script', 'style', 'iframe', 'object', 'embed', 'noscript', 'template', 'svg', 'math', 'head', 'title', 'applet', 'frameset'];
const DROP_TAG = ['link', 'meta', 'base', 'form', 'input', 'button', 'textarea', 'select', 'option', 'frame', 'param', 'source', 'video', 'audio', 'canvas'];
const KEEP = new Set(['a', 'abbr', 'b', 'blockquote', 'br', 'caption', 'code', 'dd', 'div', 'dl', 'dt', 'em', 'font', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'i', 'li', 'ol', 'p', 'pre', 'q', 's', 'small', 'span', 'strong', 'sub', 'sup', 'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'u', 'ul', 'center']);
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The only attributes that survive, and only simple values: no event handlers, no scripts, no remote loads. */
function cleanAttrs(tag: string, raw: string): string {
  const out: string[] = [];
  for (const m of raw.matchAll(/([a-zA-Z][a-zA-Z0-9:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g)) {
    const name = m[1]!.toLowerCase(); const value = m[2] ?? m[3] ?? m[4] ?? '';
    if (name === 'href' && tag === 'a') { if (/^\s*(https?:|mailto:)/i.test(value)) out.push(`title="${esc(value.slice(0, 500))}"`); }
    else if (name === 'style') { const s = value.replace(/\/\*[\s\S]*?\*\//g, '').replace(/@import[^;]*;?/gi, '').replace(/url\s*\([^)]*\)/gi, '').replace(/expression\s*\([^)]*\)/gi, '').replace(/behavior\s*:[^;]*/gi, '').replace(/-moz-binding\s*:[^;]*/gi, ''); if (s.trim()) out.push(`style="${esc(s.slice(0, 1000))}"`); }
    else if (['colspan', 'rowspan', 'align', 'valign', 'width', 'height', 'color', 'size', 'dir', 'lang'].includes(name) && /^[\w%.#-]{1,40}$/.test(value)) out.push(`${name}="${esc(value)}"`);
  }
  return out.length ? ' ' + out.join(' ') : '';
}

export function sanitizeEmailHtml(html: string): string {
  let t = html.replace(/\u0000/g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/<!\[CDATA\[[\s\S]*?\]\]>/g, '').replace(/<![^>]*>/g, '').replace(/<\?[\s\S]*?\?>/g, '');
  for (const tag of DROP_WITH_CONTENT) t = t.replace(new RegExp(`<${tag}\\b[\\s\\S]*?<\\/${tag}\\s*>`, 'gi'), ' ').replace(new RegExp(`<${tag}\\b[^>]*>`, 'gi'), ' ');
  // a picture is never loaded: its description stands in its place
  t = t.replace(/<img\b([^>]*)>/gi, (_m, a: string) => { const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(a); const text = (alt?.[1] ?? alt?.[2] ?? '').trim(); return text ? `<span>[image: ${esc(text.slice(0, 100))}]</span>` : ''; });
  t = t.replace(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)\b([^>]*)>/g, (_m, close: string, name: string, attrs: string) => {
    const tag = name.toLowerCase();
    if (DROP_TAG.includes(tag) || !KEEP.has(tag)) return '';
    return close ? `</${tag}>` : `<${tag}${cleanAttrs(tag, attrs)}>`;
  });
  // anything still looking like an unfinished tag is text, not markup
  return t.replace(/<(?![a-z/])/gi, '&lt;').slice(0, 400_000);
}

export { FRAME_POLICY } from '../../shared/src/mail-frame.ts';
