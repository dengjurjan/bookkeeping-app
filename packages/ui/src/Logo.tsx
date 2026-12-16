// The company logo: shown in the top bar, and changed on the Settings screen (company tab).
// An <img> tag cannot send the sign-in token, so the picture is fetched and shown from a local object URL, once per version.
import { useEffect, useRef, useState } from 'react';
import { api, getToken } from './api.ts';

const cache = new Map<string, Promise<string>>();
function logoUrl(version: string): Promise<string> {
  let p = cache.get(version);
  if (!p) {
    const token = getToken();
    p = fetch('/api/settings/logo', { headers: token ? { authorization: `Bearer ${token}` } : {} })
      .then((r) => { if (!r.ok) throw new Error('no logo'); return r.blob(); })
      .then((b) => URL.createObjectURL(b));
    p.catch(() => cache.delete(version));
    cache.set(version, p);
  }
  return p;
}

/** The company logo, or nothing when there is none (or it cannot be shown). */
export function Logo({ version, height = 26 }: { version: string | null | undefined; height?: number }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setSrc(null);
    if (version) logoUrl(version).then((u) => { if (live) setSrc(u); }, () => { /* no logo is shown */ });
    return () => { live = false; };
  }, [version]);
  return src ? <img className="companylogo" src={src} alt="" style={{ height, maxWidth: 160, objectFit: 'contain' }} onError={() => setSrc(null)} /> : null;
}

const MAX_BYTES = 1024 * 1024;

/** Choose, replace or remove the logo. The engine checks the picture again; this only gives a quick answer. */
export function LogoSetting({ version, canEdit, onChanged }: { version: string | null | undefined; canEdit: boolean; onChanged: (logoVersion: string | null) => void }) {
  const file = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (fn: () => Promise<{ logoVersion: string | null }>) => {
    setBusy(true); setError(null);
    try { onChanged((await fn()).logoVersion); } catch (e) { setError(e instanceof Error ? e.message : 'The logo could not be saved.'); } finally { setBusy(false); }
  };
  return (
    <div className="row" style={{ gap: 10, alignItems: 'center' }}>
      <Logo version={version} height={40} />
      <button type="button" className="btn" disabled={!canEdit || busy} onClick={() => file.current?.click()}>{version ? 'Change logo…' : 'Choose a logo…'}</button>
      {version && <button type="button" className="btn" disabled={!canEdit || busy} onClick={() => void run(() => api<{ logoVersion: null }>('DELETE', '/api/settings/logo'))}>Remove logo</button>}
      <input ref={file} type="file" accept="image/png,image/jpeg" aria-label="Logo file" style={{ display: 'none' }}
        onChange={async (e) => {
          const f = e.target.files?.[0]; e.target.value = '';
          if (!f) return;
          if (f.type !== 'image/png' && f.type !== 'image/jpeg') { setError('Use a PNG or JPEG picture.'); return; }
          if (f.size > MAX_BYTES) { setError('The picture is larger than 1 MB. Choose a smaller one.'); return; }
          const bytes = new Uint8Array(await f.arrayBuffer());
          let bin = ''; for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
          await run(() => api<{ logoVersion: string }>('PUT', '/api/settings/logo', { contentType: f.type, contentBase64: btoa(bin) }));
        }} />
      {error && <span role="alert" className="muted" style={{ color: 'var(--bad)' }}>{error}</span>}
    </div>
  );
}
