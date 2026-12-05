import { useEffect, useState } from 'react';
import { getToken, type PublicUser } from './api.ts';

type Who = Pick<PublicUser, 'id' | 'name' | 'initials' | 'avatarVersion'>;

// A picture needs the sign-in token, which an <img> tag cannot send, so it is fetched and shown from a local object URL.
// One fetch per person and picture: the version changes whenever the picture does.
const cache = new Map<string, Promise<string>>();
function pictureUrl(id: string, version: string): Promise<string> {
  const key = `${id}:${version}`;
  let p = cache.get(key);
  if (!p) {
    const token = getToken();
    p = fetch(`/api/users/${id}/avatar`, { headers: token ? { authorization: `Bearer ${token}` } : {} })
      .then((r) => { if (!r.ok) throw new Error('no picture'); return r.blob(); })
      .then((b) => URL.createObjectURL(b));
    p.catch(() => cache.delete(key));
    cache.set(key, p);
  }
  return p;
}

/** A person's picture, or their initials when they have none (or it cannot be shown). */
export function Avatar({ user, size = 32 }: { user: Who; size?: number }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setSrc(null);
    if (user.avatarVersion) pictureUrl(user.id, user.avatarVersion).then((u) => { if (live) setSrc(u); }, () => { /* the initials stay */ });
    return () => { live = false; };
  }, [user.id, user.avatarVersion]);
  const style = { width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.4)) };
  return src
    ? <img className="avatar" src={src} alt="" style={style} onError={() => setSrc(null)} />
    : <span className="avatar initials" aria-hidden="true" style={style}>{user.initials}</span>;
}
