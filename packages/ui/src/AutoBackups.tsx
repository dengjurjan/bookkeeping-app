// The owner's side of automatic backups (stage 8): what is kept, a second place, and what is wrong, if anything. The rules themselves live in the
// engine (backup-plan.ts and auto-backup.ts); this only asks and shows.
import { fd } from './dates.tsx';
import { useCallback, useEffect, useState } from 'react';
import { api, ApiFailure, type AutoBackupStatus, type Tiers } from './api.ts';
import { confirmBox } from './Confirm.tsx';
import { toast } from './Toast.tsx';

const size = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : n < 1024 ** 3 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${(n / 1024 ** 3).toFixed(1)} GB`);
const when = (iso: string) => `${fd(iso.slice(0, 10))} ${iso.slice(11, 16)}`; // the company's date format, then the time
const LABELS: [keyof Tiers, string, string][] = [['daily', 'Daily', 'days'], ['weekly', 'Weekly', 'weeks'], ['quarterly', 'Quarterly', 'quarters'], ['annual', 'Yearly', 'years']];

export function AutoBackups({ reloadKey, onChanged }: { reloadKey: unknown; onChanged: () => void }) {
  const [st, setSt] = useState<AutoBackupStatus | null>(null);
  const [draft, setDraft] = useState<Record<keyof Tiers, string> | null>(null);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await api<AutoBackupStatus>('GET', '/api/company/backup-settings');
      setSt(s);
      setDraft((d) => d ?? (Object.fromEntries(LABELS.map(([k]) => [k, String(s.tiers[k])])) as Record<keyof Tiers, string>));
    } catch (e) { setError(e instanceof ApiFailure || e instanceof Error ? e.message : 'Unexpected error'); }
  }, []);
  useEffect(() => { void load(); }, [load, reloadKey]);
  if (!st || !draft) return error ? <div className="banner err" role="alert">{error}</div> : null;

  const parsed = Object.fromEntries(LABELS.map(([k]) => [k, /^\d{1,2}$/.test(draft[k].trim()) ? Number(draft[k]) : NaN])) as Record<keyof Tiers, number>;
  const bad = LABELS.filter(([k]) => !(parsed[k] >= st.limits[k][0] && parsed[k] <= st.limits[k][1]));
  const changed = LABELS.some(([k]) => parsed[k] !== st.tiers[k]);
  const lowered = LABELS.some(([k]) => parsed[k] < st.tiers[k]);

  const put = async (body: unknown, done: string) => {
    setError(null);
    try { const s = await api<AutoBackupStatus>('PUT', '/api/company/backup-settings', body); setSt(s); setDraft(Object.fromEntries(LABELS.map(([k]) => [k, String(s.tiers[k])])) as Record<keyof Tiers, string>); toast(done); onChanged(); return true; }
    catch (e) { setError(e instanceof Error ? e.message : 'Unexpected error'); return false; }
  };
  const save = async () => {
    if (lowered) {
      try {
        const p = await api<{ wouldRemove: string[]; blocked: string | null }>('POST', '/api/company/backup-settings/preview', { tiers: parsed });
        const n = p.wouldRemove.length;
        const msg = n === 0 ? 'Keeping fewer backups does not remove any of the ones you have now.' : `Keeping fewer backups will remove ${n} of the automatic ones you have now. Nothing is removed yet: it happens after the next automatic backup has passed its check, and it cannot be undone.`;
        if (n > 0 && !(await confirmBox(msg, { label: 'Keep fewer', danger: true }))) return;
      } catch (e) { setError(e instanceof Error ? e.message : 'Unexpected error'); return; }
    }
    await put({ tiers: parsed }, 'Backup choices saved.');
  };
  const chooseFolder = async () => { const p = await window.booksDesktop!.pickBackupFolder(); if (p) await put({ second: p }, 'The second place was saved.'); };

  return (
    <div className="card" style={{ marginBottom: 12 }}>
      <div className="row"><b>Automatic backups</b><span className="spacer" />
        <span className="muted">{st.last ? `Last: ${when(st.last.at)}, checked` : 'None yet: the first is made soon after the program starts'}</span></div>
      <p className="muted" style={{ margin: '4px 0 8px' }}>One is made the first time the program is open each day, and again when it closes. Old ones are removed only after a new one has passed its check, and only automatic ones are ever removed.</p>
      {error && <div className="banner err" role="alert">{error}</div>}
      {st.problem && <div className="banner err" role="alert">{st.problem.message}</div>}
      {st.clockBlocked && <div className="banner warn">The date on this computer is earlier than the newest backup, so no old backups are being removed until it is put right.</div>}
      {st.second && !st.second.reachable && <div className="banner warn">{st.second.problem ?? 'The second place cannot be reached.'} The backups in the usual place are still being made.</div>}
      {st.safety.some((s) => s.healthOk === false) && <div className="banner warn">A safety copy is being kept because “Check my books” found a problem after {st.safety.filter((s) => s.healthOk === false).map((s) => s.madeBefore).join(' and ')}. It stays until you remove it.</div>}

      <div className="row" style={{ alignItems: 'flex-end', flexWrap: 'wrap', gap: 12 }}>
        {LABELS.map(([k, label, unit]) => (
          <div key={k}>
            <label className="f" htmlFor={`tier-${k}`}>{label}</label>
            <input id={`tier-${k}`} inputMode="numeric" style={{ width: 70 }} value={draft[k]} aria-invalid={bad.some(([b]) => b === k)} onChange={(e) => setDraft({ ...draft, [k]: e.target.value })} />
            <div className="muted" style={{ fontSize: 12 }}>last {st.limits[k][0] === 0 ? '0 to' : `${st.limits[k][0]} to`} {st.limits[k][1]} {unit}</div>
          </div>
        ))}
        <button className="btn primary" disabled={!changed || bad.length > 0} onClick={save}>Save</button>
        {changed && <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={() => setDraft(Object.fromEntries(LABELS.map(([k]) => [k, String(st.tiers[k])])) as Record<keyof Tiers, string>)}>Cancel</button>}
      </div>
      {bad.length > 0 && <div className="muted" style={{ color: 'var(--bad)' }}>Use whole numbers inside the limits shown: {bad.map(([, l]) => l).join(', ')}.</div>}

      <div style={{ marginTop: 12 }}>
        <label className="f" htmlFor="second-place">A second place for every backup (another drive or a shared folder)</label>
        {st.second ? (
          <div className="row"><code style={{ overflowWrap: 'anywhere' }}>{st.second.path}</code><span className="spacer" />
            {window.booksDesktop && <button className="btn" onClick={chooseFolder}>Change…</button>}
            <button data-icon="trash" title="Remove" aria-label="Remove" className="btn" onClick={async () => { if (await confirmBox('Remove the second place? Backups already copied there stay where they are, but no more are copied or cleaned up.', { label: 'Remove', danger: true })) await put({ second: null }, 'The second place was removed.'); }}>Remove</button></div>
        ) : window.booksDesktop ? (
          <div className="row"><span className="muted">None</span><span className="spacer" /><button className="btn" onClick={chooseFolder}>Choose folder…</button></div>
        ) : (
          <div className="row"><input id="second-place" style={{ flex: 1 }} placeholder="/path/to/folder" value={typed} onChange={(e) => setTyped(e.target.value)} /><button className="btn" disabled={!typed.trim()} onClick={async () => { if (await put({ second: typed.trim() }, 'The second place was saved.')) setTyped(''); }}>Save</button></div>
        )}
      </div>

      <p className="muted" style={{ margin: '12px 0 0' }}>
        Backups use {size(st.disk.usedBytes)} now and at most about {size(st.disk.mostBytes)} with these choices (the size of this company times the copies kept){st.disk.freeBytes !== null ? `; ${size(st.disk.freeBytes)} is free on this disk` : ''}. If the disk is nearly full, a backup is skipped and you are told.
      </p>
    </div>
  );
}
