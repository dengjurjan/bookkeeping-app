// One confirmation dialog for the whole app, in place of the browser's own confirm(): the same look as every other dialog, focus on the safe choice
// (Cancel), Esc and a click outside both mean "no". Call it like confirm, but await it: `if (await confirmBox('Delete X?')) …`.
import { useEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { ModalHead } from './Modal.tsx';

function Box({ message, label, danger, done }: { message: string; label: string; danger: boolean; done: (ok: boolean) => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { const d = ref.current; if (d && !d.open) d.showModal(); }, []);
  return (
    <dialog ref={ref} className="modal confirm" aria-label={label} onCancel={(e) => { e.preventDefault(); done(false); }}
      onMouseDown={(e) => { if (e.target === ref.current) done(false); }}>
      <ModalHead title="Are you sure?" onClose={() => done(false)} />
      <div className="modal-body">
        <p style={{ margin: 0, lineHeight: 1.5 }}>{message}</p>
      </div>
      <div className="modal-foot">
        <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" autoFocus onClick={() => done(false)}>Cancel</button><span className="spacer" />
        <button type="button" className={danger ? 'btn danger' : 'btn primary'} onClick={() => done(true)}>{label}</button>
      </div>
    </dialog>
  );
}

export function confirmBox(message: string, opts: { label?: string; danger?: boolean } = {}): Promise<boolean> {
  const first = /^(Delete|Remove|Reverse|Close|Post)\b/.exec(message)?.[1];
  const label = opts.label ?? first ?? 'Confirm';
  const danger = opts.danger ?? (first === 'Delete' || first === 'Remove');
  return new Promise((resolve) => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const done = (ok: boolean) => { root.unmount(); host.remove(); resolve(ok); };
    root.render(<Box message={message} label={label} danger={danger} done={done} />);
  });
}
