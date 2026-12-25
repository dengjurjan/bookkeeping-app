import { confirmWithOthers } from './Live.tsx';
import { fd } from './dates.tsx';
import { AddBtn } from './AddBtn.tsx';
import { AutoBackups } from './AutoBackups.tsx';
import { confirmBox } from './Confirm.tsx';
import { DataList } from './DataTable.tsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiFailure, downloadFile, type BackupFile, type CompanyFile, type CompanyInfo, type Issue, rememberSignIn, forgetSignIn, prepareSwitchTo } from './api.ts';
import { Notify, toast } from './Toast.tsx';
import { Field } from './Field.tsx';
import { Combobox } from './Combobox.tsx';
import { Modal, ModalActions } from './Modal.tsx';
import { companyFolderName, passwordIssue } from '@shared';
import { PasswordInput } from './PasswordInput.tsx';
import { FitCard } from './FitCard.tsx';
import { appAdmin } from './appAdmin.ts';
import { AdminFields, adminBody, adminProblem, FirstRun, NO_ADMIN, RecoverySeed, type Admin } from './Setup.tsx';

const size = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);
const when = (iso: string) => `${fd(iso.slice(0, 10))} ${iso.slice(11, 16)}`; // the company's date format, then the time
const KIND: Record<BackupFile['kind'], string> = { automatic: 'Automatic', safety: 'Safety copy', manual: 'Manual', imported: 'Imported', company_deleted: 'Before delete' };
const KIND_HINT: Record<BackupFile['kind'], string> = { automatic: 'Made by the program and removed by itself when it is no longer needed', safety: 'Made before something that cannot be undone; kept until it is proved unnecessary', manual: 'Made by you: never removed by the program', imported: 'Added from a file: never removed by the program', company_deleted: 'Kept when a company was deleted: never removed by the program' };
const REASON: Record<NonNullable<BackupFile['reason']>, string> = { period_close: 'a period close', year_close: 'a fiscal-year close', restore: 'a restore' };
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
      <input placeholder="Type it exactly to confirm" style={{ width: '100%' }} autoFocus autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter' && typed === expected && !busy) void go(); }} />
      <ModalActions>
        <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={onCancel}>Cancel</button><span className="spacer" />
        <button className="btn danger" disabled={busy || typed !== expected} onClick={() => void go()}>{busy ? 'Deleting…' : 'Delete company'}</button>
      </ModalActions>
    </Modal>
  );
}

/** Several companies at once. Each goes through the same single-delete route, which checks the name and the Administrator's proof for every one. */
function DeleteMany({ files, onCancel, onDone }: { files: CompanyFile[]; onCancel: () => void; onDone: () => void }) {
  const [typed, setTyped] = useState('');
  const [keep, setKeep] = useState(true);
  const [busy, setBusy] = useState(false);
  const word = 'DELETE';
  const go = async () => {
    setBusy(true);
    let done = 0; const failed: string[] = [];
    for (const f of files) {
      try { await api('POST', '/api/company/delete', { file: f.file, confirm: f.name ?? f.file, keepBackup: keep }); done++; }
      catch (e) { failed.push(`${f.name ?? f.file}: ${e instanceof ApiFailure ? e.message : 'Unexpected error'}`); }
    }
    toast(failed.length ? `Deleted ${done} of ${files.length}. Not deleted: ${failed.join('; ')}` : `Deleted ${done} ${done === 1 ? 'company' : 'companies'}.${keep ? ' Safety copies are in Backups.' : ''}`, failed.length ? 'warn' : 'ok');
    setBusy(false); onDone();
  };
  return (
    <Modal title={`Delete ${files.length} ${files.length === 1 ? 'company' : 'companies'}?`} onClose={onCancel} dismissible={false}>
      <p style={{ marginTop: 0 }}>This deletes every account, entry, invoice, bank statement and attached file in these:</p>
      <ul style={{ maxHeight: 160, overflow: 'auto', margin: '0 0 10px', paddingLeft: 18 }}>{files.map((f) => <li key={f.file}>{f.name ?? f.file} <span className="muted">({f.file}, {size(f.sizeBytes)})</span></li>)}</ul>
      <label className="row" style={{ gap: 8, alignItems: 'center', margin: '10px 0' }}><input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
        <span>Keep a safety copy of each in Backups, so it can be undone with Restore</span></label>
      {!keep && <div className="banner warn">With no safety copies, this cannot be undone.</div>}
      <label className="f" style={{ marginTop: 10 }}>Type <b>{word}</b> to confirm</label>
      <input placeholder={`Type ${word}`} style={{ width: '100%' }} autoFocus autoComplete="off" value={typed} onChange={(e) => setTyped(e.target.value)} />
      <ModalActions>
        <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={onCancel} disabled={busy}>Cancel</button><span className="spacer" />
        <button className="btn danger" disabled={busy || typed !== word} onClick={() => void go()}>{busy ? 'Deleting…' : `Delete ${files.length}`}</button>
      </ModalActions>
    </Modal>
  );
}

// ---------------------------------------------------------------- Choosing and creating company files

/** Open an existing company file or start a new one. Used on first run and from the Company screen. */
/** The form for a new company, in a dialog over the list of company files. Each company is its own file. */
function NewCompanyModal({ onClose, onCreated, newKind = 'books' }: { onClose: () => void; onCreated: () => void; newKind?: 'books' | 'return' }) {
  const [form, setForm] = useState({ name: '', currency: 'USD', fiscalYearStartMonth: 1, template: 'standard', password: '' });
  /** Books, or a tax return file (one return for one tax year). */
  const [kind, setKind] = useState<'books' | 'return'>(newKind);
  const [ret, setRet] = useState({ taxYear: String(new Date().getFullYear() - 1), filerName: '' });
  const [protect, setProtect] = useState(true); // new companies are protected unless the person chooses otherwise
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState(false); // a new password is typed twice: the second time is asked for when Create is pressed
  const [again, setAgain] = useState('');
  const [admin, setAdmin] = useState<Admin>(NO_ADMIN);
  const [seed, setSeed] = useState('');
  const [seedOk, setSeedOk] = useState(false);
  const [seedPhase, setSeedPhase] = useState<'show' | 'verify'>('show');
  const [needAdmin, setNeedAdmin] = useState(false); // the application has no Administrator yet: this company's is chosen here and then used for every company
  useEffect(() => { api<{ administrator: boolean }>('GET', '/api/company/setup').then((r) => setNeedAdmin(!r.administrator)).catch(() => undefined); }, []);
  /** Where the file is saved. Starts at the program's main folder; the desktop app picks another with the system chooser, a browser types a path. */
  const [mainFolder, setMainFolder] = useState('');
  const [folder, setFolder] = useState<string | null>(null); // null: the main folder
  const [typing, setTyping] = useState(false);
  const iss = (p: string) => issues.find((i) => i.path === p)?.message;
  /** The folder the company's own folder is made in, and the full path the file will have: <folder>/<Company name>/ */
  const parent = (folder ?? mainFolder).replace(/[\\/]+$/, '');
  const sep = parent.includes('\\') && !parent.includes('/') ? '\\' : '/';
  const fullPath = mainFolder || folder ? `${parent}${sep}${form.name.trim() ? companyFolderName(form.name) : '<Company name>'}` : '…';
  useEffect(() => { void api<{ folder: string }>('GET', '/api/company/default-folder').then((r) => setMainFolder(r.folder)).catch(() => {}); }, []);
  const needsPassword = protect && !!form.password;
  const mismatch = confirming && again !== form.password;
  const weak = protect ? passwordIssue(form.password) : null;
  const adminIssue = needAdmin ? adminProblem(admin) ?? (seedOk ? null : 'Type groups 3 and 6 of the recovery seed.') : null;
  const blocked = busy || !!weak || (confirming && mismatch) || !!adminIssue;
  const create = async () => {
    if (blocked) return;
    if (needsPassword && !confirming) { setConfirming(true); setAgain(''); setError(null); return; }
    setBusy(true); setError(null); setIssues([]);
    try { await api('POST', '/api/company/new', { ...form, kind, ...(kind === 'return' ? { taxYear: /^\d{4}$/.test(ret.taxYear) ? Number(ret.taxYear) : undefined, filerName: ret.filerName } : {}), ...(needAdmin ? { owner: adminBody(admin) } : {}), folder: parent, password: protect ? form.password || undefined : undefined }); if (needAdmin) appAdmin.set({ username: admin.username.trim(), password: admin.password }, { picked: true }); else appAdmin.allowSilent(); onCreated(); }
    catch (e) { fail(e, setError, setIssues); setBusy(false); setConfirming(false); } // back to the form, where the problem is shown
  };
  return (
    <Modal title={kind === 'return' ? 'New tax return' : 'New company'} onClose={onClose} dismissible={false} wide>
      <form id="new-company-form" onSubmit={(e) => { e.preventDefault(); void create(); }}>
        <Problem error={error} />
        {confirming ? (<>
          <p className="muted" style={{ marginTop: 0 }}>Type the password once more to make sure it was entered correctly. If you forget it, nobody can recover the data in this file.</p>
          <label className="f">Password again</label>
          <Field bare error={again && mismatch ? 'The two passwords do not match.' : undefined}>
            <PasswordInput autoFocus placeholder="Type the password again" autoComplete="new-password" style={{ width: '100%' }} value={again} onChange={(e) => setAgain(e.target.value)} />
          </Field>
        </>) : (<>
        {kind === 'return' ? (<>
        <p className="muted" style={{ marginTop: 0 }}>A tax return is its own file, kept and protected like a company. It holds one return for one tax year, and reads the companies you link to it.</p>
        <h3 className="setsection" style={{ marginTop: 4 }}>The return</h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 1fr) minmax(0, 2fr)', gap: '14px 18px' }}>
          <div><label className="f">Name of this file</label><Field bare error={iss('name')}><input autoFocus placeholder="Doe household 2025" style={{ width: '100%' }} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field></div>
          <div><label className="f">Tax year</label><Field bare error={iss('taxYear')}><input placeholder="2025" inputMode="numeric" maxLength={4} style={{ width: '100%' }} value={ret.taxYear} onChange={(e) => setRet({ ...ret, taxYear: e.target.value })} /></Field></div>
          <div><label className="f">Taxpayer</label><Field bare error={iss('filerName')}><input placeholder="Full name" style={{ width: '100%' }} value={ret.filerName} onChange={(e) => setRet({ ...ret, filerName: e.target.value })} /></Field></div>
        </div>
        </>) : (<>
        <p className="muted" style={{ marginTop: 0 }}>Each company is its own file. It starts with a standard chart of accounts you can edit.</p>
        <h3 className="setsection" style={{ marginTop: 4 }}>The company</h3>
        <div><label className="f">Company name</label><Field bare error={iss('name')}><input autoFocus placeholder="Name" style={{ width: '100%' }} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field></div>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 2fr) minmax(0, 1.2fr)', gap: '14px 18px', marginTop: 14 }}>
          <div><label className="f">Currency (3 letters)</label><Field bare error={iss('currency')}><input placeholder="USD" style={{ width: '100%' }} value={form.currency} maxLength={3} onChange={(e) => setForm({ ...form, currency: e.target.value.toUpperCase() })} /></Field></div>
          <div><label className="f">Chart of accounts</label>
            <Combobox style={{ width: '100%' }} value={form.template} onChange={(v) => setForm({ ...form, template: v })}><option value="standard">Standard small business</option><option value="personal">Personal (household)</option><option value="empty">Empty (I will add my own)</option></Combobox></div>
          <div><label className="f">Fiscal year starts in</label>
            <Combobox style={{ width: '100%' }} value={form.fiscalYearStartMonth} onChange={(v) => setForm({ ...form, fiscalYearStartMonth: Number(v) })}>{months.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}</Combobox></div>
        </div>
        </>)}
        {needAdmin && (<>
          <h3 className="setsection">Administrator</h3>
          <p className="muted" style={{ marginTop: 0 }}>The Administrator is the owner account of this program. It is set up once and every company you make starts with it.</p>
          <AdminFields value={admin} onChange={setAdmin} issues={issues} />
          <h3 className="setsection">Recovery seed</h3>
          <RecoverySeed phase={seedPhase} seed={seed} onSeed={setSeed} onChecked={setSeedOk} who={admin.username} />
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            {seedPhase === 'show'
              ? <button type="button" className="btn" disabled={!seed} onClick={() => setSeedPhase('verify')}>I have saved it, check it</button>
              : <button type="button" className="btn" onClick={() => setSeedPhase('show')}>Show the seed again</button>}
          </div>
        </>)}
        <h3 className="setsection">Where it is saved</h3>
        <div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'stretch', width: '100%', minHeight: 34 }}>
            {window.booksDesktop || !typing
              ? <div className="card" style={{ flex: 1, minWidth: 0, margin: 0, padding: '0 12px', display: 'flex', alignItems: 'center', wordBreak: 'break-all', fontSize: 13 }} title="The company file is saved in this folder">{fullPath}</div>
              : <input autoFocus aria-label="Folder to make the company's folder in" placeholder="/full/path/to/a/folder" style={{ flex: 1 }} value={folder ?? ''} onChange={(e) => setFolder(e.target.value)} />}
            {folder !== null && <button type="button" className="btn cancel" onClick={() => { setFolder(null); setTyping(false); }}>Use default</button>}
            {window.booksDesktop
              ? <button type="button" className="btn" onClick={async () => { const p = await window.booksDesktop!.pickFolder(); if (p) setFolder(p); }}>Choose folder…</button>
              : <button type="button" className="btn" disabled={typing} onClick={() => { setTyping(true); if (folder === null) setFolder(mainFolder); }}>Choose folder…</button>}
          </div>
          {iss('folder') && <div role="alert" style={{ color: 'var(--bad)', fontSize: 12, marginTop: 6 }}>{iss('folder')}</div>}
        </div>
        {typing && window.booksDesktop === undefined && <div className="muted" style={{ fontSize: 12, marginTop: 6, wordBreak: 'break-all' }}>The company will be saved in {fullPath}</div>}
        <div className="muted" style={{ fontSize: 12, marginTop: 6 }}>Backups and the safeguards that detect tampering stay in the program’s own folder.</div>
        <h3 className="setsection">Protection</h3>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)', gap: '10px 18px', alignItems: 'start' }}>
          <label style={{ display: 'flex', gap: 8, alignItems: 'flex-start', paddingTop: 22 }}><input type="checkbox" style={{ marginTop: 3, flex: 'none' }} checked={protect} onChange={(e) => setProtect(e.target.checked)} /> <span>Protect this company file with a password (recommended)</span></label>
          <div><label className="f">Password (12 or more characters)</label>
            <Field bare error={iss('password') ?? (protect && form.password ? weak ?? undefined : undefined)}><PasswordInput placeholder="12 or more characters" autoComplete="new-password" disabled={!protect} style={{ width: '100%' }} value={form.password} onChange={(e) => setForm({ ...form, password: e.target.value })} /></Field></div>
        </div>
        <div className="swapnote" style={{ marginTop: 10 }}>
          <div className="banner warn" hidden={!protect} aria-hidden={!protect}>A phrase of several unrelated words is easiest to remember and hardest to guess. If you forget it, nobody can recover the data in this file, including us.</div>
          <div className="banner warn" hidden={protect} aria-hidden={protect}>Without a password, anyone who can open this computer's folders (or a stolen laptop, or a copy in a cloud folder) can read all your books, and so can every backup.</div>
        </div>
        </>)}
        <ModalActions>
          {confirming
            ? <button data-icon="back" title="Back" aria-label="Back" type="button" className="btn cancel" onClick={() => { setConfirming(false); setAgain(''); }} disabled={busy}>Back</button>
            : <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button>}
          <span className="spacer" />
          <button type="submit" form="new-company-form" className="btn primary" disabled={blocked} title={adminIssue ?? (weak ? (form.password ? weak : 'Enter a password, or untick the box above') : '')}>{confirming ? `Verify and create ${kind === 'return' ? 'tax return' : 'company'}` : `Create ${kind === 'return' ? 'tax return' : 'company'}`}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/** `kind` limits the list to company files or to tax returns (the Books and Tax applications each show their own); left out, both are listed. A file that is locked has no known kind yet and is listed in either. */
export function CompanyFiles({ onOpened, canCancel, onCancel, canDelete, kind, startup, openOnly }: { /** at start: when there is just one file, open it without being asked (an encrypted one asks for its password) */ openOnly?: boolean; /** the picker shown after the start-up login: the file that is already open gets an Open button too, and opening it asks nothing more */ startup?: boolean; onOpened: () => void; canCancel?: boolean; onCancel?: () => void; canDelete?: boolean; kind?: 'books' | 'return' }) {
  const [files, setFiles] = useState<CompanyFile[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [unlocking, setUnlocking] = useState<string | null>(null);
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [pw, setPw] = useState('');
  const [removing, setRemoving] = useState<CompanyFile | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set()); // companies ticked for deleting together
  const [removingMany, setRemovingMany] = useState(false);
  const [creating, setCreating] = useState<false | 'books' | 'return'>(false);

  const shown = kind ? files.filter((f) => f.kind === null || f.kind === kind) : files;
  const deletable = shown.filter((f) => !f.current && !f.open);
  const chosen = deletable.filter((f) => picked.has(f.file));
  const load = useCallback(async () => {
    try { const list = await api<CompanyFile[]>('GET', '/api/company/files'); const here = list.find((x) => x.current); if (here) rememberSignIn(here.file); setFiles(list); setLoaded(true); } catch (e) { fail(e, setError); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const closeFile = async (f: CompanyFile) => {
    setError(null);
    try { await api('POST', '/api/company/close', { file: f.file }); forgetSignIn(f.file); await load(); } catch (e) { fail(e, setError); }
  };
  const open = async (f: CompanyFile, password?: string) => {
    setError(null);
    try {
      if (!password && !startup && !(await confirmWithOthers(f.open ? `Switching to ${f.name ?? f.file} changes the company everyone connected to this computer sees.` : `Opening ${f.name ?? f.file} changes the company everyone connected to this computer sees. The company that is open now stays open in the background.`, { label: 'Open' }))) return;
      await api('POST', '/api/company/open', { file: f.file, password, adminPassword: password ? undefined : appAdmin.password() }); setPw(''); prepareSwitchTo(f.file); appAdmin.markPicked(); onOpened();
    }
    catch (e) {
      if (e instanceof ApiFailure && e.code === 'password_required') { setUnlocking(f.file); }
      else fail(e, setError);
    }
  };
  // Tried once, when the list first arrives: if it cannot be opened the list stays up and says why.
  const tried = useRef(false);
  useEffect(() => {
    if (!openOnly || !loaded || tried.current) return;
    tried.current = true;
    if (shown.length === 1 && !shown[0]!.missing) void open(shown[0]!);
  });
  return (
    <>
      <Problem error={error} />
      <FitCard>
        <div className="row"><b>{kind === 'return' ? 'Tax returns' : 'Company files'}</b><span className="spacer" />{canDelete && chosen.length > 0 && <button className="btn danger" onClick={() => setRemovingMany(true)}>Delete selected ({chosen.length})</button>}{canCancel && <button data-icon="x" title="Cancel" aria-label="Cancel" className="btn cancel" onClick={onCancel}>Cancel</button>}{kind !== 'books' && <AddBtn noun="Tax return" onClick={() => setCreating('return')} />}{kind !== 'return' && <AddBtn noun="Company" onClick={() => setCreating('books')} />}</div>
        {shown.length === 0 ? <p className="muted">{kind === 'return' ? 'No tax returns yet. Create the first one with New tax return.' : 'No company files yet. Create the first one with New company.'}</p> : (
          <DataList rowKey={(f) => f.file} rows={shown}
          columns={[
            ...(canDelete ? [{ key: 'pick', header: <input type="checkbox" aria-label="Select all that can be deleted" disabled={deletable.length === 0} checked={deletable.length > 0 && chosen.length === deletable.length} onChange={(e) => setPicked(e.target.checked ? new Set(deletable.map((f) => f.file)) : new Set())} />, cell: (f: typeof shown[number]) => <input type="checkbox" aria-label={`Select ${f.name ?? f.file}`} disabled={f.current || f.open} checked={picked.has(f.file)} onChange={(e) => setPicked((p) => { const n = new Set(p); if (e.target.checked) n.add(f.file); else n.delete(f.file); return n; })} /> }] : []),
            { key: 'c0', header: kind === 'return' ? 'Tax return' : 'Company', cell: (f) => <>{f.name ?? <span className="muted">Locked</span>} {f.encrypted && <span className="chip draft" title="Encrypted with a password">🔒 encrypted</span>}</> },
            { key: 'c1', header: 'File and folder', className: 'muted', cell: (f) => <><div>{f.file}</div><div style={{ fontSize: 12, wordBreak: 'break-all' }}>{f.folder}{f.missing && <strong style={{ color: 'var(--bad, #b00020)' }}> — not reachable right now (connect the drive)</strong>}</div></> },
            { key: 'c2', header: 'Last changed', className: 'muted', cell: (f) => <>{f.missing ? '—' : when(f.modified)}</> },
            { key: 'c3', header: 'Size', align: 'right', cell: (f) => <>{f.missing ? '—' : size(f.sizeBytes)}</> },
            { key: 'c4', align: 'right', cell: (f) => <>{f.current && !startup ? <span className="chip posted" title="The company you are working in">active</span> : <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, whiteSpace: 'nowrap' }}>
                      {f.open && <span className="chip draft" title="Open and watching its mailboxes. Switch to it to work in it.">open in background</span>}{' '}
                      <button className="btn" disabled={f.missing} onClick={() => open(f)}>{f.open ? 'Switch to' : 'Open'}</button>
                      {f.open && <button type="button" data-icon="x" className="btn" title="Close this company: it stops watching its mailboxes and its file password is asked again" aria-label={`Close ${f.name ?? f.file}`} onClick={() => void closeFile(f)}>Close</button>}
                    </span>}
                    {canDelete && <button data-icon="trash" aria-label="Delete" className="btn danger" style={{ marginLeft: 6 }} disabled={f.current || f.open} title={f.current ? 'Open another company first, then delete this one' : f.open ? 'Close this company first, then delete it' : f.missing ? 'Take this company off the list (its file is not reachable)' : 'Delete this company file'} onClick={() => setRemoving(f)}>Delete</button>}</> },
          ]} />
        )}
      </FitCard>
      {unlocking && (() => {
        const f = files.find((x) => x.file === unlocking);
        const label = f?.name ?? unlocking;
        return (
          <Modal title={`Unlock ${label}`} dismissible={false} sharp onClose={() => { setUnlocking(null); setPw(''); }}>
            <form id="unlock-form" onSubmit={(e) => { e.preventDefault(); if (f && pw && !unlockBusy) { setUnlockBusy(true); void open(f, pw).finally(() => setUnlockBusy(false)); } }}>
              <p className="muted" style={{ marginTop: 0 }}>This {kind === 'return' ? 'tax return' : 'company'} file is encrypted. Enter its password to open it.</p>
              <label className="f" htmlFor="unlock-pw">Password</label>
              <PasswordInput id="unlock-pw" autoFocus autoComplete="off" style={{ width: '100%' }} value={pw} onChange={(e) => setPw(e.target.value)} />
            </form>
            <ModalActions>
              <button type="button" className="btn cancel" onClick={() => { setUnlocking(null); setPw(''); }} disabled={unlockBusy}>Cancel</button>
              <span className="spacer" />
              <button type="submit" form="unlock-form" className="btn primary" disabled={!pw || unlockBusy}>{unlockBusy ? 'Unlocking…' : 'Unlock'}</button>
            </ModalActions>
          </Modal>
        );
      })()}
      {removing && <DeleteCompany file={removing} onCancel={() => setRemoving(null)} onDone={() => { setRemoving(null); void load(); }} />}
      {removingMany && <DeleteMany files={chosen} onCancel={() => setRemovingMany(false)} onDone={() => { setRemovingMany(false); setPicked(new Set()); void load(); }} />}
      {creating && <NewCompanyModal newKind={creating} onClose={() => setCreating(false)} onCreated={onOpened} />}
    </>
  );
}

/** Shown before any company is open. */
export function ChooseCompany({ onOpened, kind }: { onOpened: (signedIn?: boolean) => void; kind?: 'books' | 'return' }) {
  const [first, setFirst] = useState<boolean | null>(null); // true on a first launch: no company file exists yet
  useEffect(() => { Promise.all([api<CompanyFile[]>('GET', '/api/company/files'), api<{ administrator: boolean }>('GET', '/api/company/setup')]).then(([f, s]) => setFirst(f.length === 0 && !s.administrator)).catch(() => setFirst(false)); }, []);
  if (first === null) return <main className="muted">Loading…</main>;
  if (first) return <FirstRun kind={kind ?? 'books'} onDone={onOpened} />;
  return (
    <main style={{ maxWidth: 820 }}>
      <h1>{kind === 'return' ? 'Choose a tax return' : 'Choose a company'}</h1>
      <p className="sub">{kind === 'return' ? 'Open a tax return, or start a new one.' : 'Open a company file, or start a new one.'}</p>
      <CompanyFiles onOpened={() => onOpened()} kind={kind} startup openOnly canDelete />
    </main>
  );
}

// ---------------------------------------------------------------- The Company screen

export function CompanyScreen({ info, onSwitched, startSwitching = false, startTab, kind }: { kind?: 'books' | 'return';  info: Extract<CompanyInfo, { open: true }>; onSwitched: () => void; startSwitching?: boolean; startTab?: 'company' | 'backups' | 'encryption' }) {
  const [backups, setBackups] = useState<BackupFile[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [switching, setSwitching] = useState(startSwitching); // opened straight onto the list of companies, from "Switch company" in the account panel
  const [restoring, setRestoring] = useState<string | null>(null);
  const [restore, setRestore] = useState({ name: '', password: '' });
  const [enc, setEnc] = useState({ current: '', next: '', confirm: '' });
  const [live, setLive] = useState(info);
  const [removing, setRemoving] = useState(false); // the dialog that asks for the current password before encryption is taken off
  const [seeding, setSeeding] = useState(false); // LP-3: the dialog that makes a new recovery seed
  const [autoAsking, setAutoAsking] = useState(false); // the dialog that asks for the file password before it is kept in the keychain
  const [verifying, setVerifying] = useState(false); // the dialog that asks for the new password a second time
  const [tab, setTab] = useState<'company' | 'backups' | 'encryption'>(startTab ?? 'company'); // one tab for each card

  const refresh = useCallback(async () => {
    try {
      setBackups(await api<BackupFile[]>('GET', '/api/company/backups'));
      const i = await api<CompanyInfo>('GET', '/api/company');
      if (i.open) { setLive(i); window.dispatchEvent(new Event('company-info-changed')); }
    } catch (e) { fail(e, setError); }
  }, []);
  useEffect(() => { void refresh(); }, [refresh]);

  const run = async (fn: () => Promise<unknown>, done: string) => {
    setError(null);
    try { await fn(); toast(done); await refresh(); return true; } catch (e) { fail(e, setError); return false; }
  };

  if (switching) return <><h1 className="sronly">Company</h1><CompanyFiles kind={kind} canCancel canDelete onCancel={() => setSwitching(false)} onOpened={onSwitched} /></>;

  return (
    <>
      <h1 className="sronly">Company</h1>
      <div className="row" style={{ marginBottom: 12 }}>
        <div className="tabs" role="tablist" aria-label="Company">
          {([['company', 'Company'], ['backups', 'Backups'], ['encryption', live.encrypted ? 'Encryption' : 'Encryption ⚠']] as const).map(([id, label]) => (
            <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'on' : ''} onClick={() => setTab(id)}>{label}</button>
          ))}
        </div>
        <span className="spacer" /><button className="btn" onClick={() => setSwitching(true)}>Open or create another company</button>
      </div>
      <Problem error={error} />

      {tab === 'company' && <>
      <p className="sub">One company is one file you can back up, move or email.</p>
      <div className="card">
        <table><tbody>
          <tr><td className="muted" style={{ width: 160 }}>Company</td><td><b>{live.name}</b></td></tr>
          <tr><td className="muted">File</td><td>{live.file} · {size(live.sizeBytes)}</td></tr>
          <tr><td className="muted">Folder</td><td className="muted" style={{ wordBreak: 'break-all' }}>{live.folder}</td></tr>
          <tr><td className="muted">Protection</td><td>{live.encrypted ? <span className="chip posted">🔒 encrypted with a password</span> : <span className="chip draft">not encrypted</span>}</td></tr>
        </tbody></table>
        {live.syncedFolder && <div className="banner warn" style={{ marginTop: 12 }}>This company is kept inside a {live.syncedFolder} folder, so {live.syncedFolder} copies it, and its backups, to its own servers and your other computers. See the Encryption tab.</div>}
      </div>
      </>}

      {tab === 'backups' && <><AutoBackups reloadKey={backups.map((b) => b.file).join('|')} onChanged={refresh} /><div className="card">
        <div className="row"><b>Backups</b><span className="spacer" />
          {window.booksDesktop && <button className="btn" onClick={async () => {
            const path = await window.booksDesktop!.pickBackupFile();
            if (path) await run(async () => { await api('POST', '/api/company/backups/import', { path }); }, 'The file was added to the list below. Restore it to open it as a new company.');
          }}>Add a file from this computer…</button>}
          <button className="btn primary" onClick={() => run(async () => { const r = await api<{ file: string }>('POST', '/api/company/backups', {}); void r; }, 'Backup saved and checked.')}>Back up now</button></div>
        <p className="muted" style={{ margin: '4px 0 8px' }}>Every backup is checked after it is written. A restore always creates a new company file. It never overwrites the one you have open.</p>
        {backups.length === 0 ? <span className="muted">No backups yet.</span> : (
          <DataList inline rowKey={(b) => b.file} rows={backups}
          detail={(b) => restoring === b.file ? <>
                  <div className="row" style={{ alignItems: 'flex-end' }}>
                    <div><label className="f">Name for the restored company</label><input placeholder="Name for the restored company" style={{ width: 260 }} value={restore.name} onChange={(e) => setRestore({ ...restore, name: e.target.value })} /></div>
                    {backups.find((x) => x.file === restoring)?.encrypted && <div><label className="f">Backup password</label><PasswordInput placeholder="Password" autoComplete="off" value={restore.password} onChange={(e) => setRestore({ ...restore, password: e.target.value })} /></div>}
                    <button className="btn primary" onClick={async () => {
                      setError(null);
                      try {
                        if (!(await confirmWithOthers('Restoring opens the restored company and signs everyone out of the one that is open now.', { label: 'Restore' }))) return;
                        const r = await api<{ healthy: boolean; failedChecks: string[] }>('POST', '/api/company/restore', { backup: restoring, name: restore.name, password: restore.password || undefined });
                        if (!r.healthy) window.alert(`The backup was restored, but "Check my books" found problems:\n${r.failedChecks.join('\n')}`);
                        onSwitched();
                      } catch (e) { fail(e, setError); }
                    }}>Restore as new company</button>
                  </div>
                </> : null}
          columns={[
            { key: 'c0', header: 'Backup', cell: (b) => <>{b.file} {b.encrypted && <span className="chip draft">🔒</span>}</> },
            { key: 'c1', header: 'Kind', cell: (b) => <><span className={'chip' + (b.kind === 'safety' ? (b.healthOk === false ? ' rev' : ' draft') : '')} title={KIND_HINT[b.kind]}>{KIND[b.kind]}{b.kind === 'safety' && b.reason ? ` · before ${REASON[b.reason]}` : ''}</span></> },
            { key: 'c2', header: 'Made', className: 'muted', cell: (b) => <>{when(b.modified)}</> },
            { key: 'c3', header: 'Size', align: 'right', cell: (b) => <>{size(b.sizeBytes)}</> },
            { key: 'c4', align: 'right', cell: (b) => <><button data-icon="download" title="Download" aria-label="Download" className="btn" onClick={() => downloadFile(`/api/company/backups/${encodeURIComponent(b.file)}`, b.file).catch((e) => fail(e, setError))}>Download</button>{' '}
                    {b.kind === 'safety' && <><button data-icon="trash" title="Remove" aria-label="Remove" className="btn danger" onClick={async () => {
                      const why = b.healthOk === false ? 'The books did not check out after that, so this copy is being kept for you.' : b.healthOk === null ? 'The books have not been checked since, so this copy is still waiting to be proved unnecessary.' : 'The books checked out afterwards; it is removed by itself once a later backup has been made and checked.';
                      if (!(await confirmBox(`Remove this safety copy? It was made on ${when(b.modified)} before ${REASON[b.reason ?? 'period_close']}. ${why} This cannot be undone.`, { label: 'Remove', danger: true }))) return;
                      await run(async () => { await api('DELETE', `/api/company/backups/safety/${encodeURIComponent(b.file)}`); }, 'The safety copy was removed.');
                    }}>Remove</button>{' '}</>}
                    <button className="btn" onClick={() => { setRestoring(restoring === b.file ? null : b.file); setRestore({ name: `${live.name} (restored)`, password: '' }); }}>Restore…</button></> },
          ]} />
        )}
      </div></>}

      {tab === 'encryption' && <div className="card">
        <b>Encryption</b>
        <p className="muted" style={{ margin: '4px 0 10px' }}>
          {live.encrypted
            ? 'This file is encrypted. Nobody can read it without the password, even with other software.'
            : 'Encrypting the file protects it if the computer is lost or the file is sent to the wrong person.'}
        </p>
        {live.syncedFolder && <div className="banner warn">This company is kept inside a {live.syncedFolder} folder. {live.syncedFolder} copies the file, and every backup you keep there, to its own servers and to your other computers, where this program cannot protect it, and a copy that is open on two computers at once can damage the books. Keep the company in a folder that is not synced{live.encrypted ? '' : ', and encrypt it below'}.</div>}
        {!live.encrypted && <div className="banner err">This company file is not encrypted. Anyone who can open this computer's folders can read it, and every backup of it, without a password. Encrypt it below.</div>}
        <div className="banner warn">If you forget the password, the data cannot be recovered by anyone. Keep the password somewhere safe. Backups you made earlier are not changed: only new backups follow the file's current setting.</div>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          {live.encrypted && <div><label className="f">Current password</label><PasswordInput placeholder="Current password" autoComplete="off" value={enc.current} onChange={(e) => setEnc({ ...enc, current: e.target.value })} /></div>}
          <div><label className="f">{live.encrypted ? 'New password' : 'Password'} (12 or more characters)</label><Field bare error={enc.next ? passwordIssue(enc.next) ?? undefined : undefined}><PasswordInput placeholder="12 or more characters" autoComplete="new-password" value={enc.next} onChange={(e) => setEnc({ ...enc, next: e.target.value })} /></Field></div>
          <button className="btn primary" disabled={!!passwordIssue(enc.next)} onClick={() => setVerifying(true)}>{live.encrypted ? 'Change password' : 'Encrypt this file'}</button>
          {live.encrypted && <button className="btn danger" onClick={() => setRemoving(true)}>Remove encryption</button>}
        </div>
        {live.encrypted && (
          <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--line)' }}>
            <b>Open at start</b>
            <p className="muted" style={{ margin: '4px 0 10px' }}>
              {live.autoUnlock
                ? 'This file opens by itself when the program starts, so it is served to other computers and its mailboxes are watched without anyone typing the password. The password is kept in this computer\'s keychain.'
                : 'After this computer restarts, this file stays closed (nothing is served, no mail is read) until someone signs in and unlocks it. You can keep its password in this computer\'s keychain so it opens by itself instead.'}
            </p>
            <div className="banner warn">Anyone who can use this computer's signed-in account could then open this file without the password. Turn it on only for a computer that is kept in a safe place. Opening a screen on the file still asks for the password.</div>
            {live.keychain === false && <div className="banner err">This computer has no keychain available to this program, so the password cannot be kept safely. Nothing can be stored.</div>}
            {live.autoUnlock
              ? <button className="btn" onClick={() => void run(() => api('POST', '/api/company/auto-unlock', { enabled: false }), 'The password is no longer kept. This file stays closed after a restart.')}>Stop opening at start</button>
              : <button className="btn" disabled={live.keychain === false} onClick={() => setAutoAsking(true)}>Open at start…</button>}
          </div>
        )}
        {(
          <div style={{ marginTop: 18, paddingTop: 14, borderTop: '1px solid var(--line)' }}>
            <b>Recovery seed</b>
            <p className="muted" style={{ margin: '4px 0 10px' }}>The seed is the only way back in if the Administrator password is forgotten, and it also opens the encrypted files. Make a new one if you have none, or if the printed copy was lost or seen by someone else. Making a new one cancels the old one.</p>
            <button className="btn" onClick={() => setSeeding(true)}>New recovery seed…</button>
          </div>
        )}
      </div>}
      {seeding && <NewSeedModal onClose={() => setSeeding(false)} />}
      {autoAsking && <AutoUnlockModal onClose={() => setAutoAsking(false)} onDone={async () => { setAutoAsking(false); toast('This file will open by itself when the program starts.'); await refresh(); }} />}
      {removing && <RemoveEncryptionModal onClose={() => setRemoving(false)} onRemoved={async () => { setRemoving(false); toast('Encryption removed. The file is readable without a password.'); await refresh(); }} />}
      {verifying && <VerifyPasswordModal title={live.encrypted ? 'Change password' : 'Encrypt this file'} action={live.encrypted ? 'Verify and change password' : 'Verify and encrypt'} password={enc.next}
        onClose={() => setVerifying(false)}
        onConfirm={async () => {
          setVerifying(false);
          if (!(await confirmWithOthers('Changing the password of the file takes a moment, and other people\'s screens may not respond while it does.', { label: 'Change password' }))) return;
          if (await run(() => api('POST', '/api/company/password', { newPassword: enc.next, currentPassword: enc.current || undefined }), live.encrypted ? 'Password changed.' : 'The file is now encrypted.')) setEnc({ current: '', next: '', confirm: '' });
        }} />}
    </>
  );
}

/** A new password is typed twice: the first time on the screen, the second time here, so a slip is caught before the file is locked with it. */
export function VerifyPasswordModal({ title, action, password, onClose, onConfirm }: { title: string; action: string; password: string; onClose: () => void; onConfirm: () => void }) {
  const [again, setAgain] = useState('');
  const mismatch = again !== password;
  return (
    <Modal title={title} onClose={onClose} dismissible={false}>
      <form id="verify-password-form" onSubmit={(e) => { e.preventDefault(); if (!mismatch) onConfirm(); }}>
        <p className="muted" style={{ marginTop: 0 }}>Type the password once more to make sure it was entered correctly. If you forget it, nobody can recover the data in this file.</p>
        <label className="f">Password again</label>
        <Field bare error={again && mismatch ? 'The two passwords do not match.' : undefined}>
          <PasswordInput autoFocus placeholder="Type the password again" autoComplete="new-password" style={{ width: '100%' }} value={again} onChange={(e) => setAgain(e.target.value)} />
        </Field>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button>
          <span className="spacer" />
          <button type="submit" form="verify-password-form" className="btn primary" disabled={mismatch}>{action}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/** LP-3: a new recovery seed after the Administrator exists. Nothing is replaced until two groups are typed back from the copy that was kept. */
function NewSeedModal({ onClose }: { onClose: () => void }) {
  type Plan = { hadSeed: boolean; withOldSeed: boolean; notCovered: string[] };
  const [step, setStep] = useState<'old' | 'show' | 'check' | 'done'>('old');
  const [oldSeed, setOldSeed] = useState('');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [seed, setSeed] = useState('');
  const [typed, setTyped] = useState({ a: '', b: '' });
  const [result, setResult] = useState<{ covered: string[]; notCovered: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async (fn: () => Promise<void>) => { setBusy(true); setError(null); try { await fn(); } catch (e) { fail(e, setError); } finally { setBusy(false); } };
  const groups = seed ? seed.split('-') : [];
  const ok = typed.a.trim().toUpperCase() === groups[2] && typed.b.trim().toUpperCase() === groups[5];
  return (
    <Modal title="New recovery seed" onClose={onClose} dismissible={false} sharp>
      <Notify kind="err" message={error} />
      {step === 'old' && <>
        <p className="muted" style={{ marginTop: 0 }}>If you still have the current seed, type it: every encrypted file it covers is then covered by the new seed too. If it is lost, leave this empty; only files that are open right now can then be carried over.</p>
        <label className="f" htmlFor="old-seed">Current recovery seed (optional)</label>
        <input id="old-seed" autoFocus autoComplete="off" spellCheck={false} style={{ width: '100%', fontFamily: 'ui-monospace, Menlo, monospace' }} value={oldSeed} onChange={(e) => setOldSeed(e.target.value)} />
      </>}
      {step === 'show' && <>
        {plan && plan.notCovered.length > 0 && <div className="banner warn">These encrypted files are not covered by the new seed yet: {plan.notCovered.join(', ')}. Each is covered the next time you open it with its own password. Until then the seed cannot open it.</div>}
        <p className="muted" style={{ marginTop: 0 }}>Print this or write it down and keep it apart from this computer. It is shown once. Nothing changes until you type two groups from your copy on the next step.</p>
        <div role="group" aria-label="New recovery seed" style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 8, padding: 14, border: '1px solid var(--line)', fontFamily: 'ui-monospace, Menlo, monospace' }}>
          {groups.map((g, i) => <span key={i}><span className="muted" style={{ fontSize: 10, display: 'block' }}>{i + 1}</span>{g}</span>)}
        </div>
        <div className="row" style={{ gap: 8, marginTop: 10 }}><button type="button" className="btn" onClick={() => window.print()}>Print</button></div>
      </>}
      {step === 'check' && <>
        <p className="muted" style={{ marginTop: 0 }}>The seed is hidden. Look at your copy and type groups 3 and 6.</p>
        <div style={{ display: 'flex', gap: 12, maxWidth: 360 }}>
          <input aria-label="Group 3" placeholder="Group 3" autoFocus autoComplete="off" spellCheck={false} maxLength={4} style={{ width: '100%', fontFamily: 'ui-monospace, Menlo, monospace', textTransform: 'uppercase' }} value={typed.a} onChange={(e) => setTyped({ ...typed, a: e.target.value })} />
          <input aria-label="Group 6" placeholder="Group 6" autoComplete="off" spellCheck={false} maxLength={4} style={{ width: '100%', fontFamily: 'ui-monospace, Menlo, monospace', textTransform: 'uppercase' }} value={typed.b} onChange={(e) => setTyped({ ...typed, b: e.target.value })} />
        </div>
      </>}
      {step === 'done' && result && <>
        <p style={{ marginTop: 0 }}>The new seed is now the only one that works. The old one is cancelled; destroy its printout.</p>
        {result.notCovered.length > 0 && <div className="banner warn">Not covered yet: {result.notCovered.join(', ')}. Open each with its own password once to cover it.</div>}
      </>}
      <ModalActions>
        {step === 'done' ? <><span className="spacer" /><button type="button" className="btn primary" onClick={onClose}>Done</button></> : <>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button>
          <span className="spacer" />
          {step === 'old' && <button type="button" className="btn primary" disabled={busy} onClick={() => void run(async () => {
            const body = { oldSeed: oldSeed.trim() || undefined };
            setPlan(await api<Plan>('POST', '/api/company/recovery-seed/new', { ...body, dryRun: true }));
            const r = await api<{ seed: string; notCovered: string[] }>('POST', '/api/company/recovery-seed/new', body);
            setSeed(r.seed); setPlan((p) => ({ ...(p as Plan), notCovered: r.notCovered })); setStep('show');
          })}>Make a new seed</button>}
          {step === 'show' && <button type="button" className="btn primary" onClick={() => setStep('check')}>I have saved it</button>}
          {step === 'check' && <button type="button" className="btn primary" disabled={busy || !ok} onClick={() => void run(async () => {
            const r = await api<{ covered: string[]; notCovered: string[] }>('POST', '/api/company/recovery-seed/confirm', { group3: typed.a, group6: typed.b });
            setResult(r); setSeed(''); setStep('done');
          })}>Replace the seed</button>}
        </>}
      </ModalActions>
    </Modal>
  );
}

/** Keeping the password in the keychain asks for it once, so only someone who knows it can switch this on. */
function AutoUnlockModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [pw, setPw] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (!pw || busy) return;
    setBusy(true); setError(null);
    try { await api('POST', '/api/company/auto-unlock', { enabled: true, password: pw }); onDone(); }
    catch (e) { fail(e, setError); setBusy(false); }
  };
  return (
    <Modal title="Open this file at start" onClose={onClose} dismissible={false} sharp>
      <form id="auto-unlock-form" onSubmit={(e) => { e.preventDefault(); void go(); }}>
        <p className="muted" style={{ marginTop: 0 }}>Type the file's password. It will be kept in this computer's keychain, and the file will open by itself each time the program starts.</p>
        <label className="f">Password</label>
        <Field bare error={error ?? undefined}><PasswordInput autoFocus autoComplete="off" style={{ width: '100%' }} value={pw} onChange={(e) => { setPw(e.target.value); setError(null); }} /></Field>
        <ModalActions>
          <button type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button>
          <span className="spacer" />
          <button type="submit" form="auto-unlock-form" className="btn primary" disabled={!pw || busy}>Keep the password</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/** Taking encryption off asks for the current password in its own dialog; a wrong one is reported there. */
function RemoveEncryptionModal({ onClose, onRemoved }: { onClose: () => void; onRemoved: () => void }) {
  const [current, setCurrent] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => {
    if (!current || busy) return;
    setBusy(true); setError(null);
    try { await api('POST', '/api/company/password/remove', { currentPassword: current }); onRemoved(); }
    catch (e) { fail(e, setError); setBusy(false); }
  };
  return (
    <Modal title="Remove encryption" onClose={onClose} dismissible={false}>
      <form id="remove-encryption-form" onSubmit={(e) => { e.preventDefault(); void go(); }}>
        <p className="muted" style={{ marginTop: 0 }}>After this, anyone who can open this computer's folders can read the file, and every new backup of it, without a password. Type the current password to confirm.</p>
        <label className="f">Current password</label>
        <Field bare error={error ?? undefined}><PasswordInput autoFocus placeholder="Current password" autoComplete="off" style={{ width: '100%' }} value={current} onChange={(e) => { setCurrent(e.target.value); setError(null); }} /></Field>
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button>
          <span className="spacer" />
          <button type="submit" form="remove-encryption-form" className="btn danger" disabled={!current || busy}>Remove encryption</button>
        </ModalActions>
      </form>
    </Modal>
  );
}
