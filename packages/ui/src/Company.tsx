import { useCallback, useEffect, useState } from 'react';
import { api, ApiFailure, downloadFile, type BackupFile, type CompanyFile, type CompanyInfo, type Issue } from './api.ts';
import { Notify, toast } from './Toast.tsx';
import { Modal } from './Modal.tsx';

const size = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const when = (iso: string) => iso.slice(0, 16).replace('T', ' ');
const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function Problem({ error, issues }: { error: string | null; issues?: Issue[] }) {
  return <Notify kind="err" message={error} issues={issues} />;
}
const fail = (e: unknown, set: (m: string) => void, setIssues?: (i: Issue[]) => void) => {
  if (e instanceof ApiFailure) { set(e.message); setIssues?.(e.issues); } else set('Unexpected error');
};

function DeleteCompany({ file, onCancel, onDone }: { file: CompanyFile; onCancel: () => void; onDone: () => void }) {
  const expected = file.name ?? file.file; // an encrypted file's name cannot be read, so its file name is what is typed
  const [typed, setTyped] = useState('');
  const [keep, setKeep] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    setBusy(true); setError(null);
    try {
      const r = await api<{ backup: string | null }>('POST', '/api/company/delete', { file: file.file, confirm: typed, keepBackup: keep });
      toast(r.backup ? `Deleted ${expected}. A safety copy is in Backups.` : `Deleted ${expected}.`);
      onDone();
    } catch (e) { fail(e, setError); } finally { setBusy(false); }
  };
  return (
    <Modal title="Delete this company?" onClose={onCancel} dismissible={false}>
      <Problem error={error} />
      <p style={{ marginTop: 0 }}>This deletes <b>{expected}</b> ({file.file}, {size(file.sizeBytes)}, last changed {when(file.modified)}): every account, entry, invoice, bank statement and attached file in it.</p>
      <label className="row" style={{ gap: 8, alignItems: 'center', margin: '10px 0' }}><input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
        <span>Keep a safety copy in Backups, so this can be undone with Restore</span></label>
      {!keep && <div className="banner warn">With no safety copy, this cannot be undone. Backups you made earlier are not touched.</div>}
      <label className="f" style={{ marginTop: 10 }}>Type <b>{expected}</b> to confirm</label>
      <input style={{ width: '100%' }} autoFocus autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && typed === expected && !busy) void go(); }} />
      <div className="row" style={{ marginTop: 16 }}>
        <button className="btn cancel" onClick={onCancel}>Cancel</button><span className="spacer" />
        <button className="btn danger" disabled={busy || typed !== expected} onClick={() => void go()}>{busy ? 'Deleting…' : 'Delete company'}</button>
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- Choosing and creating company files

/** Open an existing company file or start a new one. Used on first run and from the Company screen. */
export function CompanyFiles({ onOpened, canCancel, onCancel, canDelete }: { onOpened: () => void; canCancel?: boolean; onCancel?: () => void; canDelete?: boolean }) {
  const [files, setFiles] = useState<CompanyFile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [unlocking, setUnlocking] = useState<string | null>(null);
  const [pw, setPw] = useState('');
  const [form, setForm] = useState({ name: '', currency: 'USD', fiscalYearStartMonth: 1, template: 'standard', password: '' });
  const [removing, setRemoving] = useState<CompanyFile | null>(null);
  const [protect, setProtect] = useState(true); // new companies are protected unless the person chooses otherwise

  const load = useCallback(async () => {
    try { setFiles(await api<CompanyFile[]>('GET', '/api/company/files')); } catch (e) { fail(e, setError); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const open = async (f: CompanyFile, password?: string) => {
    setError(null);
    try { await api('POST', '/api/company/open', { file: f.file, password }); setPw(''); onOpened(); }
    catch (e) {
      if (e instanceof ApiFailure && e.code === 'password_required') { setUnlocking(f.file); }
      else fail(e, setError);
    }
  };
  const create = async () => {
    setError(null); setIssues([]);
    try { await api('POST', '/api/company/new', { ...form, password: protect ? form.password || undefined : undefined }); onOpened(); }
    catch (e) { fail(e, setError, setIssues); }
  };
  const iss = (p: string) => issues.find((i) => i.path === p)?.message;

  return (
    <>
      <Problem error={error} />
      <div className="card">
        <div className="row"><b>Company files</b><span className="spacer" />{canCancel && <button className="btn cancel" onClick={onCancel}>Cancel</button>}</div>
        {files.length === 0 ? <p className="muted">No company files yet. Create one below.</p> : (
          <table style={{ marginTop: 8 }}>
            <thead><tr><th>Company</th><th>File</th><th>Last changed</th><th className="num">Size</th><th /></tr></thead>
            <tbody>
              {files.map((f) => (
                <tr key={f.file}>
                  <td>{f.name ?? <span className="muted">Locked</span>} {f.encrypted && <span className="chip draft" title="Encrypted with a password">🔒 encrypted</span>}</td>
                  <td className="muted">{f.file}</td><td className="muted">{when(f.modified)}</td><td className="num">{size(f.sizeBytes)}</td>
                  <td className="num">
                    {f.current ? <span className="chip posted">open</span> : unlocking === f.file ? (
                      <span className="row" style={{ justifyContent: 'flex-end' }}>
                        <input type="password" autoFocus placeholder="Password" autoComplete="off" value={pw} onChange={(e) => setPw(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') void open(f, pw); }} />
                        <button className="btn primary" onClick={() => open(f, pw)}>Unlock</button>
                      </span>
                    ) : <button className="btn" onClick={() => open(f)}>Open</button>}
                    {canDelete && <button className="btn danger" style={{ marginLeft: 6 }} disabled={f.current} title={f.current ? 'Open another company first, then delete this one' : 'Delete this company file'} onClick={() => setRemoving(f)}>Delete</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {removing && <DeleteCompany file={removing} onCancel={() => setRemoving(null)} onDone={() => { setRemoving(null); void load(); }} />}
      <div className="card">
        <b>Start a new company</b>
        <p className="muted" style={{ margin: '4px 0 10px' }}>Each company is its own file. It starts with a standard chart of accounts you can edit.</p>
        <div className="grid2">
          <div><label className="f">Company name</label><input style={{ width: '100%' }} value={form.name} className={iss('name') ? 'bad' : ''} onChange={(e) => setForm({ ...form, name: e.target.value })} />{iss('name') && <div className="fielderr">{iss('name')}</div>}</div>
          <div><label className="f">Currency (3 letters)</label><input value={form.currency} maxLength={3} className={iss('currency') ? 'bad' : ''} onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })} />{iss('currency') && <div className="fielderr">{iss('currency')}</div>}</div>
          <div><label className="f">Fiscal year starts in</label>
            <select value={form.fiscalYearStartMonth} onChange={(e) => setForm({ ...form, fiscalYearStartMonth: Number(e.target.value) })}>{months.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</select></div>
          <div><label className="f">Chart of accounts</label>
            <select value={form.template} onChange={(e) => setForm({ ...form, template: e.target.value })}><option value="standard">Standard small business</option><option value="empty">Empty (I will add my own)</option></select></div>
          <div><label className="f">Password to protect the file (12 or more characters)</label>
            <input type="password" autoComplete="new-password" disabled={!protect} value={form.password} className={iss('password') ? 'bad' : ''} onChange={(e) => setForm({ ...form, password: e.target.value })} />{iss('password') && <div className="fielderr">{iss('password')}</div>}</div>
        </div>
        <label className="row" style={{ marginTop: 12, gap: 8, alignItems: 'center' }}><input type="checkbox" checked={protect} onChange={(e) => setProtect(e.target.checked)} /> <span>Protect this company file with a password (recommended)</span></label>
        {protect
          ? <div className="banner warn" style={{ marginTop: 8 }}>A phrase of several unrelated words is easiest to remember and hardest to guess. If you forget it, nobody can recover the data in this file, including us.</div>
          : <div className="banner warn" style={{ marginTop: 8 }}>Without a password, anyone who can open this computer's folders (or a stolen laptop, or a copy in a cloud folder) can read all your books, and so can every backup.</div>}
        <div style={{ paddingTop: 12 }}><button className="btn primary" disabled={protect && !form.password} title={protect && !form.password ? 'Enter a password, or untick the box above' : ''} onClick={create}>Create company</button></div>
      </div>
    </>
  );
}

/** Shown before any company is open. */
export function ChooseCompany({ onOpened }: { onOpened: () => void }) {
  return (
    <main style={{ maxWidth: 820 }}>
      <h1>Choose a company</h1>
      <p className="sub">Open a company file, or start a new one.</p>
      <CompanyFiles onOpened={onOpened} />
    </main>
  );
}

// ---------------------------------------------------------------- The Company screen

export function CompanyScreen({ info, onSwitched }: { info: Extract<CompanyInfo, { open: true }>; onSwitched: () => void }) {
  const [backups, setBackups] = useState<BackupFile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const [restoring, setRestoring] = useState<string | null>(null);
  const [restore, setRestore] = useState({ name: '', password: '' });
  const [enc, setEnc] = useState({ current: '', next: '', confirm: '' });
  const [live, setLive] = useState(info);

  const refresh = useCallback(async () => {
    try {
      setBackups(await api<BackupFile[]>('GET', '/api/company/backups'));
      const i = await api<CompanyInfo>('GET', '/api/company');
      if (i.open) setLive(i);
    } catch (e) { fail(e, setError); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setError(null);
    try { await fn(); toast(done); await refresh(); return true; } catch (e) { fail(e, setError); return false; }
  };

  if (switching) return <><h1 className="sronly">Company</h1><CompanyFiles canCancel canDelete onCancel={() => setSwitching(false)} onOpened={onSwitched} /></>;

  const mismatch = enc.next !== enc.confirm;
  return (
    <>
      <div className="row"><h1 className="sronly">Company</h1><span className="spacer" /><button className="btn" onClick={() => setSwitching(true)}>Open or create another company</button></div>
      <p className="sub">One company is one file you can back up, move or email.</p>
      <Problem error={error} />

      <div className="card">
        <table><tbody>
          <tr><td className="muted" style={{ width: 160 }}>Company</td><td><b>{live.name}</b></td></tr>
          <tr><td className="muted">File</td><td>{live.file} · {size(live.sizeBytes)}</td></tr>
          <tr><td className="muted">Folder</td><td className="muted" style={{ wordBreak: 'break-all' }}>{live.folder}</td></tr>
          <tr><td className="muted">Protection</td><td>{live.encrypted ? <span className="chip posted">🔒 encrypted with a password</span> : <span className="chip draft">not encrypted</span>}</td></tr>
        </tbody></table>
      </div>

      <div className="card">
        <div className="row"><b>Backups</b><span className="spacer" />
          {window.booksDesktop && <button className="btn" onClick={async () => {
            const path = await window.booksDesktop!.pickBackupFile();
            if (path) await run(async () => { await api('POST', '/api/company/backups/import', { path }); }, 'The file was added to the list below. Restore it to open it as a new company.');
          }}>Add a file from this computer…</button>}
          <button className="btn primary" onClick={() => run(async () => { const r = await api<{ file: string }>('POST', '/api/company/backups', {}); void r; }, 'Backup saved and checked.')}>Back up now</button></div>
        <p className="muted" style={{ margin: '4px 0 8px' }}>Every backup is checked after it is written. A restore always creates a new company file. It never overwrites the one you have open.</p>
        {backups.length === 0 ? <span className="muted">No backups yet.</span> : (
          <table>
            <thead><tr><th>Backup</th><th>Made</th><th className="num">Size</th><th /></tr></thead>
            <tbody>
              {backups.map((b) => (
                <tr key={b.file}>
                  <td>{b.file} {b.encrypted && <span className="chip draft">🔒</span>}</td><td className="muted">{when(b.modified)}</td><td className="num">{size(b.sizeBytes)}</td>
                  <td className="num">
                    <button className="btn" onClick={() => downloadFile(`/api/company/backups/${encodeURIComponent(b.file)}`, b.file).catch((e) => fail(e, setError))}>Download</button>{' '}
                    <button className="btn" onClick={() => { setRestoring(restoring === b.file ? null : b.file); setRestore({ name: `${live.name} (restored)`, password: '' }); }}>Restore…</button>
                  </td>
                </tr>
              ))}
              {restoring && (
                <tr><td colSpan={4}>
                  <div className="row" style={{ alignItems: 'flex-end' }}>
                    <div><label className="f">Name for the restored company</label><input style={{ width: 260 }} value={restore.name} onChange={(e) => setRestore({ ...restore, name: e.target.value })} /></div>
                    {backups.find((x) => x.file === restoring)?.encrypted && <div><label className="f">Backup password</label><input type="password" autoComplete="off" value={restore.password} onChange={(e) => setRestore({ ...restore, password: e.target.value })} /></div>}
                    <button className="btn primary" onClick={async () => {
                      setError(null);
                      try {
                        const r = await api<{ healthy: boolean; failedChecks: string[] }>('POST', '/api/company/restore', { backup: restoring, name: restore.name, password: restore.password || undefined });
                        if (!r.healthy) window.alert(`The backup was restored, but "Check my books" found problems:\n${r.failedChecks.join('\n')}`);
                        onSwitched();
                      } catch (e) { fail(e, setError); }
                    }}>Restore as new company</button>
                  </div>
                </td></tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <b>Encryption</b>
        <p className="muted" style={{ margin: '4px 0 10px' }}>
          {live.encrypted
            ? 'This file is encrypted. Nobody can read it without the password, even with other software.'
            : 'Encrypting the file protects it if the computer is lost or the file is sent to the wrong person.'}
        </p>
        {!live.encrypted && <div className="banner err">This company file is not encrypted. Anyone who can open this computer's folders can read it, and every backup of it, without a password. Encrypt it below.</div>}
        <div className="banner warn">If you forget the password, the data cannot be recovered by anyone. Keep the password somewhere safe. Backups you made earlier are not changed: only new backups follow the file's current setting.</div>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          {live.encrypted && <div><label className="f">Current password</label><input type="password" autoComplete="off" value={enc.current} onChange={(e) => setEnc({ ...enc, current: e.target.value })} /></div>}
          <div><label className="f">{live.encrypted ? 'New password' : 'Password'} (12 or more characters)</label><input type="password" autoComplete="new-password" value={enc.next} onChange={(e) => setEnc({ ...enc, next: e.target.value })} /></div>
          <div><label className="f">Type it again</label><input type="password" autoComplete="new-password" value={enc.confirm} onChange={(e) => setEnc({ ...enc, confirm: e.target.value })} /></div>
          <button className="btn primary" disabled={!enc.next || mismatch} onClick={async () => {
            if (await run(() => api('POST', '/api/company/password', { newPassword: enc.next, currentPassword: enc.current || undefined }), live.encrypted ? 'Password changed.' : 'The file is now encrypted.')) setEnc({ current: '', next: '', confirm: '' });
          }}>{live.encrypted ? 'Change password' : 'Encrypt this file'}</button>
          {live.encrypted && <button className="btn danger" disabled={!enc.current} onClick={async () => {
            if (await run(() => api('POST', '/api/company/password/remove', { currentPassword: enc.current }), 'Encryption removed. The file is readable without a password.')) setEnc({ current: '', next: '', confirm: '' });
          }}>Remove encryption</button>}
        </div>
        {enc.next && mismatch && <div className="fielderr" style={{ marginTop: 6 }}>The two passwords do not match.</div>}
      </div>
    </>
  );
}
