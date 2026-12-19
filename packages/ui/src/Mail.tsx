// Mail intake (PLAN.md section 15, docs/MAIL-INTAKE-PHASE-1.md), as laid out in the approved design: Review, Documents and Senders on the Ingestion page, and the mailboxes themselves under Administration.
// The screens only show what the engine says and send what the person chooses; every rule (who may approve, the 7-day hold, what a decision can
// still change) is the engine's and the database's, so a screen that gets one wrong can only be refused, never make it true.
//
// Mail screens: connect a mailbox by Microsoft device-code sign-in, the owner approves it, then what is captured from it is held, released and filed (PLAN.md section 15).
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { api, ApiFailure, downloadFile, getToken, type PublicUser } from './api.ts';
import { handOff } from './handoff.ts';
import { Combobox } from './Combobox.tsx';
import { confirmBox } from './Confirm.tsx';
import { fd } from './dates.tsx';
import { AddBtn } from './AddBtn.tsx';
import { textWidth } from './textWidth.ts';
import { Modal, ModalActions } from './Modal.tsx';
import { Err, fail, useGet } from './Sales.tsx';
import { toast } from './Toast.tsx';

// ---------------------------------------------------------------- what the engine sends
type Access = 'read_only' | 'full';
type MailboxStatus = 'waiting_approval' | 'approved' | 'needs_reconnect' | 'disconnected';
export type Mailbox = {
  id: string; address: string; displayName: string; access: Access; status: MailboxStatus; connectorId: string; connectorName: string | null; mine: boolean;
  signedInAt: string | null; needsSignIn: boolean; approvedAt: string | null; backfillFrom: string | null; lastCheckedAt: string | null; lastError: string | null; createdAt: string; held: number; filing: { waiting: number; failed: number } | null;
};
type Flag = 'none' | 'link_only' | 'foreign_currency' | 'unsupported_attachment' | 'oversize' | 'unreadable' | 'possible_duplicate' | 'body_document';
type Kind = 'invoice' | 'receipt' | 'statement' | 'unknown';
type SuggestedType = 'bill' | 'invoice' | 'statement' | 'receipt' | 'tax_form' | 'other';
const SUGGESTED: Record<SuggestedType, string> = { bill: 'a bill', invoice: 'an invoice', statement: 'a statement', receipt: 'a receipt', tax_form: 'a tax form', other: 'something else' };
type InvoiceMatch = { invoiceId: string; label: string; customerName: string; total: string; balance: string; score: number; confidence: 'strong' | 'possible'; reasons: string[] };
type Capture = {
  id: string; kind: Kind; flag: Flag; state: 'held' | 'released' | 'rejected'; heldAt: string; releaseAt: string | null; releasedAt: string | null;
  releasedBy: string | null; releasedByName: string | null; flagResolvedAt: string | null; mailbox: { id: string; address: string; access: Access };
  document: { id: string; filename: string; contentType: string; size: number } | null; fileName: string | null;
  /** For a link-only item: the host its link points to (never the rest of the link). Books does not open it. */
  linkHost?: string | null;
  /** What the plain rules think this is, and why. Advice only: the type is set by a person. */
  suggestion?: { type: SuggestedType; reasons: string[]; at: string } | null;
  /** The issued invoice a person confirmed this belongs to. */
  invoiceLink?: { invoiceId: string; label: string; linkedAt: string; linkedByName: string | null } | null;
  bankFlag: { reason: 'new_bank_details' | 'changed_bank_details'; found: string[]; confirmedAt: string | null } | null;
  statementId: string | null;
  entryDraft: { entryId: string; statementLine: { id: string; date: string } | null } | null;
  draft: { billId: string; review: 'clear' | 'needs_confirmation'; reasons: string[]; confirmedAt: string | null } | null;
  message: { id: string; senderAddress: string; senderName: string; receivedAt: string; subject: string; unverifiedSender?: boolean };
};
type Held = { mailboxId: string; bySender: { sender: string; senderName: string; trusted: boolean; items: Capture[] }[] };
type Sender = { address: string; domain: string; rule: 'trusted' | 'never'; setBy: string; setByName: string | null; setAt: string; turnedAway: number; lastTurnedAwayAt: string | null };

const KIND: Record<Kind, string> = { invoice: 'Invoice', receipt: 'Receipt', statement: 'Statement', unknown: 'Unknown' };
const FLAG: Record<Flag, string> = {
  none: '', link_only: 'Link only', foreign_currency: 'Foreign currency', unsupported_attachment: 'Unsupported file', oversize: 'Too large',
  unreadable: 'Unreadable', possible_duplicate: 'Possible duplicate', body_document: 'Email text is the document',
};
const FLAG_WHY: Record<Flag, string> = {
  none: '', link_only: 'The invoice is online, behind a link in the email. Books never opens links: open the email, download the invoice and drop it into Books.', foreign_currency: 'The amounts are not in the company currency.',
  unsupported_attachment: 'This kind of file is not kept.', oversize: 'Files over 10 MB are not kept.', unreadable: 'The file could not be read.',
  possible_duplicate: 'This may be a copy of one already captured.', body_document: 'The email text is itself the document.',
};
const ACCESS: Record<Access, string> = { read_only: 'Read only', full: 'Full access' };
const daysUntil = (iso: string) => Math.max(0, Math.ceil((Date.parse(iso) - Date.now()) / 86_400_000));
const releasesIn = (iso: string | null) => { if (!iso) return ''; const d = daysUntil(iso); return d <= 0 ? 'Releases today' : `Releases in ${d} day${d === 1 ? '' : 's'}`; };
const releasedWho = (c: Capture) => c.releasedBy === 'auto' ? 'Automatically' : c.releasedBy === 'trusted' ? 'Trusted sender' : c.releasedBy === 'linked' ? 'Repeat of a released file' : `By ${c.releasedByName ?? 'a person'}`;

// ---------------------------------------------------------------- small parts
const ICONS: Record<string, React.ReactNode> = {
  x: <path d="M6 6l12 12M18 6L6 18" />, check: <path d="M5 12.5l4.5 4.5L19 7.5" />, plus: <path d="M12 5v14M5 12h14" />,
  shield: <><path d="M12 3l7 3v5c0 5-3 8-7 10-4-2-7-5-7-10V6z" /><path d="M9 12l2 2 4-4" /></>,
  ban: <><circle cx="12" cy="12" r="9" /><path d="M5.6 5.6l12.8 12.8" /></>,
  lock: <><rect x="5" y="11" width="14" height="9" /><path d="M8 11V8a4 4 0 018 0v3" /></>,
  handover: <><circle cx="9" cy="8" r="3" /><path d="M3 20c0-3 3-5 6-5" /><path d="M15 12h6M18 9l3 3-3 3" /></>,
  unplug: <><path d="M9 4v5M15 4v5M7 9h10v3a5 5 0 01-10 0z" /><path d="M12 17v4" /></>,
  signin: <><rect x="3" y="3" width="8.5" height="8.5" fill="#f25022" stroke="none" /><rect x="12.5" y="3" width="8.5" height="8.5" fill="#7fba00" stroke="none" /><rect x="3" y="12.5" width="8.5" height="8.5" fill="#00a4ef" stroke="none" /><rect x="12.5" y="12.5" width="8.5" height="8.5" fill="#ffb900" stroke="none" /></>,
  refresh: <><path d="M20 12a8 8 0 10-2.3 5.7" /><path d="M20 5v5h-5" /></>,
  pencil: <><path d="M4 20h4L19 9l-4-4L4 16z" /><path d="M13.5 6.5l4 4" /></>,
  trash: <><path d="M4 7h16" /><path d="M9 7V4h6v3" /><path d="M6 7l1 13h10l1-13" /><path d="M10 11v5M14 11v5" /></>,
  swap: <><path d="M7 7h13M16 3l4 4-4 4" /><path d="M17 17H4M8 13l-4 4 4 4" /></>, chev: <path d="M6 9l6 6 6-6" />,
  download: <><path d="M12 4v11M7 11l5 5 5-5" /><path d="M5 20h14" /></>,
};
/** A button that is only a picture. It says what it does to a screen reader, and in a small label when hovered or focused. Secondary ones show no border until hovered. */
function IconBtn({ icon, label, onClick, kind, disabled, pressed, turned }: { icon: keyof typeof ICONS; label: string; onClick?: () => void; kind?: 'primary' | 'danger'; disabled?: boolean; pressed?: boolean; turned?: boolean }) {
  return (
    <button type="button" className={'btn ib' + (kind ? ' ' + kind : '') + (pressed ? ' pressed' : '')} aria-label={label} aria-pressed={pressed} data-tip={label} disabled={disabled} onClick={onClick}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={turned ? { transform: 'rotate(180deg)' } : undefined}>{ICONS[icon]}</svg>
    </button>
  );
}
const Chip = ({ tone, children }: { tone?: 'ok' | 'warn' | 'bad' | 'info'; children: React.ReactNode }) => <span className={'chip mailchip' + (tone ? ' ' + tone : '')}>{children}</span>;
const statusChip = (m: Mailbox) =>
  m.status === 'approved' ? <Chip tone="ok">Approved</Chip> : m.status === 'waiting_approval' ? (m.needsSignIn ? <Chip tone="warn">Sign-in needed</Chip> : <Chip tone="warn">Waiting for approval</Chip>)
  : m.status === 'needs_reconnect' ? <Chip tone="bad">Sign in again</Chip> : <Chip>Disconnected</Chip>;

/** Keeps an element to the height left below it, so the tables inside it scroll and the page itself does not. */
function useFillHeight() {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current; if (!el) return;
    const measure = () => {
      const main = el.closest('main') ?? document.body;
      const bottom = parseFloat(getComputedStyle(main).paddingBottom) || 0;
      const top = el.getBoundingClientRect().top + window.scrollY;
      el.style.height = `${Math.max(320, window.innerHeight - top - bottom)}px`;
    };
    measure(); window.addEventListener('resize', measure);
    const ro = new ResizeObserver(measure); ro.observe(document.body);
    return () => { window.removeEventListener('resize', measure); ro.disconnect(); };
  });
  return ref;
}

/** One company's tab. Several companies open at once (Phase 1.5) will add more tabs beside it, each showing only its own mail. */
function CompanyTabs({ name, count }: { name: string; count?: number }) {
  return (
    <div className="mailtabs" role="tablist" aria-label="Company">
      <button type="button" role="tab" aria-selected="true" className="on">{name}{count !== undefined && <Chip tone={count > 0 ? 'info' : undefined}>{count}</Chip>}</button>
    </div>
  );
}

/** Which of the person's mailboxes a screen is showing: the address, and a switch when there is more than one. */
function MailboxPick({ mailboxes, value, onChange }: { mailboxes: Mailbox[]; value: string; onChange: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const cur = mailboxes.find((m) => m.id === value);
  return (
    <span className="row" style={{ gap: 6 }}>
      <Chip>{cur?.address ?? 'No mailbox'}</Chip>
      {mailboxes.length > 1 && <IconBtn icon="swap" label="Change mailbox" onClick={() => setOpen(!open)} pressed={open} />}
      {open && <Combobox aria-label="Mailbox" value={value} onChange={(v) => { onChange(v); setOpen(false); }}>{mailboxes.map((m) => <option key={m.id} value={m.id}>{m.address}</option>)}</Combobox>}
    </span>
  );
}

// ---------------------------------------------------------------- the screen
const KIND_OPTIONS = [{ value: '', label: 'All kinds' }, { value: 'invoice', label: 'Invoices' }, { value: 'receipt', label: 'Receipts' }, { value: 'statement', label: 'Statements' }, { value: 'unknown', label: 'Unknown' }];
type MailTab = 'review' | 'documents' | 'senders';
export function MailScreen({ me, companyName, onChanged, go }: { me: PublicUser; companyName: string; onChanged: () => void; go: (tab: string, params?: unknown) => void }) {
  const owner = me.role === 'owner';
  const connects = owner || me.connector;
  const seesDocs = owner || me.role === 'bookkeeper';
  const [tab, setTab] = useState<MailTab>(connects ? 'review' : 'documents');
  const boxes = useGet<Mailbox[]>(connects ? '/api/mail/mailboxes' : null);
  const docs = useGet<Capture[]>(seesDocs ? '/api/mail/documents' : null);
  const live = (boxes.data ?? []).filter((m) => m.status !== 'disconnected');
  const held = live.reduce((a, m) => a + m.held, 0);
  const usable = live.filter((m) => m.status === 'approved' || m.status === 'needs_reconnect'); // a mailbox still waiting for approval has nothing to review or decide
  const changed = () => { boxes.reload(); docs.reload(); onChanged(); };
  const tabs: [MailTab, string, number | null][] = [
    ...(connects ? [['review', 'Review', held]] as [MailTab, string, number | null][] : []),
    ...(seesDocs ? [['documents', 'Documents', docs.data?.length ?? null]] as [MailTab, string, number | null][] : []),
    ...(connects ? [['senders', 'Senders', null]] as [MailTab, string, number | null][] : []),
  ];
  return (
    <div className="mail">
      <div className="mailpagetabs tabs" role="tablist" aria-label="Ingestion">
        {tabs.map(([t, text, n]) => (
          <button key={t} type="button" role="tab" aria-selected={tab === t} className={tab === t ? 'on' : ''} onClick={() => setTab(t)}>
            {text}{n !== null && n > 0 && <Chip tone={t === 'review' ? 'info' : undefined}>{t === 'review' ? `${n} held` : n}</Chip>}
          </button>
        ))}
      </div>
      {boxes.error && <Err msg={boxes.error} />}
      {tab === 'review' && connects && <Review companyName={companyName} boxes={usable} held={held} onChanged={changed} />}
      {tab === 'documents' && seesDocs && <Documents companyName={companyName} items={docs.data} error={docs.error} onChanged={changed} go={go} />}
      {tab === 'senders' && connects && <Senders boxes={usable} />}
    </div>
  );
}

// ---------------------------------------------------------------- Mailboxes (a page under Administration)
/** Connecting, approving, signing in and disconnecting mailboxes: the Administration page for the owner and for people who may connect one. */
export function MailboxesScreen({ me, onChanged }: { me: PublicUser; onChanged: () => void }) {
  const boxes = useGet<Mailbox[]>('/api/mail/mailboxes');
  return <div className="mail">{boxes.error && <Err msg={boxes.error} />}<Mailboxes me={me} boxes={boxes.data} onChanged={() => { boxes.reload(); onChanged(); }} /></div>;
}
/** What Microsoft or the company file last stopped a check on, in plain words (the engine keeps only a short code, never an address). */
const CHECK_PROBLEM: Record<string, string> = {
  encryption_needed: 'This company file is not encrypted, so no mail is captured. Switch on encryption on the Company screen.',
  microsoft_unreachable: 'Microsoft could not be reached. Books tries again at the next check.',
  microsoft_busy: 'Microsoft asked Books to slow down. It tries again shortly.',
  microsoft_refused: 'Microsoft refused the last check. If this keeps happening, sign in again.',
  microsoft_error: 'Microsoft gave an answer Books could not use. It tries again at the next check.',
  microsoft_forbidden: 'Microsoft did not allow Books to move mail. Sign in again with full access.',
};
type CheckResult = { status: 'done' | 'more' | 'busy' | 'waiting' | 'failed' | 'stopped'; why?: string; messages: number; captured: number; skipped: number; filed: number; filingFailed: number };
const checkedAt = (iso: string) => { const d = new Date(iso); return `${fd(iso.slice(0, 10))} ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`; };

function Mailboxes({ me, boxes, onChanged }: { me: PublicUser; boxes: Mailbox[] | null; onChanged: () => void }) {
  const [dialog, setDialog] = useState<{ kind: 'connect' } | { kind: 'approve' | 'access' | 'handover' | 'signin'; box: Mailbox } | null>(null);
  const owner = me.role === 'owner';
  const [checking, setChecking] = useState<string | null>(null);
  const checkNow = async (m: Mailbox) => {
    setChecking(m.id);
    try {
      const r = await api<CheckResult>('POST', `/api/mail/mailboxes/${m.id}/check`, {});
      if (r.status === 'done' && r.filingFailed > 0) toast(`${r.filingFailed} ${r.filingFailed === 1 ? 'move' : 'moves'} in the mailbox failed. The next check tries again.`, 'warn');
      else if (r.status === 'done') toast(r.captured > 0 ? `${r.captured} new ${r.captured === 1 ? 'item' : 'items'} captured and held for review.` : 'Checked. Nothing new.');
      else if (r.status === 'more') toast(`${r.captured} new ${r.captured === 1 ? 'item' : 'items'} so far. The rest of the mailbox carries on at the next check.`);
      else if (r.status === 'busy') toast('A check of this mailbox is already running.');
      else if (r.status === 'waiting') toast('Microsoft asked Books to wait. It tries again shortly.', 'warn');
      else if (r.status === 'failed') toast(CHECK_PROBLEM[r.why ?? ''] ?? 'The check did not finish.', 'warn');
      else toast('This mailbox is not approved.', 'warn');
      onChanged();
    } catch (e) { toast(e instanceof ApiFailure ? e.message : 'Something went wrong.', 'warn'); } finally { setChecking(null); }
  };
  const run = async (fn: () => Promise<unknown>, done: string) => { try { await fn(); toast(done); onChanged(); } catch (e) { toast(e instanceof ApiFailure ? e.message : 'Something went wrong.', 'warn'); } };
  const disconnect = async (m: Mailbox, word: 'Disconnect' | 'Decline') => {
    const text = word === 'Decline' ? `Decline ${m.address}? Nothing will be captured from it, and it is disconnected.` : `Disconnect ${m.address}? Capture stops. What was already captured stays, and held items go to the owner.`;
    if (await confirmBox(text, { label: word, danger: true })) await run(() => api('POST', `/api/mail/mailboxes/${m.id}/disconnect`, {}), `${m.address} is disconnected.`);
  };
  const shown = (boxes ?? []).filter((m) => m.status !== 'disconnected');
  return (
    <>
      <div className="mailhead"><h1>Mailboxes</h1><span className="spacer" /><AddBtn noun="Mailbox" onClick={() => setDialog({ kind: 'connect' })} /></div>
      <p className="muted mailsub">Books reads these mailboxes to find invoices, receipts and statements. Nothing is captured until the owner approves a mailbox, and sign-in details stay on the hub computer, never in the company file.</p>
      {boxes === null && <span className="muted">Loading…</span>}
      {boxes && shown.length === 0 && <div className="card mailempty"><b>No mailbox is connected yet.</b><p className="muted" style={{ margin: '4px 0 0' }}>Use + Mailbox to sign in with Microsoft. The owner approves it before anything is captured.</p></div>}
      {shown.map((m) => (
        <div key={m.id} className="card mailbox">
          <div className="row">
            <b className="mailaddr">{m.address}</b>{statusChip(m)}<Chip>{ACCESS[m.access]}</Chip>
            <span className="spacer" />
            {m.status === 'waiting_approval' && m.needsSignIn && (m.mine || owner) && <IconBtn icon="signin" label="Sign in with Microsoft" kind="primary" onClick={() => setDialog({ kind: 'signin', box: m })} />}
            {m.status === 'waiting_approval' && owner && <><IconBtn icon="x" label="Decline" kind="danger" onClick={() => disconnect(m, 'Decline')} /><IconBtn icon="check" label={m.needsSignIn ? 'Waiting for the connector to sign in' : `Approve ${m.access === 'full' ? 'full access' : 'read only access'}`} kind="primary" disabled={m.needsSignIn} onClick={() => setDialog({ kind: 'approve', box: m })} /></>}
            {m.status === 'waiting_approval' && !owner && <IconBtn icon="x" label="Withdraw the request" kind="danger" onClick={() => disconnect(m, 'Decline')} />}
            {m.status === 'approved' && <>{(m.mine || owner) && <IconBtn icon="refresh" label={checking === m.id ? 'Checking…' : 'Check for new mail now'} disabled={checking !== null} onClick={() => checkNow(m)} />}<IconBtn icon="lock" label="Change access" onClick={() => setDialog({ kind: 'access', box: m })} />{!owner && <IconBtn icon="handover" label="Hand over to the owner" onClick={() => setDialog({ kind: 'handover', box: m })} />}<IconBtn icon="unplug" label="Disconnect" kind="danger" onClick={() => disconnect(m, 'Disconnect')} /></>}
            {m.status === 'needs_reconnect' && <>{(m.mine || owner) && <IconBtn icon="signin" label="Sign in again" kind="primary" onClick={() => setDialog({ kind: 'signin', box: m })} />}<IconBtn icon="unplug" label="Disconnect" kind="danger" onClick={() => disconnect(m, 'Disconnect')} /></>}
          </div>
          <div className="muted small mailmeta">
            <span>Connected by {m.mine ? 'you' : (m.connectorName ?? 'someone')}</span>
            {m.approvedAt && <span>Approved {fd(m.approvedAt.slice(0, 10))}</span>}
            {m.backfillFrom && <span>{m.status === 'approved' ? 'Taking' : 'Took'} mail from {fd(m.backfillFrom)}</span>}
            {m.status === 'waiting_approval' && <span>Asked {fd(m.createdAt.slice(0, 10))}</span>}
            {m.status === 'approved' && <span>{m.lastCheckedAt ? `Checked ${checkedAt(m.lastCheckedAt)}` : 'Not checked yet'}</span>}
          </div>
          {m.status === 'waiting_approval' && m.needsSignIn && <div className="banner warn small">{m.signedInAt ? 'The level of access changed, so Microsoft must be asked again.' : 'Microsoft has not confirmed this mailbox yet.'} {(m.mine || owner) ? 'Use the sign-in button, then the owner can approve it.' : 'The connector needs to sign in before you can approve it.'}</div>}
          {m.status === 'waiting_approval' && m.access === 'full' && <div className="banner warn small">Full access means Books may move mail into Invoices, Receipts and Statements folders in this mailbox. Every move can be undone. Approve only if you want that.</div>}
          {m.status === 'waiting_approval' && owner && m.access === 'read_only' && <div className="muted small">Read only: Books can read mail but never moves or changes anything.</div>}
          {m.status === 'needs_reconnect' && <div className="banner err small">The saved sign-in stopped working. Nothing new is captured until someone signs in again. What was already captured is untouched.</div>}
          {m.status === 'approved' && m.lastError && CHECK_PROBLEM[m.lastError] && <div className="banner warn small" role="status">{CHECK_PROBLEM[m.lastError]}</div>}
          {m.status === 'approved' && !m.lastCheckedAt && !m.lastError && <div className="muted small">The first check runs within 15 minutes. Use the refresh button to check now.</div>}
          {m.status === 'approved' && m.filing && (m.filing.waiting > 0 || m.filing.failed > 0) && <div className="muted small" role="status">{m.filing.waiting > 0 && `${m.filing.waiting} ${m.filing.waiting === 1 ? 'email is' : 'emails are'} waiting to be filed. `}{m.filing.failed > 0 && `${m.filing.failed} ${m.filing.failed === 1 ? 'move' : 'moves'} in the mailbox failed. A check tries again.`}</div>}
          {m.status === 'approved' && m.held > 0 && <div className="row"><Chip tone="info">{m.held} held for review</Chip><span className="muted small">Items wait 7 days for the connector, then go to bookkeepers automatically.</span></div>}
        </div>
      ))}
      {dialog?.kind === 'connect' && <SignInDialog onClose={() => setDialog(null)} onDone={() => { setDialog(null); onChanged(); }} />}
      {dialog?.kind === 'signin' && <SignInDialog box={dialog.box} onClose={() => setDialog(null)} onDone={() => { setDialog(null); onChanged(); }} />}
      {dialog?.kind === 'approve' && <ApproveDialog box={dialog.box} onClose={() => setDialog(null)} onDone={() => { setDialog(null); onChanged(); }} />}
      {dialog?.kind === 'access' && <AccessDialog box={dialog.box} onClose={() => setDialog(null)} onDone={() => { setDialog(null); onChanged(); }} />}
      {dialog?.kind === 'handover' && <HandOverDialog box={dialog.box} onClose={() => setDialog(null)} onDone={() => { setDialog(null); onChanged(); }} />}
      <div className="card mailnote small">
        <b>Who may connect a mailbox</b>
        <p className="muted" style={{ margin: '4px 0 0' }}>Owners always may. Anyone else needs the connector right, which the owner gives on the Users screen.</p>
      </div>
    </>
  );
}

function AccessChoice({ value, onChange, disabled }: { value: Access; onChange: (a: Access) => void; disabled?: Access }) {
  const opt = (a: Access, text: string) => (
    <label className={'accessopt' + (value === a ? ' on' : '')}>
      <input type="radio" name="mail-access" checked={value === a} disabled={disabled === a} onChange={() => onChange(a)} /><span><b>{ACCESS[a]}</b><span className="muted small">{text}</span></span>
    </label>
  );
  return <div className="accesschoice">{opt('read_only', 'Books can read mail. It never moves or changes anything. Recommended to start.')}{opt('full', 'Books can also move captured mail into folders it creates, with undo. The owner approves this separately.')}</div>;
}

type SignInStart = { id: string; userCode: string; verificationUri: string; expiresInSeconds: number; intervalSeconds: number };
/**
 * Microsoft sign-in by device code (MI-1): the person types a short code on microsoft.com in their own browser, and Books never sees their password. Without
 * `box` this connects a new mailbox at the chosen access; with it, the same mailbox is signed in again at its own access.
 */
function SignInDialog({ box, onClose, onDone }: { box?: Mailbox; onClose: () => void; onDone: () => void }) {
  const [copied, setCopied] = useState(false);
  const [access, setAccess] = useState<Access>('read_only');
  const [start, setStart] = useState<SignInStart | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ended, setEnded] = useState<'declined' | 'expired' | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const begin = async () => {
    if (busy) return; setBusy(true); setError(null); setEnded(null);
    try { const s = await api<SignInStart>('POST', '/api/mail/signins', { access: box?.access ?? access, ...(box ? { mailboxId: box.id } : {}) }); if (alive.current) setStart(s); }
    catch (e) { fail(e, setError); }
    finally { setBusy(false); }
  };
  useEffect(() => {
    if (!start) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      if (!alive.current) return;
      try {
        const r = await api<{ status: 'pending' | 'declined' | 'expired' | 'done'; mailbox?: Mailbox }>('POST', `/api/mail/signins/${start.id}/check`, {});
        if (!alive.current) return;
        if (r.status === 'done') { toast(box ? `${box.address} is signed in.` : r.mailbox?.status === 'waiting_approval' ? `${r.mailbox.address} is signed in and waits for the owner.` : 'Signed in.'); onDone(); return; }
        if (r.status === 'declined' || r.status === 'expired') { setStart(null); setEnded(r.status); return; }
      } catch (e) { if (alive.current) { setStart(null); fail(e, setError); } return; }
      timer = setTimeout(tick, start.intervalSeconds * 1000 + 500);
    };
    timer = setTimeout(tick, start.intervalSeconds * 1000 + 500);
    return () => clearTimeout(timer);
  }, [start]); // eslint-disable-line react-hooks/exhaustive-deps
  const level = box?.access ?? access;
  return (
    <Modal title={box ? `Sign in to ${box.address}` : 'Connect a mailbox'} onClose={onClose} dismissible={false} sharp>
      {error && <div className="banner err" role="alert">{error}</div>}
      {ended && <div className="banner err" role="alert">{ended === 'declined' ? 'The sign-in was declined on Microsoft\'s page.' : 'The code ran out before the sign-in finished.'} Start again to get a new code.</div>}
      {!start ? (
        <>
          {!box && <>
            <label className="f">Access</label>
            <AccessChoice value={access} onChange={setAccess} />
          </>}
          {box && <p style={{ marginTop: 0 }}>Sign in as <b>{box.address}</b> with <b>{ACCESS[box.access].toLowerCase()}</b> access. Signing in as another account is refused.</p>}
          <p className="muted small">You sign in on Microsoft&apos;s own page, in your own browser. Books never sees your password, and the sign-in stays on the hub computer, never in the company file. Books asks Microsoft only for {level === 'full' ? 'reading and organizing mail' : 'reading mail'}.</p>
          {!box && <p className="muted small" style={{ marginBottom: 0 }}>The owner can see this mailbox once it is connected, and each time they look is written to the audit trail. Mail is taken from the start of the fiscal year in which the owner approves it. Older mail is never read.</p>}
        </>
      ) : (
        <div className="signincode">
          <p style={{ marginTop: 0 }}>1. Open <a href={start.verificationUri} target="_blank" rel="noopener noreferrer">{start.verificationUri.replace(/^https:\/\//, '')}</a> in your browser.</p>
          <p>2. Type this code and sign in with the mailbox{box ? ` ${box.address}` : ''}:</p>
          <div className="codeRow">
            <div className="usercode" aria-label="Sign-in code">{start.userCode}</div>
            <button type="button" className="btn ib" data-tip={copied ? 'Copied' : 'Copy code'} aria-label="Copy the sign-in code" onClick={() => { navigator.clipboard.writeText(start.userCode).then(() => { setCopied(true); setTimeout(() => setCopied(false), 2000); }, () => toast('Could not copy. Select the code and copy it by hand.', 'warn')); }}>
              {copied
                ? <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 12l5 5 9-10" /></svg>
                : <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" /><path d="M5 15V5h10" /></svg>}
            </button>
          </div>
          <p className="muted small" style={{ marginBottom: 0 }} role="status">Waiting for you to finish on Microsoft&apos;s page. The code works for {Math.round(start.expiresInSeconds / 60)} minutes.</p>
        </div>
      )}
      <ModalActions>
        <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose}>Cancel</button><span className="spacer" />
        {!start && <button type="button" className="btn primary" onClick={() => void begin()} disabled={busy}>{busy ? 'Asking Microsoft…' : 'Sign in with Microsoft'}</button>}
      </ModalActions>
    </Modal>
  );
}

function ApproveDialog({ box, onClose, onDone }: { box: Mailbox; onClose: () => void; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); try { await api('POST', `/api/mail/mailboxes/${box.id}/approve`, {}); toast(`${box.address} is approved.`); onDone(); } catch (e) { fail(e, setError); setBusy(false); } };
  return (
    <Modal title={`Approve ${box.address}`} onClose={onClose} dismissible={false} sharp>
      {error && <div className="banner err" role="alert">{error}</div>}
      <p style={{ marginTop: 0 }}>Connected by <b>{box.connectorName ?? 'someone'}</b> with <b>{ACCESS[box.access].toLowerCase()}</b> access.</p>
      <div className="banner warn small">By approving, Books will start reading this mailbox about every 15 minutes and keep the invoices, receipts and statements it finds. You can disconnect it at any time.</div>
      <p className="muted small" style={{ marginBottom: 0 }}>Items wait up to 7 days for the connector to review them before bookkeepers see them. You can read held items too, and each time you do it is written to the audit trail.</p>
      <ModalActions><button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button><span className="spacer" /><button type="button" className="btn primary" onClick={go} disabled={busy}>Approve</button></ModalActions>
    </Modal>
  );
}

/** The type a person gives what they confirm. Books never guesses one (decided 2026-12-13). */
type PickKind = 'invoice' | 'receipt' | 'statement';
const PICK_KINDS: { kind: PickKind; label: string; folder: string }[] = [
  { kind: 'invoice', label: 'Invoice', folder: 'Invoices' }, { kind: 'receipt', label: 'Receipt', folder: 'Receipts' }, { kind: 'statement', label: 'Statement', folder: 'Statements' },
];
/** What the plain rules think a capture is, and why. A suggestion only: it never sets the type, and a person who has set the type no longer sees it. */
function Suggestion({ c }: { c: Capture }) {
  const s = c.suggestion;
  if (!s || c.kind !== 'unknown' || s.type === 'other') return null;
  return <div className="muted small" data-testid="suggestion"><span title={s.reasons.join('; ')}>Looks like {SUGGESTED[s.type]}</span> (a suggestion, not a decision). Why: {s.reasons.join('; ')}.</div>;
}

/** Which issued invoice a mail or document belongs to: the program suggests, with its reasons, and a person confirms. Nothing is posted by linking. */
function InvoiceMatchDialog({ c, onClose, onDone }: { c: Capture; onClose: () => void; onDone: (message: string) => void }) {
  const [matches, setMatches] = useState<InvoiceMatch[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { let live = true; api<{ matches: InvoiceMatch[] }>('POST', `/api/mail/captures/${c.id}/invoice-suggestions`, {}).then((r) => { if (live) setMatches(r.matches); }).catch((e) => { if (live) { fail(e, setError); setMatches([]); } }); return () => { live = false; }; }, [c.id]);
  const link = async (m: InvoiceMatch) => { setBusy(true); setError(null); try { await api('POST', `/api/mail/captures/${c.id}/link-invoice`, { invoiceId: m.invoiceId }); onDone(`Linked to invoice ${m.label}.`); } catch (e) { fail(e, setError); setBusy(false); } };
  const unlink = async () => { setBusy(true); setError(null); try { await api('POST', `/api/mail/captures/${c.id}/unlink-invoice`, {}); onDone('The link was taken away.'); } catch (e) { fail(e, setError); setBusy(false); } };
  return (
    <Modal title="Match to an invoice" onClose={onClose} dismissible={false} sharp>
      {error && <div className="banner err" role="alert">{error}</div>}
      <p style={{ marginTop: 0 }}>Books looked at the email and the file for an invoice number, an amount and a customer. These are suggestions: nothing is linked until you choose one, and linking posts nothing and changes no balance.</p>
      {c.invoiceLink && <p><Chip tone="ok">Linked to {c.invoiceLink.label}</Chip> <button type="button" className="linkbtn small" disabled={busy} onClick={unlink}>Take the link away</button></p>}
      {matches === null && <p className="muted">Looking…</p>}
      {matches !== null && matches.length === 0 && <p className="muted" data-testid="no-matches">No issued invoice looks like this. Nothing was found that matches a number, an amount or a customer.</p>}
      {matches !== null && matches.length > 0 && (
        <table className="mailtable"><thead><tr><th>Invoice</th><th>Customer</th><th>Why it looks like a match</th><th><span className="sronly">Action</span></th></tr></thead>
          <tbody>{matches.map((m) => (
            <tr key={m.invoiceId}>
              <td><b>{m.label}</b><div className="muted small">Total {m.total}, open {m.balance}</div></td>
              <td>{m.customerName}</td>
              <td><Chip tone={m.confidence === 'strong' ? 'ok' : 'info'}>{m.confidence === 'strong' ? 'Strong' : 'Possible'}</Chip> {m.reasons.join('; ')}</td>
              <td><button type="button" className="btn" disabled={busy || !!c.invoiceLink} aria-label={`Link to invoice ${m.label}`} onClick={() => link(m)}>Link</button></td>
            </tr>))}</tbody></table>
      )}
      <ModalActions>
        <button data-icon="x" title="Close" aria-label="Close" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Close</button><span className="spacer" />
      </ModalActions>
    </Modal>
  );
}

function TypeDialog({ title, intro, full, optional, action, onClose, onSubmit }: {
  title: string; intro: string; full: boolean; optional?: boolean; action: string; onClose: () => void; onSubmit: (kind: PickKind | null) => Promise<void>;
}) {
  const [kind, setKind] = useState<PickKind | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); setError(null); try { await onSubmit(kind); } catch (e) { fail(e, setError); setBusy(false); } };
  return (
    <Modal title={title} onClose={onClose} dismissible={false} sharp>
      {error && <div className="banner err" role="alert">{error}</div>}
      <p style={{ marginTop: 0 }}>{intro}</p>
      <div role="radiogroup" aria-label="Type" className="typepick">
        {PICK_KINDS.map((k) => (
          <label key={k.kind} className={`opt${kind === k.kind ? ' on' : ''}`}>
            <input type="radio" name="kind" checked={kind === k.kind} onChange={() => setKind(k.kind)} />
            <span><b>{k.label}</b>{full && <span className="muted small"> — the email goes to {k.folder}</span>}</span>
          </label>
        ))}
      </div>
      <p className="muted small" style={{ marginBottom: 0 }}>{full ? 'Books moves the email into that folder under your Inbox, and never changes anything else about it. Flagged items stay in Needs attention until they are marked done.' : 'This mailbox is read only, so no mail is moved. The type is kept as a record.'}</p>
      <ModalActions>
        <button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button><span className="spacer" />
        {optional && <button type="button" className="btn" onClick={() => { setBusy(true); setError(null); onSubmit(null).catch((e) => { fail(e, setError); setBusy(false); }); }} disabled={busy}>{action} without a type</button>}
        <button type="button" className="btn primary" onClick={go} disabled={busy || kind === null}>{action}</button>
      </ModalActions>
    </Modal>
  );
}

function AccessDialog({ box, onClose, onDone }: { box: Mailbox; onClose: () => void; onDone: () => void }) {
  const other: Access = box.access === 'full' ? 'read_only' : 'full';
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); try { await api('POST', `/api/mail/mailboxes/${box.id}/access`, { access: other }); toast('Access changed. Sign in again, then the owner approves it.'); onDone(); } catch (e) { fail(e, setError); setBusy(false); } };
  return (
    <Modal title="Change access" onClose={onClose} dismissible={false} sharp>
      {error && <div className="banner err" role="alert">{error}</div>}
      <p style={{ marginTop: 0 }}>{box.address} is <b>{ACCESS[box.access].toLowerCase()}</b>. Switching to <b>{ACCESS[other].toLowerCase()}</b> pauses capture until you sign in again with Microsoft at the new level and the owner approves it.</p>
      <div className="banner warn small">Nothing is captured in between, and nothing already captured changes.</div>
      <ModalActions><button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button><span className="spacer" /><button type="button" className="btn primary" onClick={go} disabled={busy}>Change access</button></ModalActions>
    </Modal>
  );
}

function HandOverDialog({ box, onClose, onDone }: { box: Mailbox; onClose: () => void; onDone: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const go = async () => { setBusy(true); try { await api('POST', `/api/mail/mailboxes/${box.id}/hand-over`, {}); toast(`${box.address} now belongs to the owner.`); onDone(); } catch (e) { fail(e, setError); setBusy(false); } };
  return (
    <Modal title="Hand over to the owner" onClose={onClose} dismissible={false} sharp>
      {error && <div className="banner err" role="alert">{error}</div>}
      <p style={{ margin: 0 }}>You will no longer look after <b>{box.address}</b>. The owner takes over, capture keeps running, and what is held starts its 7 days again.</p>
      <ModalActions><button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button><span className="spacer" /><button type="button" className="btn danger" onClick={go} disabled={busy}>Hand over</button></ModalActions>
    </Modal>
  );
}

// ---------------------------------------------------------------- Review
function Review({ companyName, boxes, held, onChanged }: { companyName: string; boxes: Mailbox[]; held: number; onChanged: () => void }) {
  const [boxId, setBoxId] = useState('');
  useEffect(() => { if (!boxes.some((m) => m.id === boxId)) setBoxId(boxes.find((m) => m.status === 'approved')?.id ?? boxes[0]?.id ?? ''); }, [boxes, boxId]);
  const data = useGet<Held>(boxId ? `/api/mail/mailboxes/${boxId}/held` : null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [error, setError] = useState<string | null>(null);
  useEffect(() => { setOpen({}); setPicked(new Set()); }, [boxId]);
  const fill = useFillHeight();
  const groups = data.data?.bySender ?? [];
  const after = (msg: string) => { setPicked(new Set()); toast(msg); data.reload(); onChanged(); };
  const act = async (fn: () => Promise<unknown>, msg: string) => { setError(null); try { await fn(); after(msg); } catch (e) { fail(e, setError); } };
  const [typing, setTyping] = useState<string[] | null>(null);
  const fullBox = boxes.find((m) => m.id === boxId)?.access === 'full';
  const confirm = (ids: string[]) => setTyping(ids);
  const reject = (ids: string[], neverSender?: string) => act(() => api('POST', `/api/mail/mailboxes/${boxId}/reject`, { ids, neverSender }), `${ids.length} marked not financial${neverSender ? `, and ${neverSender} is never captured` : ''}.`);
  const trust = (sender: string) => act(() => api('POST', `/api/mail/mailboxes/${boxId}/senders`, { address: sender, rule: 'trusted' }), `${sender} is trusted: its future mail skips the hold.`);
  const toggle = (id: string) => setPicked((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const pickedBySender = useMemo(() => groups.map((g) => ({ g, ids: g.items.filter((i) => picked.has(i.id)).map((i) => i.id) })).filter((x) => x.ids.length > 0), [groups, picked]);
  const pickedIds = pickedBySender.flatMap((x) => x.ids);
  const rejectNever = async () => { setError(null); try { for (const x of pickedBySender) await api('POST', `/api/mail/mailboxes/${boxId}/reject`, { ids: x.ids, neverSender: x.g.sender }); after(`${pickedIds.length} marked not financial, and ${pickedBySender.length === 1 ? pickedBySender[0]!.g.sender : 'those senders'} never captured.`); } catch (e) { fail(e, setError); data.reload(); onChanged(); } };
  return (
    <>
      <div className="mailhead"><h1>Review held items</h1></div>
      <p className="muted mailsub">New captures wait here for you. Confirm what is financial and it goes to the bookkeepers; anything you leave is released automatically after 7 days. Only the items you choose are touched. Each company keeps its own mailboxes, senders and held items, and mail is captured for every company all the time, not only the one open here.</p>
      <CompanyTabs name={companyName} count={held} />
      {typing && <TypeDialog title="Confirm as" intro={`${typing.length === 1 ? 'What is this item?' : `What are these ${typing.length} items?`} Choose a type. Books does not guess.`} full={!!fullBox} action={`Confirm ${typing.length}`} onClose={() => setTyping(null)}
        onSubmit={async (kind) => { await api('POST', `/api/mail/mailboxes/${boxId}/confirm`, { ids: typing, kind }); setTyping(null); after(`${typing.length} confirmed as ${kind}${typing.length === 1 ? '' : 's'} and sent to the bookkeepers.`); }} />}
      {boxes.length === 0 ? <div className="card mailempty"><b>No mailbox is connected.</b><p className="muted" style={{ margin: '4px 0 0' }}>Connect one under Administration, Mailboxes.</p></div> : (
        <div ref={fill} className="mailpane">
          <div className="row"><MailboxPick mailboxes={boxes} value={boxId} onChange={setBoxId} /><span className="spacer" /><span className="muted small">{boxes.find((m) => m.id === boxId)?.mine ? 'You are the connector of this mailbox' : `Connected by ${boxes.find((m) => m.id === boxId)?.connectorName ?? 'someone'}`}</span></div>
          <Err msg={error ?? data.error} />
          <div className="mailscroll">
            {data.data && groups.length === 0 && <div className="card mailempty"><b>Nothing is waiting for you</b><p className="muted" style={{ margin: '4px 0 0' }}>New captures will appear here.</p></div>}
            {groups.map((g) => {
              const isOpen = !!open[g.sender];
              return (
                <div key={g.sender} className="card mailgroup">
                  <div className="row mailgrouphead">
                    <div><b>{g.senderName || g.sender}</b> {g.senderName && <span className="muted">{g.sender}</span>} {g.trusted && <Chip tone="ok">Trusted</Chip>} {g.items.some((i) => i.message.unverifiedSender) && <Chip tone="warn">Unverified sender</Chip>}<div className="muted small">{g.items.length} held</div></div>
                    <span className="spacer" />
                    <IconBtn icon="chev" label={isOpen ? 'Hide items' : 'Show items'} turned={isOpen} onClick={() => setOpen({ ...open, [g.sender]: !isOpen })} />
                    <IconBtn icon="ban" label="Not financial" onClick={() => reject(g.items.map((i) => i.id))} />
                    {!g.trusted && <IconBtn icon="shield" label="Trust this sender" onClick={() => trust(g.sender)} />}
                    <IconBtn icon="check" label={`Confirm all ${g.items.length}`} kind="primary" onClick={() => confirm(g.items.map((i) => i.id))} />
                  </div>
                  {isOpen && (
                    <table className="mailtable">
                      <thead><tr><th style={{ width: 34 }}><span className="sronly">Choose</span></th><th>Document</th><th>Kind</th><th>Email subject</th><th>Received, releases</th></tr></thead>
                      <tbody>
                        {g.items.map((c) => (
                          <tr key={c.id}>
                            <td><input type="checkbox" aria-label={`Choose ${c.document?.filename ?? c.fileName ?? c.message.subject}`} checked={picked.has(c.id)} onChange={() => toggle(c.id)} /></td>
                            <td><b>{c.document?.filename ?? c.fileName ?? 'Email text'}</b> {c.flag !== 'none' && <Chip tone="warn">{FLAG[c.flag]}</Chip>}</td>
                            <td><Chip tone="info">{KIND[c.kind]}</Chip><Suggestion c={c} />{c.flag === 'link_only' && c.linkHost && <div className="muted small">Link to {c.linkHost}</div>}</td>
                            <td>{c.message.subject || <span className="muted">(no subject)</span>}</td>
                            <td>{fd(c.message.receivedAt.slice(0, 10))}<div className="muted small">{releasesIn(c.releaseAt)}</div></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              );
            })}
          </div>
          {pickedIds.length > 0 && (
            <div className="card mailbar row">
              <span><b>{pickedIds.length} selected</b> across {pickedBySender.length} sender{pickedBySender.length === 1 ? '' : 's'}</span><span className="spacer" />
              <IconBtn icon="ban" label="Not financial" onClick={() => reject(pickedIds)} />
              <IconBtn icon="ban" label="Not financial and never from this sender" kind="danger" onClick={rejectNever} />
              <IconBtn icon="check" label={`Confirm ${pickedIds.length}`} kind="primary" onClick={() => confirm(pickedIds)} />
            </div>
          )}
        </div>
      )}
    </>
  );
}

// ---------------------------------------------------------------- Documents
type Acct = { id: string; code: string; name: string; type: string; archived: boolean };
/** Which accounts a receipt is charged to and paid from: a receipt does not reliably say, so the bookkeeper chooses. */
type Outside = { available: true; provider: string; model: string } | { available: false; reason: string };
const sendNotice = (file: string, o: { provider: string; model: string }) => `This sends the full text of “${file}” (the vendor’s name and address and the amounts) to ${o.provider} (${o.model}). Each use is recorded. Nothing else is sent, and only what the document itself says is kept from the answer.`;
function ReceiptDialog({ c, outside, onClose, onDone }: { c: Capture; outside: Outside | null; onClose: () => void; onDone: (m: string) => void }) {
  const accts = useGet<Acct[]>('/api/accounts');
  const [charge, setCharge] = useState('');
  const [paid, setPaid] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const live = (accts.data ?? []).filter((a) => !a.archived);
  const expense = live.filter((a) => a.type === 'expense');
  const from = live.filter((a) => (a.type === 'asset' || a.type === 'liability') && !/receivable|deposits?\b|payable/i.test(a.name));
  const [failed, setFailed] = useState(false);
  const go = async (outsideAi = false) => {
    if (outsideAi && outside?.available && !(await confirmBox(sendNotice(c.document?.filename ?? c.message.subject, outside), { label: `Ask ${outside.provider}` }))) return;
    setBusy(true); setErr(null);
    try {
      const r = await api<{ vendor: string; total: string; warnings: string[] }>('POST', `/api/mail/captures/${c.id}/read-receipt`, { chargeAccountId: charge, paidFromAccountId: paid, ...(outsideAi ? { outsideAi: true } : {}) });
      onDone(`Draft entry made for ${r.vendor} (${r.total}).${r.warnings.length ? ' Check it: ' + r.warnings[0] : ''}`);
    } catch (e) { fail(e, setErr); setFailed(true); setBusy(false); }
  };
  return (
    <Modal title="Read receipt into a draft entry" onClose={onClose} dismissible={false} sharp>
      {err && <div className="banner err" role="alert">{err}</div>}
      <p style={{ marginTop: 0 }}>Books reads the receipt and makes a draft entry, never posted for you. A receipt is already paid, so say which account it is charged to and which account paid it.</p>
        <label className="field">Charged to<Combobox value={charge} onChange={setCharge}><option value="">Choose an expense account</option>{expense.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</Combobox></label>
        <label className="field">Paid from<Combobox value={paid} onChange={setPaid}><option value="">Choose the bank, card or cash account</option>{from.map((a) => <option key={a.id} value={a.id}>{a.code} {a.name}</option>)}</Combobox></label>
      <ModalActions><button data-icon="x" title="Cancel" aria-label="Cancel" type="button" className="btn cancel" onClick={onClose} disabled={busy}>Cancel</button><span className="spacer" />
        {failed && outside?.available && <button type="button" className="btn" disabled={!charge || !paid || busy} onClick={() => void go(true)}>Ask {outside.provider}</button>}
        <button type="button" className="btn primary" disabled={!charge || !paid || busy} onClick={() => void go()}>{busy ? 'Reading…' : 'Read receipt'}</button></ModalActions>
    </Modal>
  );
}
function Documents({ companyName, items, error, onChanged, go }: { companyName: string; items: Capture[] | null; error: string | null; onChanged: () => void; go: (tab: string, params?: unknown) => void }) {
  const [kind, setKind] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const fill = useFillHeight();
  const all = items ?? [];
  const files = all.filter((c) => c.document && (!kind || c.kind === kind));
  const needs = all.filter((c) => !c.document && c.flag !== 'none' && !c.flagResolvedAt);
  const open = async (c: Capture) => { try { await downloadFile(`/api/mail/captures/${c.id}/file`, c.document!.filename); } catch (e) { setProblem(e instanceof Error ? e.message : 'The download failed.'); } };
  const [dlg, setDlg] = useState<{ c: Capture; mode: 'type' | 'done' } | null>(null);
  const [matching, setMatching] = useState<Capture | null>(null);
  const full = (c: Capture) => c.mailbox.access === 'full';
  /** Looks inside the file and suggests a type. Only suggests: the type stays unset until a person sets it. */
  const lookInside = async (c: Capture) => { setProblem(null); try { const r = await api<{ type: SuggestedType }>('POST', `/api/mail/captures/${c.id}/detect`, {}); toast(r.type === 'other' ? 'Nothing clear was found in the file.' : `It looks like ${SUGGESTED[r.type]}. That is a suggestion; set the type yourself.`); onChanged(); } catch (e) { fail(e, setProblem); } };
  /** Hands the captured statement to the Bank importer, which works out the account, shows the checks and imports only what adds up. */
  const sendToBank = async (c: Capture) => {
    setProblem(null);
    try {
      const token = getToken();
      const res = await fetch(`/api/mail/captures/${c.id}/file`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
      if (!res.ok) throw new Error('The file could not be fetched.');
      const blob = await res.blob();
      const name = c.document!.filename; const isCsv = c.document!.contentType === 'text/csv';
      handOff(new File([blob], isCsv && !/\.(csv|txt)$/i.test(name) ? `${name}.csv` : c.document!.contentType === 'application/pdf' && !/\.pdf$/i.test(name) ? `${name}.pdf` : name, { type: c.document!.contentType }));
      go('bank', { from: 'mail' });
    } catch (e) { setProblem(e instanceof Error ? e.message : 'The file could not be fetched.'); }
  };
  const outside = useGet<Outside>('/api/mail/outside-ai');
  const [failedRead, setFailedRead] = useState<Set<string>>(new Set());
  const [rdlg, setRdlg] = useState<Capture | null>(null);
  const [reading, setReading] = useState<{ id: string; stage: string } | null>(null);
  /** Reads an invoice into a DRAFT bill with the bill reader. Nothing is posted: the bookkeeper opens the draft in Bills, checks it and posts it. */
  const readBill = async (c: Capture, outsideAi = false) => {
    if (outsideAi && outside.data?.available && !(await confirmBox(sendNotice(c.document!.filename, outside.data), { label: `Ask ${outside.data.provider}` }))) return;
    setProblem(null); setReading({ id: c.id, stage: 'Starting' });
    try {
      const { jobId } = await api<{ jobId: string }>('POST', `/api/mail/captures/${c.id}/read`, outsideAi ? { outsideAi: true } : {});
      for (;;) {
        const p = await api<{ stage: string; done: boolean; result: { status: string; message: string | null; vendorName: string | null; warnings: string[] } | null }>('GET', `/api/bills/scan/${jobId}`);
        if (p.done && p.result) {
          if (p.result.status === 'created') toast(`Draft bill made for ${p.result.vendorName ?? 'the vendor'}. Open Bills to check it.`); else { setProblem(p.result.message ?? 'The invoice could not be read. Enter it by hand.'); setFailedRead((f) => new Set(f).add(c.id)); }
          break;
        }
        setReading({ id: c.id, stage: p.stage });
        await new Promise((r) => setTimeout(r, 400));
      }
      onChanged();
    } catch (e) { fail(e, setProblem); } finally { setReading(null); }
  };
  /** What still needs a person's look before this draft can be posted: who it came from, and where it asks to be paid. */
  const openChecks = (c: Capture): string[] => [
    ...(c.draft && c.draft.review === 'needs_confirmation' && !c.draft.confirmedAt ? c.draft.reasons.map((r) => (r === 'new_vendor' ? 'a vendor Books has not had before' : 'an email address from a domain not seen with this vendor before')) : []),
    ...(c.bankFlag && !c.bankFlag.confirmedAt ? [c.bankFlag.reason === 'changed_bank_details' ? `bank details that are DIFFERENT from the ones confirmed for this vendor (${c.bankFlag.found.join(', ')})` : `bank details Books has not confirmed for this vendor before (${c.bankFlag.found.join(', ')})`] : []),
  ];
  const confirmSender = async (c: Capture) => {
    const from = c.message.senderName ? `${c.message.senderName} <${c.message.senderAddress}>` : c.message.senderAddress;
    if (!(await confirmBox(`This invoice is from ${from}. It has ${openChecks(c).join(', and ')}. Check with the vendor, by a phone number or address you already trust, that it is really from them before the bill is posted: a changed sender or changed bank details is how fake invoices arrive.`, { label: 'It is right' }))) return;
    setProblem(null);
    try { await api('POST', `/api/mail/captures/${c.id}/confirm-sender`, {}); toast('Confirmed. The draft bill can be posted.'); onChanged(); } catch (e) { fail(e, setProblem); }
  };
  const done = async (c: Capture) => { if (c.kind === 'unknown') { setDlg({ c, mode: 'done' }); return; } setProblem(null); try { await api('POST', `/api/mail/captures/${c.id}/resolve`, {}); toast('Marked done.'); onChanged(); } catch (e) { fail(e, setProblem); } };
  return (
    <>
      <div className="mailhead"><h1>Captured documents</h1><span className="spacer" />
        <label className="periodpick"><Combobox aria-label="Show kind" value={kind} onChange={setKind} width={textWidth(KIND_OPTIONS.find((x) => x.value === kind)?.label ?? 'All kinds') + 3} options={KIND_OPTIONS} /></label></div>
      <p className="muted mailsub">Documents the connector has confirmed, or that were released after 7 days. An invoice can be read into a draft bill and a receipt into a draft entry; neither is ever posted for you. A statement opens in the Bank importer, which shows its checks before anything is saved. Each company has its own documents.</p>
      <CompanyTabs name={companyName} count={all.length} />
      <Err msg={error ?? problem} />
      {matching && <InvoiceMatchDialog c={matching} onClose={() => setMatching(null)} onDone={(m) => { toast(m); setMatching(null); onChanged(); }} />}
      {rdlg && <ReceiptDialog c={rdlg} outside={outside.data} onClose={() => setRdlg(null)} onDone={(m) => { toast(m); setRdlg(null); onChanged(); }} />}
      {dlg && <TypeDialog title={dlg.mode === 'type' ? 'Set the type' : 'Mark done'} intro={dlg.mode === 'type' ? 'This was released without a type. What is it? It is set once.' : 'You can also say what this is, so the email is filed by its type.'} full={full(dlg.c)} optional={dlg.mode === 'done'} action={dlg.mode === 'type' ? 'Set type' : 'Mark done'} onClose={() => setDlg(null)}
        onSubmit={async (kind) => { if (dlg.mode === 'type') await api('POST', `/api/mail/captures/${dlg.c.id}/type`, { kind }); else await api('POST', `/api/mail/captures/${dlg.c.id}/resolve`, kind ? { kind } : {}); toast(dlg.mode === 'type' ? 'Type set.' : 'Marked done.'); setDlg(null); onChanged(); }} />}
      <div ref={fill} className="mailpane docs">
        <div className="card mailfill" style={{ flex: 3 }}>
          <div className="mailscroll flat"><table className="mailtable stickyhead">
            <thead><tr><th style={{ width: '20%' }}>Document</th><th style={{ width: '10%' }}>Kind</th><th style={{ width: '26%' }}>From</th><th style={{ width: '9%' }}>Received</th><th style={{ width: '12%' }}>Released</th><th style={{ width: '16%' }}>Bill</th><th style={{ width: '7%' }}><span className="sronly">Open</span></th></tr></thead>
            <tbody>
              {files.map((c) => (
                <tr key={c.id}>
                  <td><b>{c.document!.filename}</b> {c.flag !== 'none' && <Chip tone="warn">{FLAG[c.flag]}</Chip>}<div className="muted small">{c.mailbox.address}</div>{c.invoiceLink && <div><Chip tone="ok">Linked to invoice {c.invoiceLink.label}</Chip></div>}<button type="button" className="linkbtn small" onClick={() => setMatching(c)}>{c.invoiceLink ? 'Change invoice link' : 'Match to an invoice'}</button></td>
                  <td><Chip tone="info">{KIND[c.kind]}</Chip>{c.kind === 'unknown' && c.state === 'released' && <button type="button" className="linkbtn small" onClick={() => setDlg({ c, mode: 'type' })}>Set type</button>}<Suggestion c={c} />{c.kind === 'unknown' && c.state === 'released' && <button type="button" className="linkbtn small" onClick={() => lookInside(c)}>Look inside the file</button>}</td>
                  <td>{c.message.senderName || c.message.senderAddress}<div className="muted small">{c.message.subject}</div></td>
                  <td>{fd(c.message.receivedAt.slice(0, 10))}</td>
                  <td><Chip>{releasedWho(c)}</Chip></td>
                  <td>{c.kind === 'receipt' ? (c.entryDraft ? <><Chip tone="info">Draft entry made</Chip>{c.entryDraft.statementLine && <span className="muted small"> · on the statement, {fd(c.entryDraft.statementLine.date)}</span>}</> : <button type="button" className="linkbtn small" onClick={() => setRdlg(c)}>Read into a draft entry</button>) : c.kind === 'statement' ? (c.statementId ? <Chip tone="info">Statement imported</Chip> : <button type="button" className="linkbtn small" onClick={() => void sendToBank(c)}>Import as statement</button>) : c.kind !== 'invoice' ? <span className="muted small">—</span> : c.draft ? (<>
                    <Chip tone={openChecks(c).length === 0 ? 'info' : 'warn'}>{openChecks(c).length === 0 ? 'Draft bill made' : c.bankFlag && !c.bankFlag.confirmedAt && c.bankFlag.reason === 'changed_bank_details' ? 'Bank details changed' : 'Confirm sender'}</Chip>
                    {openChecks(c).length > 0 && <button type="button" className="linkbtn small" onClick={() => confirmSender(c)}>Confirm</button>}
                  </>) : <button type="button" className="linkbtn small" disabled={!!reading} onClick={() => readBill(c)}>{reading?.id === c.id ? reading.stage : 'Read into a draft bill'}</button>}{!c.draft && c.kind === 'invoice' && failedRead.has(c.id) && outside.data?.available && <button type="button" className="linkbtn small" disabled={!!reading} onClick={() => void readBill(c, true)}>Ask {outside.data.provider}</button>}</td>
                  <td><IconBtn icon="download" label="Download the file" onClick={() => open(c)} /></td>
                </tr>
              ))}
              {items && files.length === 0 && <tr><td colSpan={7} className="muted" style={{ padding: 24, textAlign: 'center' }}>{kind ? 'Nothing of that kind.' : 'Nothing has been captured yet. Confirmed and released mail appears here.'}</td></tr>}
            </tbody>
          </table></div>
        </div>
        {needs.length > 0 && (
          <div className="card mailfill" style={{ flex: 2 }}>
            <div className="row" style={{ padding: '12px 14px 4px' }}><b>Needs a person</b><Chip tone="warn">{needs.length}</Chip></div>
            <p className="muted small" style={{ margin: '0 14px 6px' }}>These emails were seen but no file could be kept. Open the email, get the file, and mark it done.</p>
            <div className="mailscroll flat"><table className="mailtable stickyhead">
              <thead><tr><th style={{ width: '22%' }}>Why</th><th style={{ width: '42%' }}>Email</th><th style={{ width: '18%' }}>Received</th><th style={{ width: '18%' }}><span className="sronly">Action</span></th></tr></thead>
              <tbody>
                {needs.map((c) => (
                  <tr key={c.id}>
                    <td><Chip tone="warn">{FLAG[c.flag]}</Chip></td>
                    <td>{c.fileName ?? c.message.subject}<div className="muted small">From {c.message.senderName || c.message.senderAddress}. {FLAG_WHY[c.flag]}</div>{c.flag === 'link_only' && c.linkHost && <div className="small">The link points to <b>{c.linkHost}</b>.</div>}<Suggestion c={c} /></td>
                    <td>{fd(c.message.receivedAt.slice(0, 10))}</td>
                    <td>{c.flag === 'body_document' && c.kind === 'receipt' && <button type="button" className="linkbtn small" onClick={() => setRdlg(c)}>Read into a draft entry</button>}<IconBtn icon="check" label="Mark done" onClick={() => done(c)} /></td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          </div>
        )}
      </div>
    </>
  );
}

// ---------------------------------------------------------------- Senders
function Senders({ boxes }: { boxes: Mailbox[] }) {
  const [boxId, setBoxId] = useState('');
  useEffect(() => { if (!boxes.some((m) => m.id === boxId)) setBoxId(boxes[0]?.id ?? ''); }, [boxes, boxId]);
  const data = useGet<Sender[]>(boxId ? `/api/mail/mailboxes/${boxId}/senders` : null);
  const [address, setAddress] = useState('');
  const [rule, setRule] = useState<'trusted' | 'never'>('trusted');
  const [error, setError] = useState<string | null>(null);
  const fill = useFillHeight();
  const set = async (addr: string, r: 'trusted' | 'never' | null, msg: string) => { setError(null); try { await api('POST', `/api/mail/mailboxes/${boxId}/senders`, { address: addr, rule: r }); toast(msg); data.reload(); return true; } catch (e) { fail(e, setError); return false; } };
  const save = async () => { if (await set(address, rule, rule === 'trusted' ? `${address.trim().toLowerCase()} is trusted.` : `${address.trim().toLowerCase()} is never captured.`)) setAddress(''); };
  const rows = data.data ?? [];
  return (
    <>
      <div className="mailhead"><h1>Senders</h1><MailboxPick mailboxes={boxes} value={boxId} onChange={setBoxId} /></div>
      <p className="muted mailsub">Decide what happens to mail from a sender, in this mailbox only. Trusted senders skip the 7-day hold. Mail from a never-capture sender is turned away and only a count is kept, never the email.</p>
      {boxes.length === 0 ? <div className="card mailempty"><b>No mailbox is connected.</b><p className="muted" style={{ margin: '4px 0 0' }}>Connect one under Administration, Mailboxes.</p></div> : (
        <div ref={fill} className="mailpane">
          <Err msg={error ?? data.error} />
          <div className="card mailfill" style={{ flex: 1 }}>
            <div className="mailscroll flat"><table className="mailtable stickyhead">
              <thead><tr><th style={{ width: '30%' }}>Sender</th><th style={{ width: '14%' }}>Rule</th><th style={{ width: '26%' }}>What it did</th><th style={{ width: '18%' }}>Set by</th><th style={{ width: '12%' }}><span className="sronly">Actions</span></th></tr></thead>
              <tbody>
                {rows.map((s) => (
                  <tr key={s.address}>
                    <td><b>{s.address}</b></td>
                    <td>{s.rule === 'trusted' ? <Chip tone="ok">Trusted</Chip> : <Chip tone="bad">Never capture</Chip>}</td>
                    <td className="muted">{s.rule === 'never' ? `${s.turnedAway} turned away${s.lastTurnedAwayAt ? `, last ${fd(s.lastTurnedAwayAt.slice(0, 10))}` : ''}` : 'Skips the 7-day hold'}</td>
                    <td>{s.setByName ?? 'a person'}, {fd(s.setAt.slice(0, 10))}</td>
                    <td><span className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
                      <IconBtn icon="pencil" label={s.rule === 'trusted' ? 'Change rule to never capture' : 'Change rule to trusted'} onClick={() => set(s.address, s.rule === 'trusted' ? 'never' : 'trusted', `${s.address} is now ${s.rule === 'trusted' ? 'never captured' : 'trusted'}.`)} />
                      <IconBtn icon="trash" label="Remove rule" kind="danger" onClick={async () => { if (await confirmBox(`Remove the rule for ${s.address}? Its mail goes back to being held for 7 days.`, { label: 'Remove', danger: true })) await set(s.address, null, `The rule for ${s.address} is removed.`); }} />
                    </span></td>
                  </tr>
                ))}
                {data.data && rows.length === 0 && <tr><td colSpan={5} className="muted" style={{ padding: 24, textAlign: 'center' }}>No sender has a rule yet.</td></tr>}
              </tbody>
            </table></div>
          </div>
          <div className="card mailnote small">
            <b>A trusted sender still cannot bring back a file you rejected.</b> If an identical file was rejected before, the new copy is rejected too. Trust only skips the hold for files nobody has rejected.
          </div>
          <form className="card row mailform" onSubmit={(e) => { e.preventDefault(); void save(); }}>
            <b>Add a sender</b>
            <input style={{ minWidth: 260 }} aria-label="Sender address" placeholder="name@company.example" value={address} maxLength={254} onChange={(e) => setAddress(e.target.value)} />
            <IconBtn icon="shield" label="Trusted" pressed={rule === 'trusted'} onClick={() => setRule('trusted')} />
            <IconBtn icon="ban" label="Never capture" pressed={rule === 'never'} onClick={() => setRule('never')} />
            <span className="spacer" />
            <button type="submit" className="btn primary ib" aria-label="Save rule" data-tip="Save rule" disabled={!address.trim()}><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{ICONS.check}</svg></button>
          </form>
        </div>
      )}
    </>
  );
}

export function useMailBadge(enabled: boolean, tick: unknown) {
  const [held, setHeld] = useState(0);
  const check = useCallback(() => { if (!enabled) { setHeld(0); return; } api<Mailbox[]>('GET', '/api/mail/mailboxes').then((b) => setHeld(b.filter((m) => m.status !== 'disconnected').reduce((a, m) => a + m.held, 0))).catch(() => {}); }, [enabled]);
  useEffect(() => { check(); }, [check, tick]);
  return { held, check };
}
