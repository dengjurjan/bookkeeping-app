import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { FitCard } from './FitCard.tsx';
import { Field } from './Field.tsx';
import { Combobox } from './Combobox.tsx';
import { ListBar, matches, useSearch } from './ListBar.tsx';
import { Avatar } from './Avatar.tsx';
import { Notify, toast } from './Toast.tsx';
import { ProfileEditor } from './Profile.tsx';
import { api, ApiFailure, setToken, type Issue, type PublicUser, type SessionInfo } from './api.ts';
import { passwordIssue } from '@shared';

/** What the signed-in user may do. The engine enforces it; the UI only hides what would be refused. */
export const CanContext = createContext<(permission: string) => boolean>(() => true);
export const useCan = () => useContext(CanContext);

const roleHelp: Record<string, string> = {
  owner: 'Can do everything, including users, settings, closing periods and backups.',
  bookkeeper: 'Can enter, post and reverse transactions and manage accounts.',
  viewer: 'Can look at everything but change nothing.',
};

function Problem({ error, issues }: { error: string | null; issues?: Issue[] }) {
  return <Notify kind="err" message={error} issues={issues} />;
}

// ---------------------------------------------------------------- Login

export function Login({ companyName, autoUserName, onDone, onContinueAuto, onChangeCompany }: { companyName: string; autoUserName?: string; onDone: () => void; onContinueAuto: () => void; onChangeCompany: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await api<{ token: string }>('POST', '/api/session/login', { username, password });
      setToken(r.token);
      setPassword('');
      onDone();
    } catch (err) { setError(err instanceof ApiFailure ? err.message : 'Unexpected error'); }
    finally { setBusy(false); }
  };
  return (
    <main style={{ margin: '12vh auto 0', maxWidth: 380 }}>
      <h1>Sign in</h1>
      <p className="sub">{companyName}</p>
      <form className="card" onSubmit={submit}>
        <Problem error={error} />
        <label className="f" htmlFor="u">Username</label>
        <input placeholder="Username" id="u" autoFocus autoComplete="username" style={{ width: '100%', marginBottom: 12 }} value={username} onChange={(e) => setUsername(e.target.value)} />
        <label className="f" htmlFor="p">Password</label>
        <input placeholder="12 or more characters" id="p" type="password" autoComplete="current-password" style={{ width: '100%', marginBottom: 14 }} value={password} onChange={(e) => setPassword(e.target.value)} />
        <button className="btn primary" disabled={busy || !username || !password} style={{ width: '100%' }}>Sign in</button>
      </form>
      {autoUserName && <button className="btn primary" style={{ width: '100%', marginBottom: 8 }} onClick={onContinueAuto}>Continue as {autoUserName} (automatic sign-in)</button>}
      <button className="btn" onClick={onChangeCompany}>Open a different company</button>
    </main>
  );
}

// ---------------------------------------------------------------- Users

export function Users({ me, onChanged, onProfile }: { me: PublicUser; onChanged: () => void; onProfile: (u: PublicUser) => void }) {
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [form, setForm] = useState({ username: '', firstName: '', lastName: '', role: 'bookkeeper', password: '' });
  const [pwFor, setPwFor] = useState<string | null>(null);
  const [profileFor, setProfileFor] = useState<string | null>(null);
  const [pw, setPw] = useState({ current: '', next: '' });

  const load = useCallback(async () => {
    try { setUsers(await api<PublicUser[]>('GET', '/api/users')); } catch (e) { setError(e instanceof Error ? e.message : 'Failed'); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setError(null); setIssues([]);
    try { await fn(); if (done) toast(done); await load(); onChanged(); return true; }
    catch (e) { if (e instanceof ApiFailure) { setError(e.message); setIssues(e.issues); } else setError('Unexpected error'); return false; }
  };
  const iss = (p: string) => issues.find((i) => i.path === p)?.message;
  const [q, setQ] = useSearch();
  const eligible = users.filter((u) => u.active);
  const activeOwners = users.filter((u) => u.role === 'owner' && u.active).length;
  // The engine refuses these too. Disabling them here just stops the buttons looking usable when they are not.
  const whyNot = (u: PublicUser): string | null =>
    u.active && u.role === 'owner' && activeOwners === 1 ? 'There must always be at least one active owner.'
    : u.active && u.autoSignIn ? 'This user signs in automatically. Choose another automatic user, or turn automatic sign-in off, first.' : null;

  return (
    <>
      <h1 className="sronly">Users</h1>
      <ListBar query={q} onQuery={setQ} what="users" tip="Everyone's work is recorded under their own name in the audit trail. Roles decide what each person may do." />
      <Problem error={error} issues={issues} />
      <FitCard>
        <div className="scrolltable"><table>
          <thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th /></tr></thead>
          <tbody>
            {users.filter((u) => matches(q, u.name, u.username, u.role, u.active ? 'active' : 'inactive')).map((u) => (
              <tr key={u.id}>
                <td><span className="who-cell"><Avatar user={u} size={26} /><span>{u.name}{u.id === me.id && <span className="muted"> (you)</span>}</span></span></td>
                <td className="muted">{u.username}</td>
                <td>
                  <Combobox value={u.role} disabled={u.active && u.role === 'owner' && activeOwners === 1} onChange={(v) => run(() => api('PUT', `/api/users/${u.id}`, { role: v }), `${u.name} is now a ${v}.`)} title={roleHelp[u.role]}>
                    <option>owner</option><option>bookkeeper</option><option>viewer</option>
                  </Combobox>
                </td>
                <td>
                  {!u.active ? <span className="chip draft">inactive</span> : u.autoSignIn ? <span className="chip posted">signs in automatically</span> : u.hasPassword ? <span className="muted">active</span> : <span className="muted">active · no password yet</span>}
                </td>
                <td className="num">
                  <button className="btn" aria-expanded={profileFor === u.id} onClick={() => setProfileFor(profileFor === u.id ? null : u.id)}>Profile…</button>{' '}
                  <button className="btn" onClick={() => { setPwFor(pwFor === u.id ? null : u.id); setPw({ current: '', next: '' }); }}>Password…</button>{' '}
                  <button className="btn" title="Sign this person out everywhere, for example after a lost laptop" onClick={() => run(async () => { const r = await api<{ ended: number }>('POST', `/api/users/${u.id}/sign-out`, {}); toast(r.ended ? `Ended ${r.ended} sign-in${r.ended === 1 ? '' : 's'} of ${u.name}.` : `${u.name} was not signed in anywhere.`); })}>Sign out everywhere</button>{' '}
                  <button className="btn" disabled={!!whyNot(u)} title={whyNot(u) ?? ''} onClick={() => run(() => api('PUT', `/api/users/${u.id}`, { active: !u.active }))}>{u.active ? 'Deactivate' : 'Reactivate'}</button>
                </td>
              </tr>
            ))}
            {profileFor && (() => {
              const u = users.find((x) => x.id === profileFor);
              return u ? <tr><td colSpan={5}><ProfileEditor key={u.id} user={u} onChanged={(nu) => { onProfile(nu); void load(); }} /></td></tr> : null;
            })()}
            {pwFor && (() => {
              const u = users.find((x) => x.id === pwFor)!;
              const needsCurrent = u.id === me.id && u.hasPassword;
              return (
                <tr><td colSpan={5}>
                  <div className="row" style={{ alignItems: 'flex-end' }}>
                    <b>New password for {u.name}</b>
                    {needsCurrent && <div><label className="f">Current password</label><input placeholder="Current password" type="password" autoComplete="current-password" value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} /></div>}
                    <div><label className="f">New password (12 or more characters, not containing the username)</label><Field bare error={pw.next ? passwordIssue(pw.next) ?? undefined : undefined}><input placeholder="12 or more characters" type="password" autoComplete="new-password" value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} /></Field></div>
                    <button className="btn primary" disabled={!!passwordIssue(pw.next)} onClick={async () => { if (await run(() => api('POST', `/api/users/${u.id}/password`, { newPassword: pw.next, currentPassword: needsCurrent ? pw.current : undefined }), 'Password changed. Their open sessions were ended.')) { setPwFor(null); setPw({ current: '', next: '' }); } }}>Save password</button>
                  </div>
                </td></tr>
              );
            })()}
          </tbody>
        </table></div>
      </FitCard>

      <div className="card">
        <b>Add a user</b>
        <div className="row" style={{ marginTop: 10, alignItems: 'flex-start' }}>
          <div><label className="f">First name (optional)</label><Field bare error={iss('firstName')}><input placeholder="First name" value={form.firstName} maxLength={39} onChange={(e) => setForm({ ...form, firstName: e.target.value })} /></Field></div>
          <div><label className="f">Last name (optional)</label><Field bare error={iss('lastName')}><input placeholder="Last name" value={form.lastName} maxLength={39} onChange={(e) => setForm({ ...form, lastName: e.target.value })} /></Field></div>
          <div><label className="f">Username</label><Field bare error={iss('username')}><input placeholder="Username" value={form.username} autoComplete="off" onChange={(e) => setForm({ ...form, username: e.target.value })} /></Field></div>
          <div><label className="f">Role</label><Combobox value={form.role} onChange={(v) => setForm({ ...form, role: v })}><option>owner</option><option>bookkeeper</option><option>viewer</option></Combobox></div>
          <div><label className="f">Password (12 or more characters)</label><Field bare error={iss('password') ?? (form.password ? passwordIssue(form.password) ?? undefined : undefined)}><input placeholder="12 or more characters" type="password" autoComplete="new-password" value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></Field></div>
          <div style={{ paddingTop: 18 }}><button className="btn primary" disabled={!!form.password && !!passwordIssue(form.password)} onClick={async () => { if (await run(() => api('POST', '/api/users', { ...form, password: form.password || undefined }), `Added ${form.firstName.trim() && form.lastName.trim() ? `${form.firstName.trim()} ${form.lastName.trim()}` : form.username}.`)) setForm({ username: '', firstName: '', lastName: '', role: 'bookkeeper', password: '' }); }}>Add user</button></div>
        </div>
        <p className="muted" style={{ marginBottom: 0 }}>{roleHelp[form.role]}</p>
      </div>

      <div className="card">
        <b>Automatic sign-in</b>
        <p className="muted" style={{ margin: '4px 0 10px' }}>
          While this is on, the app opens straight into the chosen user's account with no password, which suits one person on their own computer. Turn it off to require everyone to sign in. You need a password on your own account first, or you would be locked out.
        </p>
        <div className="row">
          <Combobox aria-label="Who is signed in automatically" value={users.find((u) => u.autoSignIn)?.id ?? ''} onChange={(v) => run(() => api('PUT', '/api/session/auto-sign-in', { userId: v || null }), v ? 'Automatic sign-in updated.' : 'Automatic sign-in turned off. Everyone must sign in from now on.')}>
            <option value="">Off: everyone signs in</option>
            {eligible.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}
          </Combobox>
        </div>
      </div>
    </>
  );
}

export type { SessionInfo };
