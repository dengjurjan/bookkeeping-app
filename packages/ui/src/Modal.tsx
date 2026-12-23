import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

const FootSlot = createContext<HTMLElement | null>(null);

/** Puts its children (the buttons) in the footer of the dialog it is inside: the bottom band, apart from the form. Renders nothing outside a dialog. */
export function ModalActions({ children }: { children: React.ReactNode }) {
  const slot = useContext(FootSlot);
  return slot ? createPortal(children, slot) : null;
}

/** Opens the dialog as a modal (the rest of the page cannot be reached while it is open) and, when it goes away, puts the keyboard back on what had it before: the button that opened it.
 *  What had the keyboard is read while drawing, before a field inside the dialog with autoFocus takes it. */
export function useModal(ref: React.RefObject<HTMLDialogElement | null>) {
  const [before] = useState(() => (document.activeElement instanceof HTMLElement ? document.activeElement : null));
  useEffect(() => {
    const d = ref.current;
    if (d && !d.open) d.showModal();
    return () => { if (before?.isConnected) before.focus(); };
  }, [ref, before]);
}

/** A modal dialog on the browser's own <dialog>: it traps focus and is announced as a dialog. By default Esc and a click on the dimmed backdrop close it; a form that creates something is not dismissible, so only its own Cancel or Create button ends it and nothing typed is lost by accident. */
export function Modal({ title, onClose, children, dismissible = true, wide = false, sharp = false }: { title: string; onClose: () => void; children: React.ReactNode; dismissible?: boolean; /** a roomier dialog for a form with several fields */ wide?: boolean; /** square corners, for the mail screens */ sharp?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  const [foot, setFoot] = useState<HTMLElement | null>(null);
  useModal(ref);
  return (
    <dialog ref={ref} aria-modal="true" className={(wide ? 'modal wide' : 'modal') + (sharp ? ' sharp' : '')} aria-label={title} onCancel={(e) => { e.preventDefault(); if (dismissible) onClose(); }}
      onClose={() => onClose()} /* the browser can close a dialog itself (a second Esc); the screen must then forget it, or the button that opened it does nothing the next time */
      onMouseDown={(e) => { if (dismissible && e.target === ref.current) onClose(); }}>
      <ModalHead title={title} onClose={dismissible ? onClose : undefined} />
      <FootSlot.Provider value={foot}><div className="modal-body">{children}</div></FootSlot.Provider>
      <div className="modal-foot" ref={setFoot} />
    </dialog>
  );
}

/** The header every dialog has: the title on a band of its own, and a close button at the right when the dialog can be dismissed. */
export function ModalHead({ title, onClose }: { title: string; onClose?: () => void }) {
  return (
    <div className="modal-head">
      <h2 title={title}>{title}</h2>
      {onClose && (
        <button type="button" className="slideout-x" aria-label="Close" title="Close" onClick={onClose}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M3 3l10 10M13 3L3 13" /></svg>
        </button>
      )}
    </div>
  );
}
