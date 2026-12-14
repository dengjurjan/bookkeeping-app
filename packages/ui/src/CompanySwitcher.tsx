import { appAdmin } from './appAdmin.ts';
import { Modal, ModalActions } from './Modal.tsx';
import { confirmWithOthers } from './Live.tsx';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { api, ApiFailure, type CompanyFile, rememberSignIn, prepareSwitchTo } from './api.ts';
import { PasswordInput } from './PasswordInput.tsx';
import { toast } from './Toast.tsx';

/**
 * The company's name in the top row, as a button that opens the list of companies on this computer. Choosing one opens it (an encrypted one
 * asks for its password first). Someone who may not change company files sees only the company they are in: the list is the engine's to give,
 * and it gives it only to those who may change files.
 */
export function CompanySwitcher({ name, currency, canSwitch, onOpened, onAll, kind = 'books' }: { kind?: 'books' | 'return'; name: string; currency: string; canSwitch: boolean; onOpened: () => void; onAll: () => void }) {
  const [open, setOpen] = useState(false);
  const [files, setFiles] = useState<CompanyFile[] | null>(null);
  const [asking, setAsking] = useState<string | null>(null); // the encrypted company that waits for its password
  const [pw, setPw] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pos, setPos] = useState<{ right: number; top: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);

  const place = () => { const r = btn.current?.getBoundingClientRect(); if (r) setPos({ right: Math.max(8, window.innerWidth - r.right), top: r.bottom + 8 }); };
  useLayoutEffect(() => { if (open) place(); }, [open]);
  useEffect(() => {
    if (!open) return;
    setFiles(null); setAsking(null); setPw(''); setError(null);
    if (canSwitch) api<CompanyFile[]>('GET', '/api/company/files').then((list) => { const here = list.find((x) => x.current); if (here) rememberSignIn(here.file); setFiles(list); }).catch((e) => setError(e instanceof ApiFailure ? e.message : 'Unexpected error'));
    const away = (e: MouseEvent) => { const t = e.target as Node; if (!pop.current?.contains(t) && !btn.current?.contains(t)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); btn.current?.focus(); } };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', esc); window.addEventListener('resize', place);
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); window.removeEventListener('resize', place); };
  }, [open, canSwitch]);
  useEffect(() => { if (open && files) pop.current?.querySelector<HTMLElement>('[role=menuitem]:not(:disabled)')?.focus(); }, [open, files]);

  const choose = async (f: CompanyFile, password?: string) => {
    setError(null); setBusy(true);
    try {
      if (!password && !(await confirmWithOthers(`Switching to ${f.name ?? f.file} signs everyone out of this company. It stays open in the background.`, { label: 'Switch' }))) { setBusy(false); return; }
      await api('POST', '/api/company/open', { file: f.file, password, adminPassword: password ? undefined : appAdmin.password() }); appAdmin.markPicked(); prepareSwitchTo(f.file); setOpen(false); onOpened();
    }
    catch (e) {
      if (e instanceof ApiFailure && e.code === 'password_required') { setAsking(f.file); setPw(''); setOpen(false); }
      else if (e instanceof ApiFailure && e.code === 'wrong_password') { setError(e.message); setPw(''); }
      else { const m = e instanceof ApiFailure ? e.message : 'Unexpected error'; setError(m); toast(m, 'err'); }
    } finally { setBusy(false); }
  };

  return (
    <>
      <button ref={btn} type="button" className="companybtn" aria-haspopup="menu" aria-expanded={open} title={`${name} · ${currency}. Click to see your companies`} onClick={() => setOpen(!open)}>
        <span>{name} · {currency}</span>
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M2 3.5l3 3 3-3" /></svg>
      </button>
      {open && pos && createPortal(
        <div ref={pop} className="companypop" role="menu" aria-label="Companies" style={{ right: pos.right, top: pos.top }}>
          <div className="newmenu-title" style={{ paddingTop: 4 }}>{kind === 'return' ? 'Tax returns on this computer' : 'Companies on this computer'}</div>
          {!canSwitch && <button role="menuitem" className="newmenu-item companyitem" aria-current="true" onClick={() => setOpen(false)}><span className="cname">{name}</span><span className="muted cmeta">open now · your role cannot change company files</span></button>}
          {canSwitch && !files && !error && <div className="muted" style={{ padding: '8px 10px' }}>Loading…</div>}
          {files?.filter((f) => f.kind === null || f.kind === kind).map((f) => (
            <div key={f.file}>
              <button role="menuitem" className="newmenu-item companyitem" aria-current={f.current ? 'true' : undefined} disabled={busy || f.missing} onClick={() => (f.current ? setOpen(false) : void choose(f))}
                title={f.missing ? 'Its folder cannot be reached right now. Connect the drive.' : f.folder}>
                <span className="cname">{f.name ?? f.file}{f.encrypted && <span aria-label="encrypted" title="Encrypted with a password"> 🔒</span>}</span>
                <span className="muted cmeta">{f.current ? 'open now' : f.open ? 'open in the background · watching its mailboxes' : f.missing ? 'not reachable right now' : f.name === null ? 'locked: needs its password' : f.folder}</span>
              </button>
            </div>
          ))}
          {error && <div role="alert" style={{ color: 'var(--bad)', fontSize: 12.5, padding: '6px 10px' }}>{error}</div>}
          {canSwitch && <button role="menuitem" className="newmenu-item userout" onClick={() => { setOpen(false); onAll(); }}>{kind === 'return' ? 'All tax returns and new tax return…' : 'All companies and new company…'}</button>}
        </div>, document.body)}
      {asking && (() => {
        const f = files?.find((x) => x.file === asking);
        return (
          <Modal title={`Unlock ${f?.name ?? asking}`} dismissible={false} sharp onClose={() => { setAsking(null); setPw(''); }}>
            <form id="switch-unlock-form" onSubmit={(e) => { e.preventDefault(); if (f && pw && !busy) void choose(f, pw); }}>
              <p className="muted" style={{ marginTop: 0 }}>This {kind === 'return' ? 'tax return' : 'company'} file is encrypted. Enter its password to open it.</p>
              <label className="f" htmlFor="switch-unlock-pw">Password</label>
              <PasswordInput id="switch-unlock-pw" autoFocus autoComplete="off" style={{ width: '100%' }} value={pw} onChange={(e) => setPw(e.target.value)} />
            </form>
            <ModalActions>
              <button type="button" className="btn cancel" onClick={() => { setAsking(null); setPw(''); }} disabled={busy}>Cancel</button>
              <span className="spacer" />
              <button type="submit" form="switch-unlock-form" className="btn primary" disabled={busy || !pw}>{busy ? 'Unlocking…' : 'Unlock'}</button>
            </ModalActions>
          </Modal>
        );
      })()}
    </>
  );
}
