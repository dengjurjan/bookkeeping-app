import { useLayoutEffect, useRef } from 'react';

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
      if (!el.nextElementSibling && (always || document.documentElement.scrollHeight > window.innerHeight + 1) && avail >= 220) { el.style.height = `${avail}px`; el.classList.add('fit'); }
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
