// Colour contrast of the program's own colours, measured from styles.css (WCAG 2.1: 4.5 to 1 for text, 3 to 1 for the outline of a control and for focus rings and
// switches), in the light and the dark theme, for the colours the CSS paints (including tints made with color-mix). A colour change that drops below the line fails here.
// The brand colour is the owner's choice, so it is also measured over a spread of colours the program accepts (and the ones it refuses must fail).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contrastRatio as ratio, mixHex, accentProblem, accentOnDark, accentWorst, ACCENT_SURFACES, ACCENT_TINTS, TEXT_CONTRAST, COMPONENT_CONTRAST } from '@shared';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
const full = (h: string) => (h.length === 4 ? '#' + [...h.slice(1)].map((c) => c + c).join('') : h).toLowerCase();
const vars = (block: string) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6}|#[0-9a-fA-F]{3})\b/g)].map((m) => [m[1]!, full(m[2]!)]));
const rootBlock = css.slice(css.indexOf(':root {'), css.indexOf('@media (prefers-color-scheme: dark)'));
const darkBlock = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'), css.indexOf('* { box-sizing'));
const light = vars(rootBlock);
const dark = { ...light, ...vars(darkBlock) };
const THEMES = [['light', light], ['dark', dark]] as const;

test('the colour tokens are all read (a token the test cannot read would be skipped silently)', () => {
  for (const [name, t] of THEMES) for (const k of ['accent', 'accent-fill', 'bg', 'panel', 'ink', 'muted', 'line', 'line-ui', 'ok', 'ok-bg', 'bad', 'bad-bg', 'warn', 'warn-bg']) assert.match(t[k] ?? '', /^#[0-9a-f]{6}$/, `${name} theme: --${k}`);
  assert.match(css, /tr\.selected \.muted, \.comboopt\.on \.muted \{ color: color-mix\(in srgb, var\(--muted\) 45%, var\(--ink\)\)/, 'muted text on a tinted row is taken toward the ink');
  assert.match(css, /--accent-tint-text: color-mix\(in srgb, var\(--accent\) 80%, var\(--ink\)\)/, 'the text colour on a tint of the brand colour is the one the safeguard assumes');
});

test('the surfaces the brand-colour safeguard assumes are the ones in the CSS', () => {
  for (const [name, t] of THEMES) {
    const s = ACCENT_SURFACES[name];
    assert.deepEqual({ page: t.bg, card: t.panel, ink: t.ink }, { page: s.page, card: s.card, ink: s.ink }, `${name} theme`);
  }
  assert.match(css, /button\.btn\.primary \{[^}]*color: #fff;/, 'a primary button is white text on the brand colour');
  for (const [sel, pct] of [['nav button.on', 12], ['.mail .chip.info', 14], ['.avatar.initials', 22]] as const) {
    const rule = css.split('\n').find((l) => l.includes(sel + ' {') || l.includes(sel + ' ') && l.includes('{'))!;
    assert.ok(rule && rule.includes(`var(--accent) ${pct}%`) && rule.includes('var(--accent-tint-text)'), `${sel}: ${pct}% tint with the tint text colour`);
    assert.ok((ACCENT_TINTS as readonly number[]).includes(pct));
  }
});

const mix = (t: Record<string, string>, a: string, pct: number, b: string) => mixHex(t[a] ?? a, pct, t[b] ?? b);
// [text colour, background, minimum, what it is]; a name is a token, a #colour is itself, mix() is color-mix(in srgb, …)
type Pair = (t: Record<string, string>) => [string, string, number, string];
const text = TEXT_CONTRAST, part = COMPONENT_CONTRAST;
const tintText = (t: Record<string, string>) => mixHex(t.accent!, 80, t.ink!);
const PAIRS: Pair[] = [
  (t) => [t.ink!, t.bg!, text, 'body text on the page'], (t) => [t.ink!, t.panel!, text, 'text on cards and menus'],
  (t) => [t.muted!, t.bg!, text, 'secondary text on the page'], (t) => [t.muted!, t.panel!, text, 'secondary text on cards'],
  (t) => [t.accent!, t.panel!, text, 'links and the current menu entry on cards'], (t) => [t.accent!, t.bg!, text, 'links on the page'],
  (t) => ['#ffffff', t['accent-fill']!, text, 'white text on a primary button'],
  (t) => [t.ok!, t.panel!, text, 'success text'], (t) => [t.ok!, t['ok-bg']!, text, 'success banner'], (t) => [t.ok!, t.bg!, text, 'success text on the page'],
  (t) => [t.bad!, t.panel!, text, 'error text'], (t) => [t.bad!, t['bad-bg']!, text, 'error banner'], (t) => [t.bad!, t.bg!, text, 'error text on the page'],
  (t) => [t.warn!, t['warn-bg']!, text, 'warning banner and draft label'], (t) => [t.warn!, t.panel!, text, 'warning text'], (t) => [t.warn!, t.bg!, text, 'warning text on the page'],
  (t) => [t.ink!, t.line!, text, 'text in a plain mail label'],
  (t) => [t.ink!, mix(t, 'accent', 22, 'panel'), text, 'the highlighted option in a drop-down'], (t) => [mixHex(t.muted!, 45, t.ink!), mix(t, 'accent', 22, 'panel'), text, 'the hint on the highlighted option'],
  (t) => [t.ink!, mix(t, 'accent', 26, 'panel'), text, 'text on a selected table row'], (t) => [mixHex(t.muted!, 45, t.ink!), mix(t, 'accent', 26, 'panel'), text, 'secondary text on a selected row'],
  (t) => [tintText(t), mix(t, 'accent', 12, 'panel'), text, 'the chosen menu entry'], (t) => [tintText(t), mix(t, 'accent', 14, 'panel'), text, 'a mail label in the brand colour on a card'],
  (t) => [tintText(t), mix(t, 'accent', 14, 'bg'), text, 'a mail label in the brand colour on the page'], (t) => [tintText(t), mix(t, 'accent', 22, 'panel'), text, 'the initials of a picture badge'],
  (t) => [t.ink!, mix(t, 'bad', 7, 'panel'), text, 'text typed in a field with a problem'], (t) => [t.ink!, mix(t, 'ok', 5, 'panel'), text, 'a good tile'], (t) => [t.ink!, mix(t, 'bad', 5, 'panel'), text, 'a bad tile'],
  (t) => [t.bad!, mix(t, 'bad', 7, 'panel'), text, 'error text over a field with a problem'],
  (t) => [mix(t, 'ink', 75, 'panel'), t.panel!, text, 'the placeholder in a drop-down'], (t) => [mix(t, 'ink', 70, 'panel'), t.panel!, text, 'mail dates and previews (ink at 70%)'], (t) => [mix(t, 'ink', 70, 'bg'), t.bg!, text, 'mail dates and previews on the page'],
  (t) => [mix(t, 'ink', 75, 'panel'), t.panel!, text, 'folder counts (ink at 75%)'],
  // controls that are not text: 3 to 1 (1.4.11)
  (t) => [t['line-ui']!, t.panel!, part, 'the border of a field on a card'], (t) => [t['line-ui']!, t.bg!, part, 'the border of a field on the page'],
  (t) => [t.accent!, t.panel!, part, 'the focus ring on a card'], (t) => [t.accent!, t.bg!, part, 'the focus ring on the page'],
  (t) => [mix(t, 'ink', 55, 'panel'), t.panel!, part, 'a switch that is off'], (t) => [t.accent!, t.panel!, part, 'a switch that is on'],
  (t) => [t.bad!, t.panel!, part, 'the focus ring of a field with a problem'],
  (t) => [mix(t, 'ink', 70, 'panel'), t.panel!, part, 'the arrow at the end of a row'],
];

for (const [name, t] of THEMES) {
  test(`${name} theme: every text and control colour reaches the contrast the standard asks for`, () => {
    const low = PAIRS.map((p) => p(t)).filter(([fg, bg, min]) => ratio(fg, bg) < min).map(([fg, bg, min, what]) => `${what}: ${fg} on ${bg} is ${ratio(fg, bg).toFixed(2)} to 1 (needs ${min})`);
    assert.deepEqual(low, []);
  });
}

test('the developer panel, which has colours of its own, reads', () => {
  const panel = '#0f1115';
  for (const [fg, what] of [['#d7dbe3', 'text'], ['#ffffff', 'title'], ['#5fd39a', 'status 2xx'], ['#f0c36a', 'status 4xx'], ['#ff8a80', 'status 5xx'], ['#aab2c0', 'response']] as const)
    assert.ok(ratio(fg, panel) >= TEXT_CONTRAST, `${what} ${fg} on ${panel} is ${ratio(fg, panel).toFixed(2)}`);
  for (const c of ['#0f1115', '#d7dbe3', '#5fd39a', '#f0c36a', '#ff8a80', '#aab2c0', '#1c2027']) assert.ok(css.toLowerCase().includes(c), `${c} is still in the CSS`);
});

// ---------------------------------------------------------------- the owner's brand colour
const SAMPLES: string[] = [];
for (let h = 0; h < 360; h += 20) for (const l of [20, 30, 40, 50, 60, 70, 80, 90]) for (const sat of [30, 70, 100]) SAMPLES.push(hsl(h, sat, l));
function hsl(h: number, s: number, l: number): string {
  const k = (n: number) => (n + h / 30) % 12, a = (s / 100) * Math.min(l / 100, 1 - l / 100);
  const f = (n: number) => Math.round(255 * (l / 100 - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return '#' + [f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, '0')).join('');
}

test('the brand-colour safeguard: colours that cannot be read are refused in plain words, readable ones pass, and the default passes', () => {
  assert.equal(accentProblem('#2563eb'), null, 'the default');
  assert.equal(accentProblem('#0b5cad'), null);
  for (const bad of ['#ffcc00', '#ffffff', '#7ea6ff', '#00ff00', '#f6f7f9']) assert.match(accentProblem(bad) ?? '', /too light to read.*Choose a darker color/, bad);
  assert.equal(accentProblem('red'), 'Use a color like #2563eb');
  assert.match(accentProblem('#ffcc00')!, /\d\.\d to 1/, 'it says the figure');
});

test('every brand colour the program accepts is readable everywhere it is used, in the light theme and, once lightened for text, in the dark theme', () => {
  let accepted = 0, refused = 0; const problems: string[] = [];
  for (const c of SAMPLES) {
    if (accentProblem(c)) {
      refused++;
      if (accentWorst(c, c, 'light') >= TEXT_CONTRAST) problems.push(`${c} refused although it reads`);
      continue;
    }
    accepted++;
    // light: measured independently of accentWorst, over the surfaces the CSS paints
    const t = { ...light, accent: c, 'accent-fill': c };
    const low = PAIRS.map((p) => p(t)).filter(([, , min, what]) => /link|menu entry|focus ring|primary button|brand colour|badge|switch that is on|highlighted|selected/.test(what)).filter(([fg, bg, min]) => ratio(fg, bg) < min);
    if (low.length) problems.push(`${c} light: ${low.map(([fg, bg, min, what]) => `${what} ${ratio(fg, bg).toFixed(2)}`).join(', ')}`);
    // dark: the text colour is the lightened one, the fill stays the brand colour under white text
    const d = accentOnDark(c);
    const td = { ...dark, accent: d, 'accent-fill': c };
    const lowD = PAIRS.map((p) => p(td)).filter(([, , , what]) => /link|menu entry|focus ring|primary button|brand colour|badge|switch that is on|highlighted|selected/.test(what)).filter(([fg, bg, min]) => ratio(fg, bg) < min);
    if (lowD.length) problems.push(`${c} dark (text ${d}): ${lowD.map(([fg, bg, min, what]) => `${what} ${ratio(fg, bg).toFixed(2)}`).join(', ')}`);
  }
  assert.deepEqual(problems, []);
  assert.ok(accepted > 100 && refused > 100, `${accepted} accepted and ${refused} refused of ${SAMPLES.length} sampled colours`);
});

test('the dark theme keeps a colour that already reads and lightens only what must be', () => {
  assert.equal(accentOnDark('#7ea6ff'), '#7ea6ff');
  assert.notEqual(accentOnDark('#0b2a5c'), '#0b2a5c');
  assert.ok(ratio(accentOnDark('#0b2a5c'), dark.panel!) >= TEXT_CONTRAST);
});
