import { useRef, useState } from 'react';
import { DataList } from './DataTable.tsx';
import { api, ApiFailure, getToken, setToken, type Issue, type PublicUser } from './api.ts';
import { passwordIssue } from '@shared';
import { VerifyPasswordModal } from './Company.tsx';
import { Avatar } from './Avatar.tsx';
import { Field } from './Field.tsx';
import { Notify, toast } from './Toast.tsx';
import { useGet } from './Sales.tsx';
import { PasswordInput } from './PasswordInput.tsx';

const MAX_BYTES = 128 * 1024;
const HALF = 'Fill in both the first and the last name, or leave both empty.';

/** The name shown for a person, by the same rule as the engine: "First Last" when both are filled in, the username otherwise. */
const shownAs = (first: string, last: string, username: string) => (first.trim() && last.trim() ? `${first.trim().replace(/\s+/g, ' ')} ${last.trim().replace(/\s+/g, ' ')}` : username);

/** Cuts the middle square out of any picture the browser can read and shrinks it until the engine will take it. */
async function squarePicture(file: File): Promise<{ contentType: string; contentBase64: string }> {
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error('That file is not a picture this browser can read. Use a PNG, JPEG or WebP picture.'); }
  const side = Math.min(bitmap.width, bitmap.height);
  for (const [size, type, quality] of [[256, 'image/webp', 0.9], [256, 'image/jpeg', 0.85], [256, 'image/jpeg', 0.7], [160, 'image/jpeg', 0.7], [96, 'image/jpeg', 0.7]] as const) {
    const out = Math.min(size, side);
    const canvas = document.createElement('canvas');
    canvas.width = out; canvas.height = out;
    const ctx = canvas.getContext('2d')!;
    if (type === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, out, out); } // JPEG has no transparency
    ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, out, out);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, type, quality));
    if (!blob || !/^image\/(png|jpeg|webp)$/.test(blob.type) || blob.size > MAX_BYTES) continue; // a browser that cannot make WebP gives PNG, which is often too big
    const data = await new Promise<string>((res, rej) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result)); fr.onerror = () => rej(fr.error); fr.readAsDataURL(blob); });
    return { contentType: blob.type, contentBase64: data.slice(data.indexOf(',') + 1) };
  }
  throw new Error('That picture could not be made small enough. Try a different one.');
}

/** Edits one person's first name, last name and picture. Used for your own profile and, by an owner, for anyone's. */
export function ProfileEditor({ user, onChanged }: { user: PublicUser; onChanged: (u: PublicUser) => void }) {
  const [first, setFirst] = useState(user.firstName ?? '');
  const [last, setLast] = useState(user.lastName ?? '');
  const [error, setError] = useState<string | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [busy, setBusy] = useState(false);
  const file = useRef<HTMLInputElement>(null);
  const iss = (p: string) => issues.find((i) => i.path === p)?.message;

  const run = async (fn: () => Promise<PublicUser>, done: string) => {
    setError(null); setIssues([]); setBusy(true);
    try { const u = await fn(); onChanged(u); toast(done); return u; }
    catch (e) {
      if (e instanceof ApiFailure) { setError(e.message); setIssues(e.issues); } else setError(e instanceof Error ? e.message : 'Unexpected error');
      return null;
    } finally { setBusy(false); }
  };
  const [half, setHalf] = useState(false);
  const saving = useRef(false);
  const enterSaves = (e: React.KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter') e.currentTarget.blur(); };
  /** Saves the names when they are complete (both or neither) and differ from what is stored. */
  const commit = async () => {
    const changed = first.trim() !== (user.firstName ?? '') || last.trim() !== (user.lastName ?? '');
    if (!changed || saving.current) return;
    if ((first.trim() === '') !== (last.trim() === '')) { setHalf(true); return; } // the engine would refuse it too; say so beside the box
    saving.current = true;
    try { await run(() => api<PublicUser>('PUT', `/api/users/${user.id}/profile`, { firstName: first, lastName: last }), 'Name saved.'); }
    finally { saving.current = false; }
  };

  return (
    <div className="profile">
      <Notify kind="err" message={error} issues={issues} />
      <div className="row" style={{ alignItems: 'center', gap: 18 }}>
        <Avatar user={user} size={72} />
        <div>
          <div className="row" style={{ gap: 8 }}>
            <button className="btn" disabled={busy} onClick={() => file.current?.click()}>{user.avatarVersion ? 'Change picture…' : 'Choose a picture…'}</button>
            {user.avatarVersion && <button className="btn" disabled={busy} onClick={() => run(() => api<PublicUser>('DELETE', `/api/users/${user.id}/avatar`), 'Picture removed.')}>Remove picture</button>}
          </div>
          <p className="muted" style={{ margin: '6px 0 0' }}>PNG, JPEG or WebP. It is cropped to a square. Without a picture, {user.initials ? <b>{user.initials}</b> : 'the initials'} are shown.</p>
          <input ref={file} type="file" accept="image/png,image/jpeg,image/webp" hidden aria-label="Picture file"
            onChange={async (e) => {
              const f = e.target.files?.[0]; e.target.value = '';
              if (!f) return;
              setError(null); setIssues([]); setBusy(true);
              try { const p = await squarePicture(f); setBusy(false); await run(() => api<PublicUser>('PUT', `/api/users/${user.id}/avatar`, p), 'Picture saved.'); }
              catch (err) { setBusy(false); setError(err instanceof Error ? err.message : 'The picture could not be read.'); }
            }} />
        </div>
      </div>
      {/* Names save by themselves when focus leaves the pair (moving from one box to the other does not count). */}
      <div className="row" style={{ marginTop: 16, alignItems: 'flex-start' }}
        onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) void commit(); }}>
        <div><label className="f" htmlFor={`fn-${user.id}`}>First name</label><Field bare error={iss('firstName') ?? (half ? HALF : undefined)}><input placeholder="First name" id={`fn-${user.id}`} value={first} maxLength={39} autoComplete="given-name" onChange={(e) => { setFirst(e.target.value); setHalf(false); }} onKeyDown={enterSaves} /></Field></div>
        <div><label className="f" htmlFor={`ln-${user.id}`}>Last name</label><Field bare error={iss('lastName') ?? (half ? HALF : undefined)}><input placeholder="Last name" id={`ln-${user.id}`} value={last} maxLength={39} autoComplete="family-name" onChange={(e) => { setLast(e.target.value); setHalf(false); }} onKeyDown={enterSaves} /></Field></div>
      </div>
      <p className="muted" style={{ marginBottom: 0 }}>Shown as <b>{shownAs(first, last, user.username)}</b>. Names save by themselves when you leave the boxes.</p>
    </div>
  );
}

type SignIn = { createdAt: string; lastSeenAt: string; expiresAt: string; current: boolean };
const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
};
/** Where this person is signed in, with a way to end every other place (a forgotten window, a shared computer). */
function SignIns() {
  const { data, error, reload } = useGet<SignIn[]>('/api/sessions');
  const others = (data ?? []).filter((s) => !s.current).length;
  return (
    <div className="card">
      <b>Where you are signed in</b>
      <p className="muted" style={{ margin: '4px 0 10px' }}>A sign-in ends by itself after two hours without use, and after twelve hours in all.</p>
      <Notify kind="err" message={error} />
      {data && (
        <DataList rowKey={(s) => String(data.indexOf(s))} rows={data}
        columns={[
          { key: 'c0', header: 'Signed in', cell: (s) => <>{ago(s.createdAt)}</> },
          { key: 'c1', header: 'Last used', cell: (s) => <>{ago(s.lastSeenAt)}</> },
          { key: 'c2', cell: (s) => <>{s.current && <span className="chip posted">this window</span>}</> },
        ]} />
      )}
      <div style={{ paddingTop: 10 }}>
        <button className="btn" disabled={others === 0} onClick={async () => {
          try { const r = await api<{ ended: number }>('POST', '/api/sessions/sign-out-others', {}); toast(`Signed out of ${r.ended} other place${r.ended === 1 ? '' : 's'}.`); reload(); } catch (e) { toast(e instanceof Error ? e.message : 'Could not sign out', 'err'); }
        }}>Sign out everywhere else</button>
      </div>
    </div>
  );
}

/** Sets or changes your own password. The new one is typed here and once more in a dialog; changing it ends every sign-in, this one included. */
function MyPassword({ me, onChanged }: { me: PublicUser; onChanged: (u: PublicUser) => void }) {
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [verifying, setVerifying] = useState(false);
  const [wrong, setWrong] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const issue = next ? passwordIssue(next) : null;
  const save = async () => {
    setVerifying(false); setWrong(null); setError(null);
    try {
      const u = await api<PublicUser>('POST', `/api/users/${me.id}/password`, { newPassword: next, currentPassword: me.hasPassword ? current : undefined });
      setCurrent(''); setNext(''); onChanged(u);
      if (getToken()) { toast('Password changed. Sign in again with the new one.'); setToken(null); window.dispatchEvent(new Event('books:auth')); } // the engine ended every sign-in of yours
      else toast(me.hasPassword ? 'Password changed.' : 'Password set.');
    } catch (e) {
      if (e instanceof ApiFailure && e.code === 'bad_credentials') setWrong(e.message);
      else setError(e instanceof Error ? e.message : 'Unexpected error');
    }
  };
  return (
    <div className="card">
      <b>Password</b>
      <p className="muted" style={{ margin: '4px 0 10px' }}>{me.hasPassword ? 'Changing it signs you out everywhere, so you sign in again with the new one.' : 'You have no password yet. Set one to protect your account.'}</p>
      <Notify kind="err" message={error} />
      <div className="row" style={{ alignItems: 'flex-end' }}>
        {me.hasPassword && <div><label className="f" htmlFor="my-current-pw">Current password</label><Field bare error={wrong ?? undefined}><PasswordInput id="my-current-pw" placeholder="Current password" autoComplete="current-password" value={current} onChange={(e) => { setCurrent(e.target.value); setWrong(null); }} /></Field></div>}
        <div><label className="f" htmlFor="my-new-pw">{me.hasPassword ? 'New password' : 'Password'} (12 or more characters)</label><Field bare error={issue ?? undefined}><PasswordInput id="my-new-pw" placeholder="12 or more characters" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} /></Field></div>
        <button className="btn primary" disabled={!!passwordIssue(next) || (me.hasPassword && !current)} onClick={() => setVerifying(true)}>{me.hasPassword ? 'Change password' : 'Set password'}</button>
      </div>
      {verifying && <VerifyPasswordModal title={me.hasPassword ? 'Change password' : 'Set password'} action={me.hasPassword ? 'Verify and change password' : 'Verify and set password'} password={next} onClose={() => setVerifying(false)} onConfirm={() => void save()} />}
    </div>
  );
}

/** "My profile": every signed-in person can reach it from their name at the bottom of the menu. */
export function ProfileScreen({ me, onChanged }: { me: PublicUser; onChanged: (u: PublicUser) => void }) {
  return (
    <>
      <h1 className="sronly">My profile</h1>
      <p className="sub">How you appear to everyone who uses these books. Your work is recorded under this name in the audit trail.</p>
      <div className="card">
        <ProfileEditor user={me} onChanged={onChanged} />
      </div>
      <MyPassword me={me} onChanged={onChanged} />
      <SignIns />
      <div className="card">
        <div className="row" style={{ gap: 28 }}>
          <div><div className="muted">Username</div><b>{me.username}</b></div>
          <div><div className="muted">Role</div><b>{me.role}</b></div>
        </div>
      </div>
    </>
  );
}
