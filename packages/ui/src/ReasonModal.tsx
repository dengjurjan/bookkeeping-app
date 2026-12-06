import { useState } from 'react';
import { Modal } from './Modal';

/** Asks for the reason behind a reopen, which is written to the audit trail. Not dismissible: only Cancel or Reopen ends it, so a half-typed reason is never lost by a stray click. */
export function ReasonModal({ title, prompt, confirmLabel, onConfirm, onClose }: { title: string; prompt: string; confirmLabel: string; onConfirm: (reason: string) => void; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const ok = reason.trim().length > 0;
  return (
    <Modal title={title} onClose={onClose} dismissible={false}>
      <form onSubmit={(e) => { e.preventDefault(); if (ok) onConfirm(reason.trim()); }}>
        <label style={{ display: 'block' }}>{prompt}
          <textarea autoFocus rows={3} value={reason} onChange={(e) => setReason(e.target.value)} style={{ display: 'block', width: '100%', marginTop: 6 }} />
        </label>
        <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 14 }}>
          <button type="button" className="btn cancel" onClick={onClose}>Cancel</button>
          <button type="submit" className="btn primary" disabled={!ok}>{confirmLabel}</button>
        </div>
      </form>
    </Modal>
  );
}
