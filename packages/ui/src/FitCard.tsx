import { useLayoutEffect, useRef } from 'react';

/** Whether anything after the card takes room on the page. A slide-out or a dialog is laid over the page (fixed or absolute), so it does not count. */
const followedInFlow = (el: HTMLElement): boolean => {
  for (let s = el.nextElementSibling; s; s = s.nextElementSibling) {
    const cs = getComputedStyle(s);
    if (cs.display !== 'none' && cs.position !== 'fixed' && cs.position !== 'absolute') return true;
  }
  return false;
};

/**
 * A card that keeps to its natural height until the page would run past the window (and nothing else follows it). Then it takes exactly the height left below it and the
 * table inside (wrapped in `.scrolltable`) scrolls with its header fixed, so the page itself never scrolls and nothing sits out of reach.
 */
export function FitCard({ children, style, always }: { children: React.ReactNode; style?: React.CSSProperties; always?: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    let busy = false;
    const measure = () => {
      if (busy) return; busy = true;
      el.classList.remove('fit'); el.style.height = '';
      const main = el.closest('main') ?? document.body;
      const bottom = parseFloat(getComputedStyle(main).paddingBottom) || 0;
      const top = el.getBoundingClientRect().top + window.scrollY; // from the page's own top, wherever it is scrolled to
      const avail = window.innerHeight - top - bottom;
      // only the last thing on a page can take the height that is left; a card with more below it lets the page scroll instead
      if (!followedInFlow(el) && (always || document.documentElement.scrollHeight > window.innerHeight + 1) && avail >= 220) { el.style.height = `${avail}px`; el.classList.add('fit'); }
      requestAnimationFrame(() => { busy = false; });
    };
    measure();
    window.addEventListener('resize', measure);
    const ro = new ResizeObserver(measure);
    el.querySelectorAll('table').forEach((t) => ro.observe(t));
    return () => { window.removeEventListener('resize', measure); ro.disconnect(); };
  });
  return <div ref={ref} className="card fitcard" style={style}>{children}</div>;
}
