import { useCallback, useEffect, useState } from 'react';
import { api, ApiFailure, type Settings } from './api.ts';
import { Notify, toast } from './Toast.tsx';
import { Combobox } from './Combobox.tsx';
import { confirmBox } from './Confirm.tsx';
import { Modal, ModalActions } from './Modal.tsx';

type Cloud = 'anthropic' | 'openai';
type Service = { provider: Cloud; label: string; keyUrl: string; termsUrl: string; connected: boolean; keyEnding: string | null; consentAt: string | null };
type Status = { apple: boolean; selected: 'none' | Cloud; model: string; storage: 'keychain' | 'file' | 'none'; providers: Service[] };

/** A sensible first model when someone switches to a service: a small, quick one if the list has one. */
const defaultModel = (p: Cloud, models: string[]) => models.find((m) => (p === 'anthropic' ? /haiku/i : /mini/i).test(m)) ?? models[0] ?? '';
const day = (iso: string) => iso.slice(0, 10);
const strong = (t: string) => <strong style={{ color: 'var(--ink)' }}>{t}</strong>;

/**
 * The AI tab, in two parts. LOCAL: Apple Intelligence, a plain on/off switch; it runs on this computer and sends nothing anywhere.
 * REMOTE: outside services (Anthropic, OpenAI) that need a key and the company's agreement. The choices are saved with the company; the
 * keys are kept by the engine on this computer only and are never shown again (only their last four characters).
 */
export function AiSettings({ settings, canEdit, onChange }: { settings: Settings; canEdit: boolean; onChange: (changes: Partial<Settings>, title: string) => Promise<boolean> }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [models, setModels] = useState<Partial<Record<Cloud, string[]>>>({});
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const s = await api<Status>('GET', '/api/ai');
      setStatus(s);
      for (const p of s.providers) if (p.connected) api<{ models: string[] }>('GET', `/api/ai/${p.provider}/models`).then((r) => setModels((m) => ({ ...m, [p.provider]: r.models }))).catch(() => { /* the card says it could not list them */ });
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed to load'); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // the choice can change from outside this tab (a disconnect puts it back to none), so look again whenever it does
  useEffect(() => { if (status && (status.selected !== settings.aiRemote || status.model !== settings.aiModel)) void load(); }, [settings.aiRemote, settings.aiModel]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!status) return <div className="card setlist"><div className="setrow"><div className="settext muted">{error ?? 'Loading…'}</div></div></div>;

  /** One choice for the whole company: none, Apple Intelligence or one outside service. The engine and the database refuse any mix. */
  const choose = async (v: string) => {
    setError(null);
    if (v === 'none') { if (await onChange({ appleIntelligence: false, aiRemote: 'none', aiModel: '' }, 'AI in use')) await load(); return; }
    if (v === 'apple') { if (await onChange({ appleIntelligence: true, aiRemote: 'none', aiModel: '' }, 'AI in use')) await load(); return; }
    const p = v as Cloud;
    const model = defaultModel(p, models[p] ?? []);
    if (!model) { setError('No model could be listed for this key. Check the key.'); return; }
    if (await onChange({ appleIntelligence: false, aiRemote: p, aiModel: model }, 'AI in use')) await load();
  };

  return (
    <>
      <Notify kind="err" message={error} />

      {(() => {
        const sel = settings.aiRemote !== 'none' ? status.providers.find((p) => p.provider === settings.aiRemote) : undefined;
        const value = settings.aiRemote !== 'none' ? settings.aiRemote : settings.appleIntelligence ? 'apple' : 'none';
        const list = sel ? models[sel.provider] : undefined;
        return (
          <div className="card setlist" style={{ marginBottom: 12 }}>
            <div className="setrow">
              <div className="settext">
                <div className="settitle" id="set-aiRemote-t">Service in use</div>
                <div className="setdesc" id="set-aiRemote-d">
                  The one AI this company uses, and the switch for all of it. None turns every AI off: bills, statements and bank lines are then read by plain rules only.
                  A service that is not configured is listed but cannot be chosen until you configure it below.
                </div>
              </div>
              <div className="setinput" style={{ display: 'grid', gap: 8, justifyItems: 'stretch' }}>
                <Combobox aria-label="Service in use" disabled={!canEdit} value={value} onChange={(v) => { void choose(v); }}>
                  <option value="none">None (all AI off)</option>
                  <option value="apple">Apple Intelligence (on this computer)</option>
                  {status.providers.map((p) => <option key={p.provider} value={p.provider} disabled={!p.connected} title={p.connected ? undefined : 'not configured'}>{p.label}</option>)}
                </Combobox>
                {sel && <Combobox aria-label={`${sel.label} model`} disabled={!canEdit || !list?.length} value={settings.aiModel} onChange={(m) => { void onChange({ aiModel: m }, 'AI model').then((ok) => { if (ok) return load(); }); }}>
                  {(list ?? [settings.aiModel]).map((m) => <option key={m} value={m}>{m}</option>)}
                </Combobox>}
              </div>
            </div>
          </div>
        );
      })()}

      <h2 className="setsection">Local</h2>
      <p className="muted setintro">Runs on this computer. Nothing leaves it.</p>
      <div className="card setlist">
        <div className="setrow">
          <div className="settext">
            <div className="settitle" id="set-appleIntelligence-t">Apple Intelligence</div>
            <div className="setdesc" id="set-appleIntelligence-d">
              When chosen as the service in use, Apple’s on-device language model may help to read the details of a dropped bill, to tell what a bank statement is and to suggest accounts for bank lines the plain rules cannot place.
              When not chosen, it is never started. Turning it off does not touch the text recognition that reads scanned bills and photos.
              Whatever it suggests is only a suggestion: it is checked against the document’s own text, and drafts are never posted for you.
            </div>
          </div>
          <div className="setinput"><span className={settings.appleIntelligence ? 'chip posted' : 'chip draft'}>{settings.appleIntelligence ? 'in use' : 'not in use'}</span></div>
        </div>
      </div>

      <h2 className="setsection">Remote</h2>
      <p className="muted setintro">
        Outside services. They help with {strong('bank suggestions only')} and receive the description and direction (in or out) of each bank line the plain rules could not place, with the names of your accounts. Never an amount, a date, a balance or your company’s name.
        While one is in use, Apple Intelligence is not. You pay them directly, with a key made in your own account. It is kept on this computer only{status.storage === 'keychain' ? ', protected by the system keychain' : status.storage === 'file' ? ', in a file only your user can read' : ''}: never in the company file, a backup or an export. Another computer using the same company needs its own connection.
      </p>
      {status.providers.map((s) => <ServiceCard key={s.provider} s={s} canEdit={canEdit} selected={settings.aiRemote === s.provider} onChanged={load} onError={setError} />)}
    </>
  );
}

function ServiceCard({ s, canEdit, selected, onChanged, onError }: { s: Service; canEdit: boolean; selected: boolean; onChanged: () => Promise<void>; onError: (m: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  const [configuring, setConfiguring] = useState(false);

  const disconnect = async () => {
    const note = selected ? ` It is the AI in use now, so the company goes back to plain rules.` : '';
    if (!await confirmBox(`Disconnect ${s.label}? The key is forgotten on this computer and your agreement is withdrawn.${note}`)) return;
    setBusy(true); onError(null);
    try { await api('DELETE', `/api/ai/${s.provider}`); toast(`${s.label} disconnected.`); await onChanged(); }
    catch (e) { onError(e instanceof Error ? e.message : 'Unexpected error'); }
    finally { setBusy(false); }
  };

  return (
    <div className="card setlist" style={{ marginBottom: 12 }} aria-label={s.label}>
      <div className="setrow">
        <div className="settext">
          <div className="settitle">{s.label} {s.connected ? <span className="chip posted">connected{s.keyEnding ? ` · key ending ${s.keyEnding}` : ''}</span> : <span className="chip draft">not connected on this computer</span>}</div>
          <div className="setdesc">
            {s.connected
              ? <>{s.consentAt ? <>You agreed to send bank line descriptions to {s.label} on {day(s.consentAt)}. </> : null}{selected ? 'It is in use for bank suggestions.' : 'Choose it under Service in use to use it.'} <a href={s.termsUrl} target="_blank" rel="noreferrer">{s.label}’s terms</a></>
              : <>Not connected. Use Configure to add a key from your {s.label} account.</>}
          </div>
        </div>
        <div className="setinput" style={{ display: 'grid', gap: 8, justifyItems: 'stretch' }}>
          {s.connected ? <>
            <button className="btn" disabled={!canEdit || busy} onClick={() => void disconnect()}>Disconnect</button>
          </> : <button className="btn primary" disabled={!canEdit} onClick={() => setConfiguring(true)}>Configure</button>}
        </div>
      </div>
      {configuring && <ConfigureModal s={s} onClose={() => setConfiguring(false)} onSaved={async () => { setConfiguring(false); toast(`${s.label} connected on this computer.`); await onChanged(); }} />}
    </div>
  );
}

/** Connects a service in two steps: the key is first proven with the service (nothing is kept), and only a key that passed can be saved. Saving is the agreement. */
function ConfigureModal({ s, onClose, onSaved }: { s: Service; onClose: () => void; onSaved: () => Promise<void> }) {
  const [key, setKey] = useState('');
  const [checked, setChecked] = useState<string | null>(null); // the exact key that passed the check
  const [busy, setBusy] = useState<'check' | 'save' | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const trimmed = key.trim();
  const verified = checked !== null && checked === trimmed;
  const fail = (e: unknown) => setProblem(e instanceof ApiFailure ? (e.issues[0]?.message ?? e.message) : 'Unexpected error');

  const verify = async () => {
    setBusy('check'); setProblem(null); setChecked(null);
    try { await api('POST', `/api/ai/${s.provider}/verify`, { apiKey: trimmed }); setChecked(trimmed); }
    catch (e) { fail(e); }
    finally { setBusy(null); }
  };
  const save = async () => {
    if (!verified) return;
    setBusy('save'); setProblem(null);
    try { await api('POST', `/api/ai/${s.provider}/connect`, { apiKey: trimmed, consent: true }); setKey(''); await onSaved(); }
    catch (e) { fail(e); setBusy(null); }
  };

  return (
    <Modal title={`Connect ${s.label}`} onClose={onClose} dismissible={false}>
      <form id="ai-configure" onSubmit={(e) => { e.preventDefault(); if (verified) void save(); else if (trimmed.length >= 20) void verify(); }}>
        <div className="banner err" role="note" style={{ marginBottom: 12 }}>
          <strong>Read this before you continue.</strong>
          <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
            <li>Saving sends text to {s.label}, a company outside this program. For each bank line the plain rules could not place, it receives the description and whether money came in or went out, with the names of your accounts.</li>
            <li>Bank descriptions can hold names and account details you did not choose to share. Once sent they are handled under {s.label}’s terms, and this program cannot take them back.</li>
            <li>Never sent: amounts, dates, balances, the company’s name, bills or statements.</li>
            <li>The key lets whoever holds it spend your {s.label} credit. It is kept on this computer only, never in the company file, a backup or an export. Anyone who can use this computer’s user account can use it here.</li>
            <li>You pay {s.label} directly for what is used. Switch it off or disconnect at any time.</li>
          </ul>
          <p style={{ margin: '8px 0 0' }}>By saving you agree to this. <a href={s.termsUrl} target="_blank" rel="noreferrer">{s.label}’s terms</a> apply.</p>
        </div>
        <label style={{ display: 'block' }}>{s.label} key
          <input type="password" autoComplete="off" spellCheck={false} autoFocus placeholder="Paste the key" disabled={busy !== null} value={key} onChange={(e) => { setKey(e.target.value); setProblem(null); }} style={{ display: 'block', width: '100%', marginTop: 6 }} />
        </label>
        <p className="muted" style={{ margin: '6px 0 0', fontSize: 13 }}>Make a key in your {s.label} account (<a href={s.keyUrl} target="_blank" rel="noreferrer">where?</a>).</p>
        {problem && <div className="banner err" role="alert" style={{ marginTop: 10 }}>{problem}</div>}
        {verified && <div className="banner ok" role="status" style={{ marginTop: 10 }}>Connected: {s.label} accepted the key (ending {trimmed.slice(-4)}). Save to keep it.</div>}
        <ModalActions>
          <button type="button" className="btn cancel" disabled={busy === 'save'} onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="button" className="btn" disabled={busy !== null || trimmed.length < 20 || verified} onClick={() => void verify()}>{busy === 'check' ? 'Checking…' : verified ? 'Verified' : 'Verify key'}</button>
          <button type="submit" form="ai-configure" className="btn primary" disabled={busy !== null || !verified}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}
