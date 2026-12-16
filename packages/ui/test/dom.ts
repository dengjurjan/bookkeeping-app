// The fake browser (happy-dom) the screens run in. Loaded before anything else (node --import), because the screen libraries look for a browser as they load.
import { Window } from 'happy-dom';

const win = new Window({ url: 'https://localhost/', width: 1100, height: 800 });
const g = globalThis as Record<string, unknown>;
for (const k of ['window', 'document', 'navigator', 'HTMLElement', 'HTMLInputElement', 'HTMLDialogElement', 'Node', 'Event', 'KeyboardEvent', 'MouseEvent', 'MutationObserver', 'getComputedStyle', 'sessionStorage', 'localStorage', 'requestAnimationFrame', 'cancelAnimationFrame', 'SVGElement', 'Element', 'DocumentFragment', 'CustomEvent', 'FocusEvent', 'InputEvent', 'ResizeObserver', 'IntersectionObserver']) {
  try { Object.defineProperty(g, k, { value: (win as unknown as Record<string, unknown>)[k], configurable: true, writable: true }); } catch { /* read-only in this runtime */ }
}
(g as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(win as unknown as { matchMedia?: unknown }).matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
g.matchMedia = (win as unknown as { matchMedia: unknown }).matchMedia;
// a few browser features the screens use that this fake browser lacks
const proto = (win as unknown as { HTMLDialogElement: { prototype: Record<string, unknown> } }).HTMLDialogElement.prototype;
proto.showModal ??= function (this: { open: boolean; setAttribute: (a: string, b: string) => void }) { this.open = true; this.setAttribute('open', ''); };
proto.close ??= function (this: { open: boolean; removeAttribute: (a: string) => void }) { this.open = false; this.removeAttribute('open'); };

