// "Connected computers" (stage 5 of the hub-and-spoke plan): the owner's screen at the server. Turn the server on or off, make a code for a new
// computer, see the computers that have joined and remove one, and renew the certificate. Everything here is the server's own decision, so it is
// only on the computer that holds the books, and only for someone who manages users.
import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiFailure } from './api.ts';
import { Notify, toast } from './Toast.tsx';
import { confirmBox } from './Confirm';
import { Toggle } from './Toggle.tsx';
import { FitCard } from './FitCard.tsx';
import { DataTable, useDataTable, type Column } from './DataTable.tsx';

type Device = { id: string; name: string; createdAt: string; lastSeen: string | null };
type Certificate = { fingerprint: string; expires: string; daysLeft: number; warn: boolean; expired: boolean };
type Overview = { running: boolean; fingerprint: string; certificate: Certificate | null; devices: Device[]; pendingCode: { expiresAt: string } | null };
type MadeCode = { code: string; expiresAt: string; fingerprint: string };

/** The fingerprint in groups of four, so it can be read out and compared. */
export const groupFingerprint = (fp: string) => (fp.match(/.{1,4}/g) ?? []).join(' ');
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }) : 'not yet');

export function Computers({ onSignedOut }: { onSignedOut: () => void }) {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [made, setMade] = useState<MadeCode | null>(null);
  const [now, setNow] = useState(Date.now());
  const alive = useRef(true);
  useEffect(() => () => { alive.current = false; }, []);

  const load = useCallback(async () => {
    try { const d = await api<Overview>('GET', '/api/devices'); if (alive.current) setData(d); }
    catch (e) { if (alive.current) setError(e instanceof ApiFailure ? e.message : 'Could not load the list'); }
  }, []);
  useEffect(() => { void load(); const t = window.setInterval(() => { setNow(Date.now()); void load(); }, 5000); return () => window.clearInterval(t); }, [load]);
  // the code on the screen stops being shown the moment it can no longer be used
  const codeLive = made && new Date(made.expiresAt).getTime() > now && data?.pendingCode ? made : null;
  const secondsLeft = codeLive ? Math.max(0, Math.round((new Date(codeLive.expiresAt).getTime() - now) / 1000)) : 0;

  const run = async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true); setError(null);
    try { await fn(); if (done) toast(done); await load(); return true; }
    catch (e) { setError(e instanceof ApiFailure ? e.message : 'Unexpected error'); return false; }
    finally { if (alive.current) setBusy(false); }
  };

  const setServer = async (on: boolean) => {
    const ok = await confirmBox(on
      ? 'Turn on the server? Other computers on your network will be able to connect, but only with a code you make here. Everyone, you included, is signed out and signs in again.'
      : 'Turn off the server? Every computer connected to it stops working at once. Everyone, you included, is signed out and signs in again. The list of computers is kept.',
      { label: on ? 'Turn on' : 'Turn off', danger: !on });
    if (!ok) return;
    setBusy(true); setError(null);
    try {
      await api('PUT', '/api/hub/enabled', { enabled: on });
      setMade(null);
      toast(on ? 'The server is on. Sign in again.' : 'The server is off. Sign in again.');
      onSignedOut();
    } catch (e) { setError(e instanceof ApiFailure ? e.message : 'Unexpected error'); setBusy(false); }
  };
  const makeCode = () => run(async () => { setMade(await api<MadeCode>('POST', '/api/devices/join-code')); });
  const cancelCode = () => run(async () => { await api('DELETE', '/api/devices/join-code'); setMade(null); }, 'The code was cancelled.');
  const remove = async (d: Device) => {
    if (!(await confirmBox(`Remove ${d.name}? It stops working at once and cannot connect again without a new code.`))) return;
    await run(() => api('DELETE', `/api/devices/${d.id}`), `${d.name} was removed.`);
  };
  const renew = async () => {
    if (!(await confirmBox(`Make a new certificate? Every connected computer (${data?.devices.length ?? 0}) is removed and has to join again with a new code. Do this if the certificate is about to end, or if you think it was copied.`, { label: 'Make a new one', danger: true }))) return;
    setMade(null);
    await run(() => api('POST', '/api/hub/certificate/renew'), 'A new certificate is in use. Computers must join again.');
  };

  const deviceColumns: Column<Device>[] = [
    { key: 'name', header: 'Computer', sort: 'text', value: (d) => d.name, cell: (d) => d.name },
    { key: 'added', header: 'Added', sort: 'date', value: (d) => d.createdAt, cell: (d) => when(d.createdAt) },
    { key: 'used', header: 'Last used', sort: 'date', value: (d) => d.lastSeen, cell: (d) => when(d.lastSeen) },
    { key: 'remove', align: 'right', cell: (d) => <button data-icon="trash" title="Remove" className="btn" disabled={busy} aria-label={`Remove ${d.name}`} onClick={() => void remove(d)}>Remove</button> },
  ];
  const deviceTable = useDataTable(data?.devices ?? [], deviceColumns);
  if (!data) return <><h1 className="sronly">Connected computers</h1><Notify kind="err" message={error} />{!error && <p className="muted">Loading…</p>}</>;
  const cert = data.certificate;
  return (
    <>
      <h1 className="sronly">Connected computers</h1>
      <p className="sub">Let other computers on your network work in these books. This computer keeps the books; the others show them.</p>
      <Notify kind="err" message={error} />
      <div className="card">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div>
            <b>Server</b>
            <p className="muted" style={{ margin: '4px 0 0' }}>{data.running ? 'On. Other computers can connect with a code.' : 'Off. No other computer can connect.'}</p>
          </div>
          <Toggle checked={data.running} disabled={busy} onChange={(v) => { void setServer(v); }} label={data.running ? 'On' : 'Off'} labelFirst />
        </div>
        {data.running && (
          <>
            <hr style={{ border: 0, borderTop: '1px solid var(--line)', margin: '14px 0' }} />
            <div style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
              <div><div className="muted" style={{ fontSize: 12 }}>Fingerprint</div><code data-testid="fingerprint" style={{ fontFamily: 'var(--mono, monospace)', fontSize: 13, wordBreak: 'break-all' }}>{groupFingerprint(data.fingerprint)}</code></div>
              {cert && <div><div className="muted" style={{ fontSize: 12 }}>Certificate ends</div><span>{when(cert.expires)}</span></div>}
            </div>
            {cert && (cert.expired || cert.warn) && (
              <div className={'banner ' + (cert.expired ? 'err' : 'warn')} role="alert" style={{ marginTop: 12, marginBottom: 0 }}>
                {cert.expired ? 'The certificate has ended. Make a new one; every computer joins again.' : `The certificate ends in ${cert.daysLeft} day${cert.daysLeft === 1 ? '' : 's'}. Make a new one before then; every computer joins again.`}
              </div>
            )}
            <p style={{ margin: '12px 0 0' }}><button className="btn" disabled={busy} onClick={() => void renew()}>Make a new certificate…</button></p>
          </>
        )}
      </div>

      {data.running && (
        <div className="card">
          <b>Add a computer</b>
          {!codeLive ? (
            <>
              <p className="muted" style={{ margin: '4px 0 10px' }}>
                {data.pendingCode ? 'A code is waiting, but it is shown only once, when it is made. Make a new one to see it.' : 'Make a code, then type it on the other computer. A code works once and for ten minutes.'}
              </p>
              <button className="btn primary" disabled={busy} onClick={() => void makeCode()}>Make a code</button>
            </>
          ) : (
            <div style={{ marginTop: 10 }}>
              <p className="muted" style={{ margin: '0 0 6px' }}>On the other computer choose “Connect to a server” and type:</p>
              <div data-testid="join-code" aria-label="Code" style={{ fontFamily: 'var(--mono, monospace)', fontSize: 38, letterSpacing: 4, fontWeight: 700, margin: '4px 0 10px' }}>{codeLive.code}</div>
              <div className="muted" style={{ fontSize: 12 }}>It should show this fingerprint: <code style={{ fontFamily: 'var(--mono, monospace)' }}>{groupFingerprint(codeLive.fingerprint).slice(0, 19)}…</code></div>
              <div className="muted" style={{ fontSize: 12, margin: '2px 0 12px' }}>Ends in {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, '0')}. The first computer to use it uses it up.</div>
              <button className="btn cancel" disabled={busy} onClick={() => void cancelCode()}>Cancel code</button>
            </div>
          )}
        </div>
      )}

      <FitCard>
        <DataTable table={deviceTable} rowKey={(d) => d.id} caption="Connected computers" empty="No computer has connected yet." />
      </FitCard>
    </>
  );
}
