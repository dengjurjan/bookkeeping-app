// A stand-in for Microsoft's sign-in service, and a secret store that lives in memory, so no mail test ever reaches the network or the real keychain.
import type { MicrosoftClient, PollResult, RefreshResult, MailAccess, Tokens } from '../src/mail-microsoft.ts';
import type { SecretStore } from '../src/secrets.ts';

export const idToken = (claims: Record<string, unknown>) => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

export function memorySecrets(): SecretStore & { all: () => Record<string, string> } {
  const m = new Map<string, string>();
  return { get: (n) => m.get(n) ?? null, set: (n, v) => { m.set(n, v); }, delete: (n) => { m.delete(n); }, has: (n) => m.has(n), protection: () => 'keychain', all: () => Object.fromEntries(m) };
}

export function fakeMicrosoft(clock: () => number = Date.now) {
  let n = 0;
  const f = {
    /** Which account the next sign-in is for. */
    account: { address: 'ap@example.com', name: 'AP Team' } as { address: string; name: string } | null,
    /** What the next poll answers, when it is not "done". */
    poll: 'done' as PollResult['status'],
    refreshAnswer: 'ok' as RefreshResult['status'],
    asked: [] as { what: string; access: MailAccess }[],
    startFails: false,
    expiresInSeconds: 900,
    intervalSeconds: 5,
    tokens(): Tokens {
      n += 1;
      return { accessToken: `ACCESS-${n}`, refreshToken: `REFRESH-${n}`, idToken: f.account ? idToken({ email: f.account.address, name: f.account.name }) : null, expiresAt: clock() + 3600_000, scope: '' };
    },
    client: null as unknown as MicrosoftClient,
  };
  f.client = {
    async startDeviceCode(access) {
      f.asked.push({ what: 'start', access });
      if (f.startFails) throw Object.assign(new Error('Microsoft could not be reached.'), { kind: 'unreachable' });
      n += 1;
      return { deviceCode: `DEVICECODE-${n}`, userCode: `USER${n}`, verificationUri: 'https://login.microsoft.com/device', expiresInSeconds: f.expiresInSeconds, intervalSeconds: f.intervalSeconds };
    },
    async pollDeviceCode(_code, access) {
      f.asked.push({ what: 'poll', access });
      return f.poll === 'done' ? { status: 'done', tokens: f.tokens() } : ({ status: f.poll } as PollResult);
    },
    async refresh(_token, access) {
      f.asked.push({ what: 'refresh', access });
      return f.refreshAnswer === 'ok' ? { status: 'ok', tokens: f.tokens() } : ({ status: f.refreshAnswer } as RefreshResult);
    },
  };
  return f;
}

// ---------------------------------------------------------------------------------------------------------------------------------------
// A stand-in for Microsoft Graph: one Inbox whose changes are numbered, handed out a page at a time exactly the way the real service does
// (a next link while more changes remain, a delta link when the round is complete). No test reaches the network.
import { GraphError, type GraphClient, type GraphAttachment, type DeltaPage } from '../src/mail-graph.ts';

export type FakeAttachment = GraphAttachment & { data?: Buffer };
export type FakeMessage = {
  id: string; subject: string; from: string; name: string; receivedAt: string; hasAttachments: boolean; isDraft: boolean; parentFolderId: string;
  attachments: FakeAttachment[];
  /** The email's own text, for mail with no attachment (a receipt in the body). */
  body?: string; bodyType?: 'html' | 'text'; isRead?: boolean; to?: { name: string; address: string }[];
  /** Where it is now; starts where it arrived. */
  folderId?: string;
  /** The Authentication-Results header Microsoft would add. Left out: a passing one for the sender's own domain. null: no such header. */
  authResults?: string | null;
};
const BASE = 'https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages/delta';

export function fakeGraph() {
  let rev = 0;
  const revs = new Map<string, number>();
  const f = {
    messages: [] as FakeMessage[],
    pageSize: 2,
    /** The Inbox leaves out nothing for the day asked; set to true to prove the program's own guard also holds. */
    ignoreSince: false,
    /** Every call, in order, with the token it was made with. */
    calls: [] as { what: 'page' | 'attachments' | 'bytes' | 'folders' | 'create' | 'move' | 'all_folders' | 'list' | 'get' | 'create_folder' | 'rename' | 'draft'; token: string; link?: string | null; since?: string; messageId?: string }[],
    /** Fails the next N page calls (or all, when -1) with this error. */
    failPages: null as { error: GraphError; times: number } | null,
    failAttachmentsFor: new Map<string, GraphError>(),
    /** Every link Microsoft gave before has expired. */
    expired: false,
    downloaded: [] as string[],
    /** The folders under the Inbox, and other folders that exist (where mail was filed by hand). */
    folders: new Map<string, string>(),
    otherFolders: new Set<string>(['archive-id']),
    /** Folders made anywhere else than under the Inbox (by the mail client). */
    extra: new Map<string, { name: string; parentId: string | null }>(),
    failRename: null as { error: GraphError; times: number } | null,
    moves: [] as { messageId: string; to: string }[],
    /** Fails moves of these emails with this error, this many times (-1: always). */
    failMove: new Map<string, { error: GraphError; times: number }>(),
    /** Drafts saved with createDraft, exactly as handed over. */
    drafts: [] as { token: string; id: string; to: string; subject: string; body: string; fileName: string; contentType: string; bytes: Buffer }[],
    failDraft: null as { error: GraphError; times: number } | null,
    failFolders: null as { error: GraphError; times: number } | null,
    failCreate: null as { error: GraphError; times: number } | null,
    /** Where an email is, in words: Inbox, a Books folder name, or the id. */
    where(messageId: string): string {
      const m = f.messages.find((x) => x.id === messageId); if (!m) return 'nowhere';
      const id = m.folderId ?? m.parentFolderId;
      return id === 'inbox-id' ? 'Inbox' : f.folders.get(id) ?? id;
    },
    add(m: Partial<FakeMessage> & { id: string }): FakeMessage {
      const msg: FakeMessage = { folderId: m.parentFolderId ?? 'inbox-id', subject: 'Your invoice', from: 'billing@vendor.com', name: 'Vendor Billing', receivedAt: '2026-06-20T10:00:00Z', hasAttachments: true, isDraft: false, parentFolderId: 'inbox-id', attachments: [], ...m };
      f.messages.push(msg); revs.set(msg.id, ++rev);
      return msg;
    },
    attachment(name: string, data: Buffer, o: Partial<FakeAttachment> = {}): FakeAttachment {
      return { id: `att-${name}`, name, contentType: 'application/octet-stream', size: data.length, isInline: false, kind: 'file', data, ...o };
    },
    client: null as unknown as GraphClient,
  };
  const token = (b: number, i: number) => `${BASE}?$skiptoken=${b}:${i}`;
  f.client = {
    async inboxPage(accessToken, link, since): Promise<DeltaPage> {
      f.calls.push({ what: 'page', token: accessToken, link, since });
      if (f.failPages && f.failPages.times !== 0) { if (f.failPages.times > 0) f.failPages.times--; throw f.failPages.error; }
      if (link && f.expired) throw new GraphError('reset');
      let base = 0; let from = 0;
      if (link) {
        const sk = /\$skiptoken=(\d+):(\d+)/.exec(link); const dt = /\$deltatoken=(\d+)/.exec(link);
        if (sk) { base = Number(sk[1]); from = Number(sk[2]); } else if (dt) { base = Number(dt[1]); } else throw new GraphError('failed');
      }
      const list = f.messages.filter((m) => (m.folderId ?? m.parentFolderId) === 'inbox-id' && (revs.get(m.id) ?? 0) > base && (link || f.ignoreSince || m.receivedAt.slice(0, 10) >= since)).sort((a, b) => (revs.get(a.id) ?? 0) - (revs.get(b.id) ?? 0));
      const slice = list.slice(from, from + f.pageSize);
      const more = from + f.pageSize < list.length;
      return {
        messages: slice.map((m) => ({ id: m.id, subject: m.subject, senderAddress: m.from, senderName: m.name, receivedAt: m.receivedAt, hasAttachments: m.hasAttachments, isDraft: m.isDraft, parentFolderId: m.parentFolderId, bodyType: m.bodyType ?? ('text' as const), body: m.body ?? '' })),
        removed: 0,
        next: more ? token(base, from + f.pageSize) : null,
        delta: more ? null : `${BASE}?$deltatoken=${rev}`,
      };
    },
    async attachments(accessToken, messageId) {
      f.calls.push({ what: 'attachments', token: accessToken, messageId });
      const e = f.failAttachmentsFor.get(messageId); if (e) throw e;
      const m = f.messages.find((x) => x.id === messageId); if (!m) throw new GraphError('gone');
      return m.attachments.map(({ data: _d, ...a }) => a);
    },
    async inboxFolders(accessToken) {
      f.calls.push({ what: 'folders', token: accessToken });
      if (f.failFolders && f.failFolders.times !== 0) { if (f.failFolders.times > 0) f.failFolders.times--; throw f.failFolders.error; }
      return [...f.folders].map(([id, name]) => ({ id, name }));
    },
    async createInboxFolder(accessToken, name) {
      f.calls.push({ what: 'create', token: accessToken });
      if (f.failCreate && f.failCreate.times !== 0) { if (f.failCreate.times > 0) f.failCreate.times--; throw f.failCreate.error; }
      const id = `folder-${f.folders.size + 1}-${name.replace(/\W/g, '')}`;
      f.folders.set(id, name);
      return { id, name };
    },
    async createDraft(accessToken, d) {
      f.calls.push({ what: 'draft', token: accessToken });
      if (f.failDraft && f.failDraft.times !== 0) { if (f.failDraft.times > 0) f.failDraft.times--; throw f.failDraft.error; }
      const id = `draft-${f.drafts.length + 1}`;
      f.drafts.push({ token: accessToken, id, ...d });
      return { id };
    },
    async moveMessage(accessToken, messageId, destinationId) {
      f.calls.push({ what: 'move', token: accessToken, messageId });
      const fail = f.failMove.get(messageId);
      if (fail && fail.times !== 0) { if (fail.times > 0) fail.times--; throw fail.error; }
      const m = f.messages.find((x) => x.id === messageId); if (!m) throw new GraphError('gone');
      const dest = destinationId === 'inbox' ? 'inbox-id' : destinationId;
      if (!['inbox-id', 'deleted-id', 'sent-id'].includes(dest) && !f.folders.has(dest) && !f.otherFolders.has(dest) && !f.extra.has(dest)) throw new GraphError('gone'); // the folder does not exist
      m.folderId = dest;
      f.moves.push({ messageId, to: f.where(messageId) });
    },
    async allFolders(accessToken) {
      f.calls.push({ what: 'all_folders', token: accessToken });
      const own = [{ id: 'inbox-id', name: 'Inbox', parentId: null, wellKnown: 'inbox' }, { id: 'sent-id', name: 'Sent Items', parentId: null, wellKnown: 'sentitems' }, { id: 'deleted-id', name: 'Deleted Items', parentId: null, wellKnown: 'deleteditems' },
        ...[...f.folders].map(([id, name]) => ({ id, name, parentId: 'inbox-id', wellKnown: null as string | null })), ...[...f.extra].map(([id, x]) => ({ id, name: x.name, parentId: x.parentId, wellKnown: null as string | null })), ...[...f.otherFolders].map((id) => ({ id, name: id === 'archive-id' ? 'Archive' : id, parentId: null, wellKnown: id === 'archive-id' ? 'archive' : null }))];
      return own.map((x) => { const inFolder = f.messages.filter((m) => (m.folderId ?? m.parentFolderId) === x.id); return { ...x, unread: inFolder.filter((m) => !m.isRead).length, total: inFolder.length }; });
    },
    async listMessages(accessToken, folderId, skip, top) {
      f.calls.push({ what: 'list', token: accessToken, link: folderId });
      const all = f.messages.filter((m) => (m.folderId ?? m.parentFolderId) === folderId).sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
      const page = all.slice(skip, skip + top);
      return { messages: page.map((m) => ({ id: m.id, subject: m.subject, senderAddress: m.from, senderName: m.name, receivedAt: m.receivedAt, hasAttachments: m.hasAttachments, isRead: m.isRead ?? false, isDraft: m.isDraft, preview: (m.body ?? '').slice(0, 100) })), more: skip + top < all.length };
    },
    async messageHeaders(_accessToken, messageId) {
      const m = f.messages.find((x) => x.id === messageId); if (!m) return null;
      const value = m.authResults === undefined ? `spf=pass smtp.mailfrom=${m.from.split('@')[1]}; dkim=pass header.d=${m.from.split('@')[1]}; dmarc=pass action=none header.from=${m.from.split('@')[1]}` : m.authResults;
      return [...(value === null ? [] : [{ name: 'Authentication-Results', value }]), { name: 'Received', value: 'from mx.example' }];
    },

    async getMessage(accessToken, messageId) {
      f.calls.push({ what: 'get', token: accessToken, messageId });
      const m = f.messages.find((x) => x.id === messageId); if (!m) return null;
      return { id: m.id, subject: m.subject, senderAddress: m.from, senderName: m.name, receivedAt: m.receivedAt, hasAttachments: m.hasAttachments, isRead: m.isRead ?? false, isDraft: m.isDraft, preview: '', folderId: m.folderId ?? m.parentFolderId,
        to: m.to ?? [], cc: [], bodyType: m.bodyType ?? 'text', body: m.body ?? '' };
    },
    async createFolder(accessToken, parentId, name) {
      f.calls.push({ what: 'create_folder', token: accessToken });
      if (f.failCreate && f.failCreate.times !== 0) { if (f.failCreate.times > 0) f.failCreate.times--; throw f.failCreate.error; }
      const id = `fx-${f.folders.size + f.extra.size + 1}-${name.replace(/\W/g, '')}`;
      if (parentId === 'inbox-id') f.folders.set(id, name); else f.extra.set(id, { name, parentId });
      return { id, name };
    },
    async renameFolder(accessToken, folderId, name) {
      f.calls.push({ what: 'rename', token: accessToken });
      if (f.failRename && f.failRename.times !== 0) { if (f.failRename.times > 0) f.failRename.times--; throw f.failRename.error; }
      if (f.folders.has(folderId)) f.folders.set(folderId, name);
      else if (f.extra.has(folderId)) f.extra.get(folderId)!.name = name;
      else throw new GraphError('gone');
    },
    async attachmentBytes(accessToken, messageId, attachmentId, maxBytes) {
      f.calls.push({ what: 'bytes', token: accessToken, messageId });
      const a = f.messages.find((x) => x.id === messageId)?.attachments.find((x) => x.id === attachmentId);
      if (!a?.data) throw new GraphError('gone');
      f.downloaded.push(a.name);
      return a.data.length > maxBytes ? null : a.data;
    },
  };
  return f;
}
