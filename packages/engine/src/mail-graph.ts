// Talking to a mailbox through Microsoft Graph (PLAN.md 15.2, MI-13, MI-17 to MI-22). Reading is the default. The only things written are the Books folders
// under the Inbox (created if missing) and moving one email between folders; nothing is sent, deleted, marked read or flagged (MI-20).
// One more thing is written (MI-97): a DRAFT email with a file attached, saved in the mailbox's Drafts folder for a person to review and send themselves.
// Nothing here has a send call: Microsoft's send endpoints are never used, and the permission asked for (Mail.ReadWrite) does not need them.
// It holds no tokens and no state. The engine passes in an access token for one call and keeps the sync cursor itself.
// `fetch` is passed in so tests can stand in for Microsoft, and no test ever reaches the network.

/** Graph is the only host an access token is ever sent to. A link that points anywhere else is refused, so a hostile reply cannot steer a token away. */
const GRAPH = 'https://graph.microsoft.com';
const REQUEST_MS = 30_000;
const MAX_JSON = 8 * 1024 * 1024;
/** Microsoft's own page size for a round of changes; a small page keeps one slow answer from holding a whole round. */
const PAGE_SIZE = 50;

export type GraphMessage = {
  id: string;
  subject: string;
  senderAddress: string;
  senderName: string;
  receivedAt: string;
  hasAttachments: boolean;
  isDraft: boolean;
  parentFolderId: string;
  /** The body exactly as Microsoft gave it (HTML or text). Only used when the body is itself the document. */
  bodyType: 'html' | 'text';
  body: string;
};
/** What the mail client lists for one email: no body, only enough to choose it. */
export type GraphSummary = { id: string; subject: string; senderAddress: string; senderName: string; receivedAt: string; hasAttachments: boolean; isRead: boolean; isDraft: boolean; preview: string };
export type GraphPerson = { name: string; address: string };
/** One email opened to read. Reading it does not mark it read. */
export type GraphFull = GraphSummary & { folderId: string; to: GraphPerson[]; cc: GraphPerson[]; bodyType: 'html' | 'text'; body: string };
export type GraphFolder = { id: string; name: string; parentId: string | null; unread: number; total: number; wellKnown: string | null };
export type GraphAttachment = { id: string; name: string; contentType: string; size: number; isInline: boolean; kind: 'file' | 'item' | 'reference' };
export type DeltaPage = {
  messages: GraphMessage[];
  /** Messages Microsoft says left the Inbox (moved or deleted). Nothing is ever deleted here because of it (MI-40); only counted. */
  removed: number;
  /** More changes remain in this round. */
  next: string | null;
  /** The round is complete: keep this and ask from it next time. */
  delta: string | null;
};

/** What went wrong, with no address, subject or token in it. */
export class GraphError extends Error {
  kind: 'unauthorized' | 'forbidden' | 'gone' | 'reset' | 'throttled' | 'unreachable' | 'failed';
  retryAfterSeconds: number | null;
  constructor(kind: GraphError['kind'], retryAfterSeconds: number | null = null) {
    super(kind === 'unauthorized' ? 'Microsoft refused the sign-in for this mailbox.'
      : kind === 'forbidden' ? 'Microsoft did not allow that change.'
      : kind === 'gone' ? 'Microsoft no longer has that email.'
      : kind === 'reset' ? 'Microsoft asked for the mailbox to be read again from the start.'
      : kind === 'throttled' ? 'Microsoft asked Books to slow down.'
      : kind === 'unreachable' ? 'Microsoft could not be reached. Check the internet connection.'
      : 'Microsoft gave an answer this program could not use.');
    this.kind = kind;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/** A draft email Books made for a person to send: where it goes, what it says, and one file. */
export type DraftEmail = { to: string; subject: string; body: string; fileName: string; contentType: string; bytes: Buffer };

export type GraphClient = {
  /** Saves a draft in the mailbox's Drafts folder with one file attached. Needs full access. It is never sent: a person opens it and presses Send. Returns the draft's id. */
  createDraft(accessToken: string, draft: DraftEmail): Promise<{ id: string }>;
  /** One page of the Inbox's changes. `link` is the next or delta link Microsoft gave before; null starts from `since` (a day, YYYY-MM-DD). */
  inboxPage(accessToken: string, link: string | null, since: string): Promise<DeltaPage>;
  attachments(accessToken: string, messageId: string): Promise<GraphAttachment[]>;
  /** The folders directly under the Inbox. Matched by name here, not by a query, because the docs do not promise a name filter. */
  inboxFolders(accessToken: string): Promise<{ id: string; name: string }[]>;
  /** Creates a folder under the Inbox. Needs full access. */
  createInboxFolder(accessToken: string, name: string): Promise<{ id: string; name: string }>;
  /** Makes a folder under another folder (an id), or at the top level when `parentId` is null. Needs full access. */
  createFolder(accessToken: string, parentId: string | null, name: string): Promise<{ id: string; name: string }>;
  /** Renames a folder. Needs full access. The id does not change. */
  renameFolder(accessToken: string, folderId: string, name: string): Promise<void>;
  /** Moves one email to a folder (an id, or the well-known name "inbox"). Needs full access. Ids are immutable (see below), so the email keeps its id. */
  moveMessage(accessToken: string, messageId: string, destinationId: string): Promise<void>;
  /** Every folder of the mailbox (a tree, flattened with parent ids), with unread and total counts and which ones are Microsoft's well-known folders. Read only. */
  allFolders(accessToken: string): Promise<GraphFolder[]>;
  /** One page of a folder's emails, newest first. `skip` is a plain count, so a person can never hand this a link of their own. Read only. */
  listMessages(accessToken: string, folderId: string, skip: number, top: number): Promise<{ messages: GraphSummary[]; more: boolean }>;
  /** One email to read, with its body as HTML (or text). Read only: reading does not mark it read. Null if it is gone. */
  getMessage(accessToken: string, messageId: string): Promise<GraphFull | null>;
  /** The email's internet headers, in the order Microsoft returns them (read for the sender-authentication result, mail-auth.ts); null when the email is gone. Optional so a stand-in without it counts as "cannot be checked". */
  messageHeaders?(accessToken: string, messageId: string): Promise<{ name: string; value: string }[] | null>;
  /** The raw bytes of a file attachment, or null when it is bigger than `maxBytes` (it is then not downloaded past that point). */
  attachmentBytes(accessToken: string, messageId: string, attachmentId: string, maxBytes: number): Promise<Buffer | null>;
};

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '');

async function readCapped(res: Response, cap: number): Promise<Buffer | null> {
  const chunks: Buffer[] = []; let size = 0;
  for await (const c of res.body as unknown as AsyncIterable<Uint8Array>) {
    size += c.length;
    if (size > cap) { try { await res.body?.cancel(); } catch { /* already closed */ } return null; }
    chunks.push(Buffer.from(c));
  }
  return Buffer.concat(chunks);
}

export function createGraphClient(opts: { fetch?: typeof fetch } = {}): GraphClient {
  const fetchFn = opts.fetch ?? fetch;

  /** Every request asks for immutable ids, so an email keeps the same id when it is moved between folders and a move can never look like new mail. */
  async function call(accessToken: string, url: string, o: { method?: 'GET' | 'POST' | 'PATCH'; body?: unknown; prefer?: string; accept?: string } = {}): Promise<Response> {
    if (!url.startsWith(GRAPH + '/')) throw new GraphError('failed');
    const prefer = [o.prefer, 'IdType="ImmutableId"'].filter(Boolean).join(', ');
    let res: Response;
    try {
      res = await fetchFn(url, {
        method: o.method ?? 'GET', redirect: 'error', signal: AbortSignal.timeout(REQUEST_MS),
        headers: { authorization: `Bearer ${accessToken}`, accept: o.accept ?? 'application/json', prefer, ...(o.body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
      });
    } catch { throw new GraphError('unreachable'); }
    if (res.ok) return res;
    try { await res.body?.cancel(); } catch { /* nothing to cancel */ }
    const retry = Number(res.headers.get('retry-after'));
    if (res.status === 401) throw new GraphError('unauthorized');
    if (res.status === 403) throw new GraphError('forbidden');
    if (res.status === 404) throw new GraphError('gone');
    if (res.status === 410) throw new GraphError('reset');
    if (res.status === 429 || res.status === 503) throw new GraphError('throttled', Number.isFinite(retry) && retry > 0 ? Math.min(retry, 3600) : null);
    if (res.status >= 500) throw new GraphError('unreachable');
    throw new GraphError('failed');
  }
  async function json(res: Response): Promise<Record<string, unknown>> {
    const buf = await readCapped(res, MAX_JSON);
    if (!buf) throw new GraphError('failed');
    try { const v = JSON.parse(buf.toString('utf8')); if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>; } catch { /* below */ }
    throw new GraphError('failed');
  }
  const link = (v: unknown): string | null => (typeof v === 'string' && v.startsWith(GRAPH + '/') && v.length <= 8192 ? v : null);

  return {
    async inboxPage(accessToken, from, since) {
      const select = 'id,subject,from,receivedDateTime,hasAttachments,isDraft,parentFolderId,body';
      const url = from ?? `${GRAPH}/v1.0/me/mailFolders/inbox/messages/delta?$select=${select}&$filter=${encodeURIComponent(`receivedDateTime ge ${since}T00:00:00Z`)}`;
      const body = await json(await call(accessToken, url, { prefer: `odata.maxpagesize=${PAGE_SIZE}` }));
      const value = Array.isArray(body.value) ? body.value as Record<string, unknown>[] : [];
      const messages: GraphMessage[] = []; let removed = 0;
      for (const m of value) {
        if (!m || typeof m !== 'object') continue;
        if (m['@removed']) { removed++; continue; }
        const id = str(m.id, 512); if (!id) continue;
        const f = (m.from as { emailAddress?: { address?: unknown; name?: unknown } } | undefined)?.emailAddress;
        const b = m.body as { contentType?: unknown; content?: unknown } | undefined;
        messages.push({
          id, subject: str(m.subject, 300), senderAddress: str(f?.address, 254).toLowerCase(), senderName: str(f?.name, 200),
          receivedAt: str(m.receivedDateTime, 40), hasAttachments: m.hasAttachments === true, isDraft: m.isDraft === true, parentFolderId: str(m.parentFolderId, 512),
          bodyType: String(b?.contentType ?? '').toLowerCase() === 'text' ? 'text' : 'html', body: str(b?.content, 200_000),
        });
      }
      const next = link(body['@odata.nextLink']); const delta = link(body['@odata.deltaLink']);
      if (!next && !delta) throw new GraphError('failed');
      return { messages, removed, next, delta };
    },

    async attachments(accessToken, messageId) {
      const url = `${GRAPH}/v1.0/me/messages/${encodeURIComponent(messageId)}/attachments?$select=id,name,contentType,size,isInline`;
      const body = await json(await call(accessToken, url));
      const value = Array.isArray(body.value) ? body.value as Record<string, unknown>[] : [];
      const out: GraphAttachment[] = [];
      for (const a of value) {
        const id = str(a?.id, 512); if (!id) continue;
        const t = str(a['@odata.type'], 100).replace(/^#?microsoft\.graph\./, '');
        out.push({ id, name: str(a.name, 255) || 'file', contentType: str(a.contentType, 100), size: typeof a.size === 'number' && a.size >= 0 ? a.size : 0, isInline: a.isInline === true,
          kind: t === 'fileAttachment' ? 'file' : t === 'referenceAttachment' ? 'reference' : 'item' });
      }
      return out;
    },

    async inboxFolders(accessToken) {
      const out: { id: string; name: string }[] = [];
      let url: string | null = `${GRAPH}/v1.0/me/mailFolders/inbox/childFolders?$select=id,displayName&$top=100`;
      for (let page = 0; url && page < 20; page++) {
        const body = await json(await call(accessToken, url));
        for (const f of Array.isArray(body.value) ? body.value as Record<string, unknown>[] : []) { const id = str(f?.id, 512); const name = str(f?.displayName, 255); if (id && name) out.push({ id, name }); }
        url = link(body['@odata.nextLink']);
      }
      return out;
    },

    async createInboxFolder(accessToken, name) {
      const body = await json(await call(accessToken, `${GRAPH}/v1.0/me/mailFolders/inbox/childFolders`, { method: 'POST', body: { displayName: name } }));
      const id = str(body.id, 512); if (!id) throw new GraphError('failed');
      return { id, name: str(body.displayName, 255) || name };
    },

    async createFolder(accessToken, parentId, name) {
      const url = parentId === null ? `${GRAPH}/v1.0/me/mailFolders` : `${GRAPH}/v1.0/me/mailFolders/${encodeURIComponent(parentId)}/childFolders`;
      const body = await json(await call(accessToken, url, { method: 'POST', body: { displayName: name } }));
      const id = str(body.id, 512); if (!id) throw new GraphError('failed');
      return { id, name: str(body.displayName, 255) || name };
    },
    async renameFolder(accessToken, folderId, name) {
      const res = await call(accessToken, `${GRAPH}/v1.0/me/mailFolders/${encodeURIComponent(folderId)}`, { method: 'PATCH', body: { displayName: name } });
      try { await res.body?.cancel(); } catch { /* the answer is not needed */ }
    },
    async createDraft(accessToken, d) {
      const body = await json(await call(accessToken, `${GRAPH}/v1.0/me/messages`, { method: 'POST', body: {
        subject: d.subject, body: { contentType: 'text', content: d.body }, toRecipients: [{ emailAddress: { address: d.to } }],
        attachments: [{ '@odata.type': '#microsoft.graph.fileAttachment', name: d.fileName, contentType: d.contentType, contentBytes: d.bytes.toString('base64') }],
      } }));
      const id = str(body.id, 512); if (!id) throw new GraphError('failed');
      return { id };
    },
    async moveMessage(accessToken, messageId, destinationId) {
      const res = await call(accessToken, `${GRAPH}/v1.0/me/messages/${encodeURIComponent(messageId)}/move`, { method: 'POST', body: { destinationId } });
      try { await res.body?.cancel(); } catch { /* the answer is not needed: the id does not change */ }
    },

    async allFolders(accessToken) {
      const out: GraphFolder[] = [];
      const sel = '$select=id,displayName,parentFolderId,unreadItemCount,totalItemCount,childFolderCount&$top=100';
      const read = (f: Record<string, unknown>, parent: string | null): GraphFolder | null => {
        const id = str(f?.id, 512); const name = str(f?.displayName, 255); if (!id || !name) return null;
        return { id, name, parentId: parent, unread: typeof f.unreadItemCount === 'number' ? f.unreadItemCount : 0, total: typeof f.totalItemCount === 'number' ? f.totalItemCount : 0, wellKnown: null };
      };
      const queue: { url: string; parent: string | null; depth: number }[] = [{ url: `${GRAPH}/v1.0/me/mailFolders?${sel}`, parent: null, depth: 0 }];
      for (let guard = 0; queue.length && guard < 300; guard++) {
        const q = queue.shift()!;
        const body = await json(await call(accessToken, q.url));
        for (const f of Array.isArray(body.value) ? body.value as Record<string, unknown>[] : []) {
          const folder = read(f, q.parent); if (!folder || out.length >= 500) continue;
          out.push(folder);
          if (typeof f.childFolderCount === 'number' && f.childFolderCount > 0 && q.depth < 6) queue.push({ url: `${GRAPH}/v1.0/me/mailFolders/${encodeURIComponent(folder.id)}/childFolders?${sel}`, parent: folder.id, depth: q.depth + 1 });
        }
        const next = link(body['@odata.nextLink']); if (next) queue.unshift({ url: next, parent: q.parent, depth: q.depth });
      }
      // which of them are Microsoft's own (Inbox, Sent, Drafts, Deleted, Junk, Archive): asked by name, never guessed from the display name
      for (const wk of ['inbox', 'sentitems', 'drafts', 'deleteditems', 'junkemail', 'archive']) {
        try { const b = await json(await call(accessToken, `${GRAPH}/v1.0/me/mailFolders/${wk}?$select=id`)); const id = str(b.id, 512); const f = out.find((x) => x.id === id); if (f) f.wellKnown = wk; } catch (e) { if (!(e instanceof GraphError && e.kind === 'gone')) throw e; }
      }
      return out;
    },

    async listMessages(accessToken, folderId, skip, top) {
      const n = Math.max(1, Math.min(top, 100)); const s = Math.max(0, Math.min(skip, 100_000));
      const url = `${GRAPH}/v1.0/me/mailFolders/${encodeURIComponent(folderId)}/messages?$select=id,subject,from,receivedDateTime,hasAttachments,isRead,isDraft,bodyPreview&$orderby=receivedDateTime%20desc&$top=${n + 1}&$skip=${s}`;
      const body = await json(await call(accessToken, url));
      const value = Array.isArray(body.value) ? body.value as Record<string, unknown>[] : [];
      const messages: GraphSummary[] = [];
      for (const m of value.slice(0, n)) {
        const id = str(m?.id, 512); if (!id) continue;
        const addr = (m.from as { emailAddress?: { address?: unknown; name?: unknown } } | undefined)?.emailAddress;
        messages.push({ id, subject: str(m.subject, 300), senderAddress: str(addr?.address, 320).toLowerCase(), senderName: str(addr?.name, 200), receivedAt: str(m.receivedDateTime, 40),
          hasAttachments: m.hasAttachments === true, isRead: m.isRead === true, isDraft: m.isDraft === true, preview: str(m.bodyPreview, 300) });
      }
      return { messages, more: value.length > n };
    },

    async getMessage(accessToken, messageId) {
      const url = `${GRAPH}/v1.0/me/messages/${encodeURIComponent(messageId)}?$select=id,subject,from,toRecipients,ccRecipients,receivedDateTime,hasAttachments,isRead,isDraft,bodyPreview,body,parentFolderId`;
      let m: Record<string, unknown>;
      try { m = await json(await call(accessToken, url, { prefer: 'outlook.body-content-type="html"' })); } catch (e) { if (e instanceof GraphError && e.kind === 'gone') return null; throw e; }
      const id = str(m.id, 512); if (!id) return null;
      const person = (p: unknown): GraphPerson | null => { const a = (p as { emailAddress?: { address?: unknown; name?: unknown } } | undefined)?.emailAddress; const address = str(a?.address, 320); return address ? { name: str(a?.name, 200), address } : null; };
      const people = (v: unknown) => (Array.isArray(v) ? v.map(person).filter((x): x is GraphPerson => x !== null).slice(0, 100) : []);
      const from = person(m.from);
      const b = m.body as { contentType?: unknown; content?: unknown } | undefined;
      return { id, subject: str(m.subject, 300), senderAddress: (from?.address ?? '').toLowerCase(), senderName: from?.name ?? '', receivedAt: str(m.receivedDateTime, 40), hasAttachments: m.hasAttachments === true,
        isRead: m.isRead === true, isDraft: m.isDraft === true, preview: str(m.bodyPreview, 300), folderId: str(m.parentFolderId, 512), to: people(m.toRecipients), cc: people(m.ccRecipients),
        bodyType: String(b?.contentType ?? '').toLowerCase() === 'text' ? 'text' : 'html', body: str(b?.content, 1_000_000) };
    },

    async messageHeaders(accessToken, messageId) {
      const url = `${GRAPH}/v1.0/me/messages/${encodeURIComponent(messageId)}?$select=internetMessageHeaders`;
      let m: Record<string, unknown>;
      try { m = await json(await call(accessToken, url)); } catch (e) { if (e instanceof GraphError && e.kind === 'gone') return null; throw e; }
      const list = Array.isArray(m.internetMessageHeaders) ? m.internetMessageHeaders as { name?: unknown; value?: unknown }[] : [];
      return list.slice(0, 500).map((h) => ({ name: str(h?.name, 200), value: str(h?.value, 8000) })).filter((h) => h.name);
    },

    async attachmentBytes(accessToken, messageId, attachmentId, maxBytes) {
      const url = `${GRAPH}/v1.0/me/messages/${encodeURIComponent(messageId)}/attachments/${encodeURIComponent(attachmentId)}/$value`;
      return readCapped(await call(accessToken, url, { accept: '*/*' }), maxBytes);
    },
  };
}
