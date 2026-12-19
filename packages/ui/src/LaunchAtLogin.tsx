// "Start when you sign in to this computer" (MI-109). A setting of this computer, not of the company: the installed desktop program only, on a Mac or a Windows
// computer, off until an owner turns it on. The engine decides (owner only, and whether this computer can do it); this shows its answer and sends the owner's choice.
import { useCallback, useEffect, useState } from 'react';
import { api } from './api.ts';
import { toast } from './Toast.tsx';
import { Toggle } from './Toggle.tsx';

type State = { supported: boolean; enabled: boolean };

/** What the engine says about launching at login, for an owner. Null until known, and for anyone who may not see it or where it cannot be done. */
export function useLaunchAtLogin(canEdit: boolean): { state: State | null; change: (enabled: boolean) => Promise<void>; error: string | null } {
  const [state, setState] = useState<State | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!canEdit) { setState(null); return; }
    let live = true;
    api<State>('GET', '/api/app/launch-at-login').then((s) => { if (live) setState(s.supported ? s : null); }).catch(() => { if (live) setState(null); });
    return () => { live = false; };
  }, [canEdit]);
  const change = useCallback(async (enabled: boolean) => {
    setError(null);
    try { const s = await api<State>('PUT', '/api/app/launch-at-login', { enabled }); setState(s); toast(s.enabled ? 'The program will start when you sign in to this computer.' : 'The program will no longer start by itself.'); }
    catch (e) { setError(e instanceof Error ? e.message : 'That could not be changed.'); }
  }, []);
  return { state, change, error };
}

export function LaunchAtLoginSwitch({ state, change, error }: ReturnType<typeof useLaunchAtLogin>) {
  if (!state) return null;
  return (
    <div className="row" style={{ gap: 10, alignItems: 'center' }}>
      <Toggle id="set-launchAtLogin" checked={state.enabled} onChange={(v) => void change(v)} label="Start when you sign in to this computer" />
      {error && <span role="alert" className="muted" style={{ color: 'var(--bad)' }}>{error}</span>}
    </div>
  );
}
