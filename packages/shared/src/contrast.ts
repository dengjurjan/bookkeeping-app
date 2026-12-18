// Colour contrast as WCAG 2.1 measures it (relative luminance, ratio from 1 to 21). One copy for the engine (which refuses a brand colour that cannot be read),
// the screens (which show the problem and adjust the colour for the dark theme) and the tests (which measure the program's own colours).

const HEX6 = /^#[0-9a-fA-F]{6}$/;
export const isHex6 = (s: string) => HEX6.test(s);

const channel = (v: number) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const rgb = (hex: string): [number, number, number] => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)) as [number, number, number];

/** Relative luminance of a #rrggbb colour (0 black to 1 white). */
export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** Contrast ratio of two #rrggbb colours, 1 to 21, whichever order they are given in. */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** `pct` percent of `a` over `b`, both #rrggbb: what CSS color-mix(in srgb, a pct%, b) paints. */
export function mixHex(a: string, pct: number, b: string): string {
  const x = rgb(a), y = rgb(b);
  return '#' + x.map((v, i) => Math.round((v * pct + y[i]! * (100 - pct)) / 100).toString(16).padStart(2, '0')).join('');
}

/** The surfaces the brand colour is used on, in the light and the dark theme (kept equal to the tokens in the UI's styles.css; a test compares them). */
export const ACCENT_SURFACES = {
  light: { page: '#f6f7f9', card: '#ffffff', ink: '#1b1f27', buttonText: '#ffffff' },
  dark: { page: '#14161a', card: '#1d2026', ink: '#e8eaee', buttonText: '#ffffff' },
} as const;

/** The strongest tint of the brand colour the screens lay behind text (the picture badge is 22%; the chosen menu entry is 12%, a mail label 14%). */
export const ACCENT_TINTS = [12, 14, 22] as const;
/** Text in the brand colour on such a tint is the brand colour taken 20% toward the page's ink (CSS `--accent-tint-text`), so a mid-blue still reads on its own tint. */
export const accentTintText = (accent: string, theme: 'light' | 'dark') => mixHex(accent, 80, ACCENT_SURFACES[theme].ink);

/** The two lines the standard draws: 4.5 to 1 for text, 3 to 1 for the parts of a control that are not text. */
export const TEXT_CONTRAST = 4.5;
export const COMPONENT_CONTRAST = 3;

/** The lowest contrast the brand colour reaches in any place the screens use it as text or as a button's fill, for one theme (`accent` is the text colour, `fill` the button's). */
export function accentWorst(accent: string, fill: string, theme: 'light' | 'dark'): number {
  const s = ACCENT_SURFACES[theme];
  const tint = accentTintText(accent, theme);
  const out = [contrastRatio(fill, s.buttonText), contrastRatio(accent, s.page), contrastRatio(accent, s.card)];
  for (const p of ACCENT_TINTS) for (const base of [s.page, s.card]) out.push(contrastRatio(tint, mixHex(accent, p, base)));
  return Math.min(...out);
}

/**
 * Why a brand (accent) colour cannot be used, in plain words, or null when it can. The colour is the primary button's fill under white text and
 * the colour of links and the chosen menu entry on the light page and cards (and, a little darker, on its own tint), so it must reach 4.5 to 1 in all of them
 * (which also satisfies 3 to 1 for its outlines). The dark theme is handled by `accentOnDark`, so any colour that passes here works there too.
 */
export function accentProblem(hex: string): string | null {
  if (!isHex6(hex)) return 'Use a color like #2563eb';
  const worst = accentWorst(hex, hex, 'light');
  if (worst >= TEXT_CONTRAST) return null;
  return `This color is too light to read: white button text and links would reach only ${worst.toFixed(1)} to 1 and people with low vision need at least ${TEXT_CONTRAST} to 1. Choose a darker color.`;
}

/** The brand colour as link and highlight text on the dark theme: the colour itself when it is already readable there, else lightened toward white until it is (4.5 to 1 on the card, the page and its tints). */
export function accentOnDark(hex: string): string {
  if (!isHex6(hex)) return hex;
  for (let p = 0; p <= 100; p += 2) { const c = mixHex('#ffffff', p, hex); if (accentWorst(c, '#000000', 'dark') >= TEXT_CONTRAST) return c; }
  return '#ffffff';
}
