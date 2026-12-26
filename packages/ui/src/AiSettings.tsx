import { useCallback, useEffect, useState } from 'react';
import { api, ApiFailure, type Settings } from './api.ts';
import { Notify, toast } from './Toast.tsx';
import { Combobox } from './Combobox.tsx';
import { Toggle } from './Toggle.tsx';
import { confirmBox } from './Confirm.tsx';
import { Modal, ModalActions } from './Modal.tsx';
import { Slideout } from './Slideout.tsx';
import { PasswordInput } from './PasswordInput.tsx';

type Cloud = 'anthropic' | 'openai';
type Service = { provider: Cloud; label: string; keyUrl: string; termsUrl: string; pricingUrl: string; connected: boolean; keyEnding: string | null; consentAt: string | null; enabled: boolean; sendBankLines: boolean; anonymize: boolean; sendDocuments: boolean; sendMail: boolean };
type Caps = { platform: string; ocr: { available: boolean; reason: string | null } };
type Status = { apple: boolean; appleAvailable: boolean; appleReason: string | null; selected: 'none' | Cloud; model: string; storage: 'keychain' | 'file' | 'none'; providers: Service[] };

type Prices = Record<string, { in: number; out: number; per100: number } | null>;
type Listing = { models: string[]; prices: Prices; pricesAsOf: string; cheapest: string | null };
const usd = (n: number) => (n >= 0.01 ? `$${n.toFixed(2)}` : n >= 0.001 ? `$${n.toFixed(3)}` : '< $0.001');
const perM = (n: number) => `$${n < 1 || !Number.isInteger(n) ? n.toFixed(2) : n}`;

/** A sensible first model when someone switches to a service: a small, quick one if the list has one. */
const defaultModel = (p: Cloud, models: string[]) => models.find((m) => (p === 'anthropic' ? /haiku/i : /mini/i).test(m)) ?? models[0] ?? '';
const day = (iso: string) => iso.slice(0, 10);
const strong = (t: string) => <strong style={{ color: 'var(--ink)' }}>{t}</strong>;

/**
 * The AI tab, in two parts. LOCAL: Apple Intelligence, a plain on/off switch; it runs on this computer and sends nothing anywhere.
 * REMOTE: outside services (Anthropic, OpenAI) that need a key and the company's agreement. The choices are saved with the company; the
 * keys are kept by the engine on this computer only and are never shown again (only their last four characters).
 */
export function AiSettings({ settings, canEdit, onChange, onRefresh }: { settings: Settings; canEdit: boolean; onChange: (changes: Partial<Settings>, title: string) => Promise<boolean>; onRefresh: () => Promise<void> }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [listing, setListing] = useState<Partial<Record<Cloud, Listing>>>({});
  const models: Partial<Record<Cloud, string[]>> = { anthropic: listing.anthropic?.models, openai: listing.openai?.models };
  const [error, setError] = useState<string | null>(null);
  const [part, setPart] = useState<'local' | 'remote'>('local');
  const [caps, setCaps] = useState<Caps | null>(null);
  useEffect(() => { api<Caps>('GET', '/api/capabilities').then(setCaps).catch(() => { /* the row simply is not shown */ }); }, []);

  const load = useCallback(async () => {
    try {
      const s = await api<Status>('GET', '/api/ai');
      setStatus(s);
      for (const p of s.providers) if (p.connected) api<Listing>('GET', `/api/ai/${p.provider}/models`).then((r) => setListing((m) => ({ ...m, [p.provider]: r }))).catch(() => { /* the card says it could not list them */ });
    } catch (e) { setError(e instanceof Error ? e.message : 'Failed to load'); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  // the choice can change from outside this tab (a disconnect puts it back to none), so look again whenever it does
  useEffect(() => { if (status && (status.selected !== settings.aiRemote || status.model !== settings.aiModel)) void load(); }, [settings.aiRemote, settings.aiModel]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!status) return <div className="card setlist"><div className="setrow"><div className="settext muted">{error ?? 'Loading…'}</div></div></div>;

  /** After something changed in the engine that the form does not know about: read the choices and the services again. */
  const afterChange = async () => { await onRefresh(); await load(); };

  /** One choice for the whole company: none, Apple Intelligence or one outside service. The engine and the database refuse any mix. */
  const choose = async (v: string) => {
    setError(null);
    if (v === 'none') { if (await onChange({ appleIntelligence: false, aiRemote: 'none', aiModel: '' }, 'AI in use')) await load(); return; }
    if (v === 'apple') { if (await onChange({ appleIntelligence: true, aiRemote: 'none', aiModel: '' }, 'AI in use')) await load(); return; }
    const p = v as Cloud;
    const model = listing[p]?.cheapest ?? defaultModel(p, models[p] ?? []); // the cheapest priced model to begin with; the person can pick a stronger one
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
            <div className="setrow" style={{ alignItems: 'start' }}>
              <div className="settext">
                <div className="settitle" id="set-aiRemote-t">Service in use</div>
                <div className="setdesc" id="set-aiRemote-d">
                  The one AI this company uses, and the switch for all of it. None turns every AI off: bills, statements and bank lines are then read by plain rules only.
                  A service that is not configured, or is switched off in its own settings, is listed but cannot be chosen.
                </div>
              </div>
              <div className="setinput" style={{ display: 'grid', gap: 8, justifyItems: 'stretch' }}>
                <Combobox aria-label="Service in use" disabled={!canEdit} value={value} onChange={(v) => { void choose(v); }}>
                  <option value="none">None (all AI off)</option>
                  <option value="apple" disabled={!status.appleAvailable && value !== 'apple'} title={status.appleAvailable ? undefined : 'not available on this computer'}>Apple Intelligence (on this computer)</option>
                  {status.providers.map((p) => <option key={p.provider} value={p.provider} disabled={!p.connected || !p.enabled || !p.sendBankLines} title={!p.connected ? 'not configured' : !p.enabled ? 'switched off' : !p.sendBankLines ? 'not allowed bank lines' : undefined}>{p.label}</option>)}
                </Combobox>
{sel && (() => {
                  const info = listing[sel.provider];
                  const price = info?.prices[settings.aiModel] ?? null;
                  return <>
                    <Combobox aria-label={`${sel.label} model`} disabled={!canEdit || !list?.length} value={settings.aiModel} onChange={(m) => { void onChange({ aiModel: m }, 'AI model').then((ok) => { if (ok) return load(); }); }}>
                      {(list ?? [settings.aiModel]).map((m) => { const pr = info?.prices[m]; return <option key={m} value={m} title={pr ? `${perM(pr.in)} in · ${perM(pr.out)} out` : 'price not known'}>{m}</option>; })}
                    </Combobox>
                    <div className="muted" style={{ fontSize: 12, lineHeight: 1.45 }}>
                      {price
                        ? <>About {strong(usd(price.per100))} per 100 bank lines{info?.cheapest === settings.aiModel ? ' (the cheapest listed)' : ''}. {perM(price.in)} in and {perM(price.out)} out per million tokens.</>
                        : 'Price not known for this model. Check the service’s pricing page.'}
                      {' '}A rough estimate from prices read on {info ? info.pricesAsOf : 'an earlier date'}; the service’s own page is the truth: <a href={sel.pricingUrl} target="_blank" rel="noreferrer">{sel.label} pricing</a>.
                    </div>
                  </>;
                })()}
              </div>
            </div>
          </div>
        );
      })()}

      <div className="tabs" role="tablist" aria-label="AI services" style={{ margin: '4px 0 12px' }}>
        {([['local', 'Local'], ['remote', 'Remote']] as const).map(([id, label]) => (
          <button key={id} role="tab" id={`aitab-${id}`} aria-selected={part === id} aria-controls="ai-panel" className={part === id ? 'on' : ''} onClick={() => setPart(id)}>{label}</button>
        ))}
      </div>
      <div id="ai-panel" role="tabpanel" aria-labelledby={`aitab-${part}`}>
      {part === 'local' && <>
      <p className="muted setintro" style={{ marginTop: 0 }}>Runs on this computer. Nothing leaves it.</p>
      <div className="card setlist">
        <div className="setrow">
          <div className="settext">
            <div className="settitle" id="set-appleIntelligence-t">Apple Intelligence</div>
            <div className="setdesc" id="set-appleIntelligence-d">
              When chosen as the service in use, Apple’s on-device language model may help to read the details of a dropped bill, to tell what a bank statement is and to suggest accounts for bank lines the plain rules cannot place.
              When not chosen, it is never started. Turning it off does not touch the text recognition that reads scanned bills and photos.
              Whatever it suggests is only a suggestion: it is checked against the document’s own text, and drafts are never posted for you.
              {!status.appleAvailable && <div className="setdesc" style={{ marginTop: 6 }}><strong style={{ color: 'var(--ink)' }}>Not available here.</strong> {status.appleReason} Plain rules, or an outside service chosen above, are used instead.</div>}
            </div>
          </div>
          <div className="setinput">
            {!status.appleAvailable ? <span className="chip draft">not available</span> : <span className={settings.appleIntelligence ? 'chip posted' : 'chip draft'}>{settings.appleIntelligence ? 'in use' : 'not in use'}</span>}
          </div>
        </div>
      </div>

      {caps && (
        <div className="card setlist" style={{ marginTop: 12 }}>
          <div className="setrow">
            <div className="settext">
              <div className="settitle">Text recognition</div>
              <div className="setdesc">
                Reads scanned bank statements and photos of bills with the recognition built into {caps.platform === 'win32' ? 'Windows' : caps.platform === 'darwin' ? 'macOS' : 'this system'}. It always runs on this computer, sends nothing anywhere and is not one of the AI choices above.
                {caps.ocr.available ? '' : <> <strong style={{ color: 'var(--ink)' }}>Not available here.</strong> {caps.ocr.reason}</>}
              </div>
            </div>
            <div className="setinput"><span className={caps.ocr.available ? 'chip posted' : 'chip draft'}>{caps.ocr.available ? 'available' : 'not available'}</span></div>
          </div>
        </div>
      )}
      </>}
      {part === 'remote' && <>
      <p className="muted setintro" style={{ marginTop: 0 }}>
        Outside services. They help with {strong('bank suggestions only')} and receive the description and direction (in or out) of each bank line the plain rules could not place, with the names of your accounts. Never an amount, a date, a balance or your company’s name.
        While one is in use, Apple Intelligence is not. You pay them directly, with a key made in your own account. It is kept on this computer only{status.storage === 'keychain' ? ', protected by the system keychain' : status.storage === 'file' ? ', in a file only your user can read' : ''}: never in the company file, a backup or an export. Another computer using the same company needs its own connection.
      </p>
      {status.providers.map((s) => <ServiceCard key={s.provider} s={s} canEdit={canEdit} selected={settings.aiRemote === s.provider} settings={settings} listing={listing[s.provider]} onChange={onChange} onChanged={afterChange} onError={setError} />)}
      </>}
      </div>
    </>
  );
}

function ServiceCard({ s, canEdit, selected, settings, listing, onChange, onChanged, onError }: { s: Service; canEdit: boolean; selected: boolean; settings: Settings; listing: Listing | undefined; onChange: (changes: Partial<Settings>, title: string) => Promise<boolean>; onChanged: () => Promise<void>; onError: (m: string | null) => void }) {
  const [busy, setBusy] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [panel, setPanel] = useState(false);

  const disconnect = async () => {
    const note = selected ? ` It is the AI in use now, so the company goes back to plain rules.` : '';
    if (!await confirmBox(`Disconnect ${s.label}? The key is forgotten on this computer and your agreement is withdrawn.${note}`)) return;
    setBusy(true); onError(null);
    try { await api('DELETE', `/api/ai/${s.provider}`); toast(`${s.label} disconnected.`); await onChanged(); }
    catch (e) { onError(e instanceof Error ? e.message : 'Unexpected error'); }
    finally { setBusy(false); }
  };

  // the key is kept per computer, the agreement per company: a second company finds the key here but has agreed to nothing
  const needsAgreement = s.connected && !s.consentAt;
  const agree = async () => {
    if (!await confirmBox(`Agree to send bank line descriptions, with the names of your accounts, to ${s.label} from this company? Never an amount, a date, a balance or your company’s name.`, { label: 'Agree' })) return;
    setBusy(true); onError(null);
    try { await api('POST', `/api/ai/${s.provider}/agree`, { consent: true }); toast(`${s.label} can now be chosen for this company.`); await onChanged(); }
    catch (e) { onError(e instanceof Error ? e.message : 'Unexpected error'); }
    finally { setBusy(false); }
  };

  return (
    <div className="card setlist" style={{ marginBottom: 12 }} aria-label={s.label}>
      <div className="setrow">
        <div className="settext">
          <div className="settitle">{s.label} {s.connected ? <span className="chip posted">connected{s.keyEnding ? ` · key ending ${s.keyEnding}` : ''}</span> : <span className="chip draft">not connected on this computer</span>}</div>
          <div className="setdesc">
            {needsAgreement
              ? <>The key is saved on this computer, but no one has agreed to use it for this company. <a href={s.termsUrl} target="_blank" rel="noreferrer">{s.label}’s terms</a></>
              : s.connected
              ? <>{s.consentAt ? <>You agreed to send bank line descriptions to {s.label} on {day(s.consentAt)}. </> : null}{selected ? 'It is in use for bank suggestions.' : 'Choose it under Service in use to use it.'} <a href={s.termsUrl} target="_blank" rel="noreferrer">{s.label}’s terms</a></>
              : <>Not connected. Use Configure to add a key from your {s.label} account.</>}
          </div>
        </div>
        <div className="setinput" style={{ display: 'grid', gap: 8, justifyItems: 'stretch' }}>
          {s.connected ? <>
            {needsAgreement && <button className="btn primary" disabled={!canEdit || busy} onClick={() => void agree()}>Agree and allow</button>}
            <div style={{ display: 'flex', gap: 8 }}>
              <button className="btn" disabled={busy} style={{ flex: 1 }} onClick={() => setPanel(true)}>Configure</button>
              <button className="btn" disabled={!canEdit || busy} style={{ flex: 1 }} onClick={() => void disconnect()}>Disconnect</button>
            </div>
          </> : <button className="btn primary" disabled={!canEdit} onClick={() => setConfiguring(true)}>Configure</button>}
        </div>
      </div>
      {configuring && <ConfigureModal s={s} replace={s.connected} onClose={() => setConfiguring(false)} onSaved={async () => { setConfiguring(false); toast(s.connected ? `${s.label} key replaced.` : `${s.label} connected on this computer.`); await onChanged(); }} />}
      {panel && s.connected && <ServiceSettings s={s} canEdit={canEdit} selected={selected} settings={settings} listing={listing} onChange={onChange} onChanged={onChanged} onReplaceKey={() => setConfiguring(true)} onClose={() => setPanel(false)} />}
    </div>
  );
}

/** Connects a service in two steps: the key is first proven with the service (nothing is kept), and only a key that passed can be saved. Saving is the agreement. */
function ConfigureModal({ s, replace = false, onClose, onSaved }: { s: Service; replace?: boolean; onClose: () => void; onSaved: () => Promise<void> }) {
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
    <Modal title={replace ? `Replace the ${s.label} key` : `Connect ${s.label}`} onClose={onClose} dismissible={false}>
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
          <PasswordInput autoComplete="off" spellCheck={false} autoFocus placeholder="Paste the key" disabled={busy !== null} value={key} onChange={(e) => { setKey(e.target.value); setProblem(null); }} style={{ display: 'block', width: '100%', marginTop: 6 }} />
        </label>
        <p className="muted" style={{ margin: '6px 0 0', fontSize: 13 }}>Make a key in your {s.label} account (<a href={s.keyUrl} target="_blank" rel="noreferrer">where?</a>).</p>
        {problem && <div className="banner err" role="alert" style={{ marginTop: 10 }}>{problem}</div>}
        {verified && <div className="banner ok" role="status" style={{ marginTop: 10 }}>Connected: {s.label} accepted the key (ending {trimmed.slice(-4)}). Save to keep it.</div>}
        <ModalActions>
          <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" disabled={busy === 'save'} onClick={onClose}>Cancel</button><span className="spacer" />
          <button type="button" className="btn" disabled={busy !== null || trimmed.length < 20 || verified} onClick={() => void verify()}>{busy === 'check' ? 'Checking…' : verified ? 'Verified' : 'Verify key'}</button>
          <button type="submit" form="ai-configure" className="btn primary" disabled={busy !== null || !verified}>{busy === 'save' ? 'Saving…' : 'Save'}</button>
        </ModalActions>
      </form>
    </Modal>
  );
}

/**
 * Everything that can be set for one connected service, in one place: whether it may be used at all, how it is connected, what it may be sent
 * and how that text is prepared. Each change is saved by itself, like the rest of Settings, and recorded in the audit trail.
 * Things no feature uses yet (bills, invoices, analysis, PDF files) are listed as switches that cannot be turned on: nothing is ever sent for them.
 */
function ServiceSettings({ s, canEdit, selected, settings, listing, onChange, onChanged, onReplaceKey, onClose }: { s: Service; canEdit: boolean; selected: boolean; settings: Settings; listing: Listing | undefined; onChange: (changes: Partial<Settings>, title: string) => Promise<boolean>; onChanged: () => Promise<void>; onReplaceKey: () => void; onClose: () => void }) {
  const [lines, setLines] = useState(String(settings.aiMaxLines));
  const [busy, setBusy] = useState(false);
  useEffect(() => { setLines(String(settings.aiMaxLines)); }, [settings.aiMaxLines]);
  const price = selected ? listing?.prices[settings.aiModel] ?? null : null;
  const saveLines = () => {
    const n = Number(lines);
    if (!/^\d+$/.test(lines.trim()) || n < 10 || n > 500) { setLines(String(settings.aiMaxLines)); toast('Use a whole number from 10 to 500.'); return; }
    if (n !== settings.aiMaxLines) void onChange({ aiMaxLines: n }, 'Lines per search').then((ok) => { if (!ok) setLines(String(settings.aiMaxLines)); });
  };
  const allow = async (patch: Partial<Pick<Service, 'enabled' | 'sendBankLines' | 'anonymize' | 'sendDocuments' | 'sendMail'>>, title: string) => {
    setBusy(true);
    try {
      const r = await api<{ switchedOff: boolean }>('PUT', `/api/ai/${s.provider}/allowed`, patch);
      toast(r.switchedOff ? `${title} saved. ${s.label} was the service in use, so the company is back to plain rules.` : `${title} saved.`);
      await onChanged();
    } catch (e) { toast(e instanceof Error ? e.message : 'Unexpected error', 'err'); }
    finally { setBusy(false); }
  };
  const row = (id: string, title: string, desc: React.ReactNode, control: React.ReactNode) => (
    <div className="setrow" style={{ alignItems: 'start' }}>
      <div className="settext"><div className="settitle" id={`svc-${id}-t`}>{title}</div><div className="setdesc" id={`svc-${id}-d`}>{desc}</div></div>
      <div className="setinput" role="group" aria-labelledby={`svc-${id}-t`} aria-describedby={`svc-${id}-d`} style={{ display: 'grid', gap: 8, justifyItems: 'stretch' }}>{control}</div>
    </div>
  );
  const soon = (id: string, title: string, what: string) => row(id, title, <>{what} <strong style={{ color: 'var(--ink)' }}>Not available yet:</strong> no part of the program does this, so nothing is ever sent for it. It will appear here as a choice of its own when it exists.</>,
    <Toggle checked={false} disabled label="Off" onChange={() => {}} />);
  return (
    <Slideout title={`Configure ${s.label}`} onClose={onClose}>
      <div style={{ padding: '4px 22px 22px', display: 'grid', gap: 16 }}>
        <div>
          <h3 className="setsection" style={{ marginTop: 0 }}>Service</h3>
          <div className="card setlist">
            {row('enabled', `Use ${s.label}`,
              <>The switch for this service. Off stops every use of it at once without forgetting the key or your agreement; the company goes back to plain rules if it was the one in use.{selected ? ' It is in use now.' : ''}</>,
              <Toggle checked={s.enabled} disabled={!canEdit || busy} label={s.enabled ? 'On' : 'Off'} onChange={(on) => { void allow({ enabled: on }, `Use ${s.label}`); }} />)}
            {row('key', 'Connection',
              <>Connected on this computer, key ending {strong(s.keyEnding ?? '')}. {s.consentAt ? <>You agreed to send what is allowed below to {s.label} on {day(s.consentAt)}. </> : null}The key is kept on this computer only and is never shown again. Replacing it keeps your agreement and takes effect straight away.</>,
              <button className="btn" disabled={!canEdit} onClick={onReplaceKey}>Replace key…</button>)}
            {row('model', 'Model',
              selected ? 'The model that answers bank suggestions. The cheapest listed one is chosen to begin with; a stronger one may place more lines correctly at a higher price.' : <>The model can be chosen once {s.label} is the service in use (see Service in use, at the top of this tab).</>,
              <>
                <Combobox aria-label={`${s.label} model`} disabled={!canEdit || !selected || !listing?.models.length} value={selected ? settings.aiModel : ''} placeholder={selected ? undefined : 'Not in use'} onChange={(m) => { void onChange({ aiModel: m }, 'AI model'); }}>
                  {(listing?.models ?? [settings.aiModel]).map((m) => { const pr = listing?.prices[m]; return <option key={m} value={m} title={pr ? `${perM(pr.in)} in · ${perM(pr.out)} out` : 'price not known'}>{m}</option>; })}
                </Combobox>
                {selected && <div className="muted" style={{ fontSize: 12, lineHeight: 1.45 }}>
                  {price ? <>About {strong(usd(price.per100))} per 100 bank lines{listing?.cheapest === settings.aiModel ? ' (the cheapest listed)' : ''}. {perM(price.in)} in and {perM(price.out)} out per million tokens.</> : 'Price not known for this model.'}
                  {' '}A rough estimate from prices read on {listing?.pricesAsOf ?? 'an earlier date'}; <a href={s.pricingUrl} target="_blank" rel="noreferrer">{s.label} pricing</a> is the truth.
                </div>}
              </>)}
            {row('lines', 'Lines per search',
              <>The most bank lines one search sends: your own ceiling on what a single search can cost. Lines past it are left to the plain rules. From 10 to 500; it applies to whichever outside service is in use.</>,
              <input type="number" inputMode="numeric" min={10} max={500} step={1} aria-label="Lines per search" disabled={!canEdit} value={lines} onChange={(e) => setLines(e.target.value)} onBlur={saveLines} onKeyDown={(e) => { if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); }} />)}
          </div>
        </div>

        <div>
          <h3 className="setsection" style={{ marginTop: 0 }}>What it may be sent</h3>
          <div className="card setlist">
            {row('bank', 'Bank line descriptions',
              <>For each bank line the plain rules could not place: its description and whether money came in or went out, with the names of your accounts. Never an amount, a date, a balance or your company’s name. Off means this service is not used for bank suggestions (and cannot be the one in use).</>,
              <Toggle checked={s.sendBankLines} disabled={!canEdit || busy} label={s.sendBankLines ? 'Allowed' : 'Not allowed'} onChange={(on) => { void allow({ sendBankLines: on }, 'Bank line descriptions'); }} />)}
            {row('anonymize', 'Clean the text before sending',
              <>Replaces numbers of three or more digits (account, card and reference numbers), email addresses, web addresses and long codes with a short marker, so only the merchant’s words go. It cannot recognise a person’s name written in plain words.</>,
              <Toggle checked={s.anonymize} disabled={!canEdit || busy} label={s.anonymize ? 'On' : 'Off'} onChange={(on) => { void allow({ anonymize: on }, 'Cleaning the text'); }} />)}
            {row('documents', 'Captured documents, one at a time',
              <>The full text of one captured invoice or receipt (it holds the vendor’s name and address and the amounts), but only when a bookkeeper chooses “Ask {s.label}” for that document after the plain rules and Apple’s model could not read it. Each use is recorded with who, which document and how much text. Nothing is ever sent automatically. This works only for the service chosen above.</>,
              <Toggle checked={s.sendDocuments} disabled={!canEdit || busy} label={s.sendDocuments ? 'Allowed' : 'Not allowed'} onChange={(on) => { void allow({ sendDocuments: on }, 'Captured documents'); }} />)}
            {row('mail', 'Mail for cleanup',
              <>When someone asks PostMark to tidy a folder with AI: for each email in it that has no file and no picture inside, its sender, subject and the first 600 characters of its preview, with the names of the mailbox’s folders and what the person typed as their goal. Never the full email and never a file. The service only proposes: the person reviews and approves every move, and each move can be undone. Each run is recorded with who, which folder and how many emails were handed over. This works only for the service chosen above.</>,
              <Toggle checked={s.sendMail} disabled={!canEdit || busy} label={s.sendMail ? 'Allowed' : 'Not allowed'} onChange={(on) => { void allow({ sendMail: on }, 'Mail for cleanup'); }} />)}
            {soon('bills', 'Vendor bills', 'Letting the service read the text of a dropped bill.')}
            {soon('invoices', 'Invoices', 'Letting the service see invoices you have made.')}
            {soon('analysis', 'Analysis of your data', 'Letting the service look over your figures and answer questions about them.')}
            {soon('pdf', 'Making PDF files', 'Letting the service write documents for you.')}
          </div>
        </div>

        <p className="muted" style={{ fontSize: 13, margin: 0 }}>Every answer is only a suggestion: each one is checked here, and nothing is posted for you. <a href={s.termsUrl} target="_blank" rel="noreferrer">{s.label}’s terms</a> · <a href={s.pricingUrl} target="_blank" rel="noreferrer">{s.label} pricing</a></p>
      </div>
    </Slideout>
  );
}
