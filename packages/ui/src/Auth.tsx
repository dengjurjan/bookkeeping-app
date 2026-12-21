import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { AddBtn } from './AddBtn.tsx';
import { FitCard } from './FitCard.tsx';
import { Field } from './Field.tsx';
import { Toggle } from './Toggle.tsx';
import { Combobox } from './Combobox.tsx';
import { ListBar, matches, useSearch } from './ListBar.tsx';
import { Avatar } from './Avatar.tsx';
import { DataTable, useDataTable, type Column } from './DataTable.tsx';
import { Notify, toast } from './Toast.tsx';
import { ProfileEditor } from './Profile.tsx';
import { api, ApiFailure, getToken, setToken, type Issue, type PublicUser, type SessionInfo } from './api.ts';
import { passwordIssue } from '@shared';
import { appAdmin } from './appAdmin.ts';
import { Modal, ModalActions } from './Modal.tsx';
import { Slideout, SlideoutActions } from './Slideout.tsx';
import { VerifyPasswordModal } from './Company.tsx';
import { PasswordInput } from './PasswordInput.tsx';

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

/** Forgot the Administrator password: the recovery seed sets a new one everywhere and re-encrypts the encrypted files with it. */
export function Recover({ onBack, onSignedIn }: { onBack: () => void; onSignedIn: () => void }) {
  const [seed, setSeed] = useState('');
  const [pw, setPw] = useState('');
  const [again, setAgain] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ reset: string[]; rekeyed: string[]; skipped: { file: string; why: string }[]; username: string } | null>(null);
  const [state, setState] = useState<'ask' | 'working' | 'done'>('ask');
  const [busy, setBusy] = useState(false);
  const weak = pw ? passwordIssue(pw) : null;
  const bad = weak ?? (again && again !== pw ? 'The two passwords do not match.' : null);
  const go = async (e: React.FormEvent) => {
    e.preventDefault(); setBusy(true); setError(null); setState('working'); // the engine re-keys every encrypted company file in this one request
    try {
      const r = await api<{ reset: string[]; rekeyed: string[]; skipped: { file: string; why: string }[]; username: string }>('POST', '/api/company/recover', { seed, newPassword: pw });
      setDone(r); setState('done');
      appAdmin.set({ username: r.username, password: pw });
      try { const l = await api<{ token: string }>('POST', '/api/session/login', { username: r.username, password: pw }); setToken(l.token); setSignedIn(true); } catch { /* the sign-in screen stays available */ }
      setPw(''); setAgain('');
    } catch (err) { setError(err instanceof ApiFailure ? err.message : 'Unexpected error'); setState('ask'); }
    finally { setBusy(false); }
  };
  const [signedIn, setSignedIn] = useState(false);
  return (
    <form className="card" onSubmit={go}>
      <Problem error={error} />
      <h2 style={{ marginTop: 0 }}>Forgot password</h2>
      {state === 'working' ? (<p role="status" aria-live="polite">Re-encrypting your company files with the new password. This takes a moment per file. Please keep this window open…</p>)
      : done ? (<>
        <ul style={{ listStyle: 'none', padding: 0, margin: '0 0 12px' }}>
          {done.reset.map((f) => <li key={f}><span style={{ color: 'var(--ok)' }}>✓</span> {f}: {done.rekeyed.includes(f) ? 're-encrypted with the new password' : 'password changed (not encrypted)'}</li>)}
          {done.skipped.map((s) => <li key={s.file}><span style={{ color: 'var(--bad)' }}>✗</span> <b>{s.file}</b>: {s.why}</li>)}
        </ul>
        <button type="button" className="btn primary" style={{ width: '100%' }} onClick={onSignedIn}>Continue</button>
      </>) : (<>
        <label className="f" htmlFor="seed">Recovery seed</label>
        <input id="seed" autoFocus autoComplete="off" spellCheck={false} placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" style={{ width: '100%', marginBottom: 12, fontFamily: 'ui-monospace, Menlo, monospace' }} value={seed} onChange={(e) => setSeed(e.target.value)} />
        <label className="f">New password (12 or more characters)</label>
        <PasswordInput autoComplete="new-password" style={{ width: '100%', marginBottom: 12 }} value={pw} onChange={(e) => setPw(e.target.value)} />
        <label className="f">New password again</label>
        <PasswordInput autoComplete="new-password" style={{ width: '100%', marginBottom: 6 }} value={again} onChange={(e) => setAgain(e.target.value)} />
        {bad && <div role="alert" style={{ color: 'var(--bad)', fontSize: 12, marginBottom: 8 }}>{bad}</div>}
        <div className="row" style={{ marginTop: 10, justifyContent: 'space-between' }}>
          <button type="button" className="btn cancel" onClick={onBack}>Back</button>
          <button className="btn primary" disabled={busy || !seed.trim() || !pw || !!bad || pw !== again}>Reset password</button>
        </div>
      </>)}
    </form>
  );
}

export function Login({ companyName, autoUserName, onDone, onContinueAuto }: { companyName: string; autoUserName?: string; onDone: () => void; onContinueAuto: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [forgot, setForgot] = useState(false);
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
    <main style={{ minHeight: '100vh', boxSizing: 'border-box', padding: '0 14px', margin: '0 auto', maxWidth: 380, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
      <h1 className="sronly">Sign in</h1>
      <p className="sub">{companyName}</p>
      {forgot ? <Recover onBack={() => setForgot(false)} onSignedIn={onDone} /> : (<>
      <form className="card" onSubmit={submit}>
        <Problem error={error} />
        <label className="f" htmlFor="u">Username</label>
        <input placeholder="Username" id="u" autoFocus autoComplete="username" style={{ width: '100%', marginBottom: 12 }} value={username} onChange={(e) => setUsername(e.target.value)} />
        <label className="f" htmlFor="p">Password</label>
        <PasswordInput placeholder="Password" id="p" autoComplete="current-password" style={{ width: '100%', marginBottom: 14 }} value={password} onChange={(e) => setPassword(e.target.value)} />
        <button className="btn primary" disabled={busy || !username || !password} style={{ width: '100%' }}>Sign in</button>
        <div style={{ textAlign: 'right', marginTop: 10 }}><button type="button" className="linkbtn" onClick={() => setForgot(true)}>Forgot password?</button></div>
      </form>
      </>)}
      {autoUserName && <button className="btn primary" style={{ width: '100%', marginBottom: 8 }} onClick={onContinueAuto}>Continue as {autoUserName} (automatic sign-in)</button>}
    </main>
  );
}

// ---------------------------------------------------------------- Users

export function Users({ me, onChanged, onProfile }: { me: PublicUser; onChanged: () => void; onProfile: (u: PublicUser) => void }) {
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [adding, setAdding] = useState(false);
  const [view, setView] = useState<string | null>(null); // the person whose slideout is open
  const [tab, setTab] = useState<'details' | 'password'>('details');
  const openUser = (id: string) => { setView(id); setTab('details'); };

  const load = useCallback(async () => {
    try { setUsers(await api<PublicUser[]>('GET', '/api/users')); } catch (e) { setError(e instanceof Error ? e.message : 'Failed'); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setError(null); setIssues([]);
    try { await fn(); if (done) toast(done); await load(); onChanged(); return true; }
    catch (e) { if (e instanceof ApiFailure) { setError(e.message); setIssues(e.issues); } else setError('Unexpected error'); return false; }
  };
  const [q, setQ] = useSearch();
  const shown = users.find((u) => u.id === view);
  // The engine and the database refuse these too: nobody is added until the first user has a password of their own and automatic sign-in is off.
  const cantAdd = users.length === 1 && !users[0]!.hasPassword ? 'The first user must set their own password before anyone else can be added.'
    : users.some((u) => u.autoSignIn) ? 'Turn off automatic sign-in before adding users, so everyone signs in as themselves.' : null;
  const eligible = users.filter((u) => u.active);
  const activeOwners = users.filter((u) => u.role === 'owner' && u.active).length;
  // The engine refuses these too. Disabling them here just stops the buttons looking usable when they are not.
  const whyNot = (u: PublicUser): string | null =>
    u.active && u.role === 'owner' && activeOwners === 1 ? 'There must always be at least one active owner.'
    : u.active && u.autoSignIn ? 'This user signs in automatically. Choose another automatic user, or turn automatic sign-in off, first.' : null;
  const shownUsers = users.filter((u) => matches(q, u.name, u.username, u.role, u.active ? 'active' : 'inactive'));
  const userColumns: Column<PublicUser>[] = [
    { key: 'name', header: 'Name', sort: 'text', value: (u) => u.name, cell: (u) => <span className="who-cell"><Avatar user={u} size={26} /><span className="who-text"><span>{u.name}</span><span className="muted who-user">{u.username}</span></span></span> },
    { key: 'role', header: 'Role', sort: 'text', value: (u) => u.role, cell: (u) => u.role },
    { key: 'connector', header: 'Mailbox connector', cell: (u) => u.role === 'owner' || u.connector ? <span className="chip posted">{u.role === 'owner' ? 'Always may' : 'May connect'}</span> : <span className="muted">No</span> },
    { key: 'status', header: 'Status', cell: (u) => !u.active ? <span className="chip draft">inactive</span> : u.autoSignIn ? <span className="chip posted">signs in automatically</span> : u.hasPassword ? <span className="muted">active</span> : <span className="muted">active · no password yet</span> },
  ];
  const userTable = useDataTable(shownUsers, userColumns);

  return (
    <>
      <h1 className="sronly">Users</h1>
      <ListBar query={q} onQuery={setQ} what="users" tip="Everyone's work is recorded under their own name in the audit trail. Roles decide what each person may do."><AddBtn noun="User" disabled={!!cantAdd} title={cantAdd ?? 'New user'} onClick={() => setAdding(true)} /></ListBar>
      <Problem error={error} issues={issues} />
      {adding && <NewUserModal onClose={() => setAdding(false)} onAdded={async (name) => { setAdding(false); toast(`Added ${name}.`); await load(); onChanged(); }} />}
      <FitCard>
        <DataTable table={userTable} rowKey={(u) => u.id} isSelected={(u) => view === u.id} onRowClick={(_, u) => openUser(u.id)} />
      </FitCard>
      {shown && (
        <Slideout title={shown.name} tone={shown.active ? undefined : 'draft'} onClose={() => setView(null)}
          tabs={[{ id: 'details', label: 'Details' }, { id: 'password', label: 'Password' }]} tab={tab} onTab={(t) => setTab(t as 'details' | 'password')}>
          <UserView user={shown} me={me} tab={tab} whyNot={whyNot(shown)} run={run} onProfile={(nu) => { onProfile(nu); void load(); }} />
        </Slideout>
      )}

      <div className="card">
        <b>Automatic sign-in</b>
        <p className="muted" style={{ margin: '4px 0 10px' }}>
          {users.length > 1
            ? 'Automatic sign-in is available only while the company has one user. With several people, everyone signs in as themselves.'
            : 'While this is on, the app opens straight into your account with no password, which suits one person on their own computer. It is optional while you are the only user. Before anyone else can be added you need a password of your own and automatic sign-in off.'}
        </p>
        <div className="row">
          <Combobox aria-label="Who is signed in automatically" disabled={users.length > 1} value={users.find((u) => u.autoSignIn)?.id ?? ''} onChange={(v) => run(() => api('PUT', '/api/session/auto-sign-in', { userId: v || null }), v ? 'Automatic sign-in updated.' : 'Automatic sign-in turned off. Everyone must sign in from now on.')}>
            <option value="">Off: everyone signs in</option>
            {eligible.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}
          </Combobox>
        </div>
      </div>
    </>
  );
}

export type { SessionInfo };

/** Adds a person. Problems the engine finds are shown beside the box they belong to, and the dialog stays open until it works or is cancelled. */
function NewUserModal({ onClose, onAdded }: { onClose: () => void; onAdded: (name: string) => void }) {
  const [form, setForm] = useState({ username: '', firstName: '', lastName: '', role: 'bookkeeper', password: '', connector: false });
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const iss = (p: string) => issues.find((i) => i.path === p)?.message;
  const weak = form.password ? passwordIssue(form.password) : null;
  const add = async () => {
    if (busy || weak) return;
    setBusy(true); setError(null); setIssues([]);
    try {
      await api('POST', '/api/users', { ...form, connector: form.role === 'bookkeeper' && form.connector, password: form.password || undefined });
      onAdded(form.firstName.trim() && form.lastName.trim() ? `${form.firstName.trim()} ${form.lastName.trim()}` : form.username);
    } catch (e) { if (e instanceof ApiFailure) { setError(e.message); setIssues(e.issues); } else setError('Unexpected error'); setBusy(false); }
  };
  return (
    <Modal title="New user" onClose={onClose} dismissible={false}>
      <form id="new-user-form" onSubmit={(e) => { e.preventDefault(); void add(); }}>
        {error && <div className="banner err" role="alert" style={{ marginTop: 0, marginBottom: 10 }}>{error}</div>} {/* inside the dialog: a toast would sit behind it */}
        <div className="grid2">
          <div><label className="f">First name (optional)</label><Field bare error={iss('firstName')}><input autoFocus placeholder="First name" style={{ width: '100%' }} value={form.firstName} maxLength={39} onChange={(e) => setForm({ ...form, firstName: e.target.value })} /></Field></div>
          <div><label className="f">Last name (optional)</label><Field bare error={iss('lastName')}><input placeholder="Last name" style={{ width: '100%' }} value={form.lastName} maxLength={39} onChange={(e) => setForm({ ...form, lastName: e.target.value })} /></Field></div>
          <div><label className="f">Username</label><Field bare error={iss('username')}><input placeholder="Username" style={{ width: '100%' }} value={form.username} autoComplete="off" onChange={(e) => setForm({ ...form, username: e.target.value })} /></Field></div>
          <div><label className="f">Role</label><Combobox value={form.role} onChange={(v) => setForm({ ...form, role: v })}><option>owner</option><option>bookkeeper</option><option>viewer</option></Combobox></div>
        </div>
        <div style={{ marginTop: 10 }}><label className="f">Password (12 or more characters)</label><Field bare error={iss('password') ?? weak ?? undefined}><PasswordInput placeholder="12 or more characters" autoComplete="new-password" style={{ width: '100%' }} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></Field></div>
        <p className="muted" style={{ marginBottom: 0 }}>{roleHelp[form.role]}</p>
        {form.role === 'bookkeeper' && <div style={{ marginTop: 10 }}><Toggle checked={form.connector} onChange={(v) => setForm({ ...form, connector: v })} label="May connect a mailbox" /></div>}
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button>
          <span className="spacer" />
          <button type="submit" form="new-user-form" className="btn primary" disabled={busy || !!weak || !form.username.trim()}>Add user</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/** Everything about one person, in the slideout: who they are, their role and status, and their password. */
function UserView({ user: u, me, tab, whyNot, run, onProfile }: { user: PublicUser; me: PublicUser; tab: 'details' | 'password'; whyNot: string | null; run: (fn: () => Promise<unknown>, done?: string) => Promise<boolean>; onProfile: (u: PublicUser) => void }) {
  const mine = u.id === me.id;
  const lastOwner = u.active && u.role === 'owner' && !!whyNot && whyNot.startsWith('There must');
  return (
    <>
      <SlideoutActions>
        <button className="btn" title="Sign this person out everywhere, for example after a lost laptop" onClick={() => run(async () => { const r = await api<{ ended: number }>('POST', `/api/users/${u.id}/sign-out`, {}); toast(r.ended ? `Ended ${r.ended} sign-in${r.ended === 1 ? '' : 's'} of ${u.name}.` : `${u.name} was not signed in anywhere.`); })}>Sign out everywhere</button>
        <button className="btn" disabled={!!whyNot} title={whyNot ?? ''} onClick={() => run(() => api('PUT', `/api/users/${u.id}`, { active: !u.active }))}>{u.active ? 'Deactivate' : 'Reactivate'}</button>
      </SlideoutActions>
      <div hidden={tab !== 'details'}>
        <ProfileEditor key={u.id} user={u} onChanged={onProfile} />
        <div className="row" style={{ marginTop: 16, gap: 28, alignItems: 'flex-start' }}>
          <div><div className="muted">Username</div><b>{u.username}</b></div>
          <div><div className="muted">Role</div>
            <Combobox value={u.role} disabled={lastOwner} title={lastOwner ? whyNot! : roleHelp[u.role]} onChange={(v) => run(() => api('PUT', `/api/users/${u.id}`, { role: v }), `${u.name} is now a ${v}.`)}>
              <option>owner</option><option>bookkeeper</option><option>viewer</option>
            </Combobox></div>
          <div><div className="muted">Status</div><b>{!u.active ? 'Inactive' : u.autoSignIn ? 'Signs in automatically' : u.hasPassword ? 'Active' : 'Active, no password yet'}</b>{mine && <span className="muted"> (this is you)</span>}</div>
        </div>
        <p className="muted" style={{ marginBottom: 0 }}>{roleHelp[u.role]}</p>
        <div style={{ marginTop: 16 }}>
          {u.role === 'owner' ? <p className="muted" style={{ margin: 0 }}>Owners may always connect a mailbox.</p> : u.role === 'viewer' ? <p className="muted" style={{ margin: 0 }}>Viewers see screens only and cannot connect a mailbox.</p> : (
            <>
              <Toggle checked={u.connector} label="May connect a mailbox" onChange={(v) => run(() => api('PUT', `/api/users/${u.id}`, { connector: v }), v ? `${u.name} may now connect a mailbox.` : `${u.name} may no longer connect a mailbox. Any mailbox they looked after went to the owner.`)} />
              <p className="muted" style={{ margin: '4px 0 0' }}>Lets this person connect a Microsoft mailbox and review what it captures. It does not change what else they can see. Turning it off, or deactivating them, hands any mailbox they look after to the owner first, and capture keeps running.</p>
            </>
          )}
        </div>
      </div>
      <div hidden={tab !== 'password'}><UserPassword key={u.id} user={u} mine={mine} run={run} /></div>
    </>
  );
}

/** Sets or changes someone's password. An owner can set anyone's; your own needs the current one. Typed here, then once more in a dialog. */
function UserPassword({ user: u, mine, run }: { user: PublicUser; mine: boolean; run: (fn: () => Promise<unknown>, done?: string) => Promise<boolean> }) {
  const needsCurrent = mine && u.hasPassword;
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [verifying, setVerifying] = useState(false);
  const save = async () => {
    setVerifying(false);
    const ok = await run(() => api('POST', `/api/users/${u.id}/password`, { newPassword: next, currentPassword: needsCurrent ? current : undefined }), mine ? 'Password changed.' : 'Password changed. Their open sessions were ended.');
    if (!ok) return;
    setCurrent(''); setNext('');
    if (mine && getToken()) { setToken(null); window.dispatchEvent(new Event('books:auth')); } // the engine ended every sign-in of yours
  };
  return (
    <div>
      <p className="muted" style={{ marginTop: 0 }}>{u.hasPassword ? `Changing it signs ${mine ? 'you' : u.name} out everywhere.` : `${mine ? 'You have' : `${u.name} has`} no password yet.`} At least 12 characters, not containing the username.</p>
      <div className="row" style={{ alignItems: 'flex-end' }}>
        {needsCurrent && <div><label className="f">Current password</label><PasswordInput placeholder="Current password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} /></div>}
        <div><label className="f">{u.hasPassword ? 'New password' : 'Password'}</label><Field bare error={next ? passwordIssue(next) ?? undefined : undefined}><PasswordInput placeholder="12 or more characters" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} /></Field></div>
        <button className="btn primary" disabled={!!passwordIssue(next) || (needsCurrent && !current)} onClick={() => setVerifying(true)}>{u.hasPassword ? 'Change password' : 'Set password'}</button>
      </div>
      {verifying && <VerifyPasswordModal title={u.hasPassword ? 'Change password' : 'Set password'} action={u.hasPassword ? 'Verify and change password' : 'Verify and set password'} password={next} onClose={() => setVerifying(false)} onConfirm={() => void save()} />}
    </div>
  );
}
