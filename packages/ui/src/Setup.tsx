// First launch: a short wizard that sets up the Administrator (the owner of the first file) and then the file itself, so the file never exists with an
// owner who has no password. It ends signed in, on the new file's first page.
import { useEffect, useRef, useState } from 'react';
import { passwordIssue } from '@shared';
import { api, ApiFailure, setToken, type Issue } from './api.ts';
import { Combobox } from './Combobox.tsx';
import { Field } from './Field.tsx';
import { Notify } from './Toast.tsx';
import { PasswordInput } from './PasswordInput.tsx';
import { appAdmin } from './appAdmin.ts';

export type Admin = { firstName: string; lastName: string; username: string; password: string; again: string };
export const NO_ADMIN: Admin = { firstName: '', lastName: '', username: 'owner', password: '', again: '' };
const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/** What is wrong with the Administrator fields as typed, in words, or null. */
export function adminProblem(a: Admin): string | null {
  if (!a.username.trim()) return 'Choose a sign-in name.';
  if ((a.firstName.trim() === '') !== (a.lastName.trim() === '')) return 'Give both a first and a last name, or neither.';
  const weak = passwordIssue(a.password);
  if (weak) return weak;
  if (a.password.toLowerCase().includes(a.username.trim().toLowerCase()) && a.username.trim().length >= 3) return 'The password must not contain the sign-in name.';
  if (a.password !== a.again) return 'The two passwords do not match.';
  return null;
}
/** The Administrator as the engine takes it. */
export const adminBody = (a: Admin) => ({ username: a.username.trim(), password: a.password, ...(a.firstName.trim() ? { firstName: a.firstName.trim(), lastName: a.lastName.trim() } : {}) });

/** The Administrator's name, sign-in name and password (typed twice). Shared by the wizard and by "New company". */
export function AdminFields({ value, onChange, issues = [], autoFocus }: { value: Admin; onChange: (a: Admin) => void; issues?: Issue[]; autoFocus?: boolean }) {
  const iss = (p: string) => issues.find((i) => i.path === `owner.${p}`)?.message;
  const set = (k: keyof Admin) => (e: React.ChangeEvent<HTMLInputElement>) => onChange({ ...value, [k]: e.target.value });
  const weak = value.password ? passwordIssue(value.password) : null;
  const clash = value.password && value.username.trim().length >= 3 && value.password.toLowerCase().includes(value.username.trim().toLowerCase()) ? 'The password must not contain the sign-in name.' : null;
  const mismatch = value.again && value.again !== value.password ? 'The two passwords do not match.' : null;
  return (
    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '14px 18px' }}>
      <div><label className="f">First name</label><Field bare error={iss('firstName')}><input autoFocus={autoFocus} autoComplete="given-name" style={{ width: '100%' }} value={value.firstName} onChange={set('firstName')} /></Field></div>
      <div><label className="f">Last name</label><Field bare error={iss('lastName')}><input autoComplete="family-name" style={{ width: '100%' }} value={value.lastName} onChange={set('lastName')} /></Field></div>
      <div style={{ gridColumn: '1 / -1' }}><label className="f">Sign-in name</label><Field bare error={iss('username')}><input autoComplete="username" style={{ width: '100%' }} value={value.username} onChange={set('username')} /></Field></div>
      <div><label className="f">Password (12 or more characters)</label><Field bare error={iss('password') ?? weak ?? clash ?? undefined}><PasswordInput autoComplete="new-password" style={{ width: '100%' }} value={value.password} onChange={set('password')} /></Field></div>
      <div><label className="f">Password again</label><Field bare error={mismatch ?? undefined}><PasswordInput autoComplete="new-password" style={{ width: '100%' }} value={value.again} onChange={set('again')} /></Field></div>
    </div>
  );
}

/**
 * The recovery seed, in two phases. 'show': makes the seed (once) and shows it to print or copy. 'verify': the seed is not on screen or in the page at all;
 * the person types two of its groups from what they wrote down, which proves it was kept.
 */
export function RecoverySeed({ seed, onSeed, onChecked, who, phase }: { seed: string; onSeed: (s: string) => void; onChecked: (ok: boolean) => void; who: string; phase: 'show' | 'verify' }) {
  const [typed, setTyped] = useState({ a: '', b: '' });
  const [problem, setProblem] = useState<string | null>(null);
  const asked = useRef(false);
  useEffect(() => {
    if (seed || asked.current) return;
    asked.current = true;
    api<{ seed: string }>('POST', '/api/company/recovery-seed', {}).then((r) => onSeed(r.seed)).catch((e) => setProblem(e instanceof ApiFailure ? e.message : 'Unexpected error'));
  }, [seed, onSeed]);
  const groups = seed ? seed.split('-') : [];
  const ok = !!seed && typed.a.trim().toUpperCase() === groups[2] && typed.b.trim().toUpperCase() === groups[5];
  useEffect(() => { onChecked(ok); }, [ok, onChecked]);
  if (phase === 'verify') return (<>
    <p className="muted" style={{ marginTop: 0 }}>The seed is hidden now. Look at what you printed or wrote down and type groups 3 and 6 from it. If they do not match, go back and look at the seed again.</p>
    <div style={{ display: 'flex', gap: 12, maxWidth: 360 }}>
      <input aria-label="Group 3" placeholder="Group 3" autoFocus autoComplete="off" spellCheck={false} maxLength={4} style={{ width: '100%', fontFamily: 'ui-monospace, Menlo, monospace', textTransform: 'uppercase' }} value={typed.a} onChange={(e) => setTyped({ ...typed, a: e.target.value })} />
      <input aria-label="Group 6" placeholder="Group 6" autoComplete="off" spellCheck={false} maxLength={4} style={{ width: '100%', fontFamily: 'ui-monospace, Menlo, monospace', textTransform: 'uppercase' }} value={typed.b} onChange={(e) => setTyped({ ...typed, b: e.target.value })} />
    </div>
    {ok && <div style={{ color: 'var(--ok)', marginTop: 8 }}>✓ Matches.</div>}
  </>);
  return (<>
    <Notify kind="err" message={problem} />
    <p className="muted" style={{ marginTop: 0 }}>If you forget the Administrator password, this recovery seed is the <b>only</b> way back in. It also unlocks the encrypted company files. It is shown once and is not stored on this computer, so nobody, including us, can show it again. Print it or write it down and keep it somewhere safe, apart from this computer. On the next step you will be asked to type part of it from your copy.</p>
    <div role="group" aria-label="Recovery seed" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8, padding: 14, border: '1px solid var(--line)', background: 'var(--panel2, transparent)', fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 18, letterSpacing: 1, textAlign: 'center' }}>
      {groups.map((g, i) => <span key={i}><span className="muted" style={{ fontSize: 10, display: 'block' }}>{i + 1}</span>{g}</span>)}
      {!seed && !problem && <span className="muted">Making your seed…</span>}
    </div>
    <div className="row" style={{ gap: 8, marginTop: 10 }}>
      <button type="button" className="btn" disabled={!seed} onClick={() => window.print()}>Print</button>
      <button type="button" className="btn" disabled={!seed} onClick={() => { void navigator.clipboard?.writeText(seed); }}>Copy</button>
    </div>
    <div className="seedsheet"><h1>Recovery seed</h1><p>For the Administrator account ({who}) of the Bookkeeping program on this computer. Keep this page somewhere safe. Anyone who has it can reset the password and open the encrypted company files.</p><div className="seedsheetcode">{seed}</div><p>Printed {new Date().toLocaleDateString()}.</p></div>
  </>);
}

type Protect = 'same' | 'other' | 'none';

export function FirstRun({ kind, onDone }: { kind: 'books' | 'return'; onDone: (signedIn: boolean) => void }) {
  const [step, setStep] = useState(0);
  const [seed, setSeed] = useState('');
  const [seedOk, setSeedOk] = useState(false);
  const [admin, setAdmin] = useState<Admin>(NO_ADMIN);
  const [co, setCo] = useState({ name: '', currency: 'USD', fiscalYearStartMonth: 1, template: 'standard', taxYear: String(new Date().getFullYear() - 1), filerName: '' });
  const [protect, setProtect] = useState<Protect>('same');
  const [filePw, setFilePw] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const isReturn = kind === 'return';
  const steps = ['Administrator', 'Recovery seed', 'Check seed', isReturn ? 'Tax return' : 'Company', 'Protection'];
  const fileProblem = protect === 'other' ? passwordIssue(filePw) : null;
  const here = [adminProblem(admin), seed ? null : 'Wait for the seed to appear.', seedOk ? null : 'Type groups 3 and 6 of your copy of the seed to continue.', (isReturn ? !co.name.trim() || !/^\d{4}$/.test(co.taxYear) || !co.filerName.trim() : !co.name.trim()) ? 'Fill in the details above.' : null, fileProblem][step] ?? null;

  const create = async () => {
    setBusy(true); setError(null); setIssues([]);
    try {
      await api('POST', '/api/company/new', {
        name: co.name.trim(), currency: co.currency, fiscalYearStartMonth: co.fiscalYearStartMonth, template: co.template, kind,
        ...(isReturn ? { taxYear: Number(co.taxYear), filerName: co.filerName.trim() } : {}),
        owner: adminBody(admin), password: protect === 'same' ? admin.password : protect === 'other' ? filePw : undefined,
      });
    } catch (e) {
      if (e instanceof ApiFailure) { setError(e.message); setIssues(e.issues); const p = e.issues[0]?.path ?? ''; setStep(p.startsWith('owner') ? 0 : p === 'password' ? 4 : p ? 3 : step); } else setError('Unexpected error');
      setBusy(false); return;
    }
    try { const r = await api<{ token: string }>('POST', '/api/session/login', { username: admin.username.trim(), password: admin.password }); setToken(r.token); appAdmin.set({ username: admin.username.trim(), password: admin.password }, { picked: true }); onDone(true); }
    catch { onDone(false); } // the file exists; the usual sign-in screen takes over
  };

  return (
    <main style={{ maxWidth: 720, margin: '0 auto', paddingTop: 48 }}>
      <Notify kind="err" message={error} issues={issues} />
      <h1>Welcome</h1>
      <p className="sub">{isReturn ? 'Let’s set up your first tax return.' : 'Let’s set up your first company.'} Five short steps.</p>
      <ol aria-label="Steps" style={{ display: 'flex', gap: 24, listStyle: 'none', padding: 0, margin: '0 0 18px' }}>
        {steps.map((s, i) => <li key={s} aria-current={i === step ? 'step' : undefined} style={{ fontWeight: i === step ? 700 : 400, color: i < step ? 'var(--ok)' : i === step ? 'var(--ink)' : 'var(--muted)' }}>{i < step ? '✓' : i + 1}. {s}</li>)}
      </ol>
      <form className="card" onSubmit={(e) => { e.preventDefault(); if (here || busy) return; if (step < 4) setStep(step + 1); else void create(); }}>
        {step === 0 && (<>
          <h2 style={{ marginTop: 0 }}>Administrator account</h2>
          <p className="muted" style={{ marginTop: 0 }}>The Administrator is the owner account of this program: it is set up once, and every company or tax return you make starts with it. It can add other people later. Choose a password only you know: there is no way to recover it for you.</p>
          <AdminFields value={admin} onChange={setAdmin} issues={issues} autoFocus />
        </>)}
        {step === 1 && (<>
          <h2 style={{ marginTop: 0 }}>Recovery seed</h2>
          <RecoverySeed phase="show" seed={seed} onSeed={setSeed} onChecked={setSeedOk} who={admin.username} />
        </>)}
        {step === 2 && (<>
          <h2 style={{ marginTop: 0 }}>Check your copy of the seed</h2>
          <RecoverySeed phase="verify" seed={seed} onSeed={setSeed} onChecked={setSeedOk} who={admin.username} />
        </>)}
        {step === 3 && !isReturn && (<>
          <h2 style={{ marginTop: 0 }}>Your company</h2>
          <label className="f">Company name</label><Field bare error={issues.find((i) => i.path === 'name')?.message}><input autoFocus style={{ width: '100%' }} value={co.name} onChange={(e) => setCo({ ...co, name: e.target.value })} /></Field>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 2fr) minmax(0, 1.2fr)', gap: '14px 18px', marginTop: 14 }}>
            <div><label className="f">Currency (3 letters)</label><Field bare error={issues.find((i) => i.path === 'currency')?.message}><input maxLength={3} style={{ width: '100%' }} value={co.currency} onChange={(e) => setCo({ ...co, currency: e.target.value.toUpperCase() })} /></Field></div>
            <div><label className="f">Chart of accounts</label><Combobox style={{ width: '100%' }} value={co.template} onChange={(v) => setCo({ ...co, template: v })}><option value="standard">Standard small business</option><option value="personal">Personal (household)</option><option value="empty">Empty (I will add my own)</option></Combobox></div>
            <div><label className="f">Fiscal year starts in</label><Combobox style={{ width: '100%' }} value={co.fiscalYearStartMonth} onChange={(v) => setCo({ ...co, fiscalYearStartMonth: Number(v) })}>{months.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</Combobox></div>
          </div>
        </>)}
        {step === 3 && isReturn && (<>
          <h2 style={{ marginTop: 0 }}>Your tax return</h2>
          <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) minmax(0, 2fr)', gap: '14px 18px' }}>
            <div><label className="f">Name of this file</label><Field bare error={issues.find((i) => i.path === 'name')?.message}><input autoFocus placeholder="Doe household 2025" style={{ width: '100%' }} value={co.name} onChange={(e) => setCo({ ...co, name: e.target.value })} /></Field></div>
            <div><label className="f">Tax year</label><Field bare error={issues.find((i) => i.path === 'taxYear')?.message}><input inputMode="numeric" maxLength={4} style={{ width: '100%' }} value={co.taxYear} onChange={(e) => setCo({ ...co, taxYear: e.target.value })} /></Field></div>
            <div><label className="f">Taxpayer</label><Field bare error={issues.find((i) => i.path === 'filerName')?.message}><input placeholder="Full name" style={{ width: '100%' }} value={co.filerName} onChange={(e) => setCo({ ...co, filerName: e.target.value })} /></Field></div>
          </div>
        </>)}
        {step === 4 && (<>
          <h2 style={{ marginTop: 0 }}>Protect the file</h2>
          <p className="muted" style={{ marginTop: 0 }}>Encrypting the file keeps its contents unreadable to anyone who copies it. If the password is lost, nobody can recover the data.</p>
          {([['same', 'Use the Administrator password (recommended)'], ['other', 'Use a different password for the file'], ['none', 'Do not encrypt the file']] as [Protect, string][]).map(([v, label]) => (
            <label key={v} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '6px 0' }}><input type="radio" name="protect" checked={protect === v} onChange={() => setProtect(v)} /> {label}</label>))}
          {protect === 'other' && <div style={{ maxWidth: 360, marginTop: 8 }}><label className="f">File password (12 or more characters)</label><Field bare error={filePw ? fileProblem ?? undefined : undefined}><PasswordInput autoFocus autoComplete="new-password" style={{ width: '100%' }} value={filePw} onChange={(e) => setFilePw(e.target.value)} /></Field></div>}
          {protect === 'none' && <div className="banner warn" style={{ marginTop: 8 }}>Anyone who can open this computer’s folders, or a copy of the file, can read it, and so can every backup.</div>}
        </>)}
        <div className="row" style={{ marginTop: 22, justifyContent: 'space-between' }}>
          {step > 0 ? <button type="button" className="btn cancel" disabled={busy} onClick={() => setStep(step - 1)}>Back</button> : <span />}
          <button type="submit" className="btn primary" disabled={!!here || busy} title={here ?? ''}>{step < 4 ? 'Next' : busy ? 'Creating…' : isReturn ? 'Create tax return' : 'Create company'}</button>
        </div>
      </form>
    </main>
  );
}

/** The first screen of every start: the Administrator signs in once. Then the company file picker. */
export function StartLogin({ onDone, onForgot }: { onDone: () => void; onForgot: () => void }) {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null);
    try {
      const r = await api<{ username: string }>('POST', '/api/company/app-login', { username, password });
      appAdmin.set({ username: r.username, password });
      setPassword('');
      onDone();
    } catch (err) { setError(err instanceof ApiFailure ? err.message : 'Unexpected error'); }
    finally { setBusy(false); }
  };
  return (
    <main style={{ minHeight: '100vh', boxSizing: 'border-box', padding: '0 14px', margin: '0 auto', maxWidth: 380, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
      <Notify kind="err" message={error} />
      <h1 className="sronly">Sign in</h1>
      <p className="sub">Sign in to open your company files.</p>
      <form className="card" onSubmit={submit}>
        <label className="f" htmlFor="sl-u">Username</label>
        <input id="sl-u" placeholder="Username" autoFocus autoComplete="username" style={{ width: '100%', marginBottom: 12 }} value={username} onChange={(e) => setUsername(e.target.value)} />
        <label className="f" htmlFor="sl-p">Password</label>
        <PasswordInput id="sl-p" placeholder="Password" autoComplete="current-password" style={{ width: '100%', marginBottom: 14 }} value={password} onChange={(e) => setPassword(e.target.value)} />
        <button className="btn primary" disabled={busy || !username || !password} style={{ width: '100%' }}>Sign in</button>
        <div style={{ textAlign: 'right', marginTop: 10 }}><button type="button" className="linkbtn" onClick={onForgot}>Forgot password?</button></div>
      </form>
    </main>
  );
}
