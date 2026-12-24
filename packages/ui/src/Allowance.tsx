// The allowance for doubtful accounts. Rule: nothing here works out money. The engine estimates the allowance from the aging, says what the
// adjusting entry would be, and posts it only when the person has seen the same figure (the amount is sent back with the request).
import { SortTable } from './SortTable.tsx';
import { useEffect, useState } from 'react';
import { api, ApiFailure, type Account } from './api.ts';
import { Combobox } from './Combobox.tsx';
import { Modal, ModalActions } from './Modal.tsx';
import { Notify, toast } from './Toast.tsx';
import { useCan } from './Auth.tsx';
import { useGet } from './Sales.tsx';
import { fd } from './dates.tsx';

const NEW = '__new__';
const BUCKETS: [string, string][] = [['current', 'Not yet due'], ['days1to30', '1–30 days late'], ['days31to60', '31–60 days late'], ['days61to90', '61–90 days late'], ['over90', 'Over 90 days late']];
type Rates = Record<string, string>;
type AllowanceSettings = { accountId: string | null; ratesSet: boolean; ratesPercent: Rates };
type Review = {
  asOf: string; buckets: { bucket: string; balance: string; ratePercent: string; estimate: string }[]; required: string; current: string; adjustment: string;
  direction: 'increase' | 'decrease' | 'none'; ratesSet: boolean; past: { id: string; asOf: string; required: string; amount: string }[];
};

/** Settings, accounts tab: which account holds the allowance and the percentage for each aging bucket. */
export function AllowanceSetting({ canEdit, onChanged }: { canEdit: boolean; onChanged?: () => void }) {
  const cur = useGet<AllowanceSettings>('/api/settings/allowance');
  const list = useGet<Account[]>('/api/accounts');
  const accounts = list.data ?? [];
  const [accountId, setAccountId] = useState('');
  const [rates, setRates] = useState<Rates>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (cur.data) { setAccountId(cur.data.accountId ?? ''); setRates(cur.data.ratesPercent); } }, [cur.data]);
  const save = async () => {
    setBusy(true); setError(null);
    try {
      await api('PUT', '/api/settings/allowance', accountId === NEW ? { accountId: null, createAccount: true, ratesPercent: rates } : { accountId: accountId || null, ratesPercent: rates });
      toast('Allowance settings saved.'); cur.reload(); list.reload(); onChanged?.();
    } catch (e) { setError(e instanceof ApiFailure ? e.message + (e.issues?.length ? ': ' + e.issues.map((i) => i.message).join('; ') : '') : 'Could not save.'); } finally { setBusy(false); }
  };
  const locked = !!cur.data?.accountId && false;
  return (
    <div className="setrow">
      <div className="settext">
        <label className="settitle" htmlFor="set-allowanceAccount">Allowance for doubtful accounts</label>
        <div className="setdesc">An asset account with a credit balance that holds your estimate of what customers will not pay. Choose none to write bad debts straight to expense. Once it has entries it cannot be changed or switched off.</div>
      </div>
      <div className="setinput">
        <Notify kind="err" message={error ?? cur.error} />
        <Combobox id="set-allowanceAccount" aria-label="Allowance account" disabled={!canEdit || locked} value={accountId} onChange={(v) => setAccountId(v)}>
          <option value="">None</option>
          {!accountId.length || accountId === NEW ? <option value={NEW}>Create “Allowance for Doubtful Accounts”</option> : null}
          {accounts.filter((a) => a.type === 'asset' && (!a.archived || a.id === accountId)).map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
        </Combobox>
        <div style={{ display: 'grid', gridTemplateColumns: 'auto 90px', gap: 6, marginTop: 8, alignItems: 'center' }}>
          {BUCKETS.map(([k, label]) => (
            <label key={k} style={{ display: 'contents' }}>
              <span>{label} %</span>
              <input aria-label={`${label} percent`} inputMode="decimal" disabled={!canEdit} value={rates[k] ?? ''} onChange={(e) => setRates({ ...rates, [k]: e.target.value })} />
            </label>
          ))}
        </div>
        <button type="button" className="btn primary" style={{ marginTop: 8 }} disabled={!canEdit || busy || !cur.data} onClick={() => void save()}>{busy ? 'Saving…' : 'Save allowance settings'}</button>
      </div>
    </div>
  );
}

/** Under the receivables aging: what the allowance should be, what it is, and the button that posts the difference. */
export function AllowancePanel({ fmt }: { fmt: (v: string) => string }) {
  const can = useCan()('sales.write');
  const r = useGet<Review>('/api/allowance');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (r.error && /no allowance account/i.test(r.error)) return null;
  if (r.error) return <Notify kind="err" message={r.error} />;
  if (!r.data) return null;
  const d = r.data;
  const post = async () => {
    setBusy(true); setError(null);
    try {
      await api('POST', '/api/allowance/adjustments', { asOf: d.asOf, expectedAmount: d.adjustment });
      setOpen(false); toast('Allowance adjustment posted.'); r.reload?.();
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not post.'); } finally { setBusy(false); }
  };
  return (
    <div style={{ marginTop: 18 }}>
      <b>Allowance for doubtful accounts</b>
      <SortTable style={{ marginTop: 6 }}>
        <thead><tr><th>Aging bucket</th><th className="num">Owed</th><th className="num">Percent</th><th className="num">Estimate</th></tr></thead>
        <tbody>
          {d.buckets.map((b) => <tr key={b.bucket}><td>{BUCKETS.find(([k]) => k === b.bucket)?.[1]}</td><td className="num">{fmt(b.balance)}</td><td className="num">{b.ratePercent}%</td><td className="num">{fmt(b.estimate)}</td></tr>)}
          <tr><td><b>Allowance needed</b></td><td /><td /><td className="num"><b>{fmt(d.required)}</b></td></tr>
          <tr><td>Allowance in the books</td><td /><td /><td className="num">{fmt(d.current)}</td></tr>
          <tr><td><b>{d.direction === 'decrease' ? 'To release' : 'To add'}</b></td><td /><td /><td className="num"><b>{fmt(d.direction === 'decrease' ? d.adjustment.replace('-', '') : d.adjustment)}</b></td></tr>
        </tbody>
      </SortTable>
      {!d.ratesSet && <p className="muted">Set the percentages in Settings, Accounts, before posting an adjustment.</p>}
      {can && d.ratesSet && d.direction !== 'none' && <button type="button" className="btn primary" style={{ marginTop: 8 }} onClick={() => setOpen(true)}>Post adjustment…</button>}
      {d.direction === 'none' && d.ratesSet && <p className="muted">The allowance equals the estimate.</p>}
      {open && (
        <Modal title="Post allowance adjustment" onClose={() => setOpen(false)} dismissible={false}>
          <p>{d.direction === 'decrease' ? 'Reduce' : 'Increase'} the allowance for doubtful accounts by <b>{fmt(d.direction === 'decrease' ? d.adjustment.replace('-', '') : d.adjustment)}</b>, dated {fd(d.asOf)}.
            This posts a journal entry {d.direction === 'decrease' ? 'from the allowance back to bad debt expense' : 'from bad debt expense to the allowance'}. It can be reversed like any entry.</p>
          <Notify kind="err" message={error} />
          <ModalActions>
            <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" disabled={busy} onClick={() => setOpen(false)}>Cancel</button><span className="spacer" />
            <button type="button" className="btn primary" disabled={busy} onClick={() => void post()}>{busy ? 'Posting…' : 'Post adjustment'}</button>
          </ModalActions>
        </Modal>
      )}
    </div>
  );
}
