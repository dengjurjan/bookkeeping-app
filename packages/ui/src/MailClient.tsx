// The mail client (Phase 4, read only): a mailbox's folders, its messages and one email to read. It never changes the mailbox. An email is hostile input, so it is
// shown in a frame with every permission off and a policy that allows no network (the engine gives that policy and cleans the markup too, but the frame does not
// depend on it): nothing in an email can run, load a picture (which would tell the sender it was opened) or send anything.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { frameDocument } from '@shared';
import { api, downloadFilePost } from './api.ts';
import { AppSwitcher, type AppName } from './AppSwitcher.tsx';
import { Combobox } from './Combobox.tsx';
import { fd } from './dates.tsx';
import { Err, fail, useGet } from './Sales.tsx';

type Box = { id: string; address: string; access: 'read_only' | 'full' };
type Folder = { id: string; name: string; parentId: string | null; unread: number; total: number; wellKnown: string | null };
type Summary = { id: string; subject: string; senderAddress: string; senderName: string; receivedAt: string; hasAttachments: boolean; isRead: boolean; isDraft: boolean; preview: string };
type Person = { name: string; address: string };
type Attachment = { id: string; name: string; contentType: string; size: number; isInline: boolean; kind: 'file' | 'item' | 'reference' };
type Full = Summary & { to: Person[]; cc: Person[]; attachments: Attachment[]; html: string | null; text: string; policy: string };

const ORDER = ['inbox', 'drafts', 'sentitems', 'archive', 'junkemail', 'deleteditems'];
/** The folders as a tree in reading order: Microsoft's own first, then the rest by name, each folder's children under it. */
export function folderRows(folders: Folder[]): { folder: Folder; depth: number }[] {
  const kids = new Map<string | null, Folder[]>();
  for (const f of folders) { const k = folders.some((p) => p.id === f.parentId) ? f.parentId : null; kids.set(k, [...(kids.get(k) ?? []), f]); }
  const rank = (f: Folder) => (f.wellKnown ? ORDER.indexOf(f.wellKnown) : ORDER.length);
  const out: { folder: Folder; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    for (const f of (kids.get(parent) ?? []).slice().sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))) { out.push({ folder: f, depth }); walk(f.id, depth + 1); }
  };
  walk(null, 0);
  return out;
}
const when = (iso: string) => (iso ? fd(iso.slice(0, 10)) : '');
const size = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/** PostMark: its own whole layout (no Books menu). Side column: the application switcher, the mailbox and its folders; main: the messages beside the email being read. */
export function PostmarkApp({ app, apps, onApp }: { app: AppName; apps: AppName[]; onApp: (a: AppName) => void }) {
  const boxesGet = useGet<(Box & { status?: string })[]>('/api/mail/mailboxes');
  const boxes = (boxesGet.data ?? []).filter((m) => m.status === 'approved');
  const [boxId, setBoxId] = useState('');
  const box = boxes.find((b) => b.id === boxId) ?? boxes[0];
  const [folders, setFolders] = useState<Folder[] | null>(null);
  const [folderId, setFolderId] = useState<string>('');
  const [list, setList] = useState<Summary[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [openId, setOpenId] = useState<string>('');
  const [mail, setMail] = useState<Full | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'folders' | 'list' | 'mail' | null>(null);
  // each request belongs to the mailbox and folder it was made for: a slow answer for a place the person has left is dropped
  const seqF = useRef(0); const seqL = useRef(0); const seqM = useRef(0);

  const loadFolders = useCallback(async (id: string) => {
    const mine = ++seqF.current; ++seqL.current; ++seqM.current; setBusy('folders'); setError(null); setFolders(null); setFolderId(''); setList([]); setMail(null); setOpenId('');
    try {
      const r = await api<{ folders: Folder[] }>('GET', `/api/mail/mailboxes/${id}/folders`);
      if (mine !== seqF.current) return;
      setFolders(r.folders);
      const inbox = r.folders.find((f) => f.wellKnown === 'inbox') ?? r.folders[0];
      if (inbox) setFolderId(inbox.id);
    } catch (e) { if (mine === seqF.current) fail(e, setError); } finally { if (mine === seqF.current) setBusy(null); }
  }, []);
  useEffect(() => { if (box) void loadFolders(box.id); }, [box?.id, loadFolders]);

  const loadList = useCallback(async (id: string, folder: string, skip: number) => {
    const mine = ++seqL.current; ++seqM.current; setBusy('list'); setError(null);
    if (skip === 0) { setList([]); setNext(null); setMail(null); setOpenId(''); }
    try {
      const r = await api<{ messages: Summary[]; next: number | null }>('POST', `/api/mail/mailboxes/${id}/messages`, { folderId: folder, skip });
      if (mine !== seqL.current) return;
      setList((l) => (skip === 0 ? r.messages : [...l, ...r.messages])); setNext(r.next);
    } catch (e) { if (mine === seqL.current) fail(e, setError); } finally { if (mine === seqL.current) setBusy(null); }
  }, []);
  useEffect(() => { if (box && folderId) void loadList(box.id, folderId, 0); }, [box?.id, folderId, loadList]);

  const openMessage = async (m: Summary) => {
    if (!box) return;
    const mine = ++seqM.current; setOpenId(m.id); setBusy('mail'); setError(null); setMail(null);
    try {
      const r = await api<Full>('POST', `/api/mail/mailboxes/${box.id}/message`, { messageId: m.id });
      if (mine === seqM.current) setMail(r);
    } catch (e) { if (mine === seqM.current) fail(e, setError); } finally { if (mine === seqM.current) setBusy(null); }
  };
  const rows = useMemo(() => folderRows(folders ?? []), [folders]);
  const download = async (a: Attachment) => {
    if (!box || !mail) return;
    try { await downloadFilePost(`/api/mail/mailboxes/${box.id}/attachment`, { messageId: mail.id, attachmentId: a.id }, a.name); } catch (e) { fail(e, setError); }
  };

  return (
    <div className="app postmark">
      <nav id="mainmenu" aria-label="PostMark">
        <div className="navhead"><AppSwitcher app={app} apps={apps} onPick={onApp} /></div>
        {boxes.length > 1 && <Combobox aria-label="Mailbox" value={box?.id ?? ''} onChange={setBoxId}>{boxes.map((b) => <option key={b.id} value={b.id}>{b.address}</option>)}</Combobox>}
        {box && <div className="muted small pmbox" title={box.address}>{box.address}{box.access === 'full' ? '' : ' · read only'}</div>}
        {busy === 'folders' && <p className="muted pad">Loading…</p>}
        {rows.map(({ folder: f, depth }) => (
          <button key={f.id} type="button" className={'mfolder' + (f.id === folderId ? ' on' : '')} style={{ paddingLeft: 12 + depth * 14 }} onClick={() => setFolderId(f.id)} aria-current={f.id === folderId}>
            <span className="mfolder-name">{f.name}</span>{f.unread > 0 && <span className="mfolder-n">{f.unread}</span>}
          </button>
        ))}
      </nav>
      <main id="main" tabIndex={-1} className="pmmain">
        {boxesGet.error && <Err msg={boxesGet.error} />}
        {!box && boxesGet.data && <p className="muted pad">No mailbox is approved yet. Connect a mailbox in Books, under Ingestion, and ask the owner to approve it.</p>}
        {box && <>
          <Err msg={error} />
          <section className="pmlist" aria-label="Messages">
            {busy === 'list' && list.length === 0 && <p className="muted pad">Loading…</p>}
            {busy !== 'list' && folderId && list.length === 0 && !error && <p className="muted pad">This folder is empty.</p>}
            {list.map((m) => (
              <button key={m.id} type="button" className={'mmsg' + (m.id === openId ? ' on' : '') + (m.isRead ? '' : ' unread')} onClick={() => void openMessage(m)}>
                <span className="mmsg-top"><span className="mmsg-from">{m.senderName || m.senderAddress || '(no sender)'}</span><span className="mmsg-date">{when(m.receivedAt)}</span></span>
                <span className="mmsg-subj">{m.hasAttachments ? '📎 ' : ''}{m.subject || '(no subject)'}</span>
                <span className="mmsg-prev">{m.preview}</span>
              </button>
            ))}
            {next !== null && <button type="button" className="btn small mmore" disabled={busy === 'list'} onClick={() => void loadList(box.id, folderId, next)}>{busy === 'list' ? 'Loading…' : 'Load more'}</button>}
          </section>
          <section className="pmreader" aria-label="Email">
            {busy === 'mail' && <p className="muted pad">Opening…</p>}
            {!mail && busy !== 'mail' && <p className="muted pad">Choose an email to read it. This is a view only: PostMark does not send, delete or mark anything read. Pictures are not loaded and links cannot be followed from an email.</p>}
            {mail && (
              <>
                <header className="mreader-head">
                  <h2>{mail.subject || '(no subject)'}</h2>
                  <div className="muted small">From {mail.senderName ? `${mail.senderName} <${mail.senderAddress}>` : mail.senderAddress} · {when(mail.receivedAt)}</div>
                  {mail.to.length > 0 && <div className="muted small">To {mail.to.map((p) => p.name || p.address).join(', ')}{mail.cc.length > 0 ? ` · Cc ${mail.cc.map((p) => p.name || p.address).join(', ')}` : ''}</div>}
                  {mail.attachments.filter((a) => !a.isInline).length > 0 && (
                    <div className="mreader-files">{mail.attachments.filter((a) => !a.isInline).map((a) => (
                      a.kind === 'file'
                        ? <button key={a.id} type="button" className="btn small" onClick={() => void download(a)}>📎 {a.name} · {size(a.size)}</button>
                        : <span key={a.id} className="muted small" title="This is not a file PostMark can download">{a.name} ({a.kind === 'reference' ? 'a link to a file' : 'an attached email'})</span>
                    ))}</div>
                  )}
                </header>
                <iframe className="mreader-frame" title="Email" sandbox="" referrerPolicy="no-referrer" srcDoc={frameDocument(mail)} />
              </>
            )}
          </section>
        </>}
      </main>
    </div>
  );
}
