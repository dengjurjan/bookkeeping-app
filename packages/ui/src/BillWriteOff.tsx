// Settings, accounts tab: which income account a written-off (forgiven) bill is recognised in, and the number prefix. Nothing here works out money.
import { useEffect, useState } from 'react';
import { api, ApiFailure, type Account } from './api.ts';
import { Combobox } from './Combobox.tsx';
import { Notify, toast } from './Toast.tsx';
import { useGet } from './Sales.tsx';

const NEW = '__new__';
type Setting = { accountId: string | null; prefix: string; inUse: boolean };

export function BillWriteOffSetting({ canEdit }: { canEdit: boolean }) {
  const cur = useGet<Setting>('/api/settings/bill-writeoff');
  const list = useGet<Account[]>('/api/accounts');
  const accounts = list.data ?? [];
  const [accountId, setAccountId] = useState('');
  const [prefix, setPrefix] = useState('BWO-');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { if (cur.data) { setAccountId(cur.data.accountId ?? ''); setPrefix(cur.data.prefix); } }, [cur.data]);
  const locked = !!cur.data?.inUse;
  const save = async () => {
    setBusy(true); setError(null);
    try {
      await api('PUT', '/api/settings/bill-writeoff', accountId === NEW ? { accountId: null, createAccount: true, prefix } : { accountId: accountId || null, prefix });
      toast('Bill write-off settings saved.'); cur.reload(); list.reload();
    } catch (e) { setError(e instanceof ApiFailure ? e.message + (e.issues?.length ? ': ' + e.issues.map((i) => i.message).join('; ') : '') : 'Could not save.'); } finally { setBusy(false); }
  };
  return (
    <div className="setrow">
      <div className="settext">
        <label className="settitle" htmlFor="set-billWriteoffAccount">Written-off bills income account</label>
        <div className="setdesc">Where a bill you no longer owe (the vendor forgave it) is recorded as income. An active revenue account. Choose none to switch bill write-offs off. Once a bill has been written off it cannot be changed. Tax rules may treat forgiven debt as taxable income, so ask your tax preparer.</div>
      </div>
      <div className="setinput">
        <Notify kind="err" message={error ?? cur.error} />
        <Combobox id="set-billWriteoffAccount" aria-label="Written-off bills income account" disabled={!canEdit || locked} value={accountId} onChange={(v) => setAccountId(v)}>
          <option value="">None</option>
          {!accountId.length || accountId === NEW ? <option value={NEW}>Create “Debt Forgiveness Income”</option> : null}
          {accounts.filter((a) => a.type === 'revenue' && (!a.archived || a.id === accountId)).map((a) => <option key={a.id} value={a.id}>{a.code} · {a.name}</option>)}
        </Combobox>
        <label style={{ display: 'block', marginTop: 8 }}>Number prefix <input aria-label="Bill write-off number prefix" maxLength={10} disabled={!canEdit} value={prefix} onChange={(e) => setPrefix(e.target.value)} style={{ width: 90 }} /></label>
        <button type="button" className="btn primary" style={{ marginTop: 8 }} disabled={!canEdit || busy || !cur.data} onClick={() => void save()}>{busy ? 'Saving…' : 'Save bill write-off settings'}</button>
      </div>
    </div>
  );
}
