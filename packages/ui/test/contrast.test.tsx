// Colour contrast of the program's own colours, measured from styles.css (WCAG 2.x: 4.5 to 1 for text, 3 to 1 for icons and borders that carry meaning),
// in both the light and the dark theme. A colour change that drops below the line fails here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
const vars = (block: string) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\b/g)].map((m) => [m[1]!, m[2]!]));
const light = vars(css.slice(css.indexOf(':root {'), css.indexOf('@media (prefers-color-scheme: dark)')));
const darkBlock = css.slice(css.indexOf('@media (prefers-color-scheme: dark)'), css.indexOf('* { box-sizing'));
const dark = { ...light, ...vars(darkBlock) };

const lum = (hex: string) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
};
export const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };

// [text colour, background, minimum, what it is]
const PAIRS: [string, string, number, string][] = [
  ['ink', 'bg', 4.5, 'body text on the page'], ['ink', 'panel', 4.5, 'text on cards and menus'],
  ['muted', 'bg', 4.5, 'secondary text on the page'], ['muted', 'panel', 4.5, 'secondary text on cards'],
  ['accent', 'panel', 4.5, 'links and the current menu entry on cards'], ['accent', 'bg', 4.5, 'links on the page'],
  ['#ffffff', 'accent-fill', 4.5, 'white text on a primary button'],
  ['ok', 'panel', 4.5, 'success text'], ['ok', 'ok-bg', 4.5, 'success banner'],
  ['bad', 'panel', 4.5, 'error text'], ['bad', 'bad-bg', 4.5, 'error banner'],
  ['warn', 'warn-bg', 4.5, 'warning banner'], ['warn', 'panel', 4.5, 'warning text'],
];

for (const [name, t] of [['light', light], ['dark', dark]] as const) {
  test(`${name} theme: the program's text colours reach the contrast the standard asks for`, () => {
    const col = (n: string) => (n.startsWith('#') ? n : t[n]!);
    const low = PAIRS.filter(([fg, bg, min]) => (fg.startsWith('#') || t[fg]) && t[bg] && ratio(col(fg), t[bg]!) < min).map(([fg, bg, min, what]) => `${what}: ${fg} ${col(fg)} on ${bg} ${t[bg]} is ${ratio(col(fg), t[bg]!).toFixed(2)} to 1 (needs ${min})`);
    assert.deepEqual(low, []);
  });
}
