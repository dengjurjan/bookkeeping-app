import { useLayoutEffect } from 'react';

/**
 * Sizes an element to the space left below it in the window, so what is inside can use exactly the room there is: a table scrolls, a chart
 * stretches, and the parts below stay in view. `min` is the least height it will take (a very short window then scrolls the page instead);
 * `ready` is any value that changes when the element first appears, for pages that show it only after loading.
 */
export function useFit(ref: React.RefObject<HTMLDivElement | null>, min = 320, ready: unknown = true) {
  useLayoutEffect(() => {
    const fit = () => {
      const el = ref.current; if (!el) return;
      const bottomMargin = parseFloat(getComputedStyle(el.closest('main') ?? document.body).paddingBottom) || 0;
      // measured from the page's own top, not from wherever it happens to be scrolled
      const height = `${Math.max(min, window.innerHeight - (el.getBoundingClientRect().top + window.scrollY) - bottomMargin)}px`;
      if (el.style.height !== height) el.style.height = height;
    };
    window.scrollTo(0, 0); fit(); window.addEventListener('resize', fit);
    // something that arrives later above it (a warning banner, say) moves it down: measure again
    const later = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => fit());
    later?.observe(ref.current?.closest('main') ?? document.body);
    return () => { window.removeEventListener('resize', fit); later?.disconnect(); };
  }, [ref, min, ready]);
}
