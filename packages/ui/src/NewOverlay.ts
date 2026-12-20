import { useEffect, useRef } from 'react';

/** What a screen is given when it is shown as the "New" overlay over another page (see NewMenu in App.tsx): it starts on its blank form, and says when that is over. */
export type OverlayParams = { create?: number; overlay?: boolean; onExit?: () => void };

/** In the overlay, the screen tells the host once its form, panel or dialog has been closed (view is null again), so the overlay goes away and the page underneath is as it was. */
export function useOverlayExit(params: { onExit?: () => void } | null | undefined, view: string | null | boolean) {
  const exit = useRef(params?.onExit);
  exit.current = params?.onExit;
  const done = !view;
  useEffect(() => { if (done) exit.current?.(); }, [done]);
}
