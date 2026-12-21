// "Renumber accounts": move the whole chart to one code width (4 digits to 8). Nothing is stored by code, only by account, so history and balances
// do not change. Zeros go in after the first two digits by default (1010 becomes 10000010); any line can be set by hand. The engine makes the plan
// (and re-checks it when it is applied), so what is shown here is exactly what will happen.
import { useEffect, useState } from 'react';
import { Modal, ModalActions } from './Modal.tsx';
import { Field } from './Field.tsx';
import { DataList } from './DataTable.tsx';
import { Notify, toast } from './Toast.tsx';
import { api, ApiFailure } from './api.ts';

type Row = { id: string; code: string; name: string; type: string; archived: boolean; newCode: string | null; how: 'same' | 'padded' | 'chosen' | 'needs'; problem: string | null };
type Plan = { width: number; rows: Row[]; problems: number; changed: number; applied: boolean };
const WIDTH = 8;

export function RenumberAccounts({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [plan, setPlan] = useState<Plan | null>(null);
  const [reason, setReason] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const changes = Object.entries(edits).map(([id, code]) => ({ id, code }));

  // the plan, from the engine, again after every edit
  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      api<Plan>('POST', '/api/accounts/renumber', { width: WIDTH, changes }).then((p) => { if (live) { setPlan(p); setError(null); } })
        .catch((e) => { if (live) setError(e instanceof ApiFailure ? e.message : 'Unexpected error'); });
    }, plan ? 250 : 0);
    return () => { live = false; clearTimeout(t); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [JSON.stringify(changes)]);

  const apply = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api<Plan>('POST', '/api/accounts/renumber', { width: WIDTH, changes, apply: true, reason: reason.trim() });
      toast(`Renumbered ${r.changed} account${r.changed === 1 ? '' : 's'} to ${WIDTH} digits.`);
      onDone();
      onClose();
    } catch (e) { setError(e instanceof ApiFailure ? e.message : 'Unexpected error'); setBusy(false); }
  };
  const ready = !!plan && plan.problems === 0 && plan.changed > 0 && reason.trim().length >= 3 && !busy;
  const uniform = !!plan && plan.changed === 0 && plan.problems === 0;

  return (
    <Modal title="Renumber accounts" wide dismissible={false} onClose={onClose}>
      <p className="sub" style={{ marginTop: 0 }}>
        Moves every account to a code of {WIDTH} digits, so there is room to grow. Your entries, balances and reports do not change: they follow the account, not its number.
        Zeros go in after the first two digits (1010 becomes 10000010), which keeps the order. Change any line you like; nothing happens until you press the button below.
        A backup copy of the file is made first, and the change is written to the audit trail.
      </p>
      <Notify kind="err" message={error} />
      {uniform && <div className="banner">Every account already has a {WIDTH}-digit code. Nothing to change.</div>}
      {plan && (
        <>
          <div className="scrolltable" style={{ maxHeight: '45vh', overflow: 'auto' }} tabIndex={0} aria-label="Old and new account codes">
            <DataList inline rowKey={(r: Row) => r.id} rows={plan.rows} empty="No accounts."
              columns={[
                { key: 'old', header: 'Old code', cell: (r: Row) => r.code },
                { key: 'new', header: 'New code', style: { minWidth: 150 }, cell: (r: Row) => (
                  <Field bare error={r.problem ?? undefined}>
                    <input aria-label={`New code for ${r.code} ${r.name}`} inputMode="numeric" value={edits[r.id] ?? r.newCode ?? ''} maxLength={12}
                      onChange={(e) => setEdits({ ...edits, [r.id]: e.target.value })} style={{ width: '100%' }} />
                  </Field>) },
                { key: 'name', header: 'Name', cell: (r: Row) => <>{r.name}{r.archived && <span className="chip draft" style={{ marginLeft: 8 }}>archived</span>}</> },
                { key: 'type', header: 'Type', cell: (r: Row) => r.type },
              ]} />
          </div>
          <label className="f" style={{ marginTop: 12 }}>Reason (for the audit trail)</label>
          <input aria-label="Reason" placeholder="For example: room for more accounts" value={reason} onChange={(e) => setReason(e.target.value)} style={{ width: '100%' }} />
        </>
      )}
      <ModalActions>
        <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button>
        <span className="spacer" />
        {plan && <span className="muted" style={{ marginRight: 12 }}>{plan.problems ? `${plan.problems} to fix` : `${plan.changed} will change`}</span>}
        <button type="button" className="btn primary" disabled={!ready} onClick={() => void apply()}>Renumber {plan ? plan.changed : ''} accounts</button>
      </ModalActions>
    </Modal>
  );
}
