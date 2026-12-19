// Mail intake, the records and the rules around them (PLAN.md section 15, docs/MAIL-INTAKE-PHASE-1.md).
//
// This is Phase 1: no mail is read here. It holds what a company has decided about mailboxes (who connected one, whether the owner approved it,
// which level of access) and what has been captured from them (held for the connector, released to the bookkeepers, rejected). Phase 2 will feed it
// from Microsoft; until then the only way a capture arrives is `recordCapture`, which the monitor will call and the tests call now.
//
// The same principle as the rest of the engine (section 12): this file checks everything first and says why in plain language, the database
// (mail-schema.ts) refuses the same things on its own, and the health check proves the result.
//
// Who may see what (decided with the owner on 2026-12-13):
//   - the owner sees every mailbox and everything captured from it; every read of another person's held mail is written to the audit trail;
//   - a connector sees the mailboxes they connected, and every capture from them in any state;
//   - bookkeepers and the owner see captures once they are released, with the sender, date and subject of the message, never its body;
//   - a viewer sees none of it, unless they are the connector of that mailbox.
// A person who may not see mail at all is refused with 403 before anything else is looked at. A connector who asks for someone else's mailbox is
// told it does not exist, so they learn nothing about it.
import { senderAuthentication } from './mail-auth.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { ZodType } from 'zod';
import type { Db } from './db.ts';
import { ApiError } from './errors.ts';
import type { SecretStore } from './secrets.ts';
import { accountAddress, MicrosoftError, type MailAccess, type MicrosoftClient } from './mail-microsoft.ts';
import { GraphError, type GraphClient, type GraphFolder, type GraphMessage, type GraphSummary } from './mail-graph.ts';
import { CLEANUP_BATCH, CLEANUP_MAX_SCAN, CleanupReplyError, buildPrompt, cleanGoal, hasInlineImage, ruleFor, validateReply, type CleanupRules, type Suggestion } from './mail-cleanup.ts';
import { type CloudProvider } from './ai-cloud.ts';
import { askAboutBill, buildLines, checkModelFacts, fileKind, nameForKind, readFileTextAsync, type AfterDraft, type ModelBill } from './bill-scan.ts';
import { bodyToText, looksLikeReceipt } from './mail-schema.ts';
import { FRAME_POLICY, sanitizeEmailHtml } from './mail-reader.ts';
import { readBankDetails } from './bank-details.ts';
import { CloudError, failureText } from './ai-cloud.ts';
import { DOCUMENT_MAX_CHARS } from './ai-document.ts';
import { parseAmount, toCanonical } from '../../shared/src/index.ts';
import { cleanLinkHost, detectType, linkHosts, matchInvoices, saysInvoiceIsOnline, type Detection, type InvoiceCandidate } from '../../mail/src/index.ts';
import {
  changeMailAccessInput, cleanText, startSignInInput, mailAddress, mailCaptureIdsInput, mailConfirmInput, mailSetTypeInput, mailResolveInput, mailLinkInvoiceInput, mailSenderRuleInput, rejectCapturesInput,
} from '../../shared/src/schemas.ts';

type Row = Record<string, any>;

/** How long a new capture waits for its connector before it is released to the bookkeepers (MI-23). */
export const HOLD_DAYS = 7;
/** The largest attachment kept (MI-40). A bigger one is flagged and not stored. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const DAY_MS = 24 * 3600 * 1000;

export type MailKind = 'invoice' | 'receipt' | 'statement' | 'unknown';
/** The folder under the Inbox each type goes to (MI-18). */
const TYPE_FOLDER = { invoice: 'Invoices', receipt: 'Receipts', statement: 'Statements' } as const;
type BooksFolder = 'Invoices' | 'Receipts' | 'Statements' | 'Needs attention';
/** A move that has failed this many times is left alone by the timer and shown to a person; a person asking for a check tries it again. */
const MAX_AUTO_ATTEMPTS = 10;
export type MailFlag = 'none' | 'link_only' | 'foreign_currency' | 'unsupported_attachment' | 'oversize' | 'unreadable' | 'possible_duplicate' | 'body_document';
export type MailContentType = 'application/pdf' | 'image/jpeg' | 'image/png' | 'image/heic' | 'text/csv';

/** The type a file really is, from its own first bytes; null when it is none of the types that are kept (MI-9). A name or declared type is never trusted. */
export function sniffContentType(data: Buffer): MailContentType | null {
  if (data.length >= 5 && data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (data.length >= 12 && data.subarray(4, 8).toString('latin1') === 'ftyp' && ['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(data.subarray(8, 12).toString('latin1'))) return 'image/heic';
  // A table of figures has no signature. It is taken as one only when it is text: no NUL byte anywhere.
  if (data.length > 0 && !data.includes(0)) return 'text/csv';
  return null;
}

/** A file name with nothing in it that could be a path or a control character. */
const cleanFileName = (n: string) => cleanText(n).replace(/[\\/]/g, '_').slice(0, 200) || 'file';

export type CaptureItem = {
  kind: MailKind;
  /** The attachment. Left out for a flag that has nothing to store (a link, a body that is the document). */
  file?: { filename: string; declaredType?: string; data: Buffer };
  /** A file that was left on the server, by name only: too big to take (flagged oversize), or a link to a file kept elsewhere (flagged link_only). */
  notFetched?: { filename: string; declaredType?: string };
  flag?: MailFlag;
  /** For a link-only item: the host the link points to, never the rest of the link (MI-10). */
  linkHost?: string;
};
export type CaptureInput = {
  mailboxId: string;
  providerMessageId: string;
  senderAddress: string;
  senderName?: string;
  receivedAt: string;
  subject?: string;
  originalFolderId: string;
  originalFolderName: string;
  /** The email's own text, only when the text is itself the document. */
  bodyText?: string;
  /** The email passed sender authentication (mail-auth.ts). Only then does a trusted sender skip the hold. */
  senderVerified?: boolean;
  items: CaptureItem[];
};
export type CaptureResult =
  | { skipped: 'sender_never' | 'before_start' }
  | { messageId: string; captures: { id: string; state: 'held' | 'released' | 'rejected'; flag: MailFlag; documentId: string | null; isNew: boolean }[] };

/** What one check of one mailbox did. 'more' means a big mailbox carries on at the next run; 'failed' carries a short reason (never an address or token). */
export type CheckResult = { status: 'done' | 'more' | 'busy' | 'waiting' | 'failed' | 'stopped'; why?: string; messages: number; captured: number; skipped: number };

/** What one pass of filing did. */
export type FilingResult = { status: 'done' | 'failed' | 'busy' | 'waiting' | 'stopped'; why?: string; moved: number; failed: number };

export type MailCtx = {
  db: Db;
  tx: <T>(fn: () => T) => T;
  validate: <T>(schema: ZodType<T>, input: unknown) => T;
  log: (table: string, recordId: string, action: string, detail: unknown, asUser?: string) => void;
  actor: () => string;
  /** Runs a step as a given person: after a wait for Microsoft the request's own sign-in context has ended. */
  as: <T>(userId: string, fn: () => T) => T;
  /** Where this computer keeps sign-in tokens, outside every company file (secrets.ts). Null when nothing can keep them safely. */
  secrets: SecretStore | null;
  microsoft: MicrosoftClient;
  /** Reads a mailbox through Microsoft Graph. Never writes (mail-graph.ts). */
  graph: GraphClient;
  /** Whether this company file is encrypted. Mail is never captured into one that is not (MI-16). */
  isEncrypted: () => boolean;
  /** Runs a piece of work soon, outside the request that asked for it (a move in the mailbox). Tests collect it and run it when they choose. */
  defer: (work: () => Promise<unknown>) => void;
  /** Reads a file into a draft bill as the person asking (bill-scan.ts). `after` runs inside the transaction that makes the draft. */
  readBill: (input: { filename: string; bytes: Buffer; after: AfterDraft; ask?: (text: string) => Promise<ModelBill | null> }) => { jobId: string };
  /** The outside AI service that may read one document (MI-28), if the owner has allowed one, and the call to it. */
  /** The outside AI service that may be given a mailbox's sender, subject and preview to propose a cleanup (MI-63), if the owner has allowed one, and the call to it. */
  cleanup: { route: () => { ok: true; provider: CloudProvider; label: string; model: string; apiKey: string } | { ok: false; reason: string }; ask: (route: { provider: CloudProvider; model: string; apiKey: string }, prompt: string) => Promise<unknown> };
  outsideAi: { route: () => { ok: true; provider: 'anthropic' | 'openai'; label: string; model: string; apiKey: string } | { ok: false; reason: string }; ask: (route: { provider: 'anthropic' | 'openai'; model: string; apiKey: string }, text: string) => Promise<ModelBill | null> };
  /** For reading a receipt into a draft entry: whether Apple's on-device model is the chosen AI, and the two writes that must happen as the person asking. */
  appleAllowed: () => boolean;
  createEntryDraft: (input: unknown) => { id: string };
  addEntryAttachment: (input: { entryId: string; filename: string; contentBase64: string }) => unknown;
  now: () => string;
  today: () => string;
  /** The month the fiscal year starts in (1 to 12), for the day a mailbox is first taken from (MI-12, MI-35). */
  fiscalYearStartMonth: () => number;
  /** The invoices the company has issued (for matching a mail to one, MI-109): the engine's own list, as the person asking. */
  invoices: () => { id: string; number: number | null; label: string; customerId: string; customerName: string; total: string; balance: string; status: string }[];
};

export function createMail(ctx: MailCtx) {
  const { db, tx, validate, log, actor, now, secrets, microsoft, graph } = ctx;
  const iso = (ms: number) => new Date(ms).toISOString();
  const addDays = (at: string, days: number) => iso(new Date(at).getTime() + days * DAY_MS);
  const clockMs = () => Date.parse(now());
  const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

  // ---------------------------------------------------------------- who is asking
  type Me = { id: string; role: string; active: number; connector: number };
  const me = (): Me => {
    const u = db.prepare('SELECT id, role, active, connector FROM users WHERE id = ?').get(actor()) as Me | undefined;
    if (!u || u.active !== 1) throw new ApiError(403, 'forbidden', 'You are not allowed to do that.');
    return u;
  };
  const isOwner = (u: Me) => u.role === 'owner';
  /** The owner always may connect; a bookkeeper needs the connector right (MI-33); a viewer never may (decision 2026-12-14). */
  const mayConnect = (u: Me) => isOwner(u) || (u.connector === 1 && u.role === 'bookkeeper'); // a viewer sees screens only, whatever the flag says
  const requireConnecting = (): Me => {
    const u = me();
    if (!mayConnect(u)) throw new ApiError(403, 'forbidden', 'You do not have the right to connect a mailbox. Ask the owner to give it to you.');
    return u;
  };
  const requireOwner = (): Me => {
    const u = me();
    if (!isOwner(u)) throw new ApiError(403, 'forbidden', 'Only the owner can do that.');
    return u;
  };
  const mailboxRow = (id: string) => db.prepare('SELECT * FROM mailboxes WHERE id = ?').get(id) as Row | undefined;
  /** A mailbox the person may look after: their own, or any for the owner. Anyone else is told it does not exist. */
  const ownMailbox = (u: Me, id: string): Row => {
    const m = mailboxRow(id);
    if (!m || (!isOwner(u) && m.connector_id !== u.id)) throw new ApiError(404, 'not_found', 'That mailbox is not known.');
    return m;
  };
  /** An owner looking at mail that belongs to someone else's mailbox leaves a record, and the look is refused if the record cannot be written (MI-3). */
  const auditOwnerRead = (u: Me, m: Row, what: string, detail: Record<string, unknown> = {}) => {
    if (isOwner(u) && m.connector_id !== u.id) log('mailboxes', m.id, 'mail_owner_read', { what, mailbox: m.address, connector: m.connector_id, ...detail });
  };

  const publicMailbox = (m: Row, viewer: Me) => ({
    id: m.id, provider: m.provider, address: m.address, displayName: m.display_name, access: m.access, status: m.status,
    connectorId: m.connector_id, connectorName: (db.prepare('SELECT name FROM users WHERE id = ?').get(m.connector_id) as Row | undefined)?.name ?? null,
    mine: m.connector_id === viewer.id,
    signedInAt: m.signed_in_at, needsSignIn: m.status !== 'disconnected' && m.signed_in_access !== m.access,
    approvedAt: m.approved_at, approvedBy: m.approved_by, backfillFrom: m.backfill_from, lastCheckedAt: m.last_checked_at, lastError: m.last_error,
    createdAt: m.created_at, disconnectedAt: m.disconnected_at,
    filing: m.status === 'approved' && m.access === 'full' ? {
      waiting: Number((db.prepare("SELECT COUNT(*) n FROM mail_filings WHERE mailbox_id = ? AND state = 'pending'").get(m.id) as Row).n),
      failed: Number((db.prepare("SELECT COUNT(*) n FROM mail_filings WHERE mailbox_id = ? AND state = 'failed'").get(m.id) as Row).n),
    } : null,
    held: Number((db.prepare(`SELECT COUNT(*) n FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id WHERE g.mailbox_id = ? AND c.state = 'held'`).get(m.id) as Row).n),
  });

  // ---------------------------------------------------------------- mailboxes
  // ---------------------------------------------------------------- signing in to Microsoft (MI-1, MI-2)
  // A mailbox is created by a sign-in, never by typing an address: Microsoft confirms which account it is, and only then does the mailbox wait for the owner.
  // The device code and the tokens are never written to the company file or its log. The code waits here in memory, the tokens in secrets.ts.
  type Signin = { id: string; userId: string; access: MailAccess; mailboxId: string | null; deviceCode: string; expiresAt: number; nextPollAt: number; intervalMs: number };
  const signins = new Map<string, Signin>();
  const MAX_SIGNINS = 5;
  const tokenName = (mailboxId: string) => `mt-${mailboxId.replace(/-/g, '')}`;
  type Stored = { refresh: string; access: string; expiresAt: number };
  const needVault = (): SecretStore => {
    if (!secrets) throw new ApiError(409, 'no_vault', 'This computer cannot keep a sign-in safely, so a mailbox cannot be connected here.');
    return secrets;
  };
  const sweepSignins = () => { const t = clockMs(); for (const [k, v] of signins) if (v.expiresAt <= t) signins.delete(k); };

  /** Starts a Microsoft sign-in. The person goes to the address shown and types the code; Books asks only for the level of access chosen (MI-2). */
  async function startSignIn(input: unknown) {
    const u = requireConnecting();
    const v = validate(startSignInInput, input);
    needVault();
    let access: MailAccess = v.access;
    if (v.mailboxId) {
      const m = ownMailbox(u, v.mailboxId);
      if (m.status === 'disconnected') throw new ApiError(409, 'disconnected', 'That mailbox is disconnected. Connect it afresh.');
      access = m.access; // signing in again never changes the level of access
    }
    sweepSignins();
    if ([...signins.values()].filter((x) => x.userId === u.id).length >= MAX_SIGNINS) throw new ApiError(429, 'too_many_signins', 'Finish or wait out the sign-ins you started first.');
    let code;
    try { code = await microsoft.startDeviceCode(access); }
    catch (e) { throw new ApiError(502, 'microsoft_unreachable', e instanceof MicrosoftError ? e.message : 'Microsoft could not be reached.'); }
    const id = randomUUID();
    const at = clockMs();
    signins.set(id, { id, userId: u.id, access, mailboxId: v.mailboxId ?? null, deviceCode: code.deviceCode, expiresAt: at + code.expiresInSeconds * 1000, nextPollAt: at + code.intervalSeconds * 1000, intervalMs: code.intervalSeconds * 1000 });
    return { id, userCode: code.userCode, verificationUri: code.verificationUri, expiresInSeconds: code.expiresInSeconds, intervalSeconds: code.intervalSeconds };
  }

  /**
   * Asks whether the person has finished signing in. Safe to call as often as the screen likes: Microsoft is asked no more often than it allows.
   * Done means Books now holds the tokens, and the mailbox (new, or the one signed in again) is waiting for the owner or ready to capture.
   */
  async function checkSignIn(signinId: string) {
    const u = requireConnecting();
    sweepSignins();
    const s = signins.get(signinId);
    if (!s || s.userId !== u.id) throw new ApiError(404, 'not_found', 'That sign-in is not known, or it has run out. Start again.');
    const at = clockMs();
    if (at < s.nextPollAt) return { status: 'pending' as const };
    let r;
    try { r = await microsoft.pollDeviceCode(s.deviceCode, s.access); }
    catch (e) { throw new ApiError(502, 'microsoft_unreachable', e instanceof MicrosoftError ? e.message : 'Microsoft could not be reached.'); }
    if (r.status === 'pending' || r.status === 'slow_down') { s.intervalMs += r.status === 'slow_down' ? 5000 : 0; s.nextPollAt = clockMs() + s.intervalMs; return { status: 'pending' as const }; }
    signins.delete(s.id); // the code is good for one answer only
    if (r.status === 'declined' || r.status === 'expired') return { status: r.status };
    const who = u.id;
    const stored: Stored = { refresh: r.tokens.refreshToken, access: r.tokens.accessToken, expiresAt: r.tokens.expiresAt };
    // The wait above ended the request's own sign-in context: finish as the same person, and only if they may still do it.
    return ctx.as(who, () => {
      const me2 = requireConnecting();
      const account = accountAddress(r.tokens.idToken);
      if (!account) throw new ApiError(422, 'account_unreadable', 'Microsoft did not say which mailbox signed in, or its address cannot be used here.');
      return s.mailboxId ? finishReconnect(me2, s, account, stored) : finishNew(me2, s, account, stored);
    });
  }

  function finishNew(u: Me, s: Signin, account: { address: string; name: string }, stored: Stored) {
    if (db.prepare("SELECT 1 FROM mailboxes WHERE provider = 'microsoft' AND address = ? AND status <> 'disconnected'").get(account.address))
      throw new ApiError(409, 'mailbox_exists', 'That mailbox is already connected to this company.');
    const id = randomUUID();
    const vault = needVault();
    vault.set(tokenName(id), JSON.stringify(stored));
    try {
      tx(() => {
        db.prepare(`INSERT INTO mailboxes(id, provider, address, display_name, connector_id, access, status, signed_in_at, signed_in_access, created_at) VALUES (?, 'microsoft', ?, ?, ?, ?, 'waiting_approval', ?, ?, ?)`)
          .run(id, account.address, account.name, u.id, s.access, now(), s.access, now());
        log('mailboxes', id, 'mailbox_requested', { address: account.address, access: s.access, signedIn: true });
      });
    } catch (e) { vault.delete(tokenName(id)); throw e; }
    return { status: 'done' as const, mailbox: publicMailbox(mailboxRow(id)!, u) };
  }

  function finishReconnect(u: Me, s: Signin, account: { address: string; name: string }, stored: Stored) {
    const m = ownMailbox(u, s.mailboxId!);
    if (m.status === 'disconnected') throw new ApiError(409, 'disconnected', 'That mailbox is disconnected. Connect it afresh.');
    if (m.access !== s.access) throw new ApiError(409, 'access_changed', 'The level of access changed while you were signing in. Start again.');
    // Signing in as a different account would hand this mailbox's place to someone else's mail.
    if (account.address !== m.address) throw new ApiError(409, 'wrong_account', `That sign-in was for a different mailbox. Sign in as ${m.address}.`);
    const vault = needVault();
    const before = vault.get(tokenName(m.id));
    vault.set(tokenName(m.id), JSON.stringify(stored));
    try {
      tx(() => {
        db.prepare("UPDATE mailboxes SET signed_in_at = ?, signed_in_access = ?, last_error = NULL, status = CASE status WHEN 'needs_reconnect' THEN 'approved' ELSE status END WHERE id = ?").run(now(), s.access, m.id);
        log('mailboxes', m.id, 'mailbox_signed_in', { address: m.address, access: s.access, reconnected: m.status === 'needs_reconnect' });
      });
    } catch (e) { if (before) vault.set(tokenName(m.id), before); else vault.delete(tokenName(m.id)); throw e; }
    return { status: 'done' as const, mailbox: publicMailbox(mailboxRow(m.id)!, u) };
  }

  /**
   * A working access token for the mailbox, for the monitor (Phase 2b) and never for a screen. It refreshes when the token is about to lapse. When Microsoft says
   * the sign-in is no longer good, the mailbox is marked "needs reconnect" and capture waits for the connector to sign in again; a Microsoft outage is only noted.
   */
  async function accessToken(mailboxId: string): Promise<string | null> {
    const m = mailboxRow(mailboxId);
    if (!m || (m.status !== 'approved') || !m.signed_in_access) return null;
    const vault = secrets; if (!vault) return null;
    let st: Stored | null = null;
    try { const raw = vault.get(tokenName(mailboxId)); st = raw ? JSON.parse(raw) as Stored : null; } catch { st = null; }
    const markReconnect = (why: string) => tx(() => {
      db.prepare("UPDATE mailboxes SET status = 'needs_reconnect', last_error = ? WHERE id = ? AND status = 'approved'").run(why, mailboxId);
      log('mailboxes', mailboxId, 'mailbox_needs_reconnect', { address: m.address, why }, 'system');
    });
    if (!st || typeof st.refresh !== 'string' || typeof st.access !== 'string') { markReconnect('sign_in_missing'); return null; }
    if (st.expiresAt - 60_000 > clockMs()) return st.access;
    const r = await microsoft.refresh(st.refresh, m.signed_in_access as MailAccess);
    if (r.status === 'rejected') { markReconnect('sign_in_expired'); return null; }
    if (r.status === 'unreachable') { db.prepare("UPDATE mailboxes SET last_error = 'microsoft_unreachable' WHERE id = ? AND status = 'approved'").run(mailboxId); return null; }
    vault.set(tokenName(mailboxId), JSON.stringify({ refresh: r.tokens.refreshToken, access: r.tokens.accessToken, expiresAt: r.tokens.expiresAt } satisfies Stored));
    return r.tokens.accessToken;
  }

  /** The owner sees every mailbox; a connector sees the ones they connected. Anyone else is refused. */
  function listMailboxes() {
    const u = requireConnecting();
    const rows = (isOwner(u)
      ? db.prepare('SELECT * FROM mailboxes ORDER BY created_at, address').all()
      : db.prepare('SELECT * FROM mailboxes WHERE connector_id = ? ORDER BY created_at, address').all(u.id)) as Row[];
    return rows.map((m) => publicMailbox(m, u));
  }

  /** The owner approves exactly the access level that was asked for. The day mail is taken from is fixed the first time (MI-12). */
  function approveMailbox(id: string) {
    const u = requireOwner();
    const m = ownMailbox(u, id);
    if (m.status !== 'waiting_approval') throw new ApiError(409, 'not_waiting', 'That mailbox is not waiting for approval.');
    if (!m.signed_in_at || m.signed_in_access !== m.access) throw new ApiError(409, 'sign_in_needed', 'Microsoft has not confirmed this mailbox at the level of access asked for. The connector must sign in again first.');
    return tx(() => {
      const at = now();
      const from = m.backfill_from ?? fiscalYearStart();
      db.prepare("UPDATE mailboxes SET status = 'approved', approved_by = ?, approved_at = ?, approved_access = access, backfill_from = ? WHERE id = ?").run(u.id, at, from, id);
      log('mailboxes', id, 'mailbox_approved', { address: m.address, access: m.access, backfillFrom: from });
      return publicMailbox(mailboxRow(id)!, u);
    });
  }

  /** Changing the level of access sends the mailbox back to the owner for approval, and capture stops until it is approved (MI-4). */
  function changeMailboxAccess(id: string, input: unknown) {
    const u = requireConnecting();
    const m = ownMailbox(u, id);
    const { access } = validate(changeMailAccessInput, input);
    if (m.status === 'disconnected') throw new ApiError(409, 'disconnected', 'That mailbox is disconnected.');
    if (access === m.access) throw new ApiError(409, 'same_access', 'The mailbox already has that level of access.');
    return tx(() => {
      // Moving down never leaves a sign-in that could change mail on a mailbox now meant to be read only: it is dropped, and the connector signs in afresh (MI-2).
      const drop = access === 'read_only' && m.signed_in_access === 'full';
      db.prepare("UPDATE mailboxes SET access = ?, status = 'waiting_approval', approved_by = NULL, approved_at = NULL, approved_access = NULL, signed_in_at = CASE WHEN ? THEN NULL ELSE signed_in_at END, signed_in_access = CASE WHEN ? THEN NULL ELSE signed_in_access END WHERE id = ?").run(access, drop ? 1 : 0, drop ? 1 : 0, id);
      if (drop) secrets?.delete(tokenName(id));
      log('mailboxes', id, 'mailbox_access_changed', { address: m.address, from: m.access, to: access });
      return publicMailbox(mailboxRow(id)!, u);
    });
  }

  /**
   * Disconnects a mailbox: capture stops and the stored position is dropped. What was captured stays, and so does every posted entry (MI-5). Held
   * items go to the owner, who reviews them as the connector would. The sign-in token is deleted from the hub's protected store.
   */
  function disconnectMailbox(id: string) {
    const u = requireConnecting();
    const m = ownMailbox(u, id);
    if (m.status === 'disconnected') throw new ApiError(409, 'disconnected', 'That mailbox is already disconnected.');
    return tx(() => {
      const owner = isOwner(u) ? u.id : earliestOwner();
      db.prepare("UPDATE mailboxes SET status = 'disconnected', disconnected_at = ?, delta_token = NULL, signed_in_at = NULL, signed_in_access = NULL, last_error = NULL, connector_id = ? WHERE id = ?").run(now(), owner, id);
      secrets?.delete(tokenName(id));
      log('mailboxes', id, 'mailbox_disconnected', { address: m.address, heldToOwner: owner });
      return publicMailbox(mailboxRow(id)!, u);
    });
  }

  const earliestOwner = (): string => {
    const o = db.prepare("SELECT id FROM users WHERE role = 'owner' AND active = 1 ORDER BY created_at, id LIMIT 1").get() as Row | undefined;
    if (!o) throw new ApiError(409, 'no_owner', 'There is no active owner to hand the mailbox to.');
    return o.id;
  };
  const fiscalYearStart = (): string => {
    const t = ctx.today(); const month = ctx.fiscalYearStartMonth();
    const y = Number(t.slice(0, 4)); const m = Number(t.slice(5, 7));
    return `${m >= month ? y : y - 1}-${String(month).padStart(2, '0')}-01`;
  };

  /**
   * Called before a person is deactivated or loses the connector right: every live mailbox they connected passes to the acting owner at once and
   * capture goes on (MI-50). What is held for them is now the owner's, and the 7 days start again from the hand-over (MI-37). The database refuses to
   * deactivate such a person any other way. Returns how many mailboxes moved.
   */
  function handOverMailboxes(fromUserId: string): number {
    const owner = (() => { const u = db.prepare('SELECT id, role, active FROM users WHERE id = ?').get(actor()) as Row | undefined; return u && u.role === 'owner' && u.active === 1 && u.id !== fromUserId ? u.id : earliestOwnerExcept(fromUserId); })();
    const boxes = db.prepare("SELECT id, address FROM mailboxes WHERE connector_id = ? AND status <> 'disconnected'").all(fromUserId) as Row[];
    if (boxes.length === 0) return 0;
    return tx(() => {
      const restart = addDays(now(), HOLD_DAYS);
      for (const b of boxes) {
        db.prepare('UPDATE mailboxes SET connector_id = ? WHERE id = ?').run(owner, b.id);
        const held = db.prepare(`UPDATE mail_captures SET release_at = ? WHERE state = 'held' AND release_at < ? AND message_id IN (SELECT id FROM mail_messages WHERE mailbox_id = ?)`).run(restart, restart, b.id);
        log('mailboxes', b.id, 'mailbox_handed_over', { address: b.address, from: fromUserId, to: owner, heldRestarted: Number(held.changes) });
      }
      return boxes.length;
    });
  }
  /**
   * A connector hands one of their own mailboxes to the owner, on their own choice: the owner takes over, capture keeps running, and what is held
   * starts its 7 days again (MI-37). The owner cannot hand a mailbox to themselves, and nobody hands over someone else's.
   */
  function handOverMailbox(id: string) {
    const u = requireConnecting();
    if (isOwner(u)) throw new ApiError(409, 'already_owner', 'You are an owner: there is nobody above you to hand the mailbox to.');
    const m = ownMailbox(u, id);
    if (m.status === 'disconnected') throw new ApiError(409, 'disconnected', 'That mailbox is disconnected.');
    return tx(() => {
      const owner = earliestOwnerExcept(u.id);
      const restart = addDays(now(), HOLD_DAYS);
      db.prepare('UPDATE mailboxes SET connector_id = ? WHERE id = ?').run(owner, m.id);
      const held = db.prepare(`UPDATE mail_captures SET release_at = ? WHERE state = 'held' AND release_at < ? AND message_id IN (SELECT id FROM mail_messages WHERE mailbox_id = ?)`).run(restart, restart, m.id);
      log('mailboxes', m.id, 'mailbox_handed_over', { address: m.address, from: u.id, to: owner, by: 'connector', heldRestarted: Number(held.changes) });
      return { handedTo: owner };
    });
  }

  const earliestOwnerExcept = (userId: string): string => {
    const o = db.prepare("SELECT id FROM users WHERE role = 'owner' AND active = 1 AND id <> ? ORDER BY created_at, id LIMIT 1").get(userId) as Row | undefined;
    if (!o) throw new ApiError(409, 'no_owner', 'There is no other active owner to hand the mailbox to.');
    return o.id;
  };

  // ---------------------------------------------------------------- senders
  function setSenderRule(mailboxId: string, input: unknown) {
    const u = requireConnecting();
    const m = ownMailbox(u, mailboxId);
    const v = validate(mailSenderRuleInput, input);
    return tx(() => {
      if (v.rule === null) {
        db.prepare('DELETE FROM mail_senders WHERE mailbox_id = ? AND address = ?').run(m.id, v.address);
      } else {
        db.prepare(`INSERT INTO mail_senders(mailbox_id, address, domain, rule, set_by, set_at) VALUES (?,?,?,?,?,?)
                    ON CONFLICT(mailbox_id, address) DO UPDATE SET rule = excluded.rule, set_by = excluded.set_by, set_at = excluded.set_at`)
          .run(m.id, v.address, v.address.slice(v.address.indexOf('@') + 1), v.rule, u.id, now());
      }
      log('mailboxes', m.id, 'mail_sender_rule', { sender: v.address, rule: v.rule });
      return listSenders(m.id);
    });
  }
  function listSenders(mailboxId: string) {
    const u = requireConnecting();
    const m = ownMailbox(u, mailboxId);
    return (db.prepare('SELECT s.address, s.domain, s.rule, s.set_by, s.set_at, s.suppressed_count, s.last_suppressed_at, (SELECT name FROM users WHERE id = s.set_by) AS set_by_name FROM mail_senders s WHERE s.mailbox_id = ? ORDER BY s.address').all(m.id) as Row[])
      .map((r) => ({ address: r.address, domain: r.domain, rule: r.rule, setBy: r.set_by, setByName: r.set_by_name, setAt: r.set_at, turnedAway: r.suppressed_count, lastTurnedAwayAt: r.last_suppressed_at }));
  }

  // ---------------------------------------------------------------- capture (the monitor calls this; nothing routes to it)
  /**
   * Records what one email brought. Safe to call again with the same email: a replay changes nothing (C1). The rules, in order:
   *   - a sender with a "never" rule is turned away, and only a count is kept;
   *   - mail from before the day the mailbox is taken from is skipped;
   *   - every attachment is typed by its own bytes; one that is not a kept type, or is over the size limit, becomes a flag with no file;
   *   - an identical file is stored once; a repeat in the SAME mailbox follows the file: released if a copy is released, rejected if every copy was;
   *   - a sender the connector trusts skips the hold, but a file already rejected stays rejected;
   *   - everything else is held for 7 days.
   */
  function recordCapture(input: CaptureInput): CaptureResult {
    const m = mailboxRow(input.mailboxId);
    if (!m) throw new ApiError(404, 'not_found', 'That mailbox is not known.');
    if (m.status !== 'approved') throw new ApiError(409, 'mailbox_not_approved', 'Nothing is captured from a mailbox the owner has not approved.');
    if (!ctx.isEncrypted()) throw new ApiError(409, 'encryption_needed', 'This company file is not encrypted. Switch on encryption before mail is captured into it.');
    const sender = validate(mailAddress, input.senderAddress);
    const received = new Date(input.receivedAt);
    if (Number.isNaN(received.getTime())) throw new ApiError(422, 'validation_failed', 'The date the email arrived is not a date.');
    const receivedAt = received.toISOString();
    const rule = (db.prepare('SELECT rule FROM mail_senders WHERE mailbox_id = ? AND address = ?').get(m.id, sender) as Row | undefined)?.rule;
    if (rule === 'never') {
      db.prepare('UPDATE mail_senders SET suppressed_count = suppressed_count + 1, last_suppressed_at = ? WHERE mailbox_id = ? AND address = ?').run(now(), m.id, sender);
      return { skipped: 'sender_never' };
    }
    if (receivedAt.slice(0, 10) < m.backfill_from) return { skipped: 'before_start' };

    return tx(() => {
      const at = now();
      let message = db.prepare('SELECT id FROM mail_messages WHERE mailbox_id = ? AND provider_message_id = ?').get(m.id, input.providerMessageId) as Row | undefined;
      const body = input.bodyText && input.bodyText.length > 0 ? input.bodyText : null;
      if (!message) {
        const id = randomUUID();
        db.prepare(`INSERT INTO mail_messages(id, mailbox_id, provider_message_id, sender_address, sender_name, received_at, subject, original_folder_id, original_folder_name, body_text, captured_at, trusted_unverified)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(id, m.id, input.providerMessageId, sender, cleanText(input.senderName ?? '').slice(0, 200), receivedAt, cleanText(input.subject ?? '').slice(0, 300),
            input.originalFolderId, cleanText(input.originalFolderName).slice(0, 255) || 'Inbox', body, at, rule === 'trusted' && input.senderVerified !== true ? 1 : 0);
        message = { id };
      }
      const out: Extract<CaptureResult, { messageId: string }> = { messageId: message.id, captures: [] };
      for (const item of input.items) {
        let flag: MailFlag = item.flag ?? 'none';
        let documentId: string | null = null;
        let fileName: string | null = null;
        let fileType: string | null = null;
        if (item.file) {
          const f = item.file;
          const type = f.data.length > MAX_FILE_BYTES ? null : sniffContentType(f.data);
          if (f.data.length > MAX_FILE_BYTES) { flag = 'oversize'; fileName = cleanFileName(f.filename); fileType = cleanText(f.declaredType ?? '').slice(0, 100) || null; }
          else if (!type) { flag = 'unsupported_attachment'; fileName = cleanFileName(f.filename); fileType = cleanText(f.declaredType ?? '').slice(0, 100) || null; }
          else {
            const sum = sha256(f.data);
            const have = db.prepare('SELECT id FROM mail_documents WHERE sha256 = ?').get(sum) as Row | undefined;
            documentId = have?.id ?? randomUUID();
            if (!have) db.prepare('INSERT INTO mail_documents(id, filename, content_type, size, sha256, data, created_at) VALUES (?,?,?,?,?,?,?)').run(documentId, cleanFileName(f.filename), type, f.data.length, sum, f.data, at);
          }
        } else if (item.notFetched) {
          fileName = cleanFileName(item.notFetched.filename); fileType = cleanText(item.notFetched.declaredType ?? '').slice(0, 100) || null;
          if (flag === 'none') flag = 'oversize';
        } else if (flag === 'body_document' && !body) {
          throw new ApiError(422, 'validation_failed', 'A body document needs the text of the email.');
        }
        // A replay: this thing was already captured from this message.
        const again = (documentId
          ? db.prepare('SELECT id, state FROM mail_captures WHERE message_id = ? AND document_id = ?').get(message.id, documentId)
          : db.prepare("SELECT id, state FROM mail_captures WHERE message_id = ? AND flag = ? AND COALESCE(file_name, '') = ?").get(message.id, flag, fileName ?? '')) as Row | undefined;
        if (again) { out.captures.push({ id: again.id, state: again.state, flag, documentId, isNew: false }); continue; }

        let state: 'held' | 'released' | 'rejected' = 'held';
        let releasedBy: string | null = null; let reviewedBy: string | null = null;
        const copies = documentId
          ? (db.prepare(`SELECT c.state FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id WHERE c.document_id = ? AND g.mailbox_id = ?`).all(documentId, m.id) as Row[]).map((r) => r.state as string)
          : [];
        if (copies.includes('released')) { state = 'released'; releasedBy = 'linked'; }
        else if (copies.length > 0 && copies.every((s) => s === 'rejected')) { state = 'rejected'; reviewedBy = m.connector_id; }
        else if (rule === 'trusted' && input.senderVerified === true) { state = 'released'; releasedBy = 'trusted'; } // a trusted sender whose email did not pass authentication is held like any other
        const id = randomUUID();
        // Where a link-only item's link points: kept only if it is a plain host name, and only for that flag.
        const linkHost = flag === 'link_only' && item.linkHost ? cleanLinkHost(item.linkHost) : null;
        // What the plain rules think this is (MI-8): from the subject, the file's name and, for an email that is the document, its text. A suggestion only.
        const guess = detectType({ subject: input.subject ?? '', filename: fileName ?? (item.file ? cleanFileName(item.file.filename) : ''), text: flag === 'body_document' ? body ?? '' : '' });
        db.prepare(`INSERT INTO mail_captures(id, message_id, kind, flag, state, held_at, release_at, released_at, released_by, reviewed_by, rejected_at, document_id, file_name, file_type, link_host, suggested_type, suggested_reason, suggested_at)
                    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(id, message.id, item.kind, flag, state, at, addDays(at, HOLD_DAYS), state === 'released' ? at : null, releasedBy, reviewedBy, state === 'rejected' ? at : null, documentId, fileName, fileType, linkHost, guess.type, reasonsText(guess), at);
        out.captures.push({ id, state, flag, documentId, isNew: true });
      }
      reconcileMessage(message.id);
      log('mailboxes', m.id, 'mail_captured', { messageId: message.id, captures: out.captures.filter((c) => c.isNew).length }, 'system');
      return out;
    });
  }

  // ---------------------------------------------------------------- the monitor (MI-13, MI-21, MI-40)
  /** The most pages of changes one run reads. A bigger mailbox carries on at the next run, from where this one stopped. */
  const MAX_PAGES_PER_RUN = 100;
  const running = new Set<string>();
  /** Microsoft asked us to wait: the mailbox is left alone until this time (the service clock, in ms). */
  const holdOff = new Map<string, number>();
  const noteError = (id: string, why: string | null) => { db.prepare("UPDATE mailboxes SET last_error = ? WHERE id = ? AND status = 'approved'").run(why, id); };


  /**
   * One message: what it brought is handed to recordCapture. Only real attachments count (a picture inside the text, such as a logo, is not one),
   * a file over the size limit is left on the server and flagged, a link to a file kept elsewhere is flagged and never opened (MI-10), and an attached
   * email is not taken. Returns how many captures were new.
   */
  async function captureOne(m: Row, msg: GraphMessage, token: string): Promise<{ captured: number } | { skipped: true }> {
    if (msg.isDraft) return { skipped: true };
    const atts = msg.hasAttachments ? await graph.attachments(token, msg.id) : [];
    const items: CaptureItem[] = [];
    for (const a of atts) {
      if (a.isInline || a.kind === 'item') continue;
      if (a.kind === 'reference') { items.push({ kind: 'unknown', flag: 'link_only', notFetched: { filename: a.name } }); continue; }
      if (a.size > MAX_FILE_BYTES) { items.push({ kind: 'unknown', flag: 'oversize', notFetched: { filename: a.name, declaredType: a.contentType } }); continue; }
      const data = await graph.attachmentBytes(token, msg.id, a.id, MAX_FILE_BYTES);
      if (!data) items.push({ kind: 'unknown', flag: 'oversize', notFetched: { filename: a.name, declaredType: a.contentType } });
      else items.push({ kind: 'unknown', file: { filename: a.name, declaredType: a.contentType, data } });
    }
    // No usable attachment: the email may itself be the receipt (an order confirmation, a subscription receipt). Only one that says so and shows an amount is kept, as a
    // body document held for the connector like everything else; the rest of the mail is never kept.
    // A mail that only says the invoice is online (a link, no file and no amount of its own) is flagged for a person, never dropped (MI-10). Only the host of the
    // link is kept, and the link is never opened.
    let bodyText: string | undefined;
    if (items.length === 0) {
      const text = bodyToText(msg.body, msg.bodyType);
      if (text && looksLikeReceipt(msg.subject, text)) { bodyText = text; items.push({ kind: 'unknown', flag: 'body_document' }); }
      else if (text && saysInvoiceIsOnline(msg.subject, text)) {
        const host = linkHosts(msg.body, msg.bodyType)[0];
        if (host) items.push({ kind: 'unknown', flag: 'link_only', linkHost: host });
      }
      if (items.length === 0) return { skipped: true };
    }
    // Only a sender the connector trusts needs its email checked: that is the one case where "who it is from" lets it skip the hold.
    let senderVerified = false;
    const trusted = (db.prepare('SELECT rule FROM mail_senders WHERE mailbox_id = ? AND address = ?').get(m.id, msg.senderAddress) as Row | undefined)?.rule === 'trusted';
    if (trusted && graph.messageHeaders) {
      try { senderVerified = senderAuthentication(await graph.messageHeaders(token, msg.id), msg.senderAddress) === 'verified'; } catch { senderVerified = false; }
    }
    try {
      const r = recordCapture({ mailboxId: m.id, bodyText, senderVerified, providerMessageId: msg.id, senderAddress: msg.senderAddress, senderName: msg.senderName, receivedAt: msg.receivedAt, subject: msg.subject,
        originalFolderId: msg.parentFolderId || 'inbox', originalFolderName: 'Inbox', items });
      return 'captures' in r ? { captured: r.captures.filter((c) => c.isNew).length } : { skipped: true };
    } catch (e) {
      // An email whose sender or date cannot be stored cannot be recorded. It is counted as skipped, never silently: the connector sees the count.
      if (e instanceof ApiError && e.status === 422) return { skipped: true };
      throw e;
    }
  }

  /**
   * Reads the Inbox's changes since last time and captures what they brought. The cursor moves only after a whole page is recorded, so a stop at
   * any moment (the program quits, Microsoft is unreachable) loses nothing and a replay changes nothing (C1, MI-13).
   */
  async function syncMailbox(mailboxId: string): Promise<CheckResult> {
    const out: CheckResult = { status: 'done', messages: 0, captured: 0, skipped: 0 };
    const first = mailboxRow(mailboxId);
    if (!first || first.status !== 'approved') return { ...out, status: 'stopped', why: 'not_approved' };
    if (!ctx.isEncrypted()) { noteError(mailboxId, 'encryption_needed'); return { ...out, status: 'failed', why: 'encryption_needed' }; }
    if (running.has(mailboxId)) return { ...out, status: 'busy' };
    if ((holdOff.get(mailboxId) ?? 0) > clockMs()) return { ...out, status: 'waiting', why: 'microsoft_busy' };
    running.add(mailboxId);
    try {
      let restarted = false;
      for (let page = 0; page < MAX_PAGES_PER_RUN; page++) {
        const token = await accessToken(mailboxId);
        const m = mailboxRow(mailboxId);
        if (!m || m.status === 'disconnected' || m.status === 'waiting_approval') return { ...out, status: 'stopped', why: 'not_approved' };
        if (!token) return { ...out, status: 'failed', why: m.last_error ?? 'no_sign_in' };
        if (m.status !== 'approved') return { ...out, status: 'stopped', why: 'not_approved' };
        let p;
        try {
          p = await graph.inboxPage(token, m.delta_token, m.backfill_from);
          for (const msg of p.messages) {
            out.messages++;
            try { const r = await captureOne(m, msg, token); if ('captured' in r) out.captured += r.captured; else out.skipped++; }
            catch (e) { if (e instanceof GraphError && e.kind === 'gone') out.skipped++; else throw e; }
          }
        } catch (e) {
          if (!(e instanceof GraphError)) throw e;
          if (e.kind === 'reset' && !restarted) { restarted = true; db.prepare("UPDATE mailboxes SET delta_token = NULL WHERE id = ? AND status = 'approved'").run(mailboxId); continue; }
          if (e.kind === 'throttled') holdOff.set(mailboxId, clockMs() + (e.retryAfterSeconds ?? 300) * 1000);
          const why = e.kind === 'throttled' ? 'microsoft_busy' : e.kind === 'unreachable' ? 'microsoft_unreachable' : e.kind === 'unauthorized' ? 'microsoft_refused' : 'microsoft_error';
          noteError(mailboxId, why);
          return { ...out, status: 'failed', why };
        }
        const done = p.delta !== null;
        tx(() => {
          db.prepare("UPDATE mailboxes SET delta_token = ?, last_error = NULL, last_checked_at = COALESCE(?, last_checked_at) WHERE id = ? AND status = 'approved'")
            .run(p.delta ?? p.next, done ? now() : null, mailboxId);
        });
        if (done) return out;
      }
      return { ...out, status: 'more' };
    } finally { running.delete(mailboxId); }
  }

  /** The connector or the owner asks for a check now, instead of waiting for the next one. */
  async function checkNow(mailboxId: string): Promise<CheckResult & { filed: number; filingFailed: number }> {
    const u = me();
    const m = ownMailbox(u, mailboxId);
    if (m.status !== 'approved') throw new ApiError(409, 'not_approved', 'Only an approved mailbox is checked.');
    if (!ctx.isEncrypted()) throw new ApiError(409, 'encryption_needed', 'This company file is not encrypted. Switch on encryption before mail is captured into it.');
    log('mailboxes', m.id, 'mail_check_requested', { mailbox: m.address });
    const r = await syncMailbox(m.id);
    const f = await fileMail(m.id, { manual: true });
    return { ...r, filed: f.moved, filingFailed: f.failed };
  }

  /** What runs every 15 minutes (MI-13): release what has waited its 7 days, then check every approved mailbox, one after the other. */
  async function tick(): Promise<{ released: number; checked: number }> {
    const { released } = releaseDue();
    const ids = (db.prepare("SELECT id FROM mailboxes WHERE status = 'approved' ORDER BY created_at, id").all() as Row[]).map((r) => r.id as string);
    let checked = 0;
    for (const id of ids) {
      const r = await syncMailbox(id); if (r.status === 'done' || r.status === 'more') checked++;
      await fileMail(id, { manual: false });
    }
    return { released, checked };
  }

  // ---------------------------------------------------------------- filing the email in the mailbox (MI-17 to MI-22, decided 2026-12-13)
  // The mailbox is filed only when a PERSON has decided something: a type picked at confirm (or set later), or a flag that needs attention. Books never
  // guesses a type. What should be true of each email is worked out from its captures (reconcileMessage) and written down as a pending move; a separate
  // step (fileMail) carries the moves out through Graph, so a stop, a refusal or a throttle leaves a pending or failed move to try again, never a lost one.
  const fullMailbox = (m: Row | undefined) => !!m && m.status === 'approved' && m.access === 'full' && m.signed_in_access === 'full';

  /**
   * Decides where one email should be and, if it is not there, queues exactly one move. Where it should be:
   *   - Needs attention while one of its captures has a flag nobody has marked done;
   *   - otherwise the folder of the type a person gave the earliest released capture;
   *   - otherwise nowhere new: it stays where it is.
   * An email whose captures were all rejected as "not financial" goes back to where it came from; that is carried out by fileMail (it needs no new record).
   */
  function reconcileMessage(messageId: string): void {
    const g = db.prepare('SELECT id, mailbox_id, original_folder_id, original_folder_name FROM mail_messages WHERE id = ?').get(messageId) as Row | undefined;
    if (!g || !fullMailbox(mailboxRow(g.mailbox_id))) return;
    const filings = db.prepare('SELECT state, to_folder FROM mail_filings WHERE capture_id IN (SELECT id FROM mail_captures WHERE message_id = ?) ORDER BY rowid').all(messageId) as Row[];
    if (filings.some((f) => f.state === 'pending' || f.state === 'failed')) return; // one move at a time: the next is decided when this one is settled
    const live = (db.prepare('SELECT id, state, kind, flag, flag_resolved_at, released_at FROM mail_captures WHERE message_id = ? AND state <> ? ORDER BY held_at, id').all(messageId, 'rejected') as Row[]);
    if (live.length === 0) return;
    const done = filings.filter((f) => f.state === 'done');
    const current: string | null = done.length ? done[done.length - 1].to_folder : null; // null: still where it came from
    const flagged = live.find((c) => c.flag !== 'none' && !c.flag_resolved_at);
    let target: { folder: BooksFolder; captureId: string } | null = null;
    if (flagged) target = { folder: 'Needs attention', captureId: flagged.id };
    else {
      const typed = live.filter((c) => c.state === 'released' && c.kind !== 'unknown').sort((a, b) => String(a.released_at).localeCompare(String(b.released_at)) || String(a.id).localeCompare(String(b.id)))[0];
      if (typed) target = { folder: TYPE_FOLDER[typed.kind as keyof typeof TYPE_FOLDER], captureId: typed.id };
    }
    if (!target || target.folder === current) return;
    db.prepare(`INSERT INTO mail_filings(id, capture_id, mailbox_id, from_folder_id, from_folder_name, to_folder, state, attempts, at) VALUES (?,?,?,?,?,?, 'pending', 0, ?)`)
      .run(randomUUID(), target.captureId, g.mailbox_id, current ? `books:${current}` : g.original_folder_id, current ?? g.original_folder_name, target.folder, now());
  }

  /** Carries out what is queued soon, after the request that caused it has answered. A failure is kept on the move itself, never thrown at the person. */
  function kickFiling(mailboxId: string): void {
    const m = mailboxRow(mailboxId);
    if (!fullMailbox(m)) return;
    ctx.defer(() => fileMail(mailboxId, { manual: false }));
  }

  const filingRunning = new Set<string>();
  const filingError = (e: GraphError): string => e.kind === 'throttled' ? 'microsoft_busy' : e.kind === 'unreachable' ? 'microsoft_unreachable' : e.kind === 'unauthorized' ? 'microsoft_refused'
    : e.kind === 'forbidden' ? 'microsoft_forbidden' : e.kind === 'gone' ? 'not_found' : 'microsoft_error';


  /**
   * Makes the Books folders under the Inbox if they are missing and carries out every waiting move, then every move back for mail the connector
   * decided is not financial. `manual` (a person asked for a check) tries again moves the timer has given up on.
   */
  async function fileMail(mailboxId: string, o: { manual: boolean }): Promise<FilingResult> {
    const out: FilingResult = { status: 'done', moved: 0, failed: 0 };
    if (!fullMailbox(mailboxRow(mailboxId))) return { ...out, status: 'stopped', why: 'not_full_access' };
    if (!ctx.isEncrypted()) return { ...out, status: 'stopped', why: 'encryption_needed' };
    if (filingRunning.has(mailboxId)) return { ...out, status: 'busy' };
    if ((holdOff.get(mailboxId) ?? 0) > clockMs()) return { ...out, status: 'waiting', why: 'microsoft_busy' };
    filingRunning.add(mailboxId);
    try {
      let token = await accessToken(mailboxId);
      if (!token) return { ...out, status: 'failed', why: mailboxRow(mailboxId)?.last_error ?? 'no_sign_in' };
      let folders: { id: string; name: string }[] | null = null;
      const listFolders = async () => { folders = await graph.inboxFolders(token!); return folders; };
      const folderId = async (name: BooksFolder, fresh = false): Promise<string> => {
        const have = (fresh || !folders ? await listFolders() : folders).find((f) => f.name.toLowerCase() === name.toLowerCase());
        if (have) return have.id;
        try { const made = await graph.createInboxFolder(token!, name); folders = [...(folders ?? []), made]; return made.id; }
        catch (e) { // another run, or the person, may have made it a moment ago: look again before giving up
          if (!(e instanceof GraphError) || e.kind === 'throttled' || e.kind === 'unreachable' || e.kind === 'unauthorized') throw e;
          const again = (await listFolders()).find((f) => f.name.toLowerCase() === name.toLowerCase());
          if (again) return again.id;
          throw e;
        }
      };
      for (let round = 0; round < 20; round++) {
        const open = db.prepare(`SELECT f.id, f.to_folder, f.attempts, g.id AS message_id, g.provider_message_id FROM mail_filings f JOIN mail_captures c ON c.id = f.capture_id JOIN mail_messages g ON g.id = c.message_id
                                 WHERE f.mailbox_id = ? AND f.state IN ('pending','failed') ${o.manual ? '' : `AND f.attempts < ${MAX_AUTO_ATTEMPTS}`} ORDER BY f.at, f.rowid LIMIT 200`).all(mailboxId) as Row[];
        if (open.length === 0) break;
        let progressed = false;
        for (const f of open) {
          const stillFull = mailboxRow(mailboxId); if (!fullMailbox(stillFull)) return { ...out, status: 'stopped', why: 'not_full_access' };
          token = (await accessToken(mailboxId)) ?? token;
          const fail = (why: string) => { db.prepare("UPDATE mail_filings SET state = 'failed', attempts = attempts + 1, last_error = ? WHERE id = ? AND state IN ('pending','failed')").run(why, f.id); out.failed++; };
          try {
            let dest = await folderId(f.to_folder as BooksFolder);
            try { await graph.moveMessage(token, f.provider_message_id, dest); }
            catch (e) {
              // "Not found" can mean the folder was deleted since the list was read. Look again, make it if missing, and try once more.
              if (!(e instanceof GraphError) || e.kind !== 'gone') throw e;
              dest = await folderId(f.to_folder as BooksFolder, true);
              await graph.moveMessage(token, f.provider_message_id, dest);
            }
            db.prepare("UPDATE mail_filings SET state = 'done', attempts = attempts + 1, last_error = NULL WHERE id = ? AND state IN ('pending','failed')").run(f.id);
            log('mailboxes', mailboxId, 'mail_filed', { messageId: f.message_id, to: f.to_folder }, 'system');
            out.moved++; progressed = true;
            tx(() => reconcileMessage(f.message_id)); // the next move for this email, if what it should be has changed meanwhile
          } catch (e) {
            if (!(e instanceof GraphError)) throw e;
            const why = filingError(e);
            if (e.kind === 'throttled') holdOff.set(mailboxId, clockMs() + (e.retryAfterSeconds ?? 300) * 1000);
            fail(e.kind === 'gone' ? 'message_gone' : why);
            if (e.kind === 'throttled' || e.kind === 'unreachable' || e.kind === 'unauthorized' || e.kind === 'forbidden') { noteError(mailboxId, why); return { ...out, status: 'failed', why }; }
          }
        }
        if (!progressed) break;
      }
      // Mail the connector decided is not financial goes back to the folder it came from (MI-19). It needs no new record: the move is undone.
      const back = db.prepare(`SELECT g.id AS message_id, g.provider_message_id FROM mail_messages g WHERE g.mailbox_id = ?
        AND EXISTS (SELECT 1 FROM mail_filings f JOIN mail_captures c ON c.id = f.capture_id WHERE c.message_id = g.id AND f.state = 'done')
        AND NOT EXISTS (SELECT 1 FROM mail_captures c WHERE c.message_id = g.id AND c.state <> 'rejected') LIMIT 200`).all(mailboxId) as Row[];
      for (const b of back) {
        const first = db.prepare(`SELECT f.from_folder_id FROM mail_filings f JOIN mail_captures c ON c.id = f.capture_id WHERE c.message_id = ? ORDER BY f.rowid LIMIT 1`).get(b.message_id) as Row;
        token = (await accessToken(mailboxId)) ?? token;
        const note = (why: string | null) => db.prepare("UPDATE mail_filings SET last_error = ? WHERE state = 'done' AND capture_id IN (SELECT id FROM mail_captures WHERE message_id = ?)").run(why, b.message_id);
        try {
          try { await graph.moveMessage(token, b.provider_message_id, first.from_folder_id); }
          catch (e) { // the folder it came from is gone: the Inbox is the safe place, and the email is still back where a person will see it (E4)
            if (!(e instanceof GraphError) || e.kind !== 'gone') throw e;
            await graph.moveMessage(token, b.provider_message_id, 'inbox');
          }
          tx(() => {
            db.prepare("UPDATE mail_filings SET state = 'undone', undone_at = ?, last_error = NULL WHERE state = 'done' AND capture_id IN (SELECT id FROM mail_captures WHERE message_id = ?)").run(now(), b.message_id);
            log('mailboxes', mailboxId, 'mail_filing_undone', { messageId: b.message_id }, 'system');
          });
          out.moved++;
        } catch (e) {
          if (!(e instanceof GraphError)) throw e;
          const why = e.kind === 'gone' ? 'message_gone' : filingError(e);
          if (e.kind === 'throttled') holdOff.set(mailboxId, clockMs() + (e.retryAfterSeconds ?? 300) * 1000);
          note(why); out.failed++;
          if (e.kind !== 'gone') { noteError(mailboxId, why); return { ...out, status: 'failed', why }; }
        }
      }
      return { ...out, status: out.failed ? 'failed' : 'done', ...(out.failed ? { why: 'some_moves_failed' } : {}) };
    } finally { filingRunning.delete(mailboxId); }
  }

  // ---------------------------------------------------------------- the mail client: reading a mailbox (Phase 4, read only)
  // Browsing is for the mailbox's connector and the owner, on any approved mailbox (read only or full: organizing is a separate act that needs full access).
  // Nothing here changes the mailbox: not even the read flag. An owner reading another person's mailbox leaves a record, one per act.
  const MAX_ATTACHMENT_DOWNLOAD = 25 * 1024 * 1024;
  const graphProblem = (e: unknown): never => {
    if (e instanceof GraphError) {
      if (e.kind === 'unauthorized') throw new ApiError(409, 'sign_in_expired', 'Microsoft no longer accepts the sign-in for this mailbox. Reconnect it.');
      if (e.kind === 'throttled') throw new ApiError(429, 'microsoft_busy', 'Microsoft asked Books to slow down. Try again in a minute.');
      if (e.kind === 'gone') throw new ApiError(404, 'not_found', 'Microsoft no longer has that.');
      if (e.kind === 'forbidden') throw new ApiError(403, 'forbidden', 'Microsoft did not allow that.');
      throw new ApiError(502, 'microsoft_unreachable', e.kind === 'unreachable' ? 'Microsoft could not be reached. Check the internet connection.' : 'Microsoft gave an answer Books could not use.');
    }
    throw e;
  };
  const browseId = (v: unknown, path: string): string => {
    if (typeof v !== 'string' || v.length === 0 || v.length > 512 || /[\u0000-\u001f]/.test(v)) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path, message: 'Not a valid id' }]);
    return v;
  };
  async function browse<T>(mailboxId: string, what: string, detail: Record<string, unknown>, fn: (token: string, m: Row) => Promise<T>): Promise<T> {
    const u = requireConnecting();
    const m = ownMailbox(u, mailboxId);
    if (m.status !== 'approved') throw new ApiError(409, 'not_approved', 'This mailbox is not approved, so it cannot be read.');
    tx(() => auditOwnerRead(u, m, what, detail));
    const token = await accessToken(m.id as string);
    if (!token) throw new ApiError(409, 'sign_in_needed', 'This mailbox needs to be signed in again.');
    try { return await fn(token, m); } catch (e) { return graphProblem(e); }
  }
  const browseFolders = (mailboxId: string) => browse(mailboxId, 'browse_folders', {}, async (token, m) => ({ mailboxId: m.id as string, access: m.signed_in_access as string, canOrganize: m.access === 'full' && m.signed_in_access === 'full', folders: await graph.allFolders(token) }));
  async function browseMessages(mailboxId: string, input: unknown) {
    const o = (input ?? {}) as { folderId?: unknown; skip?: unknown };
    requireConnecting();
    const folderId = browseId(o.folderId, 'folderId');
    const skip = o.skip === undefined ? 0 : o.skip;
    if (typeof skip !== 'number' || !Number.isInteger(skip) || skip < 0 || skip > 100_000) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'skip', message: 'Not a valid position' }]);
    return browse(mailboxId, 'browse_messages', { folderId }, async (token) => { const r = await graph.listMessages(token, folderId, skip, 25); return { folderId, skip, messages: r.messages, next: r.more ? skip + 25 : null }; });
  }
  async function browseMessage(mailboxId: string, messageId: unknown) {
    requireConnecting();
    const id = browseId(messageId, 'messageId');
    return browse(mailboxId, 'message_read', { messageId: id }, async (token) => {
      const full = await graph.getMessage(token, id);
      if (!full) throw new GraphError('gone');
      const attachments = full.hasAttachments ? await graph.attachments(token, id) : [];
      const { body, bodyType, ...rest } = full;
      return { ...rest, attachments, html: bodyType === 'html' ? sanitizeEmailHtml(body) : null, text: bodyType === 'html' ? bodyToText(body, 'html') : bodyToText(body, 'text'), policy: FRAME_POLICY };
    });
  }
  async function browseAttachment(mailboxId: string, messageId: unknown, attachmentId: unknown) {
    requireConnecting();
    const mid = browseId(messageId, 'messageId'); const aid = browseId(attachmentId, 'attachmentId');
    return browse(mailboxId, 'attachment_download', { messageId: mid, attachmentId: aid }, async (token) => {
      const meta = (await graph.attachments(token, mid)).find((a) => a.id === aid);
      if (!meta || meta.kind !== 'file') throw new GraphError('gone');
      if (meta.size > MAX_ATTACHMENT_DOWNLOAD) throw new ApiError(413, 'too_large', 'That file is larger than 25 MB.');
      const data = await graph.attachmentBytes(token, mid, aid, MAX_ATTACHMENT_DOWNLOAD);
      if (!data) throw new ApiError(413, 'too_large', 'That file is larger than 25 MB.');
      return { filename: cleanFileName(meta.name), data };
    });
  }

  // ---------------------------------------------------------------- the mail client: organizing a mailbox (Phase 4b, full access only)
  // Move emails (also to Deleted Items: Books never deletes for good), make folders, rename folders, undo. Every act is written to mail_actions first (pending),
  // then settled, so it can be undone and is on record. Only the mailbox's connector or an owner, only a mailbox approved with full access and signed in with it.
  const organizing = new Set<string>();
  const BOOKS_FOLDER_NAMES = new Set(['invoices', 'receipts', 'statements', 'needs attention']);
  const folderName = (v: unknown, path = 'name'): string => {
    const t = typeof v === 'string' ? v.trim() : '';
    if (t.length < 1 || t.length > 255 || /[\u0000-\u001f\u007f]/.test(t) || /^\.+$/.test(t)) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path, message: 'A folder name is 1 to 255 characters, on one line' }]);
    return t;
  };
  const ACTION_COLUMNS = 'id, kind, state, message_id, subject, from_folder_id, from_folder_name, to_folder_id, to_folder_name, folder_id, parent_id, old_name, new_name, last_error, at, undone_at, actor_id';
  async function organize<T>(mailboxId: string, what: string, detail: Record<string, unknown>, fn: (token: string, m: Row, actor: string, folders: GraphFolder[]) => Promise<T>, lock = true): Promise<T> {
    const u = requireConnecting(); const actor = u.id;
    const m = ownMailbox(u, mailboxId);
    if (m.status !== 'approved') throw new ApiError(409, 'not_approved', 'This mailbox is not approved, so it cannot be changed.');
    if (m.access !== 'full' || m.signed_in_access !== 'full') throw new ApiError(409, 'read_only', 'This mailbox was connected read only, so Books will not change it. Sign in again with full access to organize it.');
    if (lock && organizing.has(m.id as string)) throw new ApiError(409, 'busy', 'Another change to this mailbox is still running. Try again in a moment.');
    if (lock) organizing.add(m.id as string);
    try {
      tx(() => auditOwnerRead(u, m, what, detail));
      const token = await accessToken(m.id as string);
      if (!token) throw new ApiError(409, 'sign_in_needed', 'This mailbox needs to be signed in again.');
      try { return await fn(token, m, actor, await graph.allFolders(token)); } catch (e) { return graphProblem(e); }
    } finally { if (lock) organizing.delete(m.id as string); }
  }
  const settle = (id: string, state: 'done' | 'failed', extra: { folderId?: string; error?: string } = {}) => db.prepare('UPDATE mail_actions SET state = ?, folder_id = COALESCE(?, folder_id), last_error = ? WHERE id = ?').run(state, extra.folderId ?? null, extra.error ?? null, id);
  const errCode = (e: unknown) => (e instanceof GraphError ? e.kind : 'failed').replace(/[^a-z0-9_]/g, '_').slice(0, 60) || 'failed';
  const placeName = (folders: GraphFolder[], id: string) => cleanText(folders.find((f) => f.id === id)?.name ?? '').slice(0, 255) || 'Folder';
  const isBooksFolder = (folders: GraphFolder[], f: GraphFolder) => f.wellKnown !== null || (BOOKS_FOLDER_NAMES.has(f.name.toLowerCase()) && folders.find((p) => p.id === f.parentId)?.wellKnown === 'inbox');

  async function moveMessages(mailboxId: string, input: unknown) {
    const o = (input ?? {}) as { messageIds?: unknown; toFolderId?: unknown };
    requireConnecting();
    if (!Array.isArray(o.messageIds) || o.messageIds.length < 1 || o.messageIds.length > 50) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'messageIds', message: 'Choose 1 to 50 emails' }]);
    const ids = [...new Set(o.messageIds.map((v, i) => browseId(v, `messageIds.${i}`)))];
    const to = browseId(o.toFolderId, 'toFolderId');
    return organize(mailboxId, 'move_messages', { count: ids.length, to }, async (token, m, actor, folders) => {
      const dest = folders.find((f) => f.id === to);
      if (!dest) throw new ApiError(404, 'folder_not_found', 'That folder does not exist in this mailbox.');
      const results: { messageId: string; state: 'done' | 'skipped' | 'failed'; why?: string; actionId?: string }[] = [];
      let stop: string | null = null;
      for (const id of ids) {
        if (stop) { results.push({ messageId: id, state: 'failed', why: stop }); continue; }
        let full: Awaited<ReturnType<GraphClient['getMessage']>>;
        try { full = await graph.getMessage(token, id); } catch (e) { const why = errCode(e); if (why === 'throttled' || why === 'unauthorized') stop = why; results.push({ messageId: id, state: 'failed', why }); continue; }
        if (!full) { results.push({ messageId: id, state: 'failed', why: 'gone' }); continue; }
        if (full.folderId === to) { results.push({ messageId: id, state: 'skipped', why: 'same_folder' }); continue; }
        const actionId = randomUUID();
        tx(() => db.prepare(`INSERT INTO mail_actions(id, mailbox_id, actor_id, kind, state, message_id, subject, from_folder_id, from_folder_name, to_folder_id, to_folder_name, at) VALUES (?,?,?, 'move', 'pending', ?,?,?,?,?,?,?)`)
          .run(actionId, m.id, actor, id, cleanText(full.subject).slice(0, 300), full.folderId, placeName(folders, full.folderId), to, placeName(folders, to), now()));
        try {
          await graph.moveMessage(token, id, to);
          tx(() => { settle(actionId, 'done'); log('mailboxes', m.id as string, 'mail_moved', { actionId, from: placeName(folders, full.folderId), to: dest.name }); });
          results.push({ messageId: id, state: 'done', actionId });
        } catch (e) {
          const why = errCode(e); tx(() => settle(actionId, 'failed', { error: why }));
          if (why === 'throttled' || why === 'unauthorized') stop = why;
          results.push({ messageId: id, state: 'failed', why });
        }
      }
      return { results };
    });
  }

  async function createFolder(mailboxId: string, input: unknown) {
    const o = (input ?? {}) as { parentId?: unknown; name?: unknown };
    requireConnecting();
    const name = folderName(o.name);
    const parentId = o.parentId === null || o.parentId === undefined ? null : browseId(o.parentId, 'parentId');
    return organize(mailboxId, 'create_folder', { parentId }, async (token, m, actor, folders) => {
      const parent = parentId === null ? null : folders.find((f) => f.id === parentId);
      if (parentId !== null && !parent) throw new ApiError(404, 'folder_not_found', 'The folder to put it in does not exist.');
      if (folders.some((f) => f.parentId === parentId && f.name.toLowerCase() === name.toLowerCase())) throw new ApiError(409, 'name_taken', 'There is already a folder with that name there.');
      if (parent?.wellKnown === 'inbox' && BOOKS_FOLDER_NAMES.has(name.toLowerCase())) throw new ApiError(409, 'reserved_name', 'Books makes the Invoices, Receipts, Statements and Needs attention folders itself, and keeps those names for them.');
      const actionId = randomUUID();
      tx(() => db.prepare(`INSERT INTO mail_actions(id, mailbox_id, actor_id, kind, state, parent_id, new_name, at) VALUES (?,?,?, 'create_folder', 'pending', ?,?,?)`).run(actionId, m.id, actor, parentId, name, now()));
      try {
        const made = await graph.createFolder(token, parentId, name);
        tx(() => { settle(actionId, 'done', { folderId: made.id }); log('mailboxes', m.id as string, 'mail_folder_created', { actionId, name, parent: parent?.name ?? null }); });
        return { actionId, folder: { id: made.id, name: made.name, parentId } };
      } catch (e) { tx(() => settle(actionId, 'failed', { error: errCode(e) })); throw e; }
    });
  }

  async function renameFolder(mailboxId: string, input: unknown) {
    const o = (input ?? {}) as { folderId?: unknown; name?: unknown };
    requireConnecting();
    const id = browseId(o.folderId, 'folderId'); const name = folderName(o.name);
    return organize(mailboxId, 'rename_folder', { folderId: id }, async (token, m, actor, folders) => {
      const f = folders.find((x) => x.id === id);
      if (!f) throw new ApiError(404, 'folder_not_found', 'That folder does not exist in this mailbox.');
      if (isBooksFolder(folders, f)) throw new ApiError(409, 'folder_kept', 'Microsoft\u2019s own folders and the folders Books files mail into keep their names.');
      if (f.name === name) throw new ApiError(409, 'same_name', 'That is already its name.');
      const parent = folders.find((p) => p.id === f.parentId);
      if (folders.some((x) => x.id !== f.id && x.parentId === f.parentId && x.name.toLowerCase() === name.toLowerCase())) throw new ApiError(409, 'name_taken', 'There is already a folder with that name there.');
      if (parent?.wellKnown === 'inbox' && BOOKS_FOLDER_NAMES.has(name.toLowerCase())) throw new ApiError(409, 'reserved_name', 'Books keeps the Invoices, Receipts, Statements and Needs attention names for its own folders.');
      const actionId = randomUUID();
      tx(() => db.prepare(`INSERT INTO mail_actions(id, mailbox_id, actor_id, kind, state, folder_id, old_name, new_name, at) VALUES (?,?,?, 'rename_folder', 'pending', ?,?,?,?)`).run(actionId, m.id, actor, id, f.name, name, now()));
      try {
        await graph.renameFolder(token, id, name);
        tx(() => { settle(actionId, 'done'); log('mailboxes', m.id as string, 'mail_folder_renamed', { actionId, from: f.name, to: name }); });
        return { actionId };
      } catch (e) { tx(() => settle(actionId, 'failed', { error: errCode(e) })); throw e; }
    });
  }

  /** What was done lately in this mailbox, newest first, and whether each can still be undone. Reading the record is reading the mailbox: same people, same audit. */
  async function listActions(mailboxId: string) {
    const u = requireConnecting();
    const m = ownMailbox(u, mailboxId);
    tx(() => auditOwnerRead(u, m, 'list_actions'));
    const rows = db.prepare(`SELECT ${ACTION_COLUMNS}, rowid AS seq FROM mail_actions WHERE mailbox_id = ? ORDER BY rowid DESC LIMIT 50`).all(m.id) as Row[];
    return {
      mailboxId: m.id as string,
      actions: rows.map((r) => {
        const later = r.state === 'done' && (r.kind === 'move'
          ? db.prepare(`SELECT 1 FROM mail_actions WHERE mailbox_id = ? AND message_id = ? AND rowid > ? AND state IN ('pending','done')`).get(m.id, r.message_id, r.seq)
          : r.kind === 'rename_folder' ? db.prepare(`SELECT 1 FROM mail_actions WHERE mailbox_id = ? AND folder_id = ? AND kind = 'rename_folder' AND rowid > ? AND state IN ('pending','done')`).get(m.id, r.folder_id, r.seq) : true);
        const { seq: _seq, actor_id: _actor, ...rest } = r;
        return { id: rest.id, kind: rest.kind, state: rest.state, subject: rest.subject ?? null, from: rest.from_folder_name ?? null, to: rest.to_folder_name ?? null, oldName: rest.old_name ?? null, newName: rest.new_name ?? null, error: rest.last_error ?? null, at: rest.at, undoneAt: rest.undone_at ?? null, mine: _actor === u.id, undoable: r.state === 'done' && !later };
      }),
    };
  }

  async function undoAction(mailboxId: string, actionId: unknown) {
    requireConnecting();
    const aid = browseId(actionId, 'actionId');
    return organize(mailboxId, 'undo', { actionId: aid }, async (token, m, actor, folders) => {
      const a = db.prepare('SELECT * FROM mail_actions WHERE id = ? AND mailbox_id = ?').get(aid, m.id) as Row | undefined;
      if (!a) throw new ApiError(404, 'not_found', 'That action is not known.');
      if (a.state === 'undone') throw new ApiError(409, 'already_undone', 'That was already undone.');
      if (a.state !== 'done') throw new ApiError(409, 'not_done', 'That did not happen, so there is nothing to undo.');
      if (a.kind === 'create_folder') throw new ApiError(409, 'not_undoable', 'Books never deletes a folder. Delete it in Outlook if you do not want it.');
      const rowid = (db.prepare('SELECT rowid AS r FROM mail_actions WHERE id = ?').get(aid) as Row).r;
      const later = a.kind === 'move'
        ? db.prepare(`SELECT 1 FROM mail_actions WHERE mailbox_id = ? AND message_id = ? AND rowid > ? AND state IN ('pending','done')`).get(m.id, a.message_id, rowid)
        : db.prepare(`SELECT 1 FROM mail_actions WHERE mailbox_id = ? AND folder_id = ? AND kind = 'rename_folder' AND rowid > ? AND state IN ('pending','done')`).get(m.id, a.folder_id, rowid);
      if (later) throw new ApiError(409, 'changed_since', 'Something else was done to it since. Undo that first.');
      if (a.kind === 'move') {
        const now_ = await graph.getMessage(token, a.message_id as string);
        if (!now_) throw new ApiError(409, 'changed_since', 'That email is no longer there.');
        if (now_.folderId !== a.to_folder_id) throw new ApiError(409, 'changed_since', 'That email was moved again outside Books, so it is left where it is.');
        if (!folders.some((f) => f.id === a.from_folder_id)) throw new ApiError(409, 'folder_gone', 'The folder it came from no longer exists.');
        await graph.moveMessage(token, a.message_id as string, a.from_folder_id as string);
      } else {
        const f = folders.find((x) => x.id === a.folder_id);
        if (!f) throw new ApiError(409, 'folder_gone', 'That folder no longer exists.');
        if (f.name !== a.new_name) throw new ApiError(409, 'changed_since', 'That folder was renamed again outside Books, so it is left as it is.');
        await graph.renameFolder(token, a.folder_id as string, a.old_name as string);
      }
      tx(() => {
        db.prepare("UPDATE mail_actions SET state = 'undone', undone_at = ?, undone_by = ? WHERE id = ?").run(now(), actor, aid);
        log('mailboxes', m.id as string, 'mail_action_undone', { actionId: aid, kind: a.kind });
      });
      return { actionId: aid };
    });
  }

  // ---------------------------------------------------------------- the mail client: cleanup proposals (Phase 4c)
  // A proposal only. Nothing is moved here: the person reviews it and approves what they want, and the moves go through moveMessages and createFolder (the journal, Undo).
  const CLEANUP_PROBLEMS: Record<string, [number, string]> = {
    rejected: [409, 'The AI service did not accept its key. The owner can reconnect it in Settings, AI.'], unreachable: [502, 'The AI service could not be reached.'],
    busy: [429, 'The AI service is busy. Try again in a minute.'], failed: [502, 'The AI service gave an answer Books could not use.'],
  };
  async function cleanupOptions(mailboxId: string) {
    const u = requireConnecting(); const m = ownMailbox(u, mailboxId);
    const r = ctx.cleanup.route();
    return { mailboxId: m.id as string, canClean: m.status === 'approved' && m.access === 'full' && m.signed_in_access === 'full', ai: r.ok ? { ok: true as const, label: r.label } : { ok: false as const, reason: r.reason } };
  }
  async function planCleanup(mailboxId: string, input: unknown) {
    const o = (input ?? {}) as { folderId?: unknown; goal?: unknown; rules?: unknown; ai?: unknown };
    requireConnecting();
    const folderId = browseId(o.folderId, 'folderId');
    const goal = cleanGoal(o.goal);
    const r = (o.rules ?? {}) as Record<string, unknown>;
    for (const k of ['unsubscribe', 'marketing', 'junk']) if (r[k] !== undefined && typeof r[k] !== 'boolean') throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: `rules.${k}`, message: 'Must be on or off' }]);
    if (o.ai !== undefined && typeof o.ai !== 'boolean') throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'ai', message: 'Must be on or off' }]);
    const rules: CleanupRules = { unsubscribe: r.unsubscribe === true, marketing: r.marketing === true, junk: r.junk === true };
    const useAi = o.ai === true;
    if (!useAi && !rules.unsubscribe && !rules.marketing && !rules.junk) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'rules', message: 'Choose at least one way to look for mail to tidy' }]);
    return organize(mailboxId, 'cleanup_plan', { folderId, ai: useAi }, async (token, m, actor, folders) => {
      const source = folders.find((f) => f.id === folderId);
      if (!source) throw new ApiError(404, 'folder_not_found', 'That folder does not exist in this mailbox.');
      if (['deleteditems', 'sentitems', 'drafts'].includes(source.wellKnown ?? '')) throw new ApiError(409, 'folder_not_cleanable', 'Deleted Items, Sent Items and Drafts are not cleaned up.');
      const route = useAi ? ctx.cleanup.route() : null;
      if (route && !route.ok) throw new ApiError(409, 'ai_not_allowed', route.reason);
      // read the newest messages of the folder
      const listed: GraphSummary[] = []; let skip = 0;
      while (listed.length < CLEANUP_MAX_SCAN) {
        const page = await graph.listMessages(token, folderId, skip, 100);
        listed.push(...page.messages.slice(0, CLEANUP_MAX_SCAN - listed.length));
        if (!page.more || page.messages.length === 0) break; skip += page.messages.length;
      }
      // a message with a file, a picture inside it, or an unsent draft is never proposed for anything
      let withFiles = 0; let withPictures = 0;
      const eligible: { m: GraphSummary; text: string }[] = [];
      const candidates = listed.filter((x) => { if (x.hasAttachments) { withFiles++; return false; } return !x.isDraft; });
      for (let i = 0; i < candidates.length; i += 5) {
        const got = await Promise.all(candidates.slice(i, i + 5).map(async (x) => ({ x, full: await graph.getMessage(token, x.id) })));
        for (const { x, full } of got) {
          if (!full || full.folderId !== folderId) continue;
          if (full.bodyType === 'html' && hasInlineImage(full.body)) { withPictures++; continue; }
          eligible.push({ m: x, text: bodyToText(full.body, full.bodyType) });
        }
      }
      const runId = randomUUID();
      tx(() => db.prepare('INSERT INTO mail_cleanup_runs(id, mailbox_id, actor_id, folder_id, folder_name, provider, model, goal, scanned, at) VALUES (?,?,?,?,?,?,?,?,?,?)')
        .run(runId, m.id, actor, folderId, cleanText(source.name).slice(0, 255) || 'Folder', route && route.ok ? route.provider : 'rules', route && route.ok ? route.model : null, goal ?? null, listed.length, now()));
      const suggestions: Suggestion[] = []; const decided = new Set<string>();
      for (const { m: x, text } of eligible) {
        const why = ruleFor(x, text, rules);
        if (why) { suggestions.push({ messageId: x.id, subject: x.subject, sender: x.senderName || x.senderAddress, reason: why, by: 'rules', action: { type: 'trash' } }); decided.add(x.id); }
      }
      const notes: string[] = []; let dropped = 0;
      if (route && route.ok) {
        const rest = eligible.filter((e) => !decided.has(e.m.id)).map((e) => e.m);
        for (let i = 0; i < rest.length; i += CLEANUP_BATCH) {
          const batch = rest.slice(i, i + CLEANUP_BATCH);
          tx(() => db.prepare('UPDATE mail_cleanup_runs SET sent = sent + ? WHERE id = ?').run(batch.length, runId)); // written before it is sent
          let answer: unknown;
          try { answer = await ctx.cleanup.ask(route, buildPrompt(folders, folderId, batch, goal)); }
          catch (e) { const kind = e instanceof CloudError ? e.kind : 'failed'; const [status, text] = CLEANUP_PROBLEMS[kind] ?? CLEANUP_PROBLEMS.failed!; if (i === 0 && suggestions.length === 0) throw new ApiError(status, 'ai_failed', text); notes.push(text); break; }
          try { const v = validateReply(answer, folders, folderId, batch); suggestions.push(...v.suggestions); dropped += v.dropped; }
          catch (e) { if (!(e instanceof CleanupReplyError)) throw e; notes.push(`${e.message} ${batch.length} emails were left alone.`); }
        }
      }
      tx(() => { db.prepare('UPDATE mail_cleanup_runs SET suggested = ? WHERE id = ?').run(suggestions.length, runId); log('mailboxes', m.id as string, 'mail_cleanup_planned', { runId, folder: source.name, scanned: listed.length, suggested: suggestions.length, by: route && route.ok ? route.provider : 'rules' }); });
      return { runId, folderId, folderName: source.name, scanned: listed.length, considered: eligible.length, withFiles, withPictures, dropped, notes, by: route && route.ok ? route.label : null, suggestions };
    }, false);
  }

  // ---------------------------------------------------------------- outside AI for one document (MI-28)
  /** Whether outside AI can be asked about a document right now, and who would be sent it. For the screen to say so before a person chooses it. */
  function outsideAiStatus() {
    const u = me();
    if (!mayWorkDocuments(u)) throw new ApiError(403, 'forbidden', 'Your role is not allowed to do that.');
    const r = ctx.outsideAi.route();
    return r.ok ? { available: true as const, provider: r.label, model: r.model, maxChars: DOCUMENT_MAX_CHARS } : { available: false as const, reason: r.reason };
  }
  /**
   * The call that asks the outside service. The use is recorded at the moment the text is about to leave this computer (who, which document, which service
   * and model, how much text), so a failed request is on record too. The answer is untrusted and is checked against the document's own text by the caller.
   */
  function outsideAsker(u: Me, captureId: string, purpose: 'invoice' | 'receipt') {
    const r = ctx.outsideAi.route();
    if (!r.ok) throw new ApiError(409, 'outside_ai_unavailable', r.reason);
    return async (text: string): Promise<ModelBill | null> => {
      const sent = text.slice(0, DOCUMENT_MAX_CHARS);
      ctx.as(u.id, () => tx(() => {
        const id = randomUUID();
        db.prepare('INSERT INTO mail_ai_uses(id, capture_id, provider, model, purpose, used_by, used_at, chars_sent) VALUES (?,?,?,?,?,?,?,?)').run(id, captureId, r.provider, r.model, purpose, u.id, now(), sent.length);
        const m = db.prepare('SELECT g.mailbox_id FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id WHERE c.id = ?').get(captureId) as Row;
        log('mailboxes', m.mailbox_id as string, 'mail_outside_ai_used', { captureId, provider: r.provider, model: r.model, purpose, chars: sent.length });
      }));
      try { return await ctx.outsideAi.ask(r, sent); }
      catch (e) { const kind = e instanceof CloudError ? e.kind : 'failed'; throw new ApiError(502, 'ai_unreachable', failureText[kind]); }
    };
  }

  // ---------------------------------------------------------------- reading an invoice into a draft bill (MI-26, MI-27, MI-29)
  // The reading is the bill reader's (bill-scan.ts): the file's own text, every value checked against it, a DRAFT only, never posted by the program.
  // What is added here is where the draft came from, and the checks that matter for mail: a bill from a vendor Books has not seen, or from a sender
  // domain it has not seen with that vendor, must be confirmed by an owner or a bookkeeper before it can be posted (the database refuses otherwise).
  const mayWorkDocuments = (u: Me) => u.role === 'owner' || u.role === 'bookkeeper';
  const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1).toLowerCase();

  /** Starts reading a released invoice into a draft bill, as the person asking. Watch it with the bill reader's own progress (billDropProgress). */
  function startRead(captureId: string, input: unknown = {}) {
    const u = me();
    if (!mayWorkDocuments(u)) throw new ApiError(403, 'forbidden', 'Your role is not allowed to do that.');
    const c = db.prepare(`${CAPTURE_SELECT} WHERE c.id = ?`).get(captureId) as Row | undefined;
    if (!c || c.state !== 'released') throw new ApiError(404, 'not_found', 'That item is not known.');
    if (!c.document_id) throw new ApiError(409, 'no_file', 'There is no file to read for that item.');
    if (c.kind !== 'invoice') throw new ApiError(409, 'not_an_invoice', c.kind === 'unknown' ? 'Set its type to Invoice first. Only an invoice is read into a bill.' : 'Only an invoice is read into a bill.');
    if (c.draft_bill_id) throw new ApiError(409, 'already_read', 'That invoice has already been read into a draft bill.');
    const doc = db.prepare('SELECT filename, content_type, data FROM mail_documents WHERE id = ?').get(c.document_id) as Row;
    if (doc.content_type === 'text/csv') throw new ApiError(422, 'csv_not_a_bill', 'A CSV is a table of figures, not a bill. If it is a bank or card statement, set its type to Statement and import it on the Bank screen.');
    const kind = fileKind(Buffer.from(doc.data as Buffer));
    if (!kind) throw new ApiError(422, 'unsupported_file', 'Only PDF, PNG, JPEG and HEIC files can be read.');
    const ask = (input as { outsideAi?: unknown } | null)?.outsideAi === true ? outsideAsker(u, c.id, 'invoice') : undefined;
    const domain = domainOf(c.sender_address);
    const mailboxId = c.mailbox_id as string;
    return ctx.readBill({
      filename: nameForKind(doc.filename as string, kind), bytes: Buffer.from(doc.data as Buffer), ask,
      after: (made) => {
        // Inside the transaction that makes the draft: if anything here is refused, the bill, the vendor and the file are not made either.
        const known = new Set<string>();
        const email = String((db.prepare('SELECT email FROM vendors WHERE id = ?').get(made.vendorId) as Row).email ?? '');
        if (email.includes('@')) known.add(domainOf(email));
        for (const r of db.prepare(`SELECT DISTINCT d.sender_domain AS d FROM mail_drafts d JOIN bills b ON b.id = d.bill_id
                                    WHERE b.vendor_id = ? AND (d.review = 'clear' OR d.confirmed_at IS NOT NULL)`).all(made.vendorId) as Row[]) known.add(r.d as string);
        const reasons = [made.vendorCreated ? 'new_vendor' : '', known.has(domain) ? '' : 'new_sender_domain'].filter(Boolean).join(',');
        const review = reasons ? 'needs_confirmation' : 'clear';
        db.prepare('INSERT INTO mail_drafts(capture_id, bill_id, created_by, created_at, sender_domain, vendor_created, review, reasons) VALUES (?,?,?,?,?,?,?,?)')
          .run(c.id, made.billId, u.id, now(), domain, made.vendorCreated ? 1 : 0, review, reasons);
        // Where the invoice asks to be paid, against what is known for this vendor (only a person confirming ever adds to what is known).
        const details = readBankDetails(made.text);
        let bankReason = '';
        if (details.length) {
          const known = new Set((db.prepare('SELECT key_hash FROM vendor_bank_details WHERE vendor_id = ?').all(made.vendorId) as Row[]).map((r) => r.key_hash as string));
          bankReason = known.size === 0 ? 'new_bank_details' : details.some((d) => !known.has(d.keyHash)) ? 'changed_bank_details' : '';
          if (bankReason) db.prepare('INSERT INTO mail_draft_bank(capture_id, reason, found, created_at) VALUES (?,?,?,?)').run(c.id, bankReason, JSON.stringify(details.map((d) => ({ kind: d.kind, keyHash: d.keyHash, shown: d.shown }))), now());
        }
        log('mailboxes', mailboxId, 'mail_draft_made', { captureId: c.id, billId: made.billId, review, reasons: reasons ? reasons.split(',') : [], bankDetails: bankReason || null });
      },
    });
  }

  // ---------------------------------------------------------------- reading a receipt into a draft expense entry (MI-26, MI-27)
  /**
   * A receipt is already paid. The reading is the bill reader's (the file's own text, every value checked against it); the bookkeeper says which expense
   * account it is charged to and which account paid it, because a receipt does not reliably say. The result is a DRAFT entry with the file attached.
   */
  async function readReceipt(captureId: string, input: unknown) {
    const u = me();
    if (!mayWorkDocuments(u)) throw new ApiError(403, 'forbidden', 'Your role is not allowed to do that.');
    const o = (input ?? {}) as { chargeAccountId?: unknown; paidFromAccountId?: unknown; outsideAi?: unknown };
    const bad = (path: string, message: string) => new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path, message }]);
    if (typeof o.chargeAccountId !== 'string' || !o.chargeAccountId) throw bad('chargeAccountId', 'Choose the expense account this is charged to');
    if (typeof o.paidFromAccountId !== 'string' || !o.paidFromAccountId) throw bad('paidFromAccountId', 'Choose the account it was paid from');
    if (o.chargeAccountId === o.paidFromAccountId) throw bad('paidFromAccountId', 'The paying account must differ from the expense account');
    const acct = (id: string) => db.prepare('SELECT type, archived FROM accounts WHERE id = ?').get(id) as Row | undefined;
    const ch = acct(o.chargeAccountId), pf = acct(o.paidFromAccountId);
    if (!ch || ch.archived || ch.type !== 'expense') throw bad('chargeAccountId', 'Choose an expense account');
    if (!pf || pf.archived || !(pf.type === 'asset' || pf.type === 'liability')) throw bad('paidFromAccountId', 'Choose the bank, card or cash account it was paid from');
    const check = () => {
      const c = db.prepare(`${CAPTURE_SELECT} WHERE c.id = ?`).get(captureId) as Row | undefined;
      if (!c || c.state !== 'released') throw new ApiError(404, 'not_found', 'That item is not known.');
      if (!c.document_id && c.flag !== 'body_document') throw new ApiError(409, 'no_file', 'There is no file to read for that item.');
      if (c.kind !== 'receipt') throw new ApiError(409, 'not_a_receipt', c.kind === 'unknown' ? 'Set its type to Receipt first.' : 'Only a receipt is read into an expense entry.');
      if (c.draft_entry_id) throw new ApiError(409, 'already_read', 'That receipt has already been read into a draft entry.');
      return c;
    };
    const c = check();
    // A receipt is a file, or (an emailed receipt) the email's own text: either way it is read the same, and kept with the draft.
    let bytes: Buffer, name: string, read: { text: string };
    if (c.document_id) {
      const doc = db.prepare('SELECT filename, content_type, data FROM mail_documents WHERE id = ?').get(c.document_id) as Row;
      bytes = Buffer.from(doc.data as Buffer);
      const kind = fileKind(bytes);
      if (doc.content_type === 'text/csv') throw new ApiError(422, 'csv_not_a_bill', 'A CSV is a table of figures, not a receipt. If it is a bank or card statement, set its type to Statement and import it on the Bank screen.');
      if (!kind) throw new ApiError(422, 'unsupported_file', 'Only PDF, PNG, JPEG and HEIC files can be read.');
      name = nameForKind(doc.filename as string, kind);
      read = await readFileTextAsync(bytes, kind).catch(() => { throw new ApiError(422, 'unreadable', 'The file could not be read. Enter the receipt by hand.'); });
    } else {
      const body = (db.prepare('SELECT body_text FROM mail_messages WHERE id = ?').get(c.message_id) as Row).body_text as string | null;
      if (!body) throw new ApiError(422, 'no_text', 'The text of that email is not kept, so it cannot be read.');
      read = { text: body }; bytes = Buffer.from(body, 'utf8');
      name = `email-${String(c.received_at).slice(0, 10)}.txt`;
    }
    if (read.text.replace(/\s/g, '').length < 20) throw new ApiError(422, 'no_text', 'No text could be found in this file. It may be blank, too faint, or not a receipt. Enter it by hand.');
    const useModel = ctx.appleAllowed();
    const ask = o.outsideAi === true ? outsideAsker(u, c.id, 'receipt') : null;
    const facts = checkModelFacts(read.text, ask ? await ask(read.text) : await askAboutBill(useModel, read.text));
    if (facts.total === null || facts.total <= 0n) throw new ApiError(422, 'no_total', 'Could not find the total on this receipt, so no draft was made. Enter it by hand.');
    if (!facts.vendor) throw new ApiError(422, 'no_vendor', 'Could not tell who this receipt is from, so no draft was made. Enter it by hand.');
    const warnings: string[] = [...(facts.notes ?? [])];
    if (facts.by === 'rules') warnings.push('The receipt was read with plain rules. Check everything.');
    const { lines, warnings: lw } = buildLines(facts, facts.vendor);
    warnings.push(...lw.map((w) => w.replace(/\bbill\b/g, 'receipt')));
    const date = facts.date ?? ctx.today();
    if (!facts.date) warnings.push('No date was found, so today’s date was used.');
    const total = toCanonical(facts.total);
    // The reading took time and the request is over: the draft is made as the person who asked, and only if the capture is still unread.
    const made = ctx.as(u.id, () => tx(() => {
      check();
      const entry = ctx.createEntryDraft({
        date, memo: `Receipt from ${facts.vendor}${facts.number ? ` · ${facts.number}` : ''}`.slice(0, 500),
        lines: [
          ...lines.map((l) => ({ accountId: o.chargeAccountId as string, debit: toCanonical((l.qty * l.price) / 1000000n), credit: '0', memo: l.d.slice(0, 200) })),
          { accountId: o.paidFromAccountId as string, debit: '0', credit: total, memo: `Paid, ${facts.vendor}`.slice(0, 200) },
        ],
      });
      ctx.addEntryAttachment({ entryId: entry.id, filename: name, contentBase64: bytes.toString('base64') });
      if (!c.document_id && c.flag_resolved_at === null) {
        // the email body was the document and a draft has been made from it: the flag has been dealt with, so it leaves the list of what needs a person
        db.prepare('UPDATE mail_captures SET flag_resolved_at = ?, flag_resolved_by = ? WHERE id = ?').run(now(), u.id, c.id);
        reconcileMessage(c.message_id);
      }
      db.prepare('INSERT INTO mail_entry_drafts(capture_id, entry_id, created_by, created_at, charge_account_id, paid_from_account_id) VALUES (?,?,?,?,?,?)')
        .run(c.id, entry.id, u.id, now(), o.chargeAccountId, o.paidFromAccountId);
      log('mailboxes', c.mailbox_id as string, 'mail_entry_draft_made', { captureId: c.id, entryId: entry.id });
      return entry;
    }));
    // The statement is the source of truth: say at once if the money already has a line, so it is entered once.
    const onStatement = db.prepare(`SELECT l.date, l.state, e.number AS entry_number FROM bank_lines l LEFT JOIN journal_entries e ON e.id = l.entry_id
      WHERE l.account_id = ? AND l.amount = ? AND abs(julianday(l.date) - julianday(?)) <= 30 AND (l.entry_id IS NULL OR l.entry_id <> ?) ORDER BY abs(julianday(l.date) - julianday(?)) LIMIT 3`)
      .all(o.paidFromAccountId, (db.prepare('SELECT COALESCE(SUM(debit) - SUM(credit), 0) AS n FROM journal_lines WHERE entry_id = ? AND account_id = ?').get(made.id, o.paidFromAccountId) as Row).n, date, made.id, date) as Row[];
    for (const l of onStatement) {
      if (l.state === 'new') warnings.push(`A statement line for this amount on ${l.date} is waiting on the Bank screen. Link this receipt to it there, so the money is entered once.`);
      else if (l.state === 'drafted' || l.state === 'matched') warnings.push(`A statement line for this amount on ${l.date} already has its own ${l.state === 'matched' ? 'payment' : `entry${l.entry_number ? ` (#${l.entry_number})` : ''}`}. Posting this receipt as well would count it twice.`);
    }
    if (!c.document_id) kickFiling(c.mailbox_id as string);
    return { entryId: made.id, vendor: facts.vendor, date, total, warnings };
  }

  /**
   * An owner or a bookkeeper has looked at who the invoice came from, and where it asks to be paid, and says it is right: the draft can now be posted like any
   * other. The bank details it asked for become the vendor's known details, so only a later CHANGE needs confirming again.
   */
  function confirmSender(captureId: string) {
    const u = me();
    if (!mayWorkDocuments(u)) throw new ApiError(403, 'forbidden', 'Your role is not allowed to do that.');
    const d = db.prepare('SELECT d.*, g.mailbox_id, b.vendor_id FROM mail_drafts d JOIN bills b ON b.id = d.bill_id JOIN mail_captures c ON c.id = d.capture_id JOIN mail_messages g ON g.id = c.message_id WHERE d.capture_id = ?').get(captureId) as Row | undefined;
    if (!d) throw new ApiError(404, 'not_found', 'That invoice has not been read into a draft bill.');
    const bank = db.prepare('SELECT reason, found, confirmed_at FROM mail_draft_bank WHERE capture_id = ?').get(captureId) as Row | undefined;
    const senderOpen = d.review === 'needs_confirmation' && !d.confirmed_at;
    const bankOpen = !!bank && !bank.confirmed_at;
    if (!senderOpen && !bankOpen) throw d.review === 'needs_confirmation' || bank ? new ApiError(409, 'already_done', 'That draft was already confirmed.') : new ApiError(409, 'nothing_to_confirm', 'That draft does not need confirming.');
    return tx(() => {
      const at = now();
      if (senderOpen) db.prepare('UPDATE mail_drafts SET confirmed_by = ?, confirmed_at = ? WHERE capture_id = ?').run(u.id, at, captureId);
      if (bankOpen) {
        db.prepare('UPDATE mail_draft_bank SET confirmed_by = ?, confirmed_at = ? WHERE capture_id = ?').run(u.id, at, captureId);
        for (const f of JSON.parse(bank!.found as string) as { kind: string; keyHash: string; shown: string }[])
          db.prepare('INSERT OR IGNORE INTO vendor_bank_details(id, vendor_id, kind, key_hash, shown, added_by, added_at, source_capture_id) VALUES (?,?,?,?,?,?,?,?)').run(randomUUID(), d.vendor_id, f.kind, f.keyHash, f.shown, u.id, at, captureId);
      }
      log('mailboxes', d.mailbox_id, 'mail_draft_confirmed', { captureId, billId: d.bill_id, reasons: String(d.reasons).split(',').filter(Boolean), bankDetails: bankOpen ? bank!.reason : null });
      return { confirmed: true };
    });
  }

  /** Says why a bill cannot be posted yet, before the database has to (it refuses the same thing on its own). */
  function refuseUnconfirmedBill(billId: string): void {
    const d = db.prepare("SELECT 1 FROM mail_drafts WHERE bill_id = ? AND review = 'needs_confirmation' AND confirmed_at IS NULL").get(billId);
    const b = db.prepare('SELECT 1 FROM mail_draft_bank k JOIN mail_drafts d ON d.capture_id = k.capture_id WHERE d.bill_id = ? AND k.confirmed_at IS NULL').get(billId);
    if (d || b) throw new ApiError(409, 'mail_confirmation_needed', 'This bill was read from an email, and who it came from or where it asks to be paid has not been confirmed yet. Open Ingestion, then Documents, and confirm it.');
  }

  // ---------------------------------------------------------------- reading captures
  /** What the detector found, as one line a column can hold: the reasons, joined, with nothing from the text that could break the line. */
  const reasonsText = (d: Detection) => d.reasons.map((r) => cleanText(r).replace(/\|/g, '/')).join(' | ').slice(0, 600);
  /** The labels of issued invoices ("INV-0001"), read once per listing. */
  const invoiceLabels = (): Map<string, string> => { try { return new Map(ctx.invoices().map((i) => [i.id, i.label])); } catch { return new Map(); } };
  const captureRow = (c: Row) => ({
    id: c.id, kind: c.kind, flag: c.flag, state: c.state, heldAt: c.held_at, releaseAt: c.state === 'held' ? c.release_at : null,
    releasedAt: c.released_at, releasedBy: c.released_by, releasedByName: c.released_by_name ?? null, rejectedAt: c.rejected_at, flagResolvedAt: c.flag_resolved_at,
    mailbox: { id: c.mailbox_id, address: c.mailbox_address, access: c.mailbox_access },
    document: c.document_id ? { id: c.document_id, filename: c.filename, contentType: c.content_type, size: c.size, sha256: c.sha256 } : null,
    fileName: c.file_name, fileType: c.file_type,
    /** For a link-only item: the host its link points to (never the rest of the link). Books does not open it. */
    linkHost: (c.link_host ?? null) as string | null,
    /** What the plain rules think this is, and why. Advice only: the type is set by a person. */
    suggestion: c.suggested_type ? { type: c.suggested_type as string, reasons: String(c.suggested_reason).split(' | '), at: c.suggested_at as string } : null,
    /** The issued invoice a person confirmed this belongs to (a link; nothing is posted by it). */
    invoiceLink: c.link_invoice_id ? { invoiceId: c.link_invoice_id as string, label: invoiceLabels().get(c.link_invoice_id as string) ?? '', linkedAt: c.link_at as string, linkedByName: (c.link_by_name ?? null) as string | null } : null,
    draft: c.draft_bill_id ? { billId: c.draft_bill_id, review: c.draft_review as 'clear' | 'needs_confirmation', reasons: String(c.draft_reasons).split(',').filter(Boolean), confirmedAt: c.draft_confirmed_at ?? null } : null,
    // a statement is imported on the Bank screen: this is true when a statement holding this very file exists (derived, so it cannot drift)
    bankFlag: c.bank_reason ? { reason: c.bank_reason as 'new_bank_details' | 'changed_bank_details', found: (JSON.parse(c.bank_found as string) as { shown: string }[]).map((f) => f.shown), confirmedAt: c.bank_confirmed_at ?? null } : null,
    statementId: (c.statement_id as string | null) ?? null,
    entryDraft: c.draft_entry_id ? { entryId: c.draft_entry_id as string, statementLine: c.draft_line_id ? { id: c.draft_line_id as string, date: c.draft_line_date as string } : null } : null,
    message: { id: c.message_id, senderAddress: c.sender_address, senderName: c.sender_name, receivedAt: c.received_at, subject: c.subject, /** the sender is trusted but this email did not pass sender authentication, so it was held */ unverifiedSender: c.trusted_unverified === 1 },
  });
  const CAPTURE_SELECT = `SELECT c.*, d.filename, d.content_type, d.size, d.sha256, g.mailbox_id, g.sender_address, g.sender_name, g.received_at, g.subject, g.trusted_unverified, b.address AS mailbox_address, b.access AS mailbox_access,
      (SELECT name FROM users WHERE id = c.released_by) AS released_by_name,
      md.bill_id AS draft_bill_id, md.review AS draft_review, md.reasons AS draft_reasons, md.confirmed_at AS draft_confirmed_at, mb.reason AS bank_reason, mb.found AS bank_found, mb.confirmed_at AS bank_confirmed_at, ed.entry_id AS draft_entry_id, (SELECT bl.id FROM bank_lines bl WHERE bl.entry_id = ed.entry_id) AS draft_line_id, (SELECT bl.date FROM bank_lines bl WHERE bl.entry_id = ed.entry_id) AS draft_line_date,
      (SELECT bs.id FROM bank_statements bs WHERE bs.sha256 = d.sha256 LIMIT 1) AS statement_id,
      (SELECT l.invoice_id FROM mail_invoice_links l WHERE l.capture_id = c.id AND l.unlinked_at IS NULL) AS link_invoice_id,
      (SELECT l.linked_at FROM mail_invoice_links l WHERE l.capture_id = c.id AND l.unlinked_at IS NULL) AS link_at,
      (SELECT u.name FROM mail_invoice_links l JOIN users u ON u.id = l.linked_by WHERE l.capture_id = c.id AND l.unlinked_at IS NULL) AS link_by_name
    FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id JOIN mailboxes b ON b.id = g.mailbox_id LEFT JOIN mail_documents d ON d.id = c.document_id
    LEFT JOIN mail_drafts md ON md.capture_id = c.id LEFT JOIN mail_draft_bank mb ON mb.capture_id = c.id LEFT JOIN mail_entry_drafts ed ON ed.capture_id = c.id`;

  /**
   * What is waiting for the connector, grouped by sender so a whole sender can be confirmed or turned away in one action (MI-36). An owner reading
   * another person's mailbox leaves a record first.
   */
  function listHeld(mailboxId: string) {
    const u = requireConnecting();
    const m = ownMailbox(u, mailboxId);
    return tx(() => {
      auditOwnerRead(u, m, 'held_captures');
      const rows = db.prepare(`${CAPTURE_SELECT} WHERE g.mailbox_id = ? AND c.state = 'held' ORDER BY g.sender_address, g.received_at DESC, c.id`).all(m.id) as Row[];
      const groups = new Map<string, { sender: string; senderName: string; trusted: boolean; items: ReturnType<typeof captureRow>[] }>();
      const rules = new Map((db.prepare('SELECT address, rule FROM mail_senders WHERE mailbox_id = ?').all(m.id) as Row[]).map((r) => [r.address, r.rule]));
      for (const r of rows) {
        const g = groups.get(r.sender_address) ?? { sender: r.sender_address as string, senderName: r.sender_name as string, trusted: rules.get(r.sender_address) === 'trusted', items: [] as ReturnType<typeof captureRow>[] };
        g.items.push(captureRow(r)); groups.set(r.sender_address, g);
      }
      return { mailboxId: m.id, bySender: [...groups.values()] };
    });
  }

  /** Every capture from a mailbox in any state, for the connector and the owner (an owner reading another person's mailbox leaves a record). */
  function listMailboxCaptures(mailboxId: string, state?: 'held' | 'released' | 'rejected') {
    const u = requireConnecting();
    const m = ownMailbox(u, mailboxId);
    return tx(() => {
      auditOwnerRead(u, m, 'captures', { state: state ?? 'all' });
      const rows = (state
        ? db.prepare(`${CAPTURE_SELECT} WHERE g.mailbox_id = ? AND c.state = ? ORDER BY c.held_at DESC, c.id LIMIT 1000`).all(m.id, state)
        : db.prepare(`${CAPTURE_SELECT} WHERE g.mailbox_id = ? ORDER BY c.held_at DESC, c.id LIMIT 1000`).all(m.id)) as Row[];
      return rows.map(captureRow);
    });
  }

  /** Released captures, for bookkeepers and the owner (MI-25, MI-48): the document, with the sender, date and subject of the message, never the body. */
  function listDocuments() {
    const u = me();
    if (!(u.role === 'owner' || u.role === 'bookkeeper')) throw new ApiError(403, 'forbidden', 'Your role is not allowed to see captured documents.');
    return (db.prepare(`${CAPTURE_SELECT} WHERE c.state = 'released' ORDER BY c.released_at DESC, c.id LIMIT 1000`).all() as Row[]).map((r) => {
      const x = captureRow(r);
      return { ...x, heldAt: undefined, releaseAt: undefined };
    });
  }

  /**
   * The file of one capture. Who may have it depends on where the capture is: a released one goes to bookkeepers and the owner (and to the
   * connector of its mailbox); a held or rejected one only to the connector of its mailbox and the owner, who leaves a record.
   */
  function getCaptureFile(captureId: string) {
    const u = me();
    const c = db.prepare(`${CAPTURE_SELECT} WHERE c.id = ?`).get(captureId) as Row | undefined;
    if (!c) {
      if (!mayConnect(u) && u.role !== 'bookkeeper') throw new ApiError(403, 'forbidden', 'Your role is not allowed to see captured documents.');
      throw new ApiError(404, 'not_found', 'That document is not known.');
    }
    const m = mailboxRow(c.mailbox_id)!;
    const connectorOfIt = m.connector_id === u.id;
    const seesReleased = u.role === 'owner' || u.role === 'bookkeeper' || connectorOfIt;
    const allowed = c.state === 'released' ? seesReleased : (isOwner(u) || connectorOfIt);
    if (!allowed) {
      if (u.role === 'viewer' && !mayConnect(u)) throw new ApiError(403, 'forbidden', 'Your role is not allowed to see captured documents.');
      throw new ApiError(404, 'not_found', 'That document is not known.');
    }
    if (!c.document_id) throw new ApiError(404, 'not_found', 'That capture has no file.');
    return tx(() => {
      if (c.state !== 'released') auditOwnerRead(u, m, 'document_file', { captureId: c.id });
      const d = db.prepare('SELECT filename, content_type, data FROM mail_documents WHERE id = ?').get(c.document_id) as Row;
      return { filename: d.filename as string, contentType: d.content_type as string, data: d.data as Buffer };
    });
  }


  // ---------------------------------------------------------------- the type detector and invoice matching (MI-8, MI-109)
  /** The words of one captured thing, for the detector and the matcher: the file's own text, or the email's text when that is the document. Nothing is kept. */
  async function captureText(c: Row): Promise<string> {
    if (c.document_id) {
      const doc = db.prepare('SELECT content_type, data FROM mail_documents WHERE id = ?').get(c.document_id) as Row;
      const bytes = Buffer.from(doc.data as Buffer);
      if (doc.content_type === 'text/csv') return bytes.toString('utf8').slice(0, 20000);
      const kind = fileKind(bytes);
      if (!kind) return '';
      try { return (await readFileTextAsync(bytes, kind)).text; } catch { return ''; }
    }
    if (c.flag === 'body_document') return ((db.prepare('SELECT body_text FROM mail_messages WHERE id = ?').get(c.message_id) as Row).body_text as string | null) ?? '';
    return '';
  }

  function releasedForWork(captureId: string): Row {
    const u = me();
    if (!mayWorkDocuments(u)) throw new ApiError(403, 'forbidden', 'Your role is not allowed to do that.');
    const c = db.prepare(`${CAPTURE_SELECT} WHERE c.id = ?`).get(captureId) as Row | undefined;
    if (!c || c.state !== 'released') throw new ApiError(404, 'not_found', 'That item is not known.');
    return c;
  }

  /**
   * Looks inside a released document (its own text) and says what the plain rules think it is, and why. It SUGGESTS: the type stays unset until a person sets it,
   * and once they have, the suggestion is frozen. Nothing is posted, read into a draft or moved.
   */
  async function detectCapture(captureId: string) {
    const c = releasedForWork(captureId);
    const u = me();
    if (c.kind !== 'unknown') throw new ApiError(409, 'already_typed', 'That item already has a type, so there is nothing to suggest.');
    const text = await captureText(c);
    const guess = detectType({ subject: c.subject as string, filename: (c.filename ?? c.file_name ?? '') as string, text });
    return ctx.as(u.id, () => tx(() => { // the reading took time and the request's own sign-in has ended: the suggestion is written as the person who asked
      const again = db.prepare('SELECT kind FROM mail_captures WHERE id = ?').get(c.id) as Row; // a person may have set the type meanwhile
      if (again.kind !== 'unknown') throw new ApiError(409, 'already_typed', 'That item already has a type, so there is nothing to suggest.');
      const at = now();
      db.prepare('UPDATE mail_captures SET suggested_type = ?, suggested_reason = ?, suggested_at = ? WHERE id = ?').run(guess.type, reasonsText(guess), at, c.id);
      log('mailboxes', c.mailbox_id, 'mail_type_suggested', { captureId: c.id, type: guess.type });
      return { type: guess.type, reasons: guess.reasons, at };
    }));
  }

  const issuedInvoices = (): InvoiceCandidate[] => {
    const emails = new Map((db.prepare('SELECT id, email FROM customers').all() as Row[]).map((r) => [r.id as string, String(r.email ?? '')]));
    return ctx.invoices().filter((i) => i.status === 'posted' && i.number !== null)
      .map((i) => ({ id: i.id, number: i.number as number, label: i.label, customerName: i.customerName, customerEmail: emails.get(i.customerId) ?? '', total: parseAmount(i.total), balance: parseAmount(i.balance) }));
  };

  /** Which issued invoices a released mail or document most likely belongs to, with the reasons. A suggestion: nothing is linked until a person confirms it. */
  async function suggestInvoices(captureId: string) {
    const c = releasedForWork(captureId);
    const u = me();
    const text = await captureText(c);
    const all = ctx.as(u.id, () => issuedInvoices()); // after the wait the request's own sign-in has ended
    const byId = new Map(all.map((i) => [i.id, i]));
    const matches = matchInvoices({ subject: c.subject as string, text, senderAddress: c.sender_address as string, senderName: c.sender_name as string }, all)
      .map((m) => { const i = byId.get(m.invoiceId)!; return { ...m, label: i.label, customerName: i.customerName, total: toCanonical(i.total), balance: toCanonical(i.balance) }; });
    return { matches };
  }

  /** A person confirms that this mail or document belongs to that issued invoice. A link only: nothing is posted and no balance changes. */
  function linkInvoice(captureId: string, input: unknown) {
    const c = releasedForWork(captureId);
    const u = me();
    const { invoiceId } = validate(mailLinkInvoiceInput, input);
    const inv = ctx.invoices().find((i) => i.id === invoiceId);
    if (!inv) throw new ApiError(404, 'not_found', 'That invoice is not known.');
    if (inv.status !== 'posted') throw new ApiError(409, 'not_posted', 'A mail is linked only to a posted invoice.');
    if (db.prepare('SELECT 1 FROM mail_invoice_links WHERE capture_id = ? AND unlinked_at IS NULL').get(c.id)) throw new ApiError(409, 'already_linked', 'That item is already linked to an invoice. Take the link away first to choose another.');
    return tx(() => {
      const id = randomUUID();
      db.prepare('INSERT INTO mail_invoice_links(id, capture_id, invoice_id, linked_by, linked_at) VALUES (?,?,?,?,?)').run(id, c.id, invoiceId, u.id, now());
      log('mailboxes', c.mailbox_id, 'mail_invoice_linked', { captureId: c.id, invoiceId, label: inv.label });
      return { id, invoiceId, label: inv.label };
    });
  }

  /** A person takes a link away (it was wrong). The record stays; the item can then be linked to another invoice. */
  function unlinkInvoice(captureId: string) {
    const c = releasedForWork(captureId);
    const u = me();
    const l = db.prepare('SELECT id, invoice_id FROM mail_invoice_links WHERE capture_id = ? AND unlinked_at IS NULL').get(c.id) as Row | undefined;
    if (!l) throw new ApiError(409, 'not_linked', 'That item is not linked to an invoice.');
    return tx(() => {
      db.prepare('UPDATE mail_invoice_links SET unlinked_by = ?, unlinked_at = ? WHERE id = ?').run(u.id, now(), l.id);
      log('mailboxes', c.mailbox_id, 'mail_invoice_unlinked', { captureId: c.id, invoiceId: l.invoice_id });
      return { unlinked: true };
    });
  }

  /** A person has dealt with what a flag was about (they fetched the file, followed the link): it leaves the "needs a person" list, and stays on record. */
  function resolveFlag(captureId: string, input: unknown = {}) {
    const u = me();
    const c = db.prepare(`${CAPTURE_SELECT} WHERE c.id = ?`).get(captureId) as Row | undefined;
    const m = c ? mailboxRow(c.mailbox_id) : undefined;
    const may = u.role === 'owner' || u.role === 'bookkeeper' || (!!m && m.connector_id === u.id);
    if (!may) throw new ApiError(403, 'forbidden', 'Your role is not allowed to do that.');
    const { kind } = validate(mailResolveInput, input ?? {});
    if (!c || c.state !== 'released') throw new ApiError(404, 'not_found', 'That item is not known.');
    if (c.flag === 'none') throw new ApiError(409, 'no_flag', 'That item has nothing to deal with.');
    if (c.flag_resolved_at) throw new ApiError(409, 'already_done', 'That item was already marked done.');
    if (kind && c.kind !== 'unknown' && c.kind !== kind) throw new ApiError(409, 'already_typed', 'That item already has a different type.');
    const out = tx(() => {
      const at = now();
      if (kind && c.kind === 'unknown') db.prepare('UPDATE mail_captures SET kind = ?, kind_set_by = ?, kind_set_at = ? WHERE id = ?').run(kind, u.id, at, c.id);
      db.prepare('UPDATE mail_captures SET flag_resolved_at = ?, flag_resolved_by = ? WHERE id = ?').run(at, u.id, c.id);
      reconcileMessage(c.message_id);
      log('mailboxes', c.mailbox_id, 'mail_flag_resolved', { captureId: c.id, flag: c.flag, kind: kind ?? null });
      return { resolved: true };
    });
    kickFiling(c.mailbox_id);
    return out;
  }

  /** Sets the type of a released item that has none (it came through a trusted sender or the 7-day release). Once set it is not changed. */
  function setType(captureId: string, input: unknown) {
    const u = me();
    const c = db.prepare(`${CAPTURE_SELECT} WHERE c.id = ?`).get(captureId) as Row | undefined;
    const m = c ? mailboxRow(c.mailbox_id) : undefined;
    const may = u.role === 'owner' || u.role === 'bookkeeper' || (!!m && m.connector_id === u.id);
    if (!may) throw new ApiError(403, 'forbidden', 'Your role is not allowed to do that.');
    const { kind } = validate(mailSetTypeInput, input);
    if (!c || c.state !== 'released') throw new ApiError(404, 'not_found', 'That item is not known.');
    if (c.kind !== 'unknown') throw new ApiError(409, 'already_typed', 'That item already has a type.');
    const out = tx(() => {
      db.prepare('UPDATE mail_captures SET kind = ?, kind_set_by = ?, kind_set_at = ? WHERE id = ?').run(kind, u.id, now(), c.id);
      reconcileMessage(c.message_id);
      log('mailboxes', c.mailbox_id, 'mail_type_set', { captureId: c.id, kind });
      return { kind };
    });
    kickFiling(c.mailbox_id);
    return out;
  }

  // ---------------------------------------------------------------- the hold
  /** The connector (or the owner) confirms that the named captures are financial documents: they go to the bookkeepers (MI-23, MI-26). Only those named. */
  function confirmCaptures(mailboxId: string, input: unknown) {
    const u = requireConnecting();
    const m = ownMailbox(u, mailboxId);
    const { ids, kind } = validate(mailConfirmInput, input);
    const out = tx(() => {
      const at = now();
      const done: string[] = [];
      for (const id of ids) {
        const c = ownHeld(m.id, id);
        const had = (db.prepare('SELECT kind FROM mail_captures WHERE id = ?').get(c.id) as Row).kind as MailKind;
        if (had !== 'unknown' && had !== kind) throw new ApiError(409, 'already_typed', 'One of those items already has a different type.');
        db.prepare("UPDATE mail_captures SET state = 'released', released_at = ?, released_by = ?, reviewed_by = ?, kind = ?, kind_set_by = CASE WHEN kind = 'unknown' THEN ? ELSE kind_set_by END, kind_set_at = CASE WHEN kind = 'unknown' THEN ? ELSE kind_set_at END WHERE id = ?")
          .run(at, u.id, u.id, kind, u.id, at, c.id);
        done.push(c.id);
      }
      for (const id of done) reconcileMessage((db.prepare('SELECT message_id FROM mail_captures WHERE id = ?').get(id) as Row).message_id);
      log('mailboxes', m.id, 'mail_captures_confirmed', { ids: done, kind });
      return { confirmed: done.length };
    });
    kickFiling(m.id);
    return out;
  }

  /**
   * The connector says the named captures are not financial: they are rejected and never shown to bookkeepers (MI-19). With `neverSender`, that sender
   * is also set to "never capture" in the same action (MI-36). (Phase 2 also puts the email back in the folder it came from.)
   */
  function rejectCaptures(mailboxId: string, input: unknown) {
    const u = requireConnecting();
    const m = ownMailbox(u, mailboxId);
    const { ids, neverSender } = validate(rejectCapturesInput, input);
    const out = tx(() => {
      const at = now();
      const done: string[] = [];
      for (const id of ids) {
        const c = ownHeld(m.id, id);
        db.prepare("UPDATE mail_captures SET state = 'rejected', rejected_at = ?, reviewed_by = ? WHERE id = ?").run(at, u.id, c.id);
        done.push(c.id);
      }
      if (neverSender) {
        db.prepare(`INSERT INTO mail_senders(mailbox_id, address, domain, rule, set_by, set_at) VALUES (?,?,?,'never',?,?)
                    ON CONFLICT(mailbox_id, address) DO UPDATE SET rule = 'never', set_by = excluded.set_by, set_at = excluded.set_at`)
          .run(m.id, neverSender, neverSender.slice(neverSender.indexOf('@') + 1), u.id, at);
      }
      log('mailboxes', m.id, 'mail_captures_rejected', { ids: done, neverSender: neverSender ?? null });
      return { rejected: done.length };
    });
    kickFiling(m.id);
    return out;
  }
  /** One held capture of this mailbox, or the reason it cannot be acted on. */
  const ownHeld = (mailboxId: string, captureId: string): Row => {
    const c = db.prepare(`SELECT c.id, c.state FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id WHERE c.id = ? AND g.mailbox_id = ?`).get(captureId, mailboxId) as Row | undefined;
    if (!c) throw new ApiError(404, 'not_found', 'One of those items is not in this mailbox.');
    if (c.state !== 'held') throw new ApiError(409, 'not_held', 'One of those items has already been decided.');
    return c;
  };

  /**
   * Releases every held capture whose time is up, to the bookkeepers (MI-23). The program does this; no person is acting, so the audit trail says
   * "system". `at` is the program's clock; the monitor passes its checked time in Phase 2 (a clock that jumped is held back there, D3).
   */
  function releaseDue(at: string = now()): { released: number } {
    return tx(() => {
      const due = db.prepare("SELECT c.id, g.mailbox_id FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id WHERE c.state = 'held' AND c.release_at <= ? ORDER BY c.release_at, c.id").all(at) as Row[];
      for (const c of due) db.prepare("UPDATE mail_captures SET state = 'released', released_at = ?, released_by = 'auto' WHERE id = ?").run(at, c.id);
      if (due.length) log('mail_captures', 'auto_release', 'mail_auto_release', { count: due.length, ids: due.slice(0, 200).map((c) => c.id) }, 'system');
      return { released: due.length };
    });
  }

  /**
   * What the health check looks at (docs/MAIL-INTAKE-PHASE-1.md section 5). The database refuses most of these as they would happen; this proves they
   * did not happen some other way (a restored copy, a file edited outside the program).
   */
  function healthProblems() {
    const documents: string[] = [];
    for (const d of db.prepare('SELECT id, filename, content_type, size, sha256, data FROM mail_documents').all() as Row[]) {
      const data = d.data as Buffer;
      if (data.length !== d.size) documents.push(`${d.filename}: its size is not the size recorded`);
      else if (sha256(data) !== d.sha256) documents.push(`${d.filename}: its contents no longer match its fingerprint`);
      else if (sniffContentType(data) !== d.content_type && !(d.content_type === 'text/csv')) documents.push(`${d.filename}: it is not the type it says it is`);
    }
    const mailboxes: string[] = [];
    for (const b of db.prepare("SELECT address, connector_id, status, approved_by, access, approved_access FROM mailboxes WHERE status <> 'disconnected'").all() as Row[]) {
      const c = db.prepare('SELECT role, active, connector FROM users WHERE id = ?').get(b.connector_id) as Row | undefined;
      if (!c || c.active !== 1 || !(c.role === 'owner' || c.connector === 1)) mailboxes.push(`${b.address}: nobody who may connect it is looking after it`);
      if (b.status === 'approved') {
        const a = db.prepare('SELECT role, active FROM users WHERE id = ?').get(b.approved_by) as Row | undefined;
        if (!a || a.role !== 'owner') mailboxes.push(`${b.address}: it was not approved by an owner`);
        if (b.access !== b.approved_access) mailboxes.push(`${b.address}: its access is not the access that was approved`);
      }
    }
    const captures: string[] = [];
    const strayed = db.prepare(`SELECT COUNT(*) n FROM mail_captures c JOIN mail_messages g ON g.id = c.message_id JOIN mailboxes b ON b.id = g.mailbox_id
      WHERE c.state = 'released' AND c.released_by = 'auto' AND c.released_at < c.release_at`).get() as Row;
    if (Number(strayed.n) > 0) captures.push(`${strayed.n} capture(s) were released by the program before their 7 days were over`);
    const overdue = db.prepare("SELECT COUNT(*) n FROM mail_captures WHERE state = 'held' AND release_at < ?").get(iso(Date.parse(now()) - DAY_MS)) as Row;
    const overdueCount = Number(overdue.n);
    const filings: string[] = [];
    const bad = db.prepare(`SELECT COUNT(*) n FROM mail_filings f JOIN mailboxes b ON b.id = f.mailbox_id WHERE b.access <> 'full' AND f.state IN ('pending','done')`).get() as Row;
    if (Number(bad.n) > 0) filings.push(`${bad.n} filing(s) in a mailbox that is not approved with full access`);
    const orphanFile = db.prepare('SELECT COUNT(*) n FROM mail_captures WHERE document_id IS NOT NULL AND document_id NOT IN (SELECT id FROM mail_documents)').get() as Row;
    if (Number(orphanFile.n) > 0) captures.push(`${orphanFile.n} capture(s) point to a file that is missing`);
    const links: string[] = [];
    const badLinks = db.prepare(`SELECT COUNT(*) n FROM mail_invoice_links l LEFT JOIN mail_captures c ON c.id = l.capture_id LEFT JOIN invoices i ON i.id = l.invoice_id LEFT JOIN users u ON u.id = l.linked_by
      WHERE l.unlinked_at IS NULL AND (c.id IS NULL OR c.state <> 'released' OR i.id IS NULL OR i.status = 'draft' OR u.id IS NULL OR u.role NOT IN ('owner','bookkeeper'))`).get() as Row;
    if (Number(badLinks.n) > 0) links.push(`${badLinks.n} mail-to-invoice link(s) do not agree with the capture, the invoice or the person who confirmed them`);
    const strayHost = db.prepare("SELECT COUNT(*) n FROM mail_captures WHERE link_host IS NOT NULL AND flag <> 'link_only'").get() as Row;
    if (Number(strayHost.n) > 0) links.push(`${strayHost.n} capture(s) name a link host without being link-only`);
    return { documents, mailboxes, captures, filings, links, overdue: overdueCount };
  }

  // ---------------------------------------------------------------- draft emails for invoices and statements (MI-97)
  // Books never sends mail. It saves a draft with the PDF attached in the mailbox's Drafts folder; a person opens it and presses Send. Full access only, by the
  // person who looks after the mailbox or an owner. A record is written once Microsoft has accepted the draft (document_emails, never changed).
  const MAX_DRAFT_FILE = 3 * 1024 * 1024; // what Microsoft takes inside one request; a bigger file would need an upload session, which is not used
  const draftIssue = (path: string, message: string) => new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path, message }]);
  type DraftLink = { kind: 'invoice'; invoiceId: string; customerId: string } | { kind: 'statement'; customerId: string; asOf: string };
  async function saveDocumentDraft(mailboxId: string, input: { to: unknown; subject: unknown; body: unknown; fileName: string; bytes: Buffer; link: DraftLink }) {
    const u = requireConnecting();
    const m = ownMailbox(u, mailboxId);
    const to = typeof input.to === 'string' ? input.to.trim().toLowerCase() : '';
    if (to.length < 3 || to.length > 254 || !/^[a-z0-9._+-]+@[a-z0-9.-]+$/.test(to) || !/@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(to) || /\.\./.test(to)) throw draftIssue('to', 'Write one email address, like name@company.com');
    const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
    if (subject.length < 1 || subject.length > 300 || /[\u0000-\u001f\u007f]/.test(subject)) throw draftIssue('subject', 'A subject of 1 to 300 characters, on one line');
    const body = typeof input.body === 'string' ? input.body : '';
    if (body.length > 5000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) throw draftIssue('body', 'A message of up to 5,000 characters');
    if (m.status !== 'approved') throw new ApiError(409, 'not_approved', 'This mailbox is not approved, so a draft cannot be saved in it.');
    if (m.access !== 'full' || m.signed_in_access !== 'full') throw new ApiError(409, 'read_only', 'This mailbox was connected read only, so Books will not write to it. Sign in again with full access to save drafts.');
    if (input.bytes.length > MAX_DRAFT_FILE) throw new ApiError(413, 'too_large', 'The PDF is larger than 3 MB, too big to attach to a draft.');
    tx(() => auditOwnerRead(u, m, 'document_draft', { kind: input.link.kind }));
    const token = await accessToken(m.id as string);
    if (!token) throw new ApiError(409, 'sign_in_needed', 'This mailbox needs to be signed in again.');
    let made: { id: string };
    try { made = await graph.createDraft(token, { to, subject, body, fileName: input.fileName, contentType: 'application/pdf', bytes: input.bytes }); } catch (e) { return graphProblem(e); }
    const id = randomUUID();
    tx(() => {
      db.prepare('INSERT INTO document_emails(id, mailbox_id, actor_id, kind, invoice_id, customer_id, as_of, recipient, subject, provider_message_id, at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(id, m.id, u.id, input.link.kind, input.link.kind === 'invoice' ? input.link.invoiceId : null, input.link.customerId, input.link.kind === 'statement' ? input.link.asOf : null, to, subject, made.id, now());
      log('mailboxes', m.id as string, 'document_draft_saved', { id, kind: input.link.kind, mailbox: m.address }, u.id); // by name: the request's user is no longer set after the waits above
    });
    return { id, mailboxId: m.id as string, mailbox: m.address as string, to, subject };
  }

  const api = {
    startSignIn, checkSignIn, listMailboxes, approveMailbox, changeMailboxAccess, disconnectMailbox, handOverMailbox,
    setSenderRule, listSenders,
    recordCapture, listHeld, listMailboxCaptures, listDocuments, getCaptureFile, confirmCaptures, rejectCaptures, resolveFlag, setType, detectCapture, suggestInvoices, linkInvoice, unlinkInvoice, startRead, confirmSender, readReceipt, outsideAiStatus, browseFolders, browseMessages, cleanupOptions, planCleanup, moveMessages, createFolder, renameFolder, listActions, undoAction, browseMessage, browseAttachment, releaseDue, checkNow,
  };
  return { api, saveDocumentDraft, handOverMailboxes, releaseDue, recordCapture, healthProblems, accessToken, tick, fileMail, refuseUnconfirmedBill };
}
