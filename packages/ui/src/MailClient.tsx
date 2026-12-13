// The mail client (Phase 4, read only): a mailbox's folders, its messages and one email to read. It never changes the mailbox. An email is hostile input, so it is
// shown in a frame with every permission off and a policy that allows no network (the engine gives that policy and cleans the markup too, but the frame does not
// depend on it): nothing in an email can run, load a picture (which would tell the sender it was opened) or send anything.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { frameDocument } from '@shared';
import { api, downloadFilePost, type PublicUser } from './api.ts';
import { MailboxesScreen } from './Mail.tsx';
import { NavIcon } from './NavIcon.tsx';
import { AppSwitcher, type AppName } from './AppSwitcher.tsx';
import { Combobox } from './Combobox.tsx';
import { Modal, ModalActions } from './Modal.tsx';
import { toast } from './Toast.tsx';
import { fd } from './dates.tsx';
import { Err, fail, useGet } from './Sales.tsx';

type Box = { id: string; address: string; access: 'read_only' | 'full' };
type Folder = { id: string; name: string; parentId: string | null; unread: number; total: number; wellKnown: string | null };
type Summary = { id: string; subject: string; senderAddress: string; senderName: string; receivedAt: string; hasAttachments: boolean; isRead: boolean; isDraft: boolean; preview: string };
type MoveResult = { messageId: string; state: 'done' | 'skipped' | 'failed'; why?: string; actionId?: string };
type Action = { id: string; kind: 'move' | 'create_folder' | 'rename_folder'; state: 'pending' | 'done' | 'failed' | 'undone'; subject: string | null; from: string | null; to: string | null; oldName: string | null; newName: string | null; error: string | null; at: string; undoneAt: string | null; mine: boolean; undoable: boolean };
const DRAG = 'application/x-postmark-messages';
const WHY: Record<string, string> = { gone: 'it is no longer there', throttled: 'Microsoft asked Books to slow down', unauthorized: 'the sign-in ran out', forbidden: 'Microsoft did not allow it', unreachable: 'Microsoft could not be reached', same_folder: 'it is already there' };
type Suggestion = {
  messageId: string; subject: string; sender: string; reason: string; by: 'rules' | 'ai';
  action: { type: 'move'; toFolderId: string; path: string } | { type: 'newFolder'; parentId: string | null; name: string; path: string } | { type: 'trash' };
};
type Plan = { runId: string; scanned: number; considered: number; withFiles: number; withPictures: number; dropped: number; notes: string[]; by: string | null; suggestions: Suggestion[] };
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
export function PostmarkApp({ me, app, apps, onApp }: { me: PublicUser; app: AppName; apps: AppName[]; onApp: (a: AppName) => void }) {
  const [page, setPage] = useState<'mail' | 'admin'>('mail');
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
  const [canOrganize, setCanOrganize] = useState(false);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const anchor = useRef('');
  const [dropOn, setDropOn] = useState('');
  const [undo, setUndo] = useState<{ text: string; ids: string[] } | null>(null);
  const [dialog, setDialog] = useState<'new' | 'rename' | 'history' | 'cleanup' | null>(null);
  const [working, setWorking] = useState(false);
  // each request belongs to the mailbox and folder it was made for: a slow answer for a place the person has left is dropped
  const seqF = useRef(0); const seqL = useRef(0); const seqM = useRef(0);

  const loadFolders = useCallback(async (id: string) => {
    const mine = ++seqF.current; ++seqL.current; ++seqM.current; setBusy('folders'); setError(null); setFolders(null); setFolderId(''); setList([]); setMail(null); setOpenId(''); setSel(new Set()); setUndo(null);
    try {
      const r = await api<{ folders: Folder[]; canOrganize: boolean }>('GET', `/api/mail/mailboxes/${id}/folders`);
      if (mine !== seqF.current) return;
      setFolders(r.folders); setCanOrganize(r.canOrganize);
      const inbox = r.folders.find((f) => f.wellKnown === 'inbox') ?? r.folders[0];
      if (inbox) setFolderId(inbox.id);
    } catch (e) { if (mine === seqF.current) fail(e, setError); } finally { if (mine === seqF.current) setBusy(null); }
  }, []);
  useEffect(() => { if (box) void loadFolders(box.id); }, [box?.id, loadFolders]);

  const loadList = useCallback(async (id: string, folder: string, skip: number) => {
    const mine = ++seqL.current; ++seqM.current; setBusy('list'); setError(null);
    if (skip === 0) { setList([]); setNext(null); setMail(null); setOpenId(''); setSel(new Set()); }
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
  /** Folder counts after a change, without clearing what is on screen. */
  const refreshFolders = async () => {
    if (!box) return; const id = box.id;
    try { const r = await api<{ folders: Folder[]; canOrganize: boolean }>('GET', `/api/mail/mailboxes/${id}/folders`); if (id === box.id) { setFolders(r.folders); setCanOrganize(r.canOrganize); } } catch { /* the counts catch up at the next look */ }
  };
  const folderName = (id: string) => folders?.find((f) => f.id === id)?.name ?? 'that folder';
  const trash = folders?.find((f) => f.wellKnown === 'deleteditems');
  const targets = sel.size > 0 ? [...sel] : openId ? [openId] : [];
  const moveTo = async (ids: string[], toId: string) => {
    if (!box || working || ids.length === 0) return;
    setWorking(true); setError(null);
    try {
      const r = await api<{ results: MoveResult[] }>('POST', `/api/mail/mailboxes/${box.id}/move`, { messageIds: ids, toFolderId: toId });
      const done = r.results.filter((x) => x.state === 'done'); const doneIds = new Set(done.map((x) => x.messageId));
      const failed = r.results.filter((x) => x.state === 'failed');
      setList((l) => l.filter((m) => !doneIds.has(m.id)));
      setSel((c) => new Set([...c].filter((x) => !doneIds.has(x))));
      if (openId && doneIds.has(openId)) { setMail(null); setOpenId(''); }
      if (done.length > 0) setUndo({ text: `${done.length === 1 ? 'Moved 1 email' : `Moved ${done.length} emails`} to ${folderName(toId)}.`, ids: done.map((x) => x.actionId!).filter(Boolean) });
      if (failed.length > 0) toast(`${failed.length === 1 ? '1 email was' : `${failed.length} emails were`} not moved: ${WHY[failed[0]!.why ?? ''] ?? 'Microsoft refused it'}.`, 'err');
      void refreshFolders();
    } catch (e) { fail(e, setError); } finally { setWorking(false); }
  };
  const undoIds = async (ids: string[]) => {
    if (!box || working) return; setWorking(true); setError(null);
    try {
      for (const id of [...ids].reverse()) await api('POST', `/api/mail/mailboxes/${box.id}/undo`, { actionId: id });
      setUndo(null); toast(ids.length === 1 ? 'Undone.' : `${ids.length} changes undone.`);
      void refreshFolders(); if (folderId) void loadList(box.id, folderId, 0);
    } catch (e) { fail(e, setError); void refreshFolders(); } finally { setWorking(false); }
  };
  const pick = (m: Summary, e: React.MouseEvent) => {
    if (canOrganize && (e.metaKey || e.ctrlKey)) { setSel((c) => { const n = new Set(c.size === 0 && openId ? [openId] : c); if (n.has(m.id)) n.delete(m.id); else n.add(m.id); return n; }); anchor.current = m.id; return; }
    if (canOrganize && e.shiftKey && anchor.current) {
      const a = list.findIndex((x) => x.id === anchor.current); const b = list.findIndex((x) => x.id === m.id);
      if (a >= 0 && b >= 0) { setSel(new Set(list.slice(Math.min(a, b), Math.max(a, b) + 1).map((x) => x.id))); return; }
    }
    anchor.current = m.id; setSel(new Set()); void openMessage(m);
  };
  const onDragStart = (m: Summary, e: React.DragEvent) => {
    const ids = sel.has(m.id) ? [...sel] : [m.id];
    e.dataTransfer.setData(DRAG, JSON.stringify({ mailbox: box?.id, ids })); e.dataTransfer.effectAllowed = 'move';
  };
  const dropOnFolder = (f: Folder, e: React.DragEvent) => {
    e.preventDefault(); setDropOn('');
    try { const d = JSON.parse(e.dataTransfer.getData(DRAG)) as { mailbox?: string; ids?: string[] }; if (d.mailbox === box?.id && Array.isArray(d.ids) && f.id !== folderId) void moveTo(d.ids, f.id); } catch { /* not ours */ }
  };
  const renamable = folders?.find((f) => f.id === folderId && f.wellKnown === null && !(['invoices', 'receipts', 'statements', 'needs attention'].includes(f.name.toLowerCase()) && folders.find((p) => p.id === f.parentId)?.wellKnown === 'inbox'));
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
        {canOrganize && <div className="pmfolderbar"><button data-icon="folderplus" title="New folder" aria-label="New folder" type="button" className="btn small" onClick={() => setDialog('new')}>New folder</button>{renamable && <button data-icon="pencil" title="Rename" aria-label="Rename" type="button" className="btn small" onClick={() => setDialog('rename')}>Rename</button>}<button data-icon="history" title="History" aria-label="History" type="button" className="btn small" onClick={() => setDialog('history')}>History</button><button type="button" className="btn small" disabled={!folderId || ['deleteditems', 'sentitems', 'drafts'].includes(folders?.find((f) => f.id === folderId)?.wellKnown ?? '')} onClick={() => setDialog('cleanup')} title="Propose where this folder's emails could go. Nothing moves until you approve it.">Clean up…</button></div>}
        {busy === 'folders' && <p className="muted pad">Loading…</p>}
        {rows.map(({ folder: f, depth }) => (
          <button key={f.id} type="button" className={'mfolder' + (page === 'mail' && f.id === folderId ? ' on' : '') + (dropOn === f.id ? ' drop' : '')} style={{ paddingLeft: 12 + depth * 14 }} onClick={() => { setPage('mail'); setFolderId(f.id); }} aria-current={page === 'mail' && f.id === folderId}
            onDragOver={canOrganize ? (e) => { if (e.dataTransfer.types.includes(DRAG)) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; if (dropOn !== f.id) setDropOn(f.id); } } : undefined}
            onDragLeave={canOrganize ? () => { if (dropOn === f.id) setDropOn(''); } : undefined} onDrop={canOrganize ? (e) => dropOnFolder(f, e) : undefined}>
            <span className="mfolder-name">{f.name}</span>{f.unread > 0 && <span className="mfolder-n">{f.unread}</span>}
          </button>
        ))}
        <div className="navgroup bottom"><button type="button" className={'navtop' + (page === 'admin' ? ' on' : '')} title="Administration" aria-current={page === 'admin' ? 'page' : undefined} onClick={() => setPage('admin')}><NavIcon name="Administration" /><span>Administration</span></button></div>
      </nav>
      <main id="main" tabIndex={-1} className={'pmmain' + (page === 'admin' ? ' pmadmin' : '')}>
        {page === 'admin' && <div className="pmadminpage"><MailboxesScreen me={me} onChanged={() => boxesGet.reload()} /></div>}
        {page === 'mail' && <>
        {boxesGet.error && <Err msg={boxesGet.error} />}
        {!box && boxesGet.data && <p className="muted pad">No mailbox is approved yet. Connect a mailbox in Books, under Administration, Mailboxes, and ask the owner to approve it.</p>}
        {box && <>
          <Err msg={error} />
          <section className="pmlist" aria-label="Messages">
            {canOrganize && (
              <div className="pmbar">
                <button type="button" className="btn small" disabled={working || targets.length === 0 || !trash || folderId === trash.id} onClick={() => trash && void moveTo(targets, trash.id)} title="Moves to Deleted Items. Nothing is deleted for good.">Delete{targets.length > 1 ? ` ${targets.length}` : ''}</button>
                <Combobox aria-label="Move to" value="" onChange={(v: string) => { if (v) void moveTo(targets, v); }} disabled={working || targets.length === 0}>
                  <option value="">Move to…</option>
                  {rows.filter(({ folder: f }) => f.id !== folderId).map(({ folder: f, depth }) => <option key={f.id} value={f.id}>{'\u00a0\u00a0'.repeat(depth)}{f.name}</option>)}
                </Combobox>
                {sel.size > 0 && <span className="muted small">{sel.size} chosen</span>}
              </div>
            )}
            {undo && <div className="pmundo" role="status"><span>{undo.text}</span><button data-icon="undo" title="Undo" aria-label="Undo" type="button" className="btn small" disabled={working} onClick={() => void undoIds(undo.ids)}>Undo</button><button data-icon="x" title="Close" type="button" className="btn small" aria-label="Dismiss" onClick={() => setUndo(null)}>×</button></div>}
            {busy === 'list' && list.length === 0 && <p className="muted pad">Loading…</p>}
            {busy !== 'list' && folderId && list.length === 0 && !error && <p className="muted pad">This folder is empty.</p>}
            {list.map((m) => (
              <button key={m.id} type="button" className={'mmsg' + (m.id === openId ? ' on' : '') + (sel.has(m.id) ? ' sel' : '') + (m.isRead ? '' : ' unread')} onClick={(e) => pick(m, e)} draggable={canOrganize} onDragStart={(e) => onDragStart(m, e)}>
                <span className="mmsg-top"><span className="mmsg-from">{m.senderName || m.senderAddress || '(no sender)'}</span><span className="mmsg-date">{when(m.receivedAt)}</span></span>
                <span className="mmsg-subj">{m.hasAttachments ? '📎 ' : ''}{m.subject || '(no subject)'}</span>
                <span className="mmsg-prev">{m.preview}</span>
              </button>
            ))}
            {next !== null && <button type="button" className="btn small mmore" disabled={busy === 'list'} onClick={() => void loadList(box.id, folderId, next)}>{busy === 'list' ? 'Loading…' : 'Load more'}</button>}
          </section>
          <section className="pmreader" aria-label="Email">
            {busy === 'mail' && <p className="muted pad">Opening…</p>}
            {!mail && busy !== 'mail' && <p className="muted pad">Choose an email to read it. PostMark does not send mail or mark anything read, and deleting only moves an email to Deleted Items. Pictures are not loaded and links cannot be followed from an email.</p>}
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
        </>}
      </main>
      {box && dialog === 'new' && folders && <FolderDialog mailboxId={box.id} folders={folders} parentId={folderId} onClose={() => setDialog(null)} onDone={(f) => { setDialog(null); toast(`Folder “${f}” made.`); void refreshFolders(); }} />}
      {box && dialog === 'rename' && renamable && <FolderDialog mailboxId={box.id} folders={folders ?? []} rename={renamable} onClose={() => setDialog(null)} onDone={(f) => { setDialog(null); toast(`Renamed to “${f}”.`); void refreshFolders(); }} />}
      {box && dialog === 'cleanup' && folders && folderId && <CleanupDialog mailboxId={box.id} folders={folders} folderId={folderId} onClose={() => setDialog(null)}
        onApplied={(ids, text) => { setDialog(null); setUndo({ text, ids }); void refreshFolders(); void loadList(box.id, folderId, 0); }} />}
      {box && dialog === 'history' && <HistoryDialog mailboxId={box.id} onClose={() => setDialog(null)} onChanged={() => { void refreshFolders(); if (folderId) void loadList(box.id, folderId, 0); }} />}
    </div>
  );
}

/** Make a folder (under a chosen folder or at the top), or rename one. Books's own folders are not offered for renaming. */
function FolderDialog({ mailboxId, folders, parentId, rename, onClose, onDone }: { mailboxId: string; folders: Folder[]; parentId?: string; rename?: Folder; onClose: () => void; onDone: (name: string) => void }) {
  const [name, setName] = useState(rename?.name ?? '');
  const [parent, setParent] = useState(parentId && folders.some((f) => f.id === parentId) ? parentId : '');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const rows = folderRows(folders);
  const go = async () => {
    if (busy) return; setBusy(true); setError(null);
    try {
      if (rename) await api('POST', `/api/mail/mailboxes/${mailboxId}/folders/rename`, { folderId: rename.id, name });
      else await api('POST', `/api/mail/mailboxes/${mailboxId}/folders`, { parentId: parent || null, name });
      onDone(name.trim());
    } catch (e) { fail(e, setError); setBusy(false); }
  };
  return (
    <Modal title={rename ? `Rename “${rename.name}”` : 'New folder'} onClose={onClose} dismissible={false} sharp>
      {error && <div className="banner err" role="alert">{error}</div>}
      <form onSubmit={(e) => { e.preventDefault(); void go(); }}>
        <label className="f" htmlFor="pm-folder-name">Name</label>
        <input id="pm-folder-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={255} autoFocus />
        {!rename && <>
          <label className="f" htmlFor="pm-folder-parent">Inside</label>
          <Combobox id="pm-folder-parent" aria-label="Inside" value={parent} onChange={setParent}>
            <option value="">Top level</option>
            {rows.map(({ folder: f, depth }) => <option key={f.id} value={f.id}>{'\u00a0\u00a0'.repeat(depth)}{f.name}</option>)}
          </Combobox>
        </>}
        <p className="muted small" style={{ marginBottom: 0 }}>{rename ? 'Mail already in the folder stays in it.' : 'Books makes the Invoices, Receipts, Statements and Needs attention folders itself, so those names are kept for them under the Inbox.'}</p>
      </form>
      <ModalActions>
        <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button><span className="spacer" />
        <button type="button" className="btn primary" onClick={() => void go()} disabled={busy || name.trim() === ''}>{rename ? 'Rename' : 'Make folder'}</button>
      </ModalActions>
    </Modal>
  );
}

/** What was done lately in this mailbox, with Undo where it is still allowed. */
function HistoryDialog({ mailboxId, onClose, onChanged }: { mailboxId: string; onClose: () => void; onChanged: () => void }) {
  const [rows, setRows] = useState<Action[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => { try { setRows((await api<{ actions: Action[] }>('GET', `/api/mail/mailboxes/${mailboxId}/actions`)).actions); } catch (e) { fail(e, setError); } }, [mailboxId]);
  useEffect(() => { void load(); }, [load]);
  const undo = async (id: string) => { setBusy(true); setError(null); try { await api('POST', `/api/mail/mailboxes/${mailboxId}/undo`, { actionId: id }); onChanged(); await load(); } catch (e) { fail(e, setError); } finally { setBusy(false); } };
  const text = (a: Action) => a.kind === 'move' ? `Moved “${a.subject || '(no subject)'}” from ${a.from} to ${a.to}` : a.kind === 'create_folder' ? `Made the folder “${a.newName}”` : `Renamed “${a.oldName}” to “${a.newName}”`;
  return (
    <Modal title="Recent changes" onClose={onClose} dismissible={false} sharp>
      {error && <div className="banner err" role="alert">{error}</div>}
      {!rows ? <p className="muted">Loading…</p> : rows.length === 0 ? <p className="muted">Nothing has been changed in this mailbox from PostMark yet.</p> : (
        <ul className="pmhistory">
          {rows.map((a) => (
            <li key={a.id}>
              <span className={a.state === 'undone' || a.state === 'failed' ? 'muted' : ''}>{text(a)}{a.state === 'undone' ? ' (undone)' : a.state === 'failed' ? ` (did not happen${a.error ? `: ${WHY[a.error] ?? a.error}` : ''})` : a.state === 'pending' ? ' (not confirmed)' : ''}</span>
              <span className="muted small">{a.at.slice(0, 16).replace('T', ' ')}</span>
              {a.undoable && <button data-icon="undo" title="Undo" aria-label="Undo" type="button" className="btn small" disabled={busy} onClick={() => void undo(a.id)}>Undo</button>}
            </li>
          ))}
        </ul>
      )}
      <ModalActions><span className="spacer" /><button data-icon="x" title="Close" aria-label="Close" type="button" className="btn" onClick={onClose}>Close</button></ModalActions>
    </Modal>
  );
}

/** Cleanup of one folder: choose how to look, read what is proposed, approve what you want, apply. The moves are the ordinary journaled moves, so each can be undone. */
function CleanupDialog({ mailboxId, folders, folderId, onClose, onApplied }: { mailboxId: string; folders: Folder[]; folderId: string; onClose: () => void; onApplied: (actionIds: string[], text: string) => void }) {
  const folder = folders.find((f) => f.id === folderId);
  const opts = useGet<{ canClean: boolean; ai: { ok: true; label: string } | { ok: false; reason: string } }>(`/api/mail/mailboxes/${mailboxId}/cleanup`);
  const [goal, setGoal] = useState('');
  const [rules, setRules] = useState({ unsubscribe: false, marketing: false, junk: false });
  const [useAi, setUseAi] = useState(false);
  const [step, setStep] = useState<'setup' | 'working' | 'review' | 'applying'>('setup');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  const aiOk = opts.data?.ai.ok === true;
  const any = useAi || rules.unsubscribe || rules.marketing || rules.junk;
  const label = (x: Suggestion) => x.action.type === 'trash' ? 'Deleted Items' : x.action.type === 'move' ? x.action.path : `${x.action.path} (new folder)`;
  const groups = useMemo(() => {
    const g = new Map<string, Suggestion[]>();
    for (const x of plan?.suggestions ?? []) g.set(label(x), [...(g.get(label(x)) ?? []), x]);
    return [...g.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [plan]);
  const run = async () => {
    setStep('working'); setError(null);
    try {
      const r = await api<Plan>('POST', `/api/mail/mailboxes/${mailboxId}/cleanup`, { folderId, goal, rules, ai: useAi && aiOk });
      setPlan(r); setPicked(new Set(r.suggestions.filter((x) => x.action.type !== 'trash').map((x) => x.messageId))); setStep('review');
    } catch (e) { fail(e, setError); setStep('setup'); }
  };
  const toggle = (ids: string[], on: boolean) => setPicked((c) => { const n = new Set(c); for (const i of ids) { if (on) n.add(i); else n.delete(i); } return n; });
  const apply = async () => {
    if (!plan) return; setStep('applying'); setError(null);
    const chosen = plan.suggestions.filter((x) => picked.has(x.messageId));
    const actionIds: string[] = []; let moved = 0; const problems: string[] = [];
    try {
      // new folders first, once each; a folder made since the proposal is found and used
      const made = new Map<string, string>();
      const latest = async () => (await api<{ folders: Folder[] }>('GET', `/api/mail/mailboxes/${mailboxId}/folders`)).folders;
      for (const x of chosen) {
        const nf = x.action;
        if (nf.type !== 'newFolder') continue;
        const key = `${nf.parentId ?? ''}\u0000${nf.name.toLowerCase()}`;
        if (made.has(key)) continue;
        try { made.set(key, (await api<{ folder: { id: string } }>('POST', `/api/mail/mailboxes/${mailboxId}/folders`, { parentId: nf.parentId, name: nf.name })).folder.id); }
        catch (e) {
          const have = (await latest()).find((f) => f.parentId === nf.parentId && f.name.toLowerCase() === nf.name.toLowerCase());
          if (!have) throw e; made.set(key, have.id);
        }
      }
      const trash = folders.find((f) => f.wellKnown === 'deleteditems')?.id;
      const byDest = new Map<string, string[]>();
      for (const x of chosen) {
        const a = x.action;
        const dest = a.type === 'trash' ? trash : a.type === 'move' ? a.toFolderId : made.get(`${a.parentId ?? ''}\u0000${a.name.toLowerCase()}`);
        if (!dest) { problems.push(`${x.subject || '(no subject)'}: no folder to move it to`); continue; }
        byDest.set(dest, [...(byDest.get(dest) ?? []), x.messageId]);
      }
      for (const [dest, ids] of byDest) {
        for (let i = 0; i < ids.length; i += 50) {
          const r = await api<{ results: MoveResult[] }>('POST', `/api/mail/mailboxes/${mailboxId}/move`, { messageIds: ids.slice(i, i + 50), toFolderId: dest });
          for (const x of r.results) { if (x.state === 'done') { moved++; if (x.actionId) actionIds.push(x.actionId); } else if (x.state === 'failed') problems.push(WHY[x.why ?? ''] ?? 'Microsoft refused one'); }
        }
      }
    } catch (e) { fail(e, setError); if (moved === 0) { setStep('review'); return; } }
    if (moved > 0) onApplied(actionIds, `Cleanup moved ${moved === 1 ? '1 email' : `${moved} emails`}${problems.length ? `; ${problems.length} could not be moved` : ''}.`);
    else { setError(problems[0] ?? 'Nothing was moved.'); setStep('review'); }
  };
  return (
    <Modal title={`Clean up ${folder?.name ?? 'folder'}`} onClose={onClose} dismissible={false} sharp wide>
      {error && <div className="banner err" role="alert">{error}</div>}
      {opts.error && <div className="banner err" role="alert">{opts.error}</div>}
      {(step === 'setup' || step === 'working') && (
        <div className="cleansetup">
          <p style={{ marginTop: 0 }}>PostMark looks through the newest 300 emails in this folder and <b>proposes</b> where they could go. Nothing moves until you approve it, and every move can be undone. Emails with a file or a picture inside, and unsent drafts, are never touched.</p>
          <fieldset disabled={step === 'working'} style={{ border: 0, padding: 0, margin: 0 }}>
            <label className="opt"><input type="checkbox" checked={rules.unsubscribe} onChange={(e) => setRules({ ...rules, unsubscribe: e.target.checked })} /> <span>Emails with an unsubscribe link (newsletters and promotions) to Deleted Items</span></label>
            <label className="opt"><input type="checkbox" checked={rules.marketing} onChange={(e) => setRules({ ...rules, marketing: e.target.checked })} /> <span>Emails that use marketing words (sale, promotion, discount…) to Deleted Items</span></label>
            <label className="opt"><input type="checkbox" checked={rules.junk} onChange={(e) => setRules({ ...rules, junk: e.target.checked })} /> <span>Emails with high-confidence junk signals to Deleted Items</span></label>
            <label className="opt"><input type="checkbox" checked={useAi && aiOk} disabled={!aiOk} onChange={(e) => setUseAi(e.target.checked)} /> <span>Ask {opts.data?.ai.ok ? opts.data.ai.label : 'an AI service'} to sort the rest into folders</span></label>
            {opts.data && !opts.data.ai.ok && <p className="muted small" style={{ margin: '2px 0 8px 26px' }}>{opts.data.ai.reason}</p>}
            {useAi && aiOk && <>
              <p className="muted small" style={{ margin: '2px 0 8px 26px' }}>Each email&apos;s sender, subject and the start of its preview, and your folder names, go to the service. Not the full email, never a file. The use is recorded.</p>
              <label className="f" htmlFor="pm-goal">What would you like? (optional)</label>
              <textarea id="pm-goal" value={goal} onChange={(e) => setGoal(e.target.value)} maxLength={1000} rows={3} placeholder="For example: keep anything from my accountant together, and put receipts from online shops in a Shops folder." />
            </>}
          </fieldset>
          {step === 'working' && <p className="muted" role="status">Looking through the folder. This can take a minute…</p>}
        </div>
      )}
      {(step === 'review' || step === 'applying') && plan && (
        <div className="cleanreview">
          <p style={{ marginTop: 0 }}>Looked at {plan.scanned} emails{plan.withFiles + plan.withPictures > 0 ? `, left ${plan.withFiles + plan.withPictures} with files or pictures alone` : ''}. {plan.suggestions.length === 0 ? 'Nothing to propose.' : `${plan.suggestions.length} proposed${plan.by ? `, some by ${plan.by}` : ''}. Choose what to apply.`}</p>
          {plan.notes.map((n, i) => <div key={i} className="banner warn" role="status">{n}</div>)}
          {plan.dropped > 0 && <p className="muted small">{plan.dropped} proposals were set aside because they would use a folder name Books keeps for itself.</p>}
          {groups.map(([name, items]) => {
            const ids = items.map((x) => x.messageId); const all = ids.every((i) => picked.has(i));
            return (
              <section key={name} className="cleangroup">
                <label className="cleanhead"><input type="checkbox" checked={all} disabled={step === 'applying'} onChange={(e) => toggle(ids, e.target.checked)} /> <b>{name}</b> <span className="muted small">{items.length}</span></label>
                {items.map((x) => (
                  <label key={x.messageId} className="cleanrow">
                    <input type="checkbox" checked={picked.has(x.messageId)} disabled={step === 'applying'} onChange={(e) => toggle([x.messageId], e.target.checked)} />
                    <span className="cleanwhat"><span className="cleansubj">{x.subject || '(no subject)'}</span><span className="muted small">{x.sender} · {x.by === 'ai' ? 'AI' : 'Rule'}: {x.reason}</span></span>
                  </label>
                ))}
              </section>
            );
          })}
        </div>
      )}
      <ModalActions>
        <button type="button" className="btn cancel" onClick={onClose} disabled={step === 'working' || step === 'applying'}>{step === 'review' ? 'Cancel' : 'Close'}</button><span className="spacer" />
        {(step === 'setup' || step === 'working') && <button type="button" className="btn primary" onClick={() => void run()} disabled={step === 'working' || !any || !opts.data?.canClean}>{step === 'working' ? 'Working…' : 'Look through the folder'}</button>}
        {(step === 'review' || step === 'applying') && <>
          <button data-icon="back" title="Back" aria-label="Back" type="button" className="btn" onClick={() => setStep('setup')} disabled={step === 'applying'}>Back</button>
          <button type="button" className="btn primary" onClick={() => void apply()} disabled={step === 'applying' || picked.size === 0}>{step === 'applying' ? 'Applying…' : `Apply ${picked.size} change${picked.size === 1 ? '' : 's'}`}</button>
        </>}
      </ModalActions>
    </Modal>
  );
}
