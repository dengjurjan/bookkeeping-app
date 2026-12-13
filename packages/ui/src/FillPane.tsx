import { useLayoutEffect, useRef } from 'react';

/** A pane that takes all the height left under whatever sits above it, so the page never scrolls. Its last child is the list: it shrinks to fit and scrolls inside itself. */
export function FillPane({ children, ...rest }: React.HTMLAttributes<HTMLDivElement>) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const measure = () => {
      const main = el.closest('main') ?? document.body;
      const bottom = parseFloat(getComputedStyle(main).paddingBottom) || 0;
      const top = el.getBoundingClientRect().top - el.scrollTop * 0; // the pane itself never moves; only its content scrolls
      el.style.height = `${Math.max(160, window.innerHeight - top - bottom)}px`;
    };
    measure();
    window.addEventListener('resize', measure);
    const ro = new ResizeObserver(measure); ro.observe(document.body);
    return () => { window.removeEventListener('resize', measure); ro.disconnect(); };
  });
  return <div ref={ref} {...rest} className={'fillpane' + (rest.className ? ' ' + rest.className : '')} style={rest.style}>{children}</div>;
}
