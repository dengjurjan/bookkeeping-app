import { useEffect, useRef } from 'react';

/** A modal dialog on the browser's own <dialog>: it traps focus and is announced as a dialog. By default Esc and a click on the dimmed backdrop close it; a form that creates something is not dismissible, so only its own Cancel or Create button ends it and nothing typed is lost by accident. */
export function Modal({ title, onClose, children, dismissible = true }: { title: string; onClose: () => void; children: React.ReactNode; dismissible?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = ref.current; if (d && !d.open) d.showModal(); }, []);
  return (
    <dialog ref={ref} className="modal" aria-label={title} onCancel={(e) => { e.preventDefault(); if (dismissible) onClose(); }}
      onMouseDown={(e) => { if (dismissible && e.target === ref.current) onClose(); }}>
      <h2 style={{ marginTop: 0 }}>{title}</h2>
      {children}
    </dialog>
  );
}
