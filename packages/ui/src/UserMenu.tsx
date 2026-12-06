// The signed-in person, as an avatar in the top right corner. Clicking it opens a panel with everything personal: who they are, their
// profile, switching company (when allowed), and logging out (which also lets someone else sign in). Esc, a click outside, or choosing something closes it.
import { useEffect, useRef, useState } from 'react';
import { Avatar } from './Avatar.tsx';
import type { PublicUser } from './api.ts';

export function UserMenu({ me, onProfile, profileOpen, onSwitchCompany, onLogOut }: { me: PublicUser; onProfile: () => void; profileOpen: boolean; onSwitchCompany?: () => void; onLogOut: () => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); box.current?.querySelector('button')?.focus(); } };
    document.addEventListener('mousedown', away); document.addEventListener('keydown', esc);
    box.current?.querySelector<HTMLElement>('[role=menuitem]')?.focus();
    return () => { document.removeEventListener('mousedown', away); document.removeEventListener('keydown', esc); };
  }, [open]);
  return (
    <div className="usermenu" ref={box}>
      <button className={'userbtn' + (profileOpen ? ' on' : '')} aria-haspopup="menu" aria-expanded={open} title={`${me.name} · ${me.role}`} aria-label={`${me.name}, ${me.role}. Your account`} onClick={() => setOpen(!open)}>
        <Avatar user={me} size={28} />
      </button>
      {open && (
        <div className="userpop" role="menu" aria-label="Your account">
          <div className="userhead">
            <Avatar user={me} size={44} />
            <div className="userwho"><b title={me.name}>{me.name}</b><span className="muted">{me.role} · @{me.username}</span></div>
          </div>
          <button role="menuitem" className="newmenu-item" aria-current={profileOpen ? 'page' : undefined} onClick={() => { setOpen(false); onProfile(); }}>My profile</button>
          {onSwitchCompany && <button role="menuitem" className="newmenu-item" onClick={() => { setOpen(false); onSwitchCompany(); }}>Switch company</button>}
          <button role="menuitem" className="newmenu-item userout" onClick={() => { setOpen(false); onLogOut(); }}>Log out</button>
        </div>
      )}
    </div>
  );
}
