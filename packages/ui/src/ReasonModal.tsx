import { useState } from 'react';
import { Modal, ModalActions } from './Modal';

/** Asks for the reason behind a reopen, which is written to the audit trail. Not dismissible: only Cancel or Reopen ends it, so a half-typed reason is never lost by a stray click. */
export function ReasonModal({ title, prompt, confirmLabel, onConfirm, onClose }: { title: string; prompt: string; confirmLabel: string; onConfirm: (reason: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const ok = reason.trim().length > 0;
  return (
    <Modal title={title} onClose={onClose} dismissible={false}>
      <form id="reason-form" onSubmit={(e) => { e.preventDefault(); if (ok) onConfirm(reason.trim()); }}>
        <label style={{ display: 'block' }}>{prompt}
          <textarea placeholder="Reason" autoFocus rows={3} value={reason} onChange={(e) => setReason(e.target.value)} style={{ display: 'block', width: '100%', marginTop: 6 }} />
        </label>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="submit" form="reason-form" className="btn primary" disabled={!ok}>{confirmLabel}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}
