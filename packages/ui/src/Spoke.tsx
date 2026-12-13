// Connecting this computer to another one (stage 4 of the hub-and-spoke plan). The screens say "server" and "client".
// The first-run choice, the connect form, and the states of the link: server not available, this computer removed, certificate changed.
// Nothing here knows how the link works; it only asks the local program (/api/app/...), which does the joining and the passing on.
import { useCallback, useEffect, useRef, useState } from 'react';
import { Field } from './Field.tsx';
import { Notify, toast } from './Toast.tsx';
import { api, ApiFailure, type Issue } from './api.ts';
import { confirmBox } from './Confirm';

export type AppMode = { mode: 'standalone' | 'spoke' | null };
export type SpokeStatus =
  | { linked: false }
  | { linked: true; host: string; port: number; hubName: string | null; state: 'ok' | 'unavailable' | 'removed' | 'certificate_changed' | 'update_required'; reason?: string; message?: string };

export const getMode = () => api<AppMode>('GET', '/api/app/mode');
export const getSpokeStatus = (fresh = false) => api<SpokeStatus>('GET', `/api/app/spoke/status${fresh ? '?fresh=1' : ''}`);
const serverName = (s: Extract<SpokeStatus, { linked: true }>) => s.hubName ?? `${s.host}:${s.port}`;

// ---------------------------------------------------------------- first run

/** What this computer is for. Asked once, on a new installation. */
export function ChooseMode({ onChosen }: { onChosen: (mode: 'standalone' | 'connect') => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const standalone = async () => {
    setBusy(true); setError(null);
    try { await api('POST', '/api/app/mode/standalone'); onChosen('standalone'); }
    catch (e) { setError(e instanceof ApiFailure ? e.message : 'Unexpected error'); setBusy(false); }
  };
  return (
    <main style={{ maxWidth: 760, margin: '0 auto', minHeight: '100vh', boxSizing: 'border-box', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
      <h1>How will this computer be used?</h1>
      <p className="sub">You can choose again later only by disconnecting; the books themselves never move between computers by themselves.</p>
      <Notify kind="err" message={error} />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 14 }}>
        <section className="card" aria-labelledby="mode-here">
          <h2 id="mode-here" style={{ marginTop: 0 }}>This computer holds the books</h2>
          <p className="muted">The company files are kept here. Other computers on your network can be allowed to use them later.</p>
          <button className="btn primary" disabled={busy} onClick={() => void standalone()}>Use this computer for the books</button>
        </section>
        <section className="card" aria-labelledby="mode-other">
          <h2 id="mode-other" style={{ marginTop: 0 }}>Connect to another computer</h2>
          <p className="muted">The books are kept on another computer on your network. This one only shows them; nothing is saved here.</p>
          <button className="btn" disabled={busy} onClick={() => onChosen('connect')}>Connect to a server</button>
        </section>
      </div>
    </main>
  );
}

// ---------------------------------------------------------------- connecting

/** The form that joins a server. The three things come from the server's own screen: its address, a one-time code, and its fingerprint. */
type Found = { name: string; address: string; port: number; fingerprint: string };
const shortFingerprint = (fp: string) => (fp.match(/.{1,4}/g) ?? []).slice(0, 4).join(' ');

export function ConnectScreen({ onConnected, onBack, notice }: { onConnected: () => void; onBack?: () => void; notice?: string }) {
  const [address, setAddress] = useState('');
  const [code, setCode] = useState('');
  const [fingerprint, setFingerprint] = useState('');
  const [name, setName] = useState('');
  const [issues, setIssues] = useState<Issue[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Servers announce themselves on the local network. What they announce is only a convenience: the code the owner shows decides whether the
  // join works, and the fingerprint is pinned before anything is sent.
  const [found, setFound] = useState<Found[] | null>(null);
  const [picked, setPicked] = useState<Found | null>(null);
  const [manual, setManual] = useState(false);
  const look = useCallback(async (fresh: boolean) => {
    setFound(null);
    try { setFound((await api<{ servers: Found[] }>('GET', `/api/app/spoke/discover${fresh ? '?fresh=1' : ''}`)).servers); } catch { setFound([]); }
  }, []);
  useEffect(() => { void look(false); }, [look]);
  const pick = (f: Found | null) => {
    setPicked(f); setIssues([]); setError(null);
    if (f) { setAddress(`${f.address}:${f.port}`); setFingerprint(f.fingerprint); setManual(false); } else { setAddress(''); setFingerprint(''); }
  };
  const showFields = manual || (!picked && found !== null && found.length === 0);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true); setError(null); setIssues([]);
    try {
      await api('POST', '/api/app/spoke/connect', { address, code, fingerprint, name: name || undefined });
      setCode('');
      onConnected();
    } catch (err) {
      if (err instanceof ApiFailure) { setError(err.issues.length ? null : err.message); setIssues(err.issues); } else setError('Unexpected error');
    } finally { setBusy(false); }
  };
  return (
    <main style={{ minHeight: '100vh', boxSizing: 'border-box', padding: '0 14px', margin: '0 auto', maxWidth: 460, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
      <h1>Connect to a server</h1>
      <p className="sub">At the server computer, the owner opens “Connected computers” and makes a code. Choose the server here and type what it shows.</p>
      {notice && <div className="banner warn" role="alert">{notice}</div>}
      <Notify kind="err" message={error} />
      <form className="card" onSubmit={submit} noValidate>
        {!manual && (
          <div style={{ marginBottom: 12 }}>
            <div className="f" id="found-label">Servers on this network</div>
            {found === null && <p className="muted" style={{ margin: '4px 0' }} role="status">Looking…</p>}
            {found !== null && found.length === 0 && <p className="muted" style={{ margin: '4px 0' }}>No server was found. It may be off, on another network, or it may not announce itself. You can type its address instead.</p>}
            {found !== null && found.length > 0 && (
              <div role="radiogroup" aria-labelledby="found-label" style={{ display: 'grid', gap: 6, margin: '6px 0' }}>
                {found.map((f) => {
                  const on = picked?.address === f.address && picked.port === f.port && picked.fingerprint === f.fingerprint;
                  return (
                    <button key={`${f.address}:${f.port}:${f.fingerprint}`} type="button" role="radio" aria-checked={on} className={'btn' + (on ? ' primary' : '')} style={{ textAlign: 'left', display: 'block', width: '100%' }} onClick={() => pick(on ? null : f)}>
                      <b>{f.name}</b><br /><span style={{ fontSize: 12, fontFamily: 'var(--mono, monospace)', opacity: 0.85 }}>{f.address} · {shortFingerprint(f.fingerprint)}…</span>
                    </button>
                  );
                })}
              </div>
            )}
            <div style={{ display: 'flex', gap: 12, fontSize: 13 }}>
              <button type="button" className="linkbtn" onClick={() => void look(true)} disabled={found === null}>Look again</button>
              <button type="button" className="linkbtn" onClick={() => { pick(null); setManual(true); }}>Type the address instead</button>
            </div>
            {picked && <p className="muted" style={{ margin: '8px 0 0', fontSize: 12 }}>Check that the fingerprint at the server starts with {shortFingerprint(picked.fingerprint)}. A name on a network can be copied by anyone; the code and the fingerprint cannot.</p>}
            {picked && issues.filter((i) => i.path === 'address' || i.path === 'fingerprint').map((i) => <p key={i.path} className="muted" style={{ color: 'var(--bad)', margin: '6px 0 0' }} role="alert">{i.message}</p>)}
          </div>
        )}
        {showFields && (
          <>
            <label className="f" htmlFor="hub-address">Server address</label>
            <Field issues={issues} path="address"><input id="hub-address" autoFocus placeholder="192.168.1.20 or its name" autoComplete="off" spellCheck={false} style={{ width: '100%', marginBottom: 12 }} value={address} onChange={(e) => setAddress(e.target.value)} /></Field>
            <label className="f" htmlFor="hub-fp">Server fingerprint</label>
            <Field issues={issues} path="fingerprint"><input id="hub-fp" placeholder="Shown beside the code" autoComplete="off" spellCheck={false} style={{ width: '100%', marginBottom: 6, fontFamily: 'var(--mono, monospace)' }} value={fingerprint} onChange={(e) => setFingerprint(e.target.value)} /></Field>
            <p className="muted" style={{ marginTop: 0, fontSize: 12 }}>The fingerprint makes sure you are talking to your own server and nobody else. Nothing is sent until this program has checked it.</p>
            {manual && <p style={{ margin: '0 0 12px', fontSize: 13 }}><button type="button" className="linkbtn" onClick={() => { setManual(false); pick(null); void look(false); }}>Choose from the servers found instead</button></p>}
          </>
        )}
        <label className="f" htmlFor="hub-code">Code</label>
        <Field issues={issues} path="code"><input id="hub-code" autoFocus={!showFields} placeholder="XXXXX-XXXXX" autoComplete="off" spellCheck={false} style={{ width: '100%', marginBottom: 12, textTransform: 'uppercase' }} value={code} onChange={(e) => setCode(e.target.value)} /></Field>
        <label className="f" htmlFor="hub-name">Name of this computer <span className="muted">(optional)</span></label>
        <input id="hub-name" placeholder="Shown in the server's list" autoComplete="off" style={{ width: '100%', marginBottom: 14 }} value={name} onChange={(e) => setName(e.target.value)} />
        <div style={{ display: 'flex', gap: 8 }}>
          {onBack && <button data-icon="back" title="Back" aria-label="Back" type="button" className="btn" onClick={onBack} disabled={busy}>Back</button>}
          <button className="btn primary" disabled={busy || !address || !code || !fingerprint} style={{ flex: 1 }}>{busy ? 'Connecting…' : 'Connect'}</button>
        </div>
      </form>
    </main>
  );
}

// ---------------------------------------------------------------- the link is not working

/** Shown instead of the app when the link is down at the start, or this computer was removed. */
export function LinkProblem({ status, onRetry, onForgot }: { status: Extract<SpokeStatus, { linked: true }>; onRetry: () => void; onForgot: () => void }) {
  const [busy, setBusy] = useState(false);
  const removed = status.state === 'removed';
  const changed = status.state === 'certificate_changed';
  const forget = async () => {
    if (!removed && !changed && !(await confirmBox(`Remove ${serverName(status)} from this computer? It will stop using that server and ask how it should be used. Nothing on the server changes. To use it again you need a new code from its owner.`))) return;
    setBusy(true);
    try { await api('POST', '/api/app/spoke/forget'); onForgot(); } catch (e) { toast(e instanceof ApiFailure ? e.message : 'Could not forget the server', 'err'); setBusy(false); }
  };
  const title = removed ? 'This computer was removed' : changed ? 'The server looks different' : status.state === 'update_required' ? 'A different version' : 'The server is not available';
  return (
    <main style={{ minHeight: '100vh', boxSizing: 'border-box', padding: '0 14px', margin: '0 auto', maxWidth: 520, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
      <h1>{title}</h1>
      <p className="sub">{serverName(status)}</p>
      <div className="banner warn" role="alert">{status.message ?? 'The server did not answer.'}</div>
      <div style={{ display: 'flex', gap: 8 }}>
        {!removed && !changed && <button className="btn primary" onClick={onRetry}>Try again</button>}
        <button className="btn" disabled={busy} onClick={() => void forget()}>{removed || changed ? 'Connect again…' : 'Remove this server'}</button>
      </div>
      {!removed && !changed && <p className="muted" style={{ marginTop: 14 }}>This program keeps trying by itself.</p>}
    </main>
  );
}

// ---------------------------------------------------------------- while the app is showing

/**
 * Watches the link while the app is on screen. What is on screen stays; a banner says the server is away, and it clears by itself when the
 * server is back. If this computer was removed or the server changed, the app is told so it can leave the screen.
 */
export function useLinkWatch(active: boolean, onBroken: (s: Extract<SpokeStatus, { linked: true }>) => void) {
  const [down, setDown] = useState<Extract<SpokeStatus, { linked: true }> | null>(null);
  const broken = useRef(onBroken);
  broken.current = onBroken;
  const check = useCallback(async () => {
    try {
      const s = await getSpokeStatus();
      if (!s.linked) return;
      if (s.state === 'ok') setDown(null);
      else if (s.state === 'unavailable') setDown(s);
      else { setDown(null); broken.current(s); }
    } catch { /* the local program itself is not answering: the screens' own errors say so */ }
  }, []);
  useEffect(() => {
    if (!active) { setDown(null); return; }
    void check();
    const t = window.setInterval(() => void check(), 5000);
    window.addEventListener('focus', check);
    return () => { window.clearInterval(t); window.removeEventListener('focus', check); };
  }, [active, check]);
  return down;
}

export function LinkBanner({ status }: { status: Extract<SpokeStatus, { linked: true }> | null }) {
  if (!status) return null;
  return (
    <div className="banner warn" role="alert" style={{ position: 'sticky', top: 0, zIndex: 50, margin: 0, borderRadius: 0, textAlign: 'center' }}>
      The server {status.hubName ? `“${status.hubName}” ` : ''}is not available. What you see here stays as it was, and nothing can be saved until it is back. Trying again by itself…
    </div>
  );
}
