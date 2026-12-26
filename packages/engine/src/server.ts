// HTTPS API. Binds to 127.0.0.1 only, and speaks TLS only: a request that did not arrive over TLS is refused (see checkOrigin). The same
// contract will be served from the cloud later.
//
// Safety rules enforced here, before any route runs:
//  - Only requests that arrived over TLS are served, whatever created the server. There is no setting that turns this off.
//  - Only requests addressed to localhost are served (stops DNS-rebinding tricks).
//  - A request that carries an Origin must be same-origin (stops other web pages from using the app).
//  - A request body must be JSON with a JSON content type (a web page cannot send that cross-origin without permission).
//  - Everyone is signed in. With automatic sign-in on, requests without a token act as that user.
//  - When the desktop shell starts the engine it gives it a secret that only its own window knows (the shell adds it to every request the
//    window makes). Any other program on the computer, which cannot know it, is refused before anything else happens, even if automatic
//    sign-in is on.
//  - Choosing, opening or creating company files needs the right to manage files once someone is signed in.
import { calculateReturn } from './tax-calc/assemble.ts';
import { hasSpouse, parseAmount } from '../../shared/src/index.ts';
import { createPlainSecretStore } from './secrets.ts';
import { stepStatus, STEPS_NOT_BUILT } from './tax-calc/steps.ts';
import { runScenario } from './tax-calc/scenario.ts';
import { returnSnapshot, reportJson, linesCsv, factsCsv } from './tax-calc/report.ts';
import { readTaxDocument } from './tax-docs/index.ts';
import { PdfProblem } from './pdf-text.ts';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { ApiError, type Service } from './service.ts';
import { createWorkspace, type Workspace } from './workspace.ts';
import { renderCheckPdf, renderInvoicePdf, renderStatementPdf, type CheckPdfData, type InvoicePdfData, type StatementPdfData } from './pdf.ts';
import { renderReportPdf, renderReportXlsx, type ReportDoc } from './report-export.ts';
import { zip as zipFiles } from './dataio.ts';
import type { VoidKind } from './sales.ts';
import { sameOrigin } from './origin.ts';
import { engineSecret } from './secret.ts';
import { defaultDataDir } from './data-dir.ts';
import { createSecureServer, isSecure } from './tls.ts';
import { createHubControl, startNetworkListener, hostsOfThisComputer } from './network.ts';
import { announce } from './discovery.ts';
import { liveOf, type Live } from './live.ts';
import { hostname } from 'node:os';
import { HUB_PROTOCOL, createHub, type Hub } from './hub.ts';
import type { HubControl } from './network.ts';
import type { LoginItem } from './login-item.ts';
import { DEV_CERT_HELP, loadDevCredentials } from './dev-cert.ts';

export const DEFAULT_BODY = 1_000_000;
/** Files and CSV imports are the only requests allowed to be large (a 10 MB file is about 14 MB as text). */
export const BIG_BODY = 15_000_000;
/** The routes that take a large body (a file). */
/**
 * A tax document picked from the person's computer: read here (the reading waits on a worker, so the sender's identity is applied again afterwards,
 * not carried across the wait), then stored as unconfirmed proposals. The document itself is not kept; only its name and fingerprint are.
 */
async function importTaxDocument(service: Service, body: unknown, userId: string) {
  service.as(userId, () => service.requireTaxDocumentAccess()); // before the body is even looked at
  const v = (body ?? {}) as { filename?: unknown; contentBase64?: unknown };
  const bad = (m: string, path: string) => new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path, message: m }]);
  if (typeof v.filename !== 'string' || !v.filename.trim() || v.filename.length > 200) throw bad('Required, at most 200 characters', 'filename');
  if (typeof v.contentBase64 !== 'string' || !/^[A-Za-z0-9+/=\s]+$/.test(v.contentBase64)) throw bad('The file was not sent correctly.', 'contentBase64');
  const bytes = Buffer.from(v.contentBase64, 'base64');
  if (bytes.length > 10 * 1024 * 1024) throw bad('The file is larger than 10 MB.', 'contentBase64');
  const name = v.filename.trim().replace(/[\u0000-\u001f]/g, ' ');
  let r;
  try { r = await readTaxDocument(name, bytes); }
  catch (e) { if (e instanceof PdfProblem) throw new ApiError(422, 'bad_pdf', e.message); throw e; }
  if (!r.kind || (!r.facts.length && !r.blockers.length)) return { read: false as const, kind: r.kind, stored: [] as string[], warnings: r.warnings, blockers: 0 }; // nothing readable: nothing is recorded
  const out = service.as(userId, () => service.recordTaxDocument({ filename: name, sha256: r.sha256, kind: r.kind!, readBy: r.readBy, facts: r.facts, warnings: r.warnings, blockers: r.blockers }));
  return { read: true as const, kind: r.kind, stored: out.stored, warnings: out.warnings, blockers: out.blockers };
}

/** The most a body may be from the network before anyone has signed in (a sign-in or a join request is a few hundred bytes). */
export const PRE_SESSION_BODY = 64_000;
/** Refused requests a paired computer may cause in a minute before it is told to slow down. */
export const DEVICE_REFUSALS_PER_MINUTE = 60;
const REFUSAL_STATUSES = new Set([400, 401, 403, 413, 415]);
export const BIG_BODY_ROUTES = /^\/api\/(attachments|tax-return\/documents|import\/|bank\/(statements|pdf|detect)|bills\/scan\/start)/;
const SECRET_KEYS = /password|passphrase|token|secret|api.?key|contentbase64|csv|credential|proof|device.?code|user.?code/i;
/** Answers that are secret as a whole, whatever their fields are called: the join code. */
/** One round of the mail monitor over every open company, one after the other. A company that fails is reported and never stops the others (MI-45). */
export async function tickEveryCompany(all: { file: string; service: { mailTick: () => Promise<unknown> } }[], onError: (file: string, message: string) => void) {
  for (const { file, service } of all) {
    try { await service.mailTick(); } catch (e: unknown) { onError(file, e instanceof Error ? e.message : 'unknown error'); }
  }
}

/** How often the mail monitor looks (MI-13). */
const MAIL_CHECK_MS = 15 * 60 * 1000;

/**
 * The mail monitor (MI-13, MI-45): every 15 minutes, on every company that is open, the active one first and the ones watching in the background
 * after it. One run at a time; a run that is still going when the next is due is simply not repeated. The standalone server and the desktop app
 * both start it here, so a computer that holds the books watches its mailboxes whichever way it was started. Returns the timer so it can be stopped.
 */
export function startMailMonitor(workspace: { openServices: () => { file: string; service: { mailTick: () => Promise<unknown> } }[] }, onError: (file: string, message: string) => void = () => {}, everyMs = MAIL_CHECK_MS) {
  let busy = false;
  const timer = setInterval(() => {
    const all = workspace.openServices(); if (all.length === 0 || busy) return;
    busy = true;
    tickEveryCompany(all, onError).finally(() => { busy = false; });
  }, everyMs);
  timer.unref();
  return timer;
}
/** How often the recurring timer looks (KP-9). A company whose timer is off is not touched at all. */
const RECURRING_CHECK_MS = 60 * 60 * 1000;
/** The first look after the program starts, so a computer opened in the morning does not wait an hour. */
const RECURRING_FIRST_MS = 60 * 1000;
type TimerService = { recurringTimerTick: () => unknown };
/** One round of the recurring timer over every open company, one after the other. A company that fails is reported and never stops the others. */
export function tickRecurringEveryCompany(all: { file: string; service: TimerService }[], onError: (file: string, message: string) => void) {
  for (const { file, service } of all) {
    try { service.recurringTimerTick(); } catch (e: unknown) { onError(file, e instanceof Error ? e.message : 'unknown error'); }
  }
}
/**
 * The recurring timer (KP-9): once an hour, and once a minute after the start, on every company that is OPEN (a company that is closed, locked
 * or not unlocked is not in the list, so nothing runs on it). Each company decides for itself whether its timer is on (off unless an owner
 * switched it on). Starts in the standalone server and in the desktop app, like the mail monitor. Returns a function that stops it.
 */
export function startRecurringTimer(workspace: { openServices: () => { file: string; service: TimerService }[] }, onError: (file: string, message: string) => void = () => {}, everyMs = RECURRING_CHECK_MS, firstMs = RECURRING_FIRST_MS) {
  const look = () => { try { tickRecurringEveryCompany(workspace.openServices(), onError); } catch (e: unknown) { onError('', e instanceof Error ? e.message : 'unknown error'); } };
  const first = setTimeout(look, firstMs);
  const timer = setInterval(look, everyMs);
  first.unref(); timer.unref();
  return () => { clearTimeout(first); clearInterval(timer); };
}
const SECRET_ANSWERS = /^\/api\/devices\/join-code$/;

type LogEntry = {
  id: number; at: string; method: string; path: string; status: number; ms: number; request: unknown; response: unknown;
};
type Binary = { binary: Buffer; filename: string; contentType?: string; download?: boolean };
type PdfJob = { renderPdf: InvoicePdfData; filename: string };
type StatementJob = { renderStatement: StatementPdfData; filename: string };
type CheckJob = { renderCheck: CheckPdfData; filename: string };
type ReportPdfJob = { renderReportPdf: ReportDoc; filename: string };
type SessionUser = NonNullable<ReturnType<Service['autoSignInUser']>>;

/** Passwords and tokens never reach the developer panel. */
function redact(v: unknown, depth = 0): unknown {
  if (depth > 12) return '[too deep to show]'; // a hostile body must never be able to overflow the stack here
  if (Array.isArray(v)) return v.length > 200 ? [...v.slice(0, 200).map((x) => redact(x, depth + 1)), `[${v.length - 200} more]`] : v.map((x) => redact(x, depth + 1));
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k, SECRET_KEYS.test(k) ? '***' : redact(x, depth + 1)]));
  }
  return v;
}

/** A download name that can never break out of the header: plain ASCII for old programs, the real name encoded for new ones. */
export function contentDisposition(kind: 'inline' | 'attachment', filename: string): string {
  const ascii = filename.replace(/[^\x20-\x7E]/g, '_').replace(/["\\;%]/g, '_').slice(0, 150) || 'file';
  return `${kind}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`;
}
const STATIC_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8', '.woff2': 'font/woff2', '.woff': 'font/woff', '.map': 'application/json',
};
/** What the built screens may load: only themselves. No outside scripts, no framing, and files only as blob: for the PDF viewer. */
const CSP = "default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self'; connect-src 'self'; object-src blob:; frame-src blob:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

/** Limits on how long one request may take to arrive, so a slow or stalled sender cannot hold the engine open. Call it on every server made from createApp. */
export function limitRequests<T extends { headersTimeout: number; requestTimeout: number; keepAliveTimeout: number }>(server: T): T {
  server.headersTimeout = 15_000;
  server.requestTimeout = 120_000; // the largest upload is 10 MB and comes from this computer
  server.keepAliveTimeout = 5_000;
  return server;
}

/** The built screens, for the desktop app. Nothing outside the folder can ever be reached. `check` is the listener's own origin rule. */
export function serveUi(uiRoot: string | null, req: IncomingMessage, res: ServerResponse, pathname: string, check: (req: IncomingMessage) => void): boolean {
  if (!uiRoot || pathname.startsWith('/api/')) return false;
  const method = req.method ?? 'GET';
  const headers = { 'x-content-type-options': 'nosniff', 'content-security-policy': CSP, 'referrer-policy': 'no-referrer' };
  try { check(req); } catch { res.writeHead(403, headers); res.end(); return true; }
  if (method !== 'GET' && method !== 'HEAD') { res.writeHead(405, { ...headers, allow: 'GET, HEAD' }); res.end(); return true; }
  let rel: string;
  try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400, headers); res.end(); return true; }
  if (rel.includes('\0') || rel.includes('\\')) { res.writeHead(400, headers); res.end(); return true; }
  let file = resolve(uiRoot, '.' + rel);
  if (file !== uiRoot && !file.startsWith(uiRoot + sep)) { res.writeHead(403, headers); res.end(); return true; }
  let ok = false;
  try { ok = statSync(file).isFile(); } catch { ok = false; }
  if (!ok) {
    if (extname(rel)) { res.writeHead(404, headers); res.end(); return true; } // a missing script or image is a 404, not the app
    file = resolve(uiRoot, 'index.html'); // a screen address: the app handles it
  }
  const type = STATIC_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
  const body = readFileSync(file);
  const hashed = file.startsWith(join(uiRoot, 'assets') + sep) && file !== resolve(uiRoot, 'index.html');
  res.writeHead(200, { ...headers, 'content-type': type, 'content-length': body.length, 'cache-control': hashed ? 'public, max-age=31536000, immutable' : 'no-store' });
  res.end(method === 'HEAD' ? undefined : body);
  return true;
}

/** The rules every request to the loopback listener meets first: TLS, a localhost Host, and an Origin that is this page. */
export function checkLoopbackRequest(req: IncomingMessage) {
  // Nothing is ever answered in the clear, including on this computer's own address.
  if (!isSecure(req)) throw new ApiError(403, 'insecure_channel', 'This engine only answers over a secure (TLS) connection');
  const host = req.headers.host ?? '';
  if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(host)) throw new ApiError(403, 'bad_host', 'This engine only answers requests to localhost');
  const origin = req.headers.origin;
  // The whole origin must match, scheme included: this engine speaks https only, so http://localhost:4000 is another site.
  if (origin && !sameOrigin(origin, `https://${host}`)) throw new ApiError(403, 'bad_origin', 'Requests from other websites are not allowed');
}

/** True when the request carries the shell's secret (constant-time). With no secret set, every request passes. */
export function carriesSecret(req: IncomingMessage, secret: string | undefined): boolean {
  if (!secret) return true;
  const given = req.headers['x-books-secret'];
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

const presence = new WeakMap<Workspace, Map<string, { name: string; at: number }>>();
function presenceOf(workspace: Workspace) {
  let m = presence.get(workspace);
  if (!m) presence.set(workspace, (m = new Map()));
  return m;
}

/**
 * The message to show for an error that came from the database, or null when it is not one the person should see (then it is an internal error).
 * Decided by what kind of error it is, never by what its words say: the books' own triggers raise SQLITE_CONSTRAINT_TRIGGER with a sentence written
 * for people; every other constraint (CHECK, NOT NULL, UNIQUE, FOREIGN KEY) gets the general sentence.
 */
export function databaseRule(e: unknown): string | null {
  if (!(e instanceof Error)) return null;
  const code = (e as { code?: unknown }).code;
  if (typeof code !== 'string' || !code.startsWith('SQLITE_CONSTRAINT')) return null;
  if (code === 'SQLITE_CONSTRAINT_TRIGGER') return e.message.replace(/^.*?:\s*/, '').slice(0, 300);
  return 'The books\' safeguards refused that change. Check the values and try again.';
}

export function createApp(workspace: Workspace, opts: {
  devLog?: boolean; uiDir?: string; secret?: string;
  /** TESTS ONLY: serve the loopback side with no shell secret. Without a secret (or this) createApp refuses to start, so a missing secret can never open every route by accident. */
  withoutSecret?: boolean;
  /** The devices and join codes of this computer. Needed for the network side; on the loopback side it enables the owner's device screens. */
  hub?: Hub;
  /** Turns the network listener on and off (loopback side only; the owner's screen). Without it the switch is the file hub.json alone. */
  hubControl?: HubControl;
  /** Which listener this handler serves. 'network' is the local-network side: device credential required, never an automatic user, the Host must name this computer. */
  channel?: 'loopback' | 'network';
  /** The names and addresses this computer answers to on the network (network channel only). */
  allowedHosts?: () => string[];
  /** The desktop shell's door to the "launch at login" setting of this computer (loopback side only; absent in a browser). See login-item.ts. */
  loginItem?: LoginItem;
} = {}) {
  const network = opts.channel === 'network';
  if (!network && !opts.secret && !opts.withoutSecret) throw new Error('The program needs its shell secret to serve the loopback side');
  if (network && !opts.hub) throw new Error('The network side needs the list of devices');
  // Who has the app open right now: the last time each signed-in person's screen asked for anything. Kept in memory only; it is never saved.
  // The loopback listener and the network listener are separate apps over one workspace, so the list belongs to the workspace.
  const present = presenceOf(workspace);
  const live: Live = liveOf(workspace);
  const PRESENT_SECONDS = 90;
  let refusedAt = 0;
  let refusedSince = 0;
  /** Refused requests per paired computer in the last minute (protocol and sign-in failures, not ordinary "that is not allowed" answers to a signed-in person). */
  const deviceRefusals = new Map<string, number[]>();
  const recentRefusals = (id: string) => {
    const t = Date.now();
    const list = (deviceRefusals.get(id) ?? []).filter((x) => t - x < 60_000);
    deviceRefusals.set(id, list);
    if (deviceRefusals.size > 1000) deviceRefusals.delete(deviceRefusals.keys().next().value as string);
    return list;
  };
  const uiRoot = opts.uiDir ? resolve(opts.uiDir) : null;
  const log: LogEntry[] = [];
  let seq = 0;

  async function readBody(req: IncomingMessage, MAX_BODY = DEFAULT_BODY): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    // A sender that says up front how big the body is gets its answer at once, without sending it.
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY) { req.resume(); throw new ApiError(413, 'too_large', 'Request body is too large'); }
    for await (const c of req) {
      size += (c as Buffer).length;
      // Past the limit a little more is read, so an honest sender still gets a clean answer; a sender that keeps going is cut off.
      if (size > 2 * MAX_BODY) { req.destroy(); throw new ApiError(413, 'too_large', 'Request body is too large'); }
      if (size <= MAX_BODY) chunks.push(c as Buffer); // past the limit: keep reading so the sender gets a clean answer, but keep nothing
    }
    if (size > MAX_BODY) throw new ApiError(413, 'too_large', 'Request body is too large');
    if (size === 0) return undefined;
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? ''))
      throw new ApiError(415, 'json_required', 'Send the body as application/json');
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new ApiError(400, 'bad_json', 'Request body is not valid JSON');
    }
  }

  function checkOrigin(req: IncomingMessage) {
    // Nothing is ever answered in the clear, including on this computer's own address.
    if (!isSecure(req)) throw new ApiError(403, 'insecure_channel', 'This engine only answers over a secure (TLS) connection');
    const host = req.headers.host ?? '';
    if (network) {
      // The network side answers to this computer's own name and addresses, never to localhost (the window uses the other listener).
      const bare = host.toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
      if (!(opts.allowedHosts ?? hostsOfThisComputer)().includes(bare)) throw new ApiError(403, 'bad_host', 'This server does not answer to that name.');
      const o = req.headers.origin;
      if (o && !sameOrigin(o, `https://${host}`)) throw new ApiError(403, 'bad_origin', 'Requests from other websites are not allowed');
      return;
    }
    checkLoopbackRequest(req);
  }

  /** The shell's secret, when there is one: constant-time, and a request without it never reaches any route. */
  function secretOk(req: IncomingMessage): boolean {
    if (network) return true; // the per-launch secret belongs to the window; the network side uses device credentials instead
    return carriesSecret(req, opts.secret);
  }

  const bearer = (req: IncomingMessage) => {
    const h = req.headers.authorization ?? '';
    return h.startsWith('Bearer ') ? h.slice(7).trim() : null;
  };

  /** Where a request comes from, for the sign-in: the joined computer it arrived from, or the server's own window (null). */
  const placeOf = (req: IncomingMessage): { device: string | null } => (network ? { device: opts.hub!.verify(req.headers['x-books-device'])?.id ?? 'unknown' } : { device: null });

  /** Who is making this request: the token's user, else the automatic user, else nobody. */
  function whoIs(service: Service, req: IncomingMessage): { user: SessionUser | null; token: string | null } {
    const token = bearer(req);
    if (token) {
      const user = service.userForToken(token, placeOf(req));
      if (!user) throw new ApiError(401, 'session_expired', 'Your session has ended. Sign in again.');
      return { user, token };
    }
    return { user: network ? null : service.autoSignInUser(), token: null }; // never an automatic user from the network
  }

  /**
   * The tax-year report reads every OPEN company, so it carries each company's own sign-in: the body holds `signIns` (company file to
   * sign-in token). A company is read only as a user who is allowed in THAT company; one the caller is not signed in to is listed as
   * needing a sign-in and nothing of its books is returned. Nothing here writes.
   */
  function taxAcross(req: IncomingMessage, path: string, body: unknown, active: Service, activeUser: { id: string }): unknown {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const tokens = (b.signIns && typeof b.signIns === 'object' ? b.signIns : {}) as Record<string, unknown>;
    const who = (file: string, svc: Service): { id: string } | null => {
      if (svc === active) return activeUser;
      const t = tokens[file];
      if (typeof t === 'string' && t) return svc.userForToken(t, placeOf(req));
      return network ? null : svc.autoSignInUser();
    };
    const all = workspace.openServices();
    if (path === '/api/tax/report') {
      return {
        companies: all.map(({ file, service }) => {
          const name = service.getSettings().name;
          const u = who(file, service);
          if (!u) return { file, name, status: 'sign_in_needed' as const };
          try { return { file, name, status: 'ok' as const, report: service.as(u.id, () => service.taxYearReport(b)) }; }
          catch (e) { if (e instanceof ApiError && e.status === 403) return { file, name, status: 'not_allowed' as const }; throw e; }
        }),
      };
    }
    if (path === '/api/tax/return-report' || path === '/api/tax/return-export' || path === '/api/tax/return-scenario') {
      // The return file's own links, each read as someone signed in to THAT company, for the return's own tax year.
      const ret = active.as(activeUser.id, () => active.taxReturn());
      if (!ret.isReturn) throw new ApiError(409, 'not_a_return', 'This is a company file, not a tax return.');
      const links = ret.links.map((l) => {
          const h = all.find((x) => x.file === l.file);
          if (!h) return { ...l, name: null, status: 'not_open' as const };
          const name = h.service.getSettings().name;
          const u = who(h.file, h.service);
          if (!u) return { ...l, name, status: 'sign_in_needed' as const };
          try { return { ...l, name, status: 'ok' as const, report: h.service.as(u.id, () => h.service.taxYearReport({ year: ret.taxYear })) }; }
          catch (e) { if (e instanceof ApiError && e.status === 403) return { ...l, name, status: 'not_allowed' as const }; throw e; }
        });
      const allFacts = active.as(activeUser.id, () => active.listTaxFacts());
      const facts = allFacts.filter((f) => f.confirmed); // values read from documents count only once a person has confirmed them
      const unconfirmed = allFacts.length - facts.length;
      const blockers = active.as(activeUser.id, () => active.listTaxBlockers());
      const linkInputs = links.map((l) => ({ file: l.file, name: l.name, filerRole: l.filerRole, filerName: l.filerName, status: l.status, report: 'report' in l ? l.report : undefined }));
      const calculation = calculateReturn({ taxYear: ret.taxYear, filingStatus: ret.filingStatus, facts, links: linkInputs, blockers });
      if (path === '/api/tax/return-scenario') return runScenario({ taxYear: ret.taxYear, filingStatus: ret.filingStatus, facts, links: linkInputs, blockers }, calculation, body);
      if (path === '/api/tax/return-export') {
        active.as(activeUser.id, () => active.requireTaxExport());
        const snap = returnSnapshot({ taxYear: ret.taxYear, filingStatus: ret.filingStatus, filers: ret.filers, calculation, facts: allFacts, blockers, unconfirmed, generated: new Date().toISOString() });
        const fmt = String((body as { format?: unknown } | null)?.format ?? 'json');
        const stamp = `tax-return-${ret.taxYear}`;
        if (fmt === 'json') return { binary: Buffer.from(reportJson(snap), 'utf8'), filename: `${stamp}.json`, contentType: 'application/json', download: true };
        if (fmt === 'lines_csv') return { binary: Buffer.from(linesCsv(snap), 'utf8'), filename: `${stamp}-lines.csv`, contentType: 'text/csv; charset=utf-8', download: true };
        if (fmt === 'facts_csv') return { binary: Buffer.from(factsCsv(snap), 'utf8'), filename: `${stamp}-facts.csv`, contentType: 'text/csv; charset=utf-8', download: true };
        throw new ApiError(422, 'validation_failed', 'Some fields are not valid', [{ path: 'format', message: 'Choose json, lines_csv or facts_csv' }]);
      }
      const steps = stepStatus({ filingStatus: ret.filingStatus, married: hasSpouse(ret.filingStatus), hasSpouse: ret.filers.some((f) => f.role === 'spouse'), documents: active.as(activeUser.id, () => active.listTaxDocuments()).length, facts: allFacts,
        blockers: blockers.map((x) => ({ kind: x.kind, open: x.open })),
        books: { owners: [...new Set(links.filter((l) => l.status === 'ok' && 'report' in l && l.report && [l.report.totals.businessIncome, l.report.totals.cogs, l.report.totals.businessExpenses].some((v) => parseAmount(v) !== 0n)).map((l) => l.filerRole as 'taxpayer' | 'spouse'))], unread: links.filter((l) => l.status !== 'ok').length } });
      return { taxYear: ret.taxYear, filingStatus: ret.filingStatus, filers: ret.filers, links, calculation, unconfirmed, steps, stepsNotBuilt: STEPS_NOT_BUILT, blockers };
    }
    const hit = all.find((x) => x.file === b.file);
    if (!hit) throw new ApiError(404, 'not_open', 'That company is not open.');
    const u = who(hit.file, hit.service);
    if (!u) throw new ApiError(401, 'login_required', 'Sign in to that company first.');
    return hit.service.as(u.id, () => {
      if (path === '/api/tax/entries') return hit.service.taxEntries(b);
      if (path === '/api/tax/document') { const d = hit.service.taxDocument(b); return { binary: d.bytes, filename: d.filename, contentType: d.contentType }; }
      if (path === '/api/tax/export') { const d = hit.service.taxReportExport(b); return { binary: d.bytes, filename: d.filename, contentType: d.contentType }; }
      throw new ApiError(404, 'not_found', `No route for ${path}`);
    });
  }

  /** The owner's side of connected computers. Only on the loopback listener (the server's own window), and only for a user who manages users. */
  function devicesRoute(service: Service, method: string, path: string, userId: string, body: unknown = {}): unknown {
    service.requirePerm('users.manage');
    const hub = opts.hub;
    if (!hub) throw new ApiError(404, 'not_found', `No route for ${method} ${path}`);
    let m: RegExpMatchArray | null;
    if (method === 'GET' && path === '/api/devices') return { running: hub.enabled, fingerprint: hub.fingerprint, certificate: hub.certificateInfo(), devices: hub.list(), pendingCode: hub.pendingCode() };
    if (method === 'PUT' && path === '/api/hub/enabled') {
      const control = opts.hubControl;
      if (!control) throw new ApiError(404, 'not_found', `No route for ${method} ${path}`);
      const want = (body as { enabled?: unknown } | null)?.enabled;
      if (want !== true && want !== false) throw new ApiError(400, 'invalid', 'Say whether the server is on or off.');
      return (async () => {
        if (want === control.running()) return { running: want, signedOut: 0 };
        try { if (want) await control.enable(); else await control.disable(); }
        catch (e: any) { throw new ApiError(409, 'hub_failed', e?.message ?? 'The server could not be changed.'); }
        service.logSecurityEvent(want ? 'server_on' : 'server_off', {}, userId);
        // Everyone signs in again after the change, the owner too: nobody stays signed in across a change of who can reach the books.
        const { ended } = service.endAllSessions(userId);
        return { running: want, signedOut: ended };
      })();
    }
    if (method === 'POST' && path === '/api/devices/join-code') {
      if (!hub.enabled) throw new ApiError(409, 'hub_off', 'This computer is not serving other computers.');
      const c = hub.issueJoinCode();
      service.logSecurityEvent('join_code_made', { expiresAt: c.expiresAt }, userId);
      return { ...c, fingerprint: hub.fingerprint };
    }
    if (method === 'POST' && path === '/api/hub/certificate/renew') {
      if (!hub.enabled) throw new ApiError(409, 'hub_off', 'This computer is not serving other computers.');
      const r = hub.renewCertificate();
      service.endDeviceSessions();
      opts.hubControl?.certificateChanged();
      service.logSecurityEvent('certificate_renewed', { fingerprint: r.fingerprint, expires: r.expires, devicesRemoved: r.devicesRemoved }, userId);
      return r;
    }
    if (method === 'DELETE' && path === '/api/devices/join-code') { hub.cancelJoinCode(); service.logSecurityEvent('join_code_cancelled', {}, userId); return { cancelled: true }; }
    if (method === 'DELETE' && (m = path.match(/^\/api\/devices\/([\w-]{1,64})$/))) {
      const gone = hub.remove(m[1]);
      if (!gone) throw new ApiError(404, 'not_found', 'That computer is not in the list.');
      const ended = service.endDeviceSessions(gone.id); // the people signed in on it are signed out, not left waiting to expire
      service.logSecurityEvent('device_removed', { id: gone.id, name: gone.name, signInsEnded: ended }, userId);
      return { removed: gone };
    }
    throw new ApiError(404, 'not_found', `No route for ${method} ${path}`);
  }

  /** A line in the audit trail about the network side, when a company is open. A failure to write it never changes the answer. */
  let joinRefusedAt = 0;
  function auditSecurity(action: string, detail: unknown) {
    try { workspace.service?.logSecurityEvent(action, detail); } catch { /* the refusal is what matters */ }
  }

  /**
   * Who may do what on the network side, decided before anything is read or run. Returns 'join' for the one request that needs no credential.
   * Everything about the files on this computer's disk, the devices themselves and the automatic user stays at the server.
   */
  function gateNetwork(req: IncomingMessage, method: string, path: string): 'join' | 'device' | 'ping' {
    if (!path.startsWith('/api/')) throw new ApiError(404, 'not_found', 'Not found');
    if (req.headers['x-books-protocol'] !== String(HUB_PROTOCOL)) throw new ApiError(426, 'update_required', 'This server and this program are different versions. Update the program on the computer that is out of date.');
    if (method === 'POST' && path === '/api/hub/join') return 'join';
    const device = opts.hub!.verify(req.headers['x-books-device']);
    if (!device) {
      // Recorded at most once a minute, with a count, so a stranger on the network cannot fill the audit trail.
      refusedSince += 1;
      const t = Date.now();
      if (t - refusedAt > 60_000) { refusedAt = t; auditSecurity('device_refused', { requests: refusedSince }); refusedSince = 0; }
      throw new ApiError(401, 'device_required', 'This computer has not joined this server, or was removed from it.');
    }
    opts.hub!.touch(device.id);
    if (method === 'GET' && path === '/api/hub/ping') return 'ping';
    const serverOnly = path.startsWith('/api/hub/') || path.startsWith('/api/app/') || path.startsWith('/api/devices') || path === '/api/session/auto-sign-in' || path.startsWith('/api/dev/')
      || (path.startsWith('/api/company/'));
    if (serverOnly) throw new ApiError(403, 'server_only', 'That can only be done at the server.');
    return 'device';
  }

  /**
   * Something that cannot be undone (closing a period or a fiscal year): a safety copy is made first and the action is not done if it cannot be.
   * After it, the books are checked by themselves and the result is kept with the copy (see auto-backup.ts for when the copy goes). The person's
   * right to do the action is checked before anything is copied, so a refused request costs nothing.
   */
  function withSafetyCopy<T>(service: Service, reason: 'period_close' | 'year_close', action: () => T): T {
    service.requirePerm('periods.manage');
    const safety = workspace.auto.safetyCopy(reason);
    let r: T;
    try { r = action(); } catch (e) { safety.discard(); throw e; }
    safety.settle(service);
    return r;
  }

  /** The line "Check my books" shows about automatic backups: when the last one ran, that nothing is wrong with it, that the second place is reachable. */
  function backupCheck(st: ReturnType<typeof workspace.auto.status>) {
    const problems: string[] = [];
    if (st.problem) problems.push(st.problem.message);
    if (st.second && !st.second.reachable) problems.push(st.second.problem ?? 'The second place for backups cannot be reached.');
    const kept = st.safety.filter((s) => s.healthOk === false);
    if (kept.length) problems.push(`${kept.length === 1 ? 'A safety copy is' : `${kept.length} safety copies are`} being kept because the books did not check out after ${kept.map((k) => k.madeBefore).join(' and ')}.`);
    if (st.last && Date.now() - new Date(st.last.at).getTime() > 2 * 86_400_000) problems.push(`The last automatic backup was on ${st.last.at.slice(0, 10)}.`);
    const detail = problems.length ? problems.join(' ') : st.last ? `The last automatic backup was made on ${st.last.at.slice(0, 16).replace('T', ' ')} and passed its check${st.second ? '; the second place is reachable' : ''}.` : 'No automatic backup has been made yet. The first is made when the program has been open a short while.';
    return { id: 'auto_backups', name: 'Automatic backups', ok: problems.length === 0, detail };
  }

  /** The records a person edits on a screen that may be out of date. Each goes out with `rev` and an edit that comes back with `baseRev` is checked. */
  const REVISIONED: [RegExp, string][] = [
    [/^\/api\/customers\/([\w-]{1,64})$/, 'customers'], [/^\/api\/vendors\/([\w-]{1,64})$/, 'vendors'], [/^\/api\/invoices\/([\w-]{1,64})$/, 'invoices'],
    [/^\/api\/credit-memos\/([\w-]{1,64})$/, 'credit_memos'], [/^\/api\/bills\/([\w-]{1,64})$/, 'bills'], [/^\/api\/vendor-credits\/([\w-]{1,64})$/, 'vendor_credits'],
    [/^\/api\/entries\/([\w-]{1,64})$/, 'journal_entries'], [/^\/api\/settings$/, 'company_settings'],
  ];
  const ago = (iso: string | null) => {
    const min = iso ? Math.floor((Date.now() - new Date(iso).getTime()) / 60_000) : 0;
    return min < 1 ? 'just now' : min < 60 ? `${min} minute${min === 1 ? '' : 's'} ago` : min < 1440 ? `${Math.floor(min / 60)} hour${min < 120 ? '' : 's'} ago` : new Date(iso!).toLocaleDateString();
  };
  /**
   * Two people editing the same record: the one who saves second is told, and nothing of theirs is written over the first person's work. A record
   * read or saved through these routes carries `rev`; an edit that sends `baseRev` is refused when the record was written after that.
   * The check and the write happen in one go (this runs without waiting), so nobody can slip in between them.
   */
  function withRevision(service: Service, method: string, path: string, body: unknown, run: (b: unknown) => unknown, userId: string): unknown {
    // The journal list: its rows are opened for editing straight from the list, so each carries its revision.
    if (method === 'GET' && path === '/api/entries') {
      const rows = run(body);
      if (!Array.isArray(rows)) return rows;
      const revs = service.revisionsOf('journal_entries');
      return rows.map((r) => (r && typeof r === 'object' && typeof (r as { id?: unknown }).id === 'string' ? { ...r, rev: revs.get((r as { id: string }).id) ?? 0 } : r));
    }
    const hit = method === 'GET' || method === 'PUT' ? REVISIONED.find(([re]) => re.test(path)) : undefined;
    if (!hit) return run(body);
    const id = path.match(hit[0])![1] ?? '1'; // the settings are one record, number 1
    let inner = body;
    // A screen that sends back what it read (settings do) carries `rev` along; it is never part of the record.
    if (method === 'PUT' && body && typeof body === 'object' && !Array.isArray(body) && 'rev' in body) { const { rev: _rev, ...rest } = body as Record<string, unknown>; inner = body = rest; }
    if (method === 'PUT' && body && typeof body === 'object' && !Array.isArray(body) && 'baseRev' in body) {
      const { baseRev, ...rest } = body as Record<string, unknown>;
      if (typeof baseRev !== 'number' || !Number.isInteger(baseRev) || baseRev < 0) throw new ApiError(400, 'invalid', 'baseRev must be a whole number.');
      const cur = service.recordRevision(hit[1], id);
      if (cur.rev > baseRev) {
        const who = cur.by && cur.by !== userId ? cur.by : 'You, from another window,';
        throw new ApiError(409, 'changed_elsewhere', `${who} changed this ${ago(cur.at)}. Nothing you typed was saved, so their change is safe.`);
      }
      inner = rest;
    }
    const out = run(inner);
    if (out && typeof out === 'object' && !Array.isArray(out) && !(out instanceof Promise) && !('binary' in out) && !('renderPdf' in out) && !('renderReportPdf' in out)) return { ...(out as object), rev: service.recordRevision(hit[1], id).rev };
    return out;
  }

  function route(service: Service, method: string, path: string, query: URLSearchParams, body: unknown, token: string | null, userId: string): unknown {
    let m: RegExpMatchArray | null;
    const obj = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    if (method === 'GET' && path === '/api/changes') return service.changeVersion();
    if (method === 'PUT' && path === '/api/presence/viewing') {
      const me = { id: userId, name: present.get(userId)?.name ?? userId }; // set a moment ago, by this very request
      if (!live.view(me, obj.tab, obj.record, obj.editing)) throw new ApiError(422, 'validation_failed', 'That is not a record a window can have open.');
      return { ok: true };
    }
    if (method === 'GET' && path === '/api/presence') {
      const cutoff = Date.now() - PRESENT_SECONDS * 1000;
      for (const [k, v] of present) if (v.at < cutoff) present.delete(k);
      const names = new Map<string, string>([...present].map(([k, v]) => [k, v.name]));
      for (const u of live.users()) names.set(u.id, u.name); // a window with the live channel open is here even when it asks for nothing
      names.delete(userId);
      return { others: [...names.values()].sort() };
    }
    if (method === 'POST' && path === '/api/session/logout') { present.delete(userId); const r = token ? service.logout(token) : { signedOut: true }; live.revalidate(); return r; }
    if (method === 'PUT' && path === '/api/session/auto-sign-in') return service.setAutoSignIn((obj.userId as string | null | undefined) ?? null);
    if (path === '/api/devices' || path.startsWith('/api/devices/') || path.startsWith('/api/hub/')) return devicesRoute(service, method, path, userId, body);
    if (method === 'GET' && path === '/api/sessions') return service.listSessions(token);
    if (method === 'POST' && path === '/api/sessions/sign-out-others') return service.signOutOthers(token);
    if (method === 'POST' && (m = path.match(/^\/api\/users\/([\w-]{1,64})\/sign-out$/))) return service.endSessionsOf(m[1]);
    if (method === 'GET' && path === '/api/users') return service.listUsers();
    if (method === 'POST' && path === '/api/users') return service.createUser(body, reqConfirm);
    if ((m = path.match(/^\/api\/users\/([\w-]{1,64})$/)) && method === 'PUT') return service.updateUser(m[1], body, reqConfirm);
    if ((m = path.match(/^\/api\/users\/([\w-]{1,64})\/password$/)) && method === 'POST') return service.setPassword(m[1], body, reqConfirm);
    if ((m = path.match(/^\/api\/users\/([\w-]{1,64})\/profile$/)) && method === 'PUT') return service.updateProfile(m[1], body);
    if ((m = path.match(/^\/api\/users\/([\w-]{1,64})\/avatar$/))) {
      if (method === 'PUT') return service.setAvatar(m[1], body);
      if (method === 'DELETE') return service.removeAvatar(m[1]);
      if (method === 'GET') { const a = service.readAvatar(m[1]); return { binary: a.bytes, filename: 'avatar', contentType: a.contentType } satisfies Binary; }
    }

    if (method === 'GET' && path === '/api/dashboard') return service.dashboard(Object.fromEntries(query));
    if (path === '/api/settings/logo') {
      if (method === 'PUT') return service.setLogo(body);
      if (method === 'DELETE') return service.removeLogo();
      if (method === 'GET') { const l = service.readLogo(); return { binary: l.bytes, filename: 'logo', contentType: l.contentType } satisfies Binary; }
    }
    if (path === '/api/settings/allowance') {
      if (method === 'GET') return service.getAllowanceSettings();
      if (method === 'PUT') return service.setAllowanceSettings(body);
    }
    if (method === 'GET' && path === '/api/allowance') return service.allowanceReview(query.get('asOf') ?? undefined);
    if (method === 'POST' && path === '/api/allowance/adjustments') return service.postAllowanceAdjustment(body);
    if (path === '/api/app/launch-at-login' && (method === 'GET' || method === 'PUT')) {
      if (network) throw new ApiError(403, 'server_only', 'That can only be done at the server.');
      return service.launchAtLogin(opts.loginItem ?? null, method === 'PUT' ? body ?? {} : undefined);
    } // from the network the gate refuses every /api/app/ path before this, and this refuses it again
    if (method === 'GET' && path === '/api/settings') return service.getSettings();
    if (method === 'PUT' && path === '/api/settings') return service.updateSettings(body);
    // ---- outside AI services: the keys stay on this computer and are never sent back
    if (method === 'GET' && path === '/api/capabilities') return service.capabilities();
    if (method === 'GET' && path === '/api/ai') return service.aiStatus();
    if ((m = path.match(/^\/api\/ai\/([a-z]{1,20})\/(connect|verify|models)$/)) && method === (m[2] === 'models' ? 'GET' : 'POST')) return m[2] === 'connect' ? service.aiConnect(m[1], body) : m[2] === 'verify' ? service.aiVerify(m[1], body) : service.aiModels(m[1]);
    if ((m = path.match(/^\/api\/ai\/([a-z]{1,20})\/agree$/)) && method === 'POST') return service.aiAgree(m[1], body);
    if ((m = path.match(/^\/api\/ai\/([a-z]{1,20})$/)) && method === 'DELETE') return service.aiDisconnect(m[1]);
    if ((m = path.match(/^\/api\/ai\/([a-z]{1,20})\/allowed$/)) && method === 'PUT') return service.aiSetAllowed(m[1], body);
    if (method === 'GET' && path === '/api/accounts') return service.listAccounts();
    if (method === 'POST' && path === '/api/accounts') return service.createAccount(body);
    if (method === 'POST' && path === '/api/accounts/renumber') return service.renumberAccounts(body, reqConfirm, () => { const r = workspace.backupNow(); service.logFileEvent('backup', { file: r.file }); });
    if ((m = path.match(/^\/api\/accounts\/([\w-]{1,64})$/))) {
      if (method === 'PUT') return service.updateAccount(m[1], body);
      if (method === 'DELETE') return service.deleteAccount(m[1]);
    }
    if (method === 'PUT' && (m = path.match(/^\/api\/accounts\/([\w-]{1,64})\/cash-flow$/))) return service.setCashFlow(m[1], body);
    if (method === 'PUT' && (m = path.match(/^\/api\/accounts\/([\w-]{1,64})\/tax-category$/))) return service.setTaxCategory(m[1], body);
    // ---- tax return files (MI-68)
    if (method === 'GET' && path === '/api/tax-return') return service.taxReturn();
    if (method === 'PUT' && path === '/api/tax-return/filing-status') return service.setFilingStatus(body);
    if (method === 'PUT' && path === '/api/tax-return/filer') return service.setFiler(body);
    if (method === 'DELETE' && path === '/api/tax-return/spouse') return service.removeSpouse();
    if (method === 'POST' && path === '/api/tax-return/links') return service.linkCompany(body);
    if (method === 'POST' && path === '/api/tax-return/links/remove') return service.unlinkCompany(body);
    if (method === 'GET' && path === '/api/tax-return/facts') return service.listTaxFacts();
    if (method === 'PUT' && path === '/api/tax-return/facts') return service.setTaxFact(body);
    if (method === 'POST' && path === '/api/tax-return/facts/remove') return service.removeTaxFact(body);
    if (method === 'POST' && path === '/api/tax-return/facts/confirm') return service.confirmTaxFacts(body);
    if (method === 'GET' && path === '/api/tax-return/documents') return service.listTaxDocuments();
    if (method === 'GET' && path === '/api/tax-return/blockers') return service.listTaxBlockers();
    if (method === 'POST' && path === '/api/tax-return/blockers/set-aside') return service.setAsideTaxBlocker(body);
    if (method === 'POST' && path === '/api/tax-return/documents') return importTaxDocument(service, body, userId);
    if (method === 'POST' && (m = path.match(/^\/api\/accounts\/([\w-]{1,64})\/(archive|unarchive)$/))) return service.setArchived(m[1], m[2] === 'archive');
    if (method === 'GET' && path === '/api/entries') return service.listEntries(query.get('status') ?? undefined);
    if (method === 'POST' && path === '/api/entries') return service.createDraft(body);
    if (method === 'POST' && path === '/api/entries/preview') return service.previewEntry(body);
    if (method === 'GET' && path === '/api/entries/postable') return service.postableDrafts();
    if (method === 'POST' && path === '/api/entries/post-all') return service.postAllDrafts();
    if (method === 'POST' && path === '/api/entries/post-chosen') return service.postChosenDrafts(body);
    if ((m = path.match(/^\/api\/entries\/([\w-]{1,64})$/))) {
      if (method === 'GET') return service.loadEntry(m[1]);
      if (method === 'PUT') return service.updateDraft(m[1], body);
      if (method === 'DELETE') return service.deleteDraft(m[1]);
    }
    if (method === 'POST' && (m = path.match(/^\/api\/entries\/([\w-]{1,64})\/post$/))) return service.postEntry(m[1]);
    if (method === 'POST' && (m = path.match(/^\/api\/entries\/([\w-]{1,64})\/reverse$/))) return service.reverseEntry(m[1], obj as { date?: string });
    if (method === 'POST' && (m = path.match(/^\/api\/entries\/([\w-]{1,64})\/reverse-check$/))) return service.checkReversal(m[1], obj as { date?: string });
    if (method === 'POST' && (m = path.match(/^\/api\/entries\/([\w-]{1,64})\/reverse-and-reenter$/))) return service.reverseAndReenter(m[1], obj as { date?: string });
    if (method === 'GET' && path === '/api/periods') {
      const fy = query.get('fy');
      return service.listPeriods(fy && /^\d{4}$/.test(fy) ? Number(fy) : undefined);
    }
    if (method === 'POST' && (m = path.match(/^\/api\/periods\/([\d-]{7})\/close$/))) return withSafetyCopy(service, 'period_close', () => service.closePeriod(m![1]!));
    if (method === 'POST' && (m = path.match(/^\/api\/periods\/([\d-]{7})\/reopen$/))) return service.reopenPeriod(m[1], body);
    if (method === 'GET' && path === '/api/audit') {
      const lim = Number(query.get('limit') ?? 100);
      return service.listAudit({ recordId: query.get('recordId') ?? undefined, limit: Number.isFinite(lim) ? lim : 100 });
    }
    if (method === 'GET' && path === '/api/reports/trial-balance')
      return service.trialBalance({ ...Object.fromEntries(query), preClosing: query.get('preClosing') === '1' ? true : undefined });
    if (method === 'GET' && path === '/api/reports/income-statement') return service.incomeStatement(Object.fromEntries(query));
    if (method === 'GET' && path === '/api/reports/balance-sheet') return service.balanceSheet(Object.fromEntries(query));
    if (method === 'GET' && path === '/api/reports/cash-flow') return service.cashFlow(Object.fromEntries(query));
    if (method === 'GET' && path === '/api/reports/equity-statement') return service.equityStatement(Object.fromEntries(query));
    if (method === 'GET' && path === '/api/reports/sales-tax') return service.salesTaxSummary(Object.fromEntries(query));
    if (method === 'GET' && path === '/api/reports/general-ledger') return service.generalLedger({ ...Object.fromEntries(query), preClosing: query.get('preClosing') === '1' ? true : undefined });
    if (method === 'GET' && path === '/api/fiscal-years') return service.listFiscalYears();
    if ((m = path.match(/^\/api\/fiscal-years\/(\d{4})\/(preview|close|reopen)$/))) {
      const y = Number(m[1]);
      if (method === 'GET' && m[2] === 'preview') return service.previewYearClose(y);
      if (method === 'POST' && m[2] === 'close') return withSafetyCopy(service, 'year_close', () => service.closeFiscalYear(y));
      if (method === 'POST' && m[2] === 'reopen') return service.reopenFiscalYear(y, body);
    }
    if (method === 'POST' && path === '/api/books/accept-checkpoints') return service.acceptOutsideCheckpoints(body, reqConfirm);
    if (method === 'GET' && path === '/api/books/check') {
      const r = service.checkBooks() as { ok: boolean; checks: { id: string; name: string; ok: boolean; detail: string }[] };
      const line = backupCheck(workspace.auto.status());
      return { ...r, ok: r.ok && line.ok, checks: [...r.checks, line] };
    }


    // ---------------------------------------------------------------- sales
    const ID = '([\\w-]{1,64})';
    const at = (re: string) => path.match(new RegExp(`^${re}$`));
    // ---- mail intake (PLAN.md section 15): the mailboxes a company has approved, and what was captured from them.
    if (method === 'GET' && path === '/api/mail/mailboxes') return service.listMailboxes();
    if (method === 'POST' && path === '/api/mail/signins') return service.startSignIn(body);
    if (method === 'POST' && (m = at(`/api/mail/signins/${ID}/check`))) return service.checkSignIn(m[1]);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/approve`))) return service.approveMailbox(m[1]);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/access`))) return service.changeMailboxAccess(m[1], body);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/check`))) return service.checkNow(m[1]);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/disconnect`))) return service.disconnectMailbox(m[1]);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/hand-over`))) return service.handOverMailbox(m[1]);
    if (method === 'GET' && (m = at(`/api/mail/mailboxes/${ID}/senders`))) return service.listSenders(m[1]);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/senders`))) return service.setSenderRule(m[1], body);
    if (method === 'GET' && (m = at(`/api/mail/mailboxes/${ID}/held`))) return service.listHeld(m[1]);
    if (method === 'GET' && (m = at(`/api/mail/mailboxes/${ID}/captures`))) {
      const st = query.get('state');
      if (st !== null && st !== 'held' && st !== 'released' && st !== 'rejected') throw new ApiError(422, 'validation_failed', 'The state must be held, released or rejected.');
      return service.listMailboxCaptures(m[1], (st as 'held' | 'released' | 'rejected' | null) ?? undefined);
    }
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/confirm`))) return service.confirmCaptures(m[1], body);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/reject`))) return service.rejectCaptures(m[1], body);
    if (method === 'GET' && path === '/api/mail/documents') return service.listDocuments();
    if (method === 'POST' && (m = at(`/api/mail/captures/${ID}/resolve`))) return service.resolveFlag(m[1], body);
    if (method === 'POST' && (m = at(`/api/mail/captures/${ID}/type`))) return service.setType(m[1], body);
    if (method === 'GET' && path === '/api/mail/outside-ai') return service.outsideAiStatus();
    if (method === 'GET' && (m = at(`/api/mail/mailboxes/${ID}/folders`))) return service.browseFolders(m[1]);
    if (method === 'GET' && (m = at(`/api/mail/mailboxes/${ID}/cleanup`))) return service.cleanupOptions(m[1]);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/cleanup`))) return service.planCleanup(m[1], body);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/move`))) return service.moveMessages(m[1], body);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/folders`))) return service.createFolder(m[1], body);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/folders/rename`))) return service.renameFolder(m[1], body);
    if (method === 'GET' && (m = at(`/api/mail/mailboxes/${ID}/actions`))) return service.listActions(m[1]);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/undo`))) return service.undoAction(m[1], (body as { actionId?: unknown } | null)?.actionId);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/messages`))) return service.browseMessages(m[1], body);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/message`))) return service.browseMessage(m[1], (body as { messageId?: unknown } | null)?.messageId);
    if (method === 'POST' && (m = at(`/api/mail/mailboxes/${ID}/attachment`))) return service.browseAttachment(m[1], (body as { messageId?: unknown } | null)?.messageId, (body as { attachmentId?: unknown } | null)?.attachmentId).then((f) => ({ binary: f.data, filename: f.filename, contentType: 'application/octet-stream', download: true }) satisfies Binary);
    if (method === 'POST' && (m = at(`/api/mail/captures/${ID}/read`))) return service.startRead(m[1], body);
    if (method === 'POST' && (m = at(`/api/mail/captures/${ID}/read-receipt`))) return service.readReceipt(m[1], body);
    if (method === 'POST' && (m = at(`/api/mail/captures/${ID}/detect`))) return service.detectCapture(m[1]);
    if (method === 'POST' && (m = at(`/api/mail/captures/${ID}/invoice-suggestions`))) return service.suggestInvoices(m[1]);
    if (method === 'POST' && (m = at(`/api/mail/captures/${ID}/link-invoice`))) return service.linkInvoice(m[1], body);
    if (method === 'POST' && (m = at(`/api/mail/captures/${ID}/unlink-invoice`))) return service.unlinkInvoice(m[1]);
    if (method === 'POST' && (m = at(`/api/mail/captures/${ID}/confirm-sender`))) return service.confirmSender(m[1]);
    if (method === 'GET' && (m = at(`/api/mail/captures/${ID}/file`))) { const f = service.getCaptureFile(m[1]); return { binary: f.data, filename: f.filename, contentType: f.contentType, download: true } satisfies Binary; }
    // ---- M7: attachments, recurring templates, data in and out
    if (method === 'POST' && path === '/api/attachments') return service.addAttachment(body);
    if (method === 'GET' && path === '/api/attachments') return service.listAttachments(String(query.get('parentKind') ?? ''), String(query.get('parentId') ?? ''));
    if (method === 'GET' && (m = at(`/api/attachments/${ID}/download`))) { const a = service.readAttachment(m[1]); return { binary: a.bytes, filename: a.filename, contentType: a.contentType, download: true } satisfies Binary; }
    if (method === 'DELETE' && (m = at(`/api/attachments/${ID}`))) return service.deleteAttachment(m[1]);
    if (path === '/api/recurring/timer') {
      if (method === 'GET') return service.getRecurringTimer();
      if (method === 'PUT') return service.setRecurringTimer(body);
    }
    if (method === 'GET' && path === '/api/recurring') return service.listRecurring();
    if (method === 'POST' && path === '/api/recurring') return service.createRecurring(body);
    if (method === 'POST' && path === '/api/recurring/run') return service.runRecurring();
    if ((m = at(`/api/recurring/${ID}`))) {
      if (method === 'GET') return service.getRecurring(m[1]);
      if (method === 'PUT') return service.updateRecurring(m[1], body);
      if (method === 'DELETE') return service.deleteRecurring(m[1]);
    }
    if (method === 'POST' && (m = at(`/api/recurring/${ID}/(pause|resume)`))) return m[2] === 'pause' ? service.pauseRecurring(m[1]) : service.resumeRecurring(m[1]);
    if (method === 'POST' && (m = at(`/api/recurring/${ID}/run`))) return service.runRecurring(m[1]);
    if (method === 'GET' && (m = at(`/api/recurring/${ID}/runs`))) return service.listRecurringRuns(m[1]);
    if (method === 'GET' && path === '/api/export') return service.exportNames();
    if ((method === 'GET' || method === 'POST') && path === '/api/export/full') { service.requirePerm('files.manage'); service.confirmSelf(reqConfirm, 'full_export'); const z = service.exportFull(method === 'POST' ? body : undefined); return { binary: z.bytes, filename: z.filename, contentType: z.sealed ? 'application/octet-stream' : 'application/zip' } satisfies Binary; }
    if (method === 'GET' && (m = at(`/api/export/report/([a-z_]{1,40})`))) { // a report as a PDF or an Excel file, laid out as on the screen
      const doc = service.exportReportDoc(m[1], Object.fromEntries(query));
      const format = query.get('format');
      if (format !== 'pdf' && format !== 'xlsx') throw new ApiError(422, 'validation_failed', 'Choose pdf or xlsx.');
      const base = `${m[1]}-${(query.get('asOf') ?? query.get('to') ?? doc.madeOn)}`.replace(/[^A-Za-z0-9._-]/g, '');
      if (format === 'xlsx') return { binary: renderReportXlsx(doc, zipFiles), filename: `${base}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' } satisfies Binary;
      return { renderReportPdf: doc, filename: `${base}.pdf` } satisfies ReportPdfJob;
    }
    if (method === 'GET' && (m = at(`/api/export/csv/([a-z_]{1,40})`))) { const c = service.exportCsv(m[1], Object.fromEntries(query)); return { binary: Buffer.from(c.csv, 'utf8'), filename: c.filename, contentType: 'text/csv; charset=utf-8' } satisfies Binary; }
    if (method === 'GET' && path === '/api/import') return service.importInfo();
    if (method === 'POST' && (m = at(`/api/import/([a-z_]{1,40})/(preview|run)`))) {
      const csv = (obj as { csv?: unknown }).csv;
      return m[2] === 'preview' ? service.previewImport(m[1], csv) : service.runImport(m[1], csv);
    }
    // ---- M10a: bank and card statements
    if (method === 'POST' && path === '/api/bills/scan/start') return service.startBillDrop(body);
    if (method === 'GET' && (m = at(`/api/bills/scan/${ID}`))) return service.billDropProgress(m[1]);
    if (method === 'GET' && path === '/api/bank/statements') return service.listStatements({ accountId: query.get('accountId') ?? undefined });
    // A PDF is read without holding the engine still: the reading is awaited here, then the call that uses the result is made as the same person (SEC-9).
    if (method === 'POST' && (path === '/api/bank/pdf' || path === '/api/bank/statements/preview' || path === '/api/bank/statements')) {
      const job = service.as(userId, () => service.pdfToRead(body));
      const call = () => service.as(userId, () => (path === '/api/bank/pdf' ? service.readPdfTable(body) : path === '/api/bank/statements' ? service.importStatement(body) : service.previewStatement(body)));
      return job ? service.readPdfAhead(job).then(call) : call();
    }
    if (method === 'POST' && path === '/api/bank/detect') return service.detectStatement(body);
    if (method === 'GET' && (m = at(`/api/bank/statements/${ID}/file`))) { const f = service.statementFile(m[1]); return { binary: f.bytes, filename: f.filename, contentType: f.source === 'pdf' ? 'application/pdf' : f.source === 'ofx' ? 'application/x-ofx' : 'text/csv; charset=utf-8', download: true } satisfies Binary; }
    if ((m = at(`/api/bank/statements/${ID}`))) {
      if (method === 'GET') return service.getStatement(m[1]);
      if (method === 'DELETE') return service.removeStatement(m[1]);
    }
    // matching rules: they only suggest (KP-12)
    if (method === 'GET' && path === '/api/bank/rules') return service.listBankRules();
    if (method === 'POST' && path === '/api/bank/rules') return service.createBankRule(body);
    if (method === 'PUT' && path === '/api/bank/rules/order') return service.orderBankRules(body);
    if ((m = at(`/api/bank/rules/${ID}`))) {
      if (method === 'PUT') return service.updateBankRule(m[1], body);
      if (method === 'DELETE') return service.deleteBankRule(m[1]);
    }
    if (method === 'GET' && path === '/api/bank/lines') {
      return service.listLines({ accountId: query.get('accountId') ?? undefined, statementId: query.get('statementId') ?? undefined, state: query.get('state') ?? undefined, limit: Number(query.get('limit') ?? 200), offset: Number(query.get('offset') ?? 0) });
    }
    if (method === 'POST' && path === '/api/bank/proposals') return service.proposeBankEntriesAsync(body);
    if (method === 'POST' && path === '/api/bank/proposals/start') return service.startBankProposals(body);
    if (method === 'GET' && (m = at(`/api/bank/proposals/${ID}`))) return service.bankProposalProgress(m[1]);
    if (method === 'POST' && path === '/api/bank/proposals/apply') return service.applyBankProposals(body);
    if (method === 'GET' && path === '/api/bank/twice') return service.listEnteredTwice();
    if (method === 'POST' && path === '/api/bank/twice/fix') return service.fixEnteredTwice(body);
    if (method === 'GET' && (m = at(`/api/bank/lines/${ID}/suggestions`))) return service.bankLineSuggestions(m[1]);
    if (method === 'POST' && (m = at(`/api/bank/lines/${ID}/(match|code|ignore|undo)`))) {
      return m[2] === 'match' ? service.matchBankLine(m[1], body) : m[2] === 'code' ? service.codeBankLine(m[1], body) : m[2] === 'ignore' ? service.ignoreBankLine(m[1], body) : service.undoBankLine(m[1]);
    }
    // ---- bank reconciliation (KP-12 part B)
    if (method === 'GET' && path === '/api/reconciliations') return service.listReconciliations({ accountId: query.get('accountId') ?? undefined });
    if (method === 'POST' && path === '/api/reconciliations') return service.startReconciliation(body);
    if (method === 'GET' && path === '/api/reconciliations/defaults') return service.reconciliationDefaults(query.get('accountId') ?? '');
    if (method === 'GET' && (m = at(`/api/reconciliations/${ID}/csv`))) { const c = service.reconciliationCsv(m[1]); return { binary: Buffer.from(c.csv, 'utf8'), filename: c.filename, contentType: 'text/csv; charset=utf-8' } satisfies Binary; }
    if (method === 'POST' && (m = at(`/api/reconciliations/${ID}/(clear|finish|undo)`))) {
      return m[2] === 'clear' ? service.setReconciliationCleared(m[1], body) : m[2] === 'finish' ? service.finishReconciliation(m[1]) : service.undoReconciliation(m[1], body);
    }
    if ((m = at(`/api/reconciliations/${ID}`))) {
      if (method === 'GET') return service.getReconciliation(m[1]);
      if (method === 'PUT') return service.updateReconciliation(m[1], body);
      if (method === 'DELETE') return service.discardReconciliation(m[1]);
    }
    const q = Object.fromEntries(query);
    if (method === 'GET' && path === '/api/customers') return service.listCustomers();
    if (method === 'POST' && path === '/api/customers') return service.createCustomer(body);
    if ((m = at(`/api/customers/${ID}`))) {
      if (method === 'GET') return service.getCustomer(m[1]);
      if (method === 'PUT') return service.updateCustomer(m[1], body);
      if (method === 'DELETE') return service.deleteCustomer(m[1]);
    }
    if (method === 'POST' && (m = at(`/api/customers/${ID}/(archive|unarchive)`))) return service.setCustomerArchived(m[1], m[2] === 'archive');
    if (method === 'GET' && (m = at(`/api/customers/${ID}/archive-check`))) { const p = service.customerArchiveProblem(m[1]); return p ? { ok: false, message: p } : { ok: true }; }
    if (method === 'GET' && (m = at(`/api/customers/${ID}/statement`))) return service.customerStatement(m[1], query.get('asOf') || undefined);
    if (method === 'GET' && (m = at(`/api/customers/${ID}/statement/pdf`))) {
      const data = service.customerStatementPdfData(m[1], query.get('asOf') || undefined);
      return { renderStatement: data, filename: `Statement-${data.statement.customer.name}-${data.statement.asOf}.pdf`.replace(/[^A-Za-z0-9._-]/g, '_') } satisfies StatementJob;
    }
    if (method === 'GET' && (m = at(`/api/customers/${ID}/statement/email-draft`))) return service.emailDraftOptions('statement', m[1], query.get('asOf') || undefined);
    if (method === 'POST' && (m = at(`/api/customers/${ID}/statement/email-draft`))) return service.emailStatementDraft(m[1], body);
    if (method === 'GET' && (m = at(`/api/invoices/${ID}/email-draft`))) return service.emailDraftOptions('invoice', m[1]);
    if (method === 'POST' && (m = at(`/api/invoices/${ID}/email-draft`))) return service.emailInvoiceDraft(m[1], body);
    if (method === 'GET' && (m = at(`/api/customers/${ID}/credits`))) return service.customerCredits(m[1]);
    if (method === 'GET' && path === '/api/tax-rates') return service.listTaxRates();
    if (method === 'POST' && path === '/api/tax-rates') return service.createTaxRate(body);
    if ((m = at(`/api/tax-rates/${ID}`))) {
      if (method === 'PUT') return service.updateTaxRate(m[1], body);
      if (method === 'DELETE') return service.deleteTaxRate(m[1]);
    }
    if (method === 'POST' && (m = at(`/api/tax-rates/${ID}/(archive|unarchive)`))) return service.setTaxRateArchived(m[1], m[2] === 'archive');

    // invoices and credit memos share one shape
    for (const [base, k] of [['invoices', 'Invoice'], ['credit-memos', 'CreditMemo']] as const) {
      const sv = service as any;
      if (method === 'GET' && path === `/api/${base}`) return sv[`list${k}s`](q);
      if (method === 'POST' && path === `/api/${base}`) return sv[`create${k}Draft`](body);
      if (method === 'POST' && path === `/api/${base}/preview`) return sv[`preview${k}`](body);
      if ((m = at(`/api/${base}/${ID}`))) {
        if (method === 'GET') return sv[`get${k}`](m[1]);
        if (method === 'PUT') return sv[`update${k}Draft`](m[1], body);
        if (method === 'DELETE') return sv[`delete${k}Draft`](m[1]);
      }
      if (method === 'POST' && (m = at(`/api/${base}/${ID}/post`))) return sv[`post${k}`](m[1]);
    }
    if (method === 'GET' && (m = at(`/api/invoices/${ID}/pdf`))) {
      const data = service.invoicePdfData(m[1]);
      return { renderPdf: data, filename: `${data.invoice.label}.pdf` } satisfies PdfJob;
    }
    if (method === 'POST' && (m = at(`/api/invoices/${ID}/write-off`))) return service.writeOffInvoice(m[1], body);
    if (method === 'GET' && (m = at(`/api/credit-memos/${ID}/apply-options`))) return service.applyOptions('credit_memo', m[1]);
    if (method === 'POST' && (m = at(`/api/credit-memos/${ID}/apply`))) return service.applyCredit('credit_memo', m[1], body);

    // payments
    if (method === 'GET' && path === '/api/payments') return service.listPayments(q);
    if (method === 'POST' && path === '/api/payments') return service.recordPayment(body);
    if (method === 'POST' && path === '/api/payments/preview') return service.previewPayment(body);
    if (method === 'POST' && path === '/api/payments/suggest') return service.suggestAllocations(String(obj.customerId ?? ''), String(obj.amount ?? '0'));
    if (method === 'GET' && (m = at(`/api/payments/${ID}`))) return service.getPayment(m[1]);
    if (method === 'GET' && (m = at(`/api/payments/${ID}/apply-options`))) return service.applyOptions('deposit', m[1]);
    if (method === 'POST' && (m = at(`/api/payments/${ID}/apply`))) return service.applyCredit('deposit', m[1], body);
    if (method === 'POST' && (m = at(`/api/applications/${ID}/unapply`))) return service.unapply(m[1], body);
    if (method === 'POST' && (m = at(`/api/applications/${ID}/unapply-check`))) return service.checkUnapply(m[1], obj as { date?: string });
    if (method === 'POST' && path === '/api/refunds') return service.createRefund(body);

    // voiding any document: /api/<kind>/<id>/void and /void-check
    const kinds: Record<string, VoidKind> = { invoices: 'invoice', 'credit-memos': 'credit_memo', payments: 'payment', refunds: 'refund', 'write-offs': 'write_off' };
    if (method === 'POST' && (m = at(`/api/(invoices|credit-memos|payments|refunds|write-offs)/${ID}/(void|void-check)`)))
      return m[3] === 'void' ? service.voidDocument(kinds[m[1]], m[2], body) : service.checkVoid(kinds[m[1]], m[2], obj as { date?: string });
    if (method === 'GET' && path === '/api/reports/ar-aging') return service.arAging(query.get('asOf') || undefined, query.get('basis') ?? undefined);

    // clearing a hand-posted receivable or payable balance onto customers or vendors (KP-2)
    if (method === 'GET' && path === '/api/control-clearings/options') return service.controlClearingOptions(query.get('side') ?? '');
    if (method === 'POST' && path === '/api/control-clearings/preview') return service.previewControlClearing(body);
    if (method === 'GET' && path === '/api/control-clearings') return service.listControlClearings({ side: query.get('side') || undefined });
    if (method === 'POST' && path === '/api/control-clearings') return service.createControlClearing(body);
    if (method === 'GET' && (m = at(`/api/control-clearings/${ID}`))) return service.getControlClearing(m[1]);
    if (method === 'POST' && (m = at(`/api/control-clearings/${ID}/void-check`))) return service.checkVoidControlClearing(m[1], obj as { date?: string });
    if (method === 'POST' && (m = at(`/api/control-clearings/${ID}/void`))) return service.voidControlClearing(m[1], body);

    // ---------------------------------------------------------------- purchases
    if (method === 'GET' && path === '/api/vendors') return service.listVendors();
    if (method === 'POST' && path === '/api/vendors') return service.createVendor(body);
    if ((m = at(`/api/vendors/${ID}`))) {
      if (method === 'GET') return service.getVendor(m[1]);
      if (method === 'PUT') return service.updateVendor(m[1], body);
      if (method === 'DELETE') return service.deleteVendor(m[1]);
    }
    if (method === 'POST' && (m = at(`/api/vendors/${ID}/(archive|unarchive)`))) return service.setVendorArchived(m[1], m[2] === 'archive');
    if (method === 'GET' && (m = at(`/api/vendors/${ID}/archive-check`))) { const p = service.vendorArchiveProblem(m[1]); return p ? { ok: false, message: p } : { ok: true }; }
    if (method === 'GET' && (m = at(`/api/vendors/${ID}/credits`))) return service.vendorCredits(m[1]);
    for (const [base, k] of [['bills', 'Bill'], ['vendor-credits', 'VendorCredit']] as const) {
      const sv = service as any;
      if (method === 'GET' && path === `/api/${base}`) return sv[`list${k}s`](q);
      if (method === 'POST' && path === `/api/${base}`) return sv[`create${k}Draft`](body);
      if (method === 'POST' && path === `/api/${base}/preview`) return sv[`preview${k}`](body);
      if ((m = at(`/api/${base}/${ID}`))) {
        if (method === 'GET') return sv[`get${k}`](m[1]);
        if (method === 'PUT') return sv[`update${k}Draft`](m[1], body);
        if (method === 'DELETE') return sv[`delete${k}Draft`](m[1]);
      }
      if (method === 'POST' && (m = at(`/api/${base}/${ID}/post`))) return sv[`post${k}`](m[1]);
    }
    if (method === 'GET' && (m = at(`/api/vendor-credits/${ID}/apply-options`))) return service.purchaseApplyOptions('vendor_credit', m[1]);
    if (method === 'POST' && (m = at(`/api/vendor-credits/${ID}/apply`))) return service.applyPurchaseCredit('vendor_credit', m[1], body);
    if (method === 'GET' && path === '/api/bill-payments') return service.listBillPayments(q);
    if (method === 'POST' && path === '/api/bill-payments') return service.recordBillPayment(body);
    if (method === 'POST' && path === '/api/bill-payments/preview') return service.previewBillPayment(body);
    if (method === 'POST' && path === '/api/bill-payments/suggest') return service.suggestBillAllocations(String(obj.vendorId ?? ''), String(obj.amount ?? '0'));
    if (method === 'GET' && (m = at(`/api/bill-payments/${ID}`))) return service.getBillPayment(m[1]);
    if (method === 'GET' && (m = at(`/api/bill-payments/${ID}/check`))) return service.billPaymentCheck(m[1]);
    if (method === 'POST' && (m = at(`/api/bill-payments/${ID}/check`))) {
      const r = service.printBillPaymentCheck(m[1], body);
      return { renderCheck: r.data, filename: `Check-${r.number}.pdf` } satisfies CheckJob;
    }
    if (method === 'GET' && (m = at(`/api/bill-payments/${ID}/apply-options`))) return service.purchaseApplyOptions('prepayment', m[1]);
    if (method === 'POST' && (m = at(`/api/bill-payments/${ID}/apply`))) return service.applyPurchaseCredit('prepayment', m[1], body);
    if (method === 'POST' && (m = at(`/api/bill-applications/${ID}/unapply`))) return service.unapplyPurchase(m[1], body);
    if (method === 'POST' && (m = at(`/api/bill-applications/${ID}/unapply-check`))) return service.checkPurchaseUnapply(m[1], obj as { date?: string });
    if (method === 'POST' && path === '/api/vendor-refunds') return service.createVendorRefund(body);
    if (method === 'POST' && (m = at(`/api/bills/${ID}/write-off`))) return service.writeOffBill(m[1], body);
    if (path === '/api/settings/bill-writeoff') {
      if (method === 'GET') return service.getBillWriteOffSettings();
      if (method === 'PUT') return service.setBillWriteOffSettings(body);
    }
    const purchaseKinds: Record<string, 'bill' | 'vendor_credit' | 'bill_payment' | 'vendor_refund' | 'bill_write_off'> = { bills: 'bill', 'vendor-credits': 'vendor_credit', 'bill-payments': 'bill_payment', 'vendor-refunds': 'vendor_refund', 'bill-write-offs': 'bill_write_off' };
    if (method === 'POST' && (m = at(`/api/(bills|vendor-credits|bill-payments|vendor-refunds|bill-write-offs)/${ID}/(void|void-check)`)))
      return m[3] === 'void' ? service.voidPurchase(purchaseKinds[m[1]], m[2], body) : service.checkPurchaseVoid(purchaseKinds[m[1]], m[2], obj as { date?: string });
    if (method === 'GET' && path === '/api/reports/ap-aging') return service.apAging(query.get('asOf') || undefined, query.get('basis') ?? undefined);

    // company file actions that need the files.manage permission
    if (path.startsWith('/api/company/')) {
      service.requirePerm('files.manage');
      // Backups, restore and delete reach every company on this computer (the backups folder is shared), so the company's own owner is not
      // enough: the Administrator's proof is demanded as well (the proof of the start-up login, sent by the window).
      if (/^\/api\/company\/(backups(\/|$)|restore$|delete$)/.test(path)) workspace.requireAdminProof(reqProof);
      if (method === 'GET' && path === '/api/company/backups') return workspace.listBackups();
      if (method === 'GET' && path === '/api/company/backup-settings') return workspace.auto.status();
      if (method === 'PUT' && path === '/api/company/backup-settings') return workspace.auto.configure(body, userId);
      if (method === 'POST' && path === '/api/company/backup-settings/preview') return workspace.auto.preview((body as { tiers?: unknown } | null)?.tiers);
      if (method === 'DELETE' && (m = path.match(/^\/api\/company\/backups\/safety\/([^/]{1,100})$/))) {
        let name: string;
        try { name = decodeURIComponent(m[1]!); } catch { throw new ApiError(404, 'not_found', 'That is not a safety copy of this company.'); }
        return workspace.auto.removeSafety(name, userId);
      }
      if (method === 'POST' && path === '/api/company/backups') {
        const r = workspace.backupNow();
        service.logFileEvent('backup', { file: r.file });
        return r;
      }
      if (method === 'GET' && (m = path.match(/^\/api\/company\/backups\/([^/]{1,100})$/))) {
        let name: string;
        try { name = decodeURIComponent(m[1]); } catch { throw new ApiError(404, 'not_found', 'That backup does not exist'); }
        const r = workspace.readBackup(name);
        service.logFileEvent('backup_download', { file: r.file });
        return { binary: r.bytes, filename: r.file } satisfies Binary;
      }
      if (method === 'POST' && path === '/api/company/backups/import') {
        const r = workspace.importBackup(body);
        service.logFileEvent('backup_import', { file: r.file, sha256: r.sha256, sizeBytes: r.sizeBytes, encrypted: r.encrypted });
        return r;
      }
      if (method === 'POST' && path === '/api/company/restore') {
        const r = workspace.restore(body);
        const opened = workspace.service;
        opened?.as(userId, () => opened.logFileEvent('restore', { from: r.restoredFrom, into: r.file }));
        return r;
      }
      if (method === 'POST' && (path === '/api/company/password' || path === '/api/company/password/remove')) service.confirmSelf(reqConfirm, path.endsWith('remove') ? 'encryption_removed' : 'encryption_changed');
      if (method === 'POST' && path === '/api/company/password') {
        const r = workspace.setPassword(body);
        service.logFileEvent(r.changed ? 'password_changed' : 'encryption_enabled', {});
        return r;
      }
      if (method === 'POST' && path === '/api/company/password/remove') {
        const r = workspace.removePassword(body);
        service.logFileEvent('encryption_removed', {});
        return r;
      }
    }
    if (opts.devLog && method === 'GET' && path === '/api/dev/log') { service.requirePerm('settings.manage'); return log.slice(-100).reverse(); }
    throw new ApiError(404, 'not_found', `No route for ${method} ${path}`);
  }

  /**
   * The company file routes (File, Open). They work before anyone is signed in, because choosing the file comes first. Once somebody is
   * signed in (by token, or automatically) only a person who may manage files can list, open or create company files: a viewer cannot
   * log everyone out by creating a company. While a company is open, nobody who has not signed in to it can use these routes at all.
   * Only when no company is open (first start, or a file that still waits for its password) can anyone choose a file.
   */
  /** The Administrator proof carried by the request now being handled (routes run synchronously, so one slot is enough). */
  let reqProof: string | null = null;
  /** The signed-in person's own password, sent again for an action that asks for it (header x-books-confirm). Never logged: the request log keeps the body only, no headers. */
  let reqConfirm: string | null = null;
  const confirmOf = (req: IncomingMessage): string | null => { const h = req.headers['x-books-confirm']; return typeof h === 'string' && h.length > 0 && h.length <= 400 ? h : null; };
  const proofOf = (req: IncomingMessage): string | null => { const h = req.headers['x-books-admin']; return typeof h === 'string' && h.length <= 200 ? h : null; };
  function companyRoute(req: IncomingMessage, method: string, path: string, body: unknown): unknown | undefined {
    const isInfo = method === 'GET' && path === '/api/company';
    const isFiles = method === 'GET' && path === '/api/company/files';
    const isFolder = method === 'GET' && path === '/api/company/default-folder';
    const isSetup = method === 'GET' && path === '/api/company/setup';
    const isRecoverySeed = method === 'POST' && path === '/api/company/recovery-seed';
    const isNewSeed = method === 'POST' && path === '/api/company/recovery-seed/new';
    const isConfirmSeed = method === 'POST' && path === '/api/company/recovery-seed/confirm';
    const isRecover = method === 'POST' && path === '/api/company/recover';
    const isDelete = method === 'POST' && path === '/api/company/delete'; // also from the first screen, when no company is open yet
    const isAutoUnlock = method === 'POST' && path === '/api/company/auto-unlock';
    const isAppStart = method === 'GET' && path === '/api/company/start';
    const isAppLogin = method === 'POST' && path === '/api/company/app-login';
    const isChange = method === 'POST' && (path === '/api/company/new' || path === '/api/company/open' || path === '/api/company/close');
    if (!isInfo && !isFiles && !isFolder && !isSetup && !isRecoverySeed && !isNewSeed && !isConfirmSeed && !isDelete && !isRecover && !isAppStart && !isAppLogin && !isAutoUnlock && !isChange) return undefined;
    if (isAppStart || isAppLogin) { // the start-up login: before anything is open or anyone is signed in, on this computer's own screen only
      if (network) throw new ApiError(403, 'forbidden', 'This is only available on this computer.');
      return isAppStart ? { administrator: workspace.hasAdministrator() } : workspace.appLogin(body);
    }
    if (isRecover) { // forgot the password: nobody is signed in, so this cannot ask who; it is this computer's own screen only, and the seed is the proof
      if (network) throw new ApiError(403, 'forbidden', 'Recovery can only be done on this computer.');
      return workspace.recover(body);
    }
    // Listing, opening and making company files: the Administrator's proof first (not for the plain info, the close, or the first start,
    // when there is no Administrator yet).
    if (isFiles || isNewSeed || isConfirmSeed || isDelete || path === '/api/company/new' || path === '/api/company/open') workspace.requireAdminProof(proofOf(req));
    const service = workspace.service;
    let who: SessionUser | null = null;
    if (service) who = whoIs(service, req).user;
    if (who && service) {
      if (isInfo) {
        const full = !network && service.as(who.id, () => { try { service.requirePerm('files.manage'); return true; } catch { return false; } });
        const i = workspace.info();
        return full || !i.open ? i : { open: true as const, name: i.name, encrypted: i.encrypted };
      }
      service.as(who.id, () => service.requirePerm('files.manage'));
    } else if (isInfo) {
      const i = workspace.info();
      return i.open ? { open: true as const, name: i.name, encrypted: i.encrypted } : { open: false as const };
    } else if (service) {
      // A company is open and nobody is signed in to it: listing, opening or creating files would let anyone who can reach the engine swap or close it.
      throw new ApiError(401, 'login_required', 'Sign in before changing company files.');
    }
    if (isDelete) { // with a company open, the person needs files.manage (checked above) and it is written to that company's log; with none open the Administrator's proof is what lets it through
      const r = workspace.remove(body);
      if (service && who) service.as(who.id, () => service.logFileEvent('company_deleted', { file: r.file, name: r.name, backup: r.backup }));
      return r;
    }
    if (isFiles) return workspace.listFiles();
    if (isFolder) return { folder: workspace.dataDir };
    if (isAutoUnlock) {
      if (network) throw new ApiError(403, 'forbidden', 'This can only be changed on the computer that holds the files.');
      if (service && who) service.as(who.id, () => service.confirmSelf(confirmOf(req), 'open_at_start'));
      return workspace.autoUnlock(body);
    }
    if (isNewSeed || isConfirmSeed) {
      if (network) throw new ApiError(403, 'forbidden', 'This can only be done on the computer that holds the files.');
      if (isNewSeed && service && who && !(body && typeof body === 'object' && (body as { dryRun?: unknown }).dryRun === true)) service.as(who.id, () => service.confirmSelf(confirmOf(req), 'new_recovery_seed'));
      return isNewSeed ? workspace.newRecoverySeed(body) : workspace.confirmRecoverySeed(body);
    }
    if (isSetup) return { administrator: workspace.hasAdministrator(), recovery: workspace.hasRecovery() };
    if (isRecoverySeed) return workspace.startRecovery();
    if (path === '/api/company/close') return workspace.closeBackground(body);
    return path === '/api/company/new' ? workspace.create(body) : workspace.open(body);
  }

  const serveStatic = (req: IncomingMessage, res: ServerResponse, pathname: string): boolean => serveUi(uiRoot, req, res, pathname, checkOrigin);

  return async function handler(req: IncomingMessage, res: ServerResponse) {
    const started = performance.now();
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    if (!secretOk(req)) {
      res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(JSON.stringify({ error: { code: 'no_secret', message: 'This engine only answers its own app.' } }));
      return;
    }
    if (serveStatic(req, res, url.pathname)) return;
    let status = 200;
    let payload: unknown;
    let reqBody: unknown;
    let binary: Binary | null = null;
    let actingUserId: string | null = null;
    let refusalOf: string | null = null;
    try {
      checkOrigin(req);
      const gate = network ? gateNetwork(req, method, url.pathname) : null;
      // A computer on the network that keeps sending requests the engine has to refuse (no sign-in, wrong kind of body, too large, not allowed) is
      // told to slow down before anything more of it is read (SEC-20).
      const deviceId = network && gate !== 'join' ? (opts.hub!.verify(req.headers['x-books-device'])?.id ?? null) : null;
      if (deviceId) {
        const fails = recentRefusals(deviceId);
        if (fails.length >= DEVICE_REFUSALS_PER_MINUTE) { req.resume(); throw new ApiError(429, 'slow_down', 'This computer is sending too many refused requests. Wait a minute and try again.'); }
        refusalOf = deviceId;
      }
      let bodyLimit = BIG_BODY_ROUTES.test(url.pathname) ? BIG_BODY : DEFAULT_BODY;
      if (network && method !== 'GET' && method !== 'DELETE') {
        // From the network, a body is read in full only for someone who is signed in. A big upload from an unknown session is refused unread,
        // and anything else gets the small limit that a sign-in or a join request needs.
        const svc = workspace.service;
        const token = bearer(req);
        const signedIn = !!svc && !!token && !!svc.userForToken(token, placeOf(req));
        if (!signedIn) {
          if (bodyLimit === BIG_BODY) { req.resume(); res.setHeader('connection', 'close'); throw new ApiError(401, 'login_required', 'Sign in to continue.'); }
          bodyLimit = Math.min(bodyLimit, PRE_SESSION_BODY);
        }
      }
      reqBody = method === 'GET' || method === 'DELETE' ? undefined : await readBody(req, bodyLimit);
      const path = url.pathname;
      if (method === 'GET' && path === '/api/events') {
        // The live channel (see live.ts): the response is kept open and the live module writes to it. Same sign-in and device checks as any request.
        const service = workspace.service;
        if (!service) throw new ApiError(423, 'no_company', 'No company file is open. Choose or create one.');
        const { user, token } = whoIs(service, req);
        if (!user) throw new ApiError(401, 'login_required', 'Sign in to continue.');
        const device = network ? req.headers['x-books-device'] : undefined;
        const place = placeOf(req);
        const alive = () => {
          const svc = workspace.service;
          if (svc !== service) return false; // another company was opened
          const u = token ? svc.userForToken(token, place) : svc.autoSignInUser();
          return !!u && u.id === user.id && (!network || !!opts.hub!.verify(device));
        };
        if (!live.attach(req, res, { id: user.id, name: user.name }, alive)) throw new ApiError(429, 'too_many_streams', 'This window has too many live connections open.');
        present.set(user.id, { name: user.name, at: Date.now() });
        return;
      }
      if (!network && method === 'GET' && url.pathname === '/api/app/mode') payload = { mode: 'standalone' };
      else if (gate === 'join') {
        const r = opts.hub!.join((reqBody && typeof reqBody === 'object' ? reqBody : {}) as { code?: unknown; name?: unknown }, req.socket.remoteAddress ?? 'unknown');
        if (r.ok) {
          auditSecurity('device_joined', { id: r.device.id, name: r.device.name });
          payload = { deviceId: r.device.id, credential: r.credential, name: r.device.name, serverProof: r.serverProof };
        } else if (r.reason === 'locked' || r.reason === 'bad_request') {
          // not guesses, but still someone knocking: recorded at most once a minute, with the reason, so the trail cannot be filled
          if (Date.now() - joinRefusedAt > 60_000) { joinRefusedAt = Date.now(); auditSecurity('device_join_refused', { reason: r.reason }); }
          if (r.reason === 'bad_request') throw new ApiError(422, 'validation_failed', 'Enter the code and a name for this computer.');
          throw new ApiError(429, 'locked', `Too many tries. Try again in ${r.retryAfterSeconds} seconds.`);
        }
        else if (r.reason === 'too_many_devices') throw new ApiError(409, 'too_many_devices', 'This server already has the most computers it allows. Remove one first.');
        else { auditSecurity('device_join_failed', { reason: r.reason }); throw new ApiError(403, 'bad_join_code', 'That code is not valid. Ask the owner for a new one.'); }
      } else if (gate === 'ping') payload = { protocol: HUB_PROTOCOL, ok: true, name: hostname() };
      else {
      const pub = companyRoute(req, method, path, reqBody);
      if (pub !== undefined) payload = pub;
      else {
        const service = workspace.service;
        if (!service) {
          if (method === 'GET' && path === '/api/session')
            payload = { user: null, loginRequired: false, noCompany: true, autoSignInEnabled: false, permissions: [], companyName: '' };
          else throw new ApiError(423, 'no_company', 'No company file is open. Choose or create one.');
        } else if (method === 'POST' && path === '/api/session/login') {
          payload = service.login(reqBody, network ? placeOf(req) as { device: string } : null);
        } else if (method === 'GET' && path === '/api/session') {
          payload = service.sessionFor(whoIs(service, req).user);
        } else {
          const { user, token } = whoIs(service, req);
          if (!user) throw new ApiError(401, 'login_required', 'Sign in to continue.');
          actingUserId = user.id;
          reqProof = proofOf(req);
          reqConfirm = confirmOf(req);
          present.set(user.id, { name: user.name, at: Date.now() });
          const out = method === 'POST' && path.startsWith('/api/tax/') ? taxAcross(req, path, reqBody, service, user)
            : service.as(user.id, () => withRevision(service, method, path, reqBody, (b) => route(service, method, path, url.searchParams, b, token, user.id), user.id));
          if (out && typeof out === 'object' && 'binary' in (out as object)) binary = out as Binary;
          else if (out && typeof out === 'object' && 'renderReportPdf' in (out as object)) {
            const job = out as ReportPdfJob;
            binary = { binary: await renderReportPdf(job.renderReportPdf), filename: job.filename, contentType: 'application/pdf' };
          } else if (out && typeof out === 'object' && 'renderStatement' in (out as object)) {
            const job = out as StatementJob;
            binary = { binary: await renderStatementPdf(job.renderStatement), filename: job.filename, contentType: 'application/pdf' };
          } else if (out && typeof out === 'object' && 'renderCheck' in (out as object)) {
            const job = out as CheckJob;
            binary = { binary: await renderCheckPdf(job.renderCheck), filename: job.filename, contentType: 'application/pdf' };
          } else if (out && typeof out === 'object' && 'renderPdf' in (out as object)) {
            const job = out as PdfJob;
            binary = { binary: await renderInvoicePdf(job.renderPdf), filename: job.filename, contentType: 'application/pdf' };
          } else payload = out instanceof Promise ? await out : out;
        }
      }
      }
    } catch (e) {
      if (e instanceof ApiError) {
        status = e.status;
        payload = { error: { code: e.code, message: e.message, issues: e.issues } };
        if (refusalOf && REFUSAL_STATUSES.has(status)) recentRefusals(refusalOf).push(Date.now());
        if (status === 403 && e.code === 'forbidden' && actingUserId && workspace.service) { try { workspace.service.logDenied(actingUserId, method, url.pathname); } catch { /* the refusal is what matters */ } }
      } else if (databaseRule(e)) {
        // The database refused something the service layer did not catch first. Only a rule the books wrote themselves (a trigger, whose
        // message is plain words) is shown as it is; any other database error names tables and columns, so a general message replaces it.
        status = 409;
        payload = { error: { code: 'database_rule', message: databaseRule(e)! } };
      } else {
        console.error(e);
        status = 500;
        payload = { error: { code: 'internal', message: 'Something went wrong in the engine' } };
      }
    }
    const common = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };
    if (binary) {
      res.writeHead(200, {
        ...common, 'content-type': binary.contentType ?? 'application/octet-stream', 'content-length': binary.binary.length,
        'content-disposition': contentDisposition(binary.contentType === 'application/pdf' && !binary.download ? 'inline' : 'attachment', binary.filename),
      });
      res.end(binary.binary);
    } else {
      res.writeHead(status, { ...common, 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(payload ?? null));
    }
    if (method !== 'GET' && status < 400) live.changed(); // every window learns at once that something was saved
    if (opts.devLog && !url.pathname.startsWith('/api/dev/')) {
      log.push({
        id: ++seq, at: new Date().toISOString(), method, path: url.pathname + url.search, status,
        ms: Math.round(performance.now() - started), request: redact(reqBody),
        response: binary ? `[file: ${binary.filename}, ${binary.binary.length} bytes]` : SECRET_ANSWERS.test(url.pathname) ? '***' : redact(payload),
      });
      if (log.length > 300) log.splice(0, log.length - 300);
    }
  };
}

// Started directly: node packages/engine/src/server.ts [--port 4000] [--db path/to/file.books | --dir folder] [--empty]
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const here = dirname(fileURLToPath(import.meta.url));
  const arg = (name: string) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
  const dbArg = arg('--db') ?? process.env.BOOKS_DB;
  const has = (d: string) => { try { return readdirSync(d).some((f) => f.endsWith('.books')); } catch { return false; } };
  const dataDir = resolve(arg('--dir') ?? process.env.BOOKS_DIR ?? (dbArg ? dirname(resolve(dbArg)) : defaultDataDir({ home: homedir(), documents: resolve(homedir(), 'Documents'), product: 'Bookkeeping', hasCompanyFiles: has })));
  const first = dbArg ? basename(dbArg) : 'company.books';
  // The standalone engine is a development tool (the supported server is the macOS app, which always has a keychain): its secrets sit in a plain private file.
  const workspace = createWorkspace({ dataDir, deviceId: 'device-local', requireApprovedPaths: true, secrets: createPlainSecretStore(resolve(dataDir, 'private')) });
  try {
    if (existsSync(resolve(dataDir, first))) workspace.open({ file: first });
    else if (process.argv.includes('--empty')) { /* start with no company, as the desktop app does on its first launch */ }
    else workspace.create({ name: first === 'company.books' ? 'My Company' : first.replace(/\.books$/, '') });
  } catch (e) {
    if (e instanceof ApiError && (e.code === 'password_required' || e.code === 'wrong_password'))
      console.log(`${first} is encrypted. Open it from the app with its password.`);
    else throw e;
  }
  const hub = createHub({ dir: resolve(dataDir, 'private') }); // this computer's connected devices (see hub.ts)
  const port = Number(arg('--port') ?? process.env.PORT ?? 4000);
  // The developer log keeps (redacted) request and response bodies in memory, so it is off unless asked for: BOOKS_DEV_LOG=1 (the `engine` script sets it).
  // Every request needs the secret (see secret.ts); the development proxy reads it from .engine-secret-<port> at the project root.
  const secret = engineSecret(resolve(here, `../../../.engine-secret-${port}`)); // one file per port: several engines can run side by side
  // Encrypted like everything else: it uses the development certificate (see dev-cert.ts), which the development page trusts too.
  const creds = loadDevCredentials(resolve(here, '../../..'));
  if (!creds) { console.error(DEV_CERT_HELP); process.exit(1); }
  const privateDir = resolve(dataDir, 'private');
  const hubControl = createHubControl({
    dir: privateDir,
    start: (settings) => startNetworkListener({ settings, secrets: workspace.secrets,
      handler: createApp(workspace, { hub, channel: 'network' }), prepare: () => workspace.setHubMode(true), onState: (r) => hub.setRunning(!!r, r?.fingerprint, r ?? undefined),
    }),
    announce: (l) => announce({ port: l.port, fingerprint: l.fingerprint }),
    afterDisable: () => workspace.setHubMode(false),
  });
  limitRequests(createSecureServer(creds, createApp(workspace, { devLog: process.env.BOOKS_DEV_LOG === '1', secret, hub, hubControl }))).listen(port, '127.0.0.1', () => {
    console.log(`Engine listening on https://127.0.0.1:${port}  (company folder: ${dataDir})`);
  });
  startMailMonitor(workspace, (file, message) => console.error(`The mail check failed for ${file}: ${message}`));
  startRecurringTimer(workspace, (file, message) => console.error(`The recurring timer failed for ${file}: ${message}`));
  // The second listener: off unless the owner turned it on (<company folder>/private/hub.json remembers it; see network.ts).
  hubControl.startFromFile()
    .then(() => { if (hubControl.running()) console.log('Network listener is on'); })
    .catch((e) => console.error(`The network listener could not start: ${e?.message ?? e}`));
}
