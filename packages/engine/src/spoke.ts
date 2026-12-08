// Spoke mode (stage 4 of the hub-and-spoke plan, docs/HUB-AND-SPOKE-PLAN.md): this computer holds no books and runs no engine of its own. The
// window still talks to a small local server on this computer, exactly as before, so the screens do not change; that server serves the screens
// and passes every /api/ request on to the server computer, over the pinned, checked link of hub-client.ts, adding the device credential.
//
// What this local server does itself (everything under /api/app/):
//   - says which mode the program is in (nothing chosen yet, or spoke), so the screens can show the first-run choice;
//   - lists the servers found on the local network (a convenience: the person still types the code, and the fingerprint decides who is trusted);
//   - connects: joins the server with the code, and keeps the link (address, pinned fingerprint, device credential);
//   - reports whether the server is there, was reset, no longer knows this computer, or needs a newer version;
//   - forgets the link, which brings back the first-run choice.
// It never answers a book question itself and never touches a company file: with no link, every other /api/ request is refused.
import { hostname } from 'node:os';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import { ApiError } from './errors.ts';
import { BIG_BODY, BIG_BODY_ROUTES, DEFAULT_BODY, carriesSecret, checkLoopbackRequest, serveUi } from './server.ts';
import { createHubClient, HubConnectError, normalizeFingerprint, type HubClient } from './hub-client.ts';
import { DEFAULT_HUB_PORT } from './network.ts';
import { browse, type Discovered } from './discovery.ts';

export type SpokeLink = { host: string; port: number; fingerprint: string; credential: string; deviceId: string; hubName: string | null };
export type AppMode = 'standalone' | 'spoke' | null;
/** What the screens are told about the link. `state` is stable; `message` is for people. */
export type SpokeStatus =
  | { linked: false }
  | { linked: true; host: string; port: number; hubName: string | null; state: 'ok' | 'unavailable' | 'removed' | 'certificate_changed' | 'update_required'; reason?: string; message?: string };

/** "192.168.1.20", "192.168.1.20:4443", "books-mac.local", "[fe80::1]:4443": host and port, or null when it is not an address. */
export function parseAddress(input: unknown): { host: string; port: number } | null {
  if (typeof input !== 'string') return null;
  const s = input.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  if (!s || s.length > 200 || /[\s/\\?#@]/.test(s)) return null;
  let host: string; let portText: string | undefined;
  const v6 = /^\[([0-9a-fA-F:.]+)\](?::(\d{1,5}))?$/.exec(s);
  if (v6) { host = v6[1]; portText = v6[2]; }
  else {
    const m = /^([A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?)(?::(\d{1,5}))?$/.exec(s);
    if (!m) return null;
    host = m[1]; portText = m[3];
  }
  const port = portText === undefined ? DEFAULT_HUB_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

export type ShellOptions = {
  uiDir?: string;
  secret?: string;
  /** The mode now: null until the person has chosen, then 'spoke'. (Standalone is a different handler, see desktop main.) */
  getMode(): AppMode;
  /** The link now, or null. */
  getLink(): SpokeLink | null;
  /** Keeps the link (the credential under the operating system's protection) and sets the mode to 'spoke'; null forgets it and clears the mode. */
  saveLink(link: SpokeLink | null): void;
  /** The person chose "this computer holds the books". Starts the engine and swaps this handler for the engine's. */
  chooseStandalone(): Promise<void>;
  /** The name shown to the server's owner for this computer. */
  deviceName?: () => string;
  /** Looks for servers on the local network (discovery.ts). Replaceable for tests. What it finds is only a convenience: see discovery.ts. */
  discover?: () => Promise<Discovered[]>;
  now?: () => number;
};

const json = (res: ServerResponse, status: number, payload: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(payload));
};

async function readAll(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) { req.resume(); throw new ApiError(413, 'too_large', 'Request body is too large'); }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 2 * max) { req.destroy(); throw new ApiError(413, 'too_large', 'Request body is too large'); }
    if (size <= max) chunks.push(c as Buffer);
  }
  if (size > max) throw new ApiError(413, 'too_large', 'Request body is too large');
  return Buffer.concat(chunks);
}

/** The reasons a link is "down", in words the screens can show. */
const REASONS: Record<string, { state: 'unavailable' | 'certificate_changed'; message: string }> = {
  certificate_changed: { state: 'certificate_changed', message: 'This is not the same server as before: its certificate is different. If the server was reset, connect to it again with a new code.' },
  certificate_expired: { state: 'certificate_changed', message: 'The server\'s certificate has expired. Its owner must make a new one, and every computer connects again.' },
  certificate_not_yet_valid: { state: 'unavailable', message: 'The server\'s certificate is not valid yet. Check that the date and time on this computer are right.' },
  not_tls: { state: 'unavailable', message: 'That address did not answer securely, so nothing was sent.' },
  tls_version: { state: 'unavailable', message: 'The server uses an unsupported kind of encryption, so nothing was sent.' },
  timeout: { state: 'unavailable', message: 'The server did not answer in time.' },
  unreachable: { state: 'unavailable', message: 'The server is not available right now. Check that it is running and on the same network.' },
  too_large: { state: 'unavailable', message: 'The server sent more than this program accepts.' },
  server_unproven: { state: 'unavailable', message: 'This server did not prove that it knows the code, so it is not the server that showed it. Nothing was kept. Check the address and the fingerprint at the server itself.' },
};

/** The local server for a computer that holds no books. See the top of this file. */
export function createShellApp(opts: ShellOptions): RequestListener {
  const uiRoot = opts.uiDir ?? null;
  let client: HubClient | null = null;
  let clientFor = '';
  const clientOf = (l: SpokeLink): HubClient => {
    const key = `${l.host}|${l.port}|${l.fingerprint}|${l.credential}`;
    if (!client || clientFor !== key) { client?.close(); client = createHubClient({ host: l.host, port: l.port, fingerprint: l.fingerprint }, { credential: l.credential, now: opts.now }); clientFor = key; }
    return client;
  };
  // The state of the link as last seen, so a screen polling for it does not make the server answer every second.
  let seen: { at: number; status: SpokeStatus } | null = null;

  async function status(force = false): Promise<SpokeStatus> {
    const link = opts.getLink();
    if (!link) return { linked: false };
    const t = (opts.now ?? Date.now)();
    if (!force && seen && t - seen.at < 3000 && seen.status.linked) return seen.status;
    const base = { linked: true as const, host: link.host, port: link.port, hubName: link.hubName };
    let s: SpokeStatus;
    try {
      const r = await clientOf(link).ping();
      if (r.status === 200) s = { ...base, state: 'ok' };
      else if (r.status === 401) s = { ...base, state: 'removed', message: 'This computer is not on the server\'s list any more. Connect again with a new code from the server\'s owner.' };
      else if (r.status === 426) s = { ...base, state: 'update_required', message: 'This program and the server are different versions. Update the one that is older.' };
      else s = { ...base, state: 'unavailable', reason: 'unreachable', message: REASONS.unreachable.message };
    } catch (e) {
      const code = e instanceof HubConnectError ? e.code : 'unreachable';
      const r = REASONS[code] ?? REASONS.unreachable;
      s = { ...base, state: r.state, reason: code, message: r.message };
    }
    seen = { at: t, status: s };
    return s;
  }

  // One search at a time, and the last answer is reused for a few seconds, so a screen that asks again and again cannot keep the network busy.
  let searching: Promise<Discovered[]> | null = null;
  let found: { at: number; servers: Discovered[] } | null = null;
  async function discover(fresh: boolean): Promise<Discovered[]> {
    const t = (opts.now ?? Date.now)();
    if (found && t - found.at < (fresh ? 1000 : 3000)) return found.servers; // even "look again" waits a second between searches
    searching ??= (opts.discover ?? (() => browse()))().catch(() => [] as Discovered[]).then((servers) => { found = { at: (opts.now ?? Date.now)(), servers }; return servers; }).finally(() => { searching = null; });
    return searching;
  }

  async function connect(body: unknown): Promise<SpokeStatus> {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const addr = parseAddress(b.address);
    const fingerprint = typeof b.fingerprint === 'string' ? normalizeFingerprint(b.fingerprint) : null;
    const code = typeof b.code === 'string' ? b.code.trim() : '';
    const name = (typeof b.name === 'string' && b.name.trim() ? b.name : (opts.deviceName ?? hostname)()).slice(0, 60);
    const issues = [
      ...(addr ? [] : [{ path: 'address', message: 'Enter the server\'s address, like 192.168.1.20 or its name.' }]),
      ...(fingerprint ? [] : [{ path: 'fingerprint', message: 'Enter the fingerprint shown at the server: 64 letters and digits.' }]),
      ...(/^[A-Za-z0-9-]{10,12}$/.test(code) ? [] : [{ path: 'code', message: 'Enter the code shown at the server.' }]),
    ];
    if (issues.length) throw new ApiError(422, 'validation_failed', 'Some fields are not valid', issues);
    const c = createHubClient({ host: addr!.host, port: addr!.port, fingerprint: fingerprint! }, { now: opts.now, connectTimeoutMs: 8000 });
    try {
      // Only a server holding the certificate with that fingerprint ever sees the code (see hub-client.ts).
      const r = await c.join(code, name);
      const out = (r.body ?? {}) as { credential?: string; deviceId?: string; error?: { code?: string; message?: string } };
      if (r.status === 200 && out.credential && out.deviceId) {
        const ping = await c.request('GET', '/api/hub/ping', { credential: out.credential }).catch(() => null);
        const hubName = ping && ping.status === 200 && typeof (ping.body as { name?: unknown })?.name === 'string' ? String((ping.body as { name: string }).name).slice(0, 60) : null;
        opts.saveLink({ host: addr!.host, port: addr!.port, fingerprint: fingerprint!, credential: out.credential, deviceId: out.deviceId, hubName });
        seen = null;
        return status(true);
      }
      if (r.status === 426) throw new ApiError(426, 'update_required', 'This program and the server are different versions. Update the one that is older.');
      throw new ApiError(r.status >= 400 && r.status < 500 ? r.status : 502, out.error?.code ?? 'join_failed', out.error?.message ?? 'The server did not accept the join.');
    } catch (e) {
      if (e instanceof HubConnectError) throw new ApiError(502, `hub_${e.code}`, REASONS[e.code]?.message ?? e.message);
      throw e;
    } finally { c.close(); }
  }

  /** Passes a request on to the server and gives the answer back unchanged (status, type, file name). */
  /** The server could not be reached: remember why (the screens ask) and say so. */
  function unavailable(link: SpokeLink, e: unknown): ApiError {
    const code = e instanceof HubConnectError ? e.code : 'unreachable';
    const reason = REASONS[code] ?? REASONS.unreachable;
    seen = { at: (opts.now ?? Date.now)(), status: { linked: true, host: link.host, port: link.port, hubName: link.hubName, state: reason.state, reason: code, message: reason.message } };
    return new ApiError(503, 'hub_unavailable', reason.message);
  }

  /**
   * The live channel (server-sent events) of the server, relayed to this window as it arrives. It is the server's own stream over the same pinned
   * link; when the server stops, or the window goes, the other side is closed at once. Anything but a stream (a refusal) is passed on as usual.
   */
  async function relayEvents(req: IncomingMessage, res: ServerResponse) {
    const link = opts.getLink();
    if (!link) throw new ApiError(409, 'no_server', 'This computer is not connected to a server yet.');
    const auth = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : undefined;
    let up;
    try { up = await clientOf(link).open('/api/events', { token: auth || undefined }); } catch (e) { throw unavailable(link, e); }
    if (up.status !== 200 || !/^text\/event-stream\b/i.test(String(up.headers['content-type'] ?? ''))) {
      const chunks: Buffer[] = [];
      let size = 0;
      await new Promise<void>((done) => { up.res.on('data', (c: Buffer) => { size += c.length; if (size < 65_536) chunks.push(c); }); up.res.on('end', done); up.res.on('error', () => done()); up.res.on('close', done); });
      let body: { error?: { code?: string } } | null = null;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { body = null; }
      if (up.status === 401 && body?.error?.code === 'device_required') { seen = null; throw new ApiError(403, 'device_removed', 'This computer is not on the server\'s list any more. Connect again with a new code from the server\'s owner.'); }
      if (up.status === 426) throw new ApiError(426, 'update_required', 'This program and the server are different versions. Update the one that is older.');
      json(res, up.status >= 300 && up.status < 400 ? 502 : up.status, body ?? { error: { code: 'hub_error', message: 'The server did not open the live channel.' } });
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', connection: 'keep-alive' });
    res.socket?.setNoDelay(true);
    res.socket?.setTimeout(0);
    const end = () => { up.abort(); try { res.end(); } catch { /* gone */ } };
    up.res.on('data', (c: Buffer) => { try { res.write(c); } catch { end(); } });
    up.res.on('end', end); up.res.on('error', end); up.res.on('close', end);
    req.on('close', end); res.on('close', end);
  }

  async function forward(req: IncomingMessage, res: ServerResponse, url: URL, method: string) {
    const link = opts.getLink();
    if (!link) throw new ApiError(409, 'no_server', 'This computer is not connected to a server yet.');
    const body = method === 'GET' || method === 'HEAD' || method === 'DELETE' ? null : await readAll(req, BIG_BODY_ROUTES.test(url.pathname) ? BIG_BODY : DEFAULT_BODY);
    const auth = typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ') ? req.headers.authorization.slice(7).trim() : undefined;
    const type = typeof req.headers['content-type'] === 'string' ? req.headers['content-type'] : undefined;
    let r;
    try {
      r = await clientOf(link).request(method, url.pathname + url.search, { raw: body && body.length ? { body, contentType: type } : undefined, token: auth || undefined });
    } catch (e) { throw unavailable(link, e); }
    const errCode = (r.body as { error?: { code?: string } } | null)?.error?.code;
    if (r.status === 401 && errCode === 'device_required') {
      seen = null;
      throw new ApiError(403, 'device_removed', 'This computer is not on the server\'s list any more. Connect again with a new code from the server\'s owner.');
    }
    if (r.status === 426) throw new ApiError(426, 'update_required', 'This program and the server are different versions. Update the one that is older.');
    const h: Record<string, string> = { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-length': String(r.raw.length) };
    const ct = r.headers['content-type']; if (typeof ct === 'string') h['content-type'] = ct;
    const cd = r.headers['content-disposition']; if (typeof cd === 'string' && /^(inline|attachment)\b/i.test(cd)) h['content-disposition'] = cd;
    res.writeHead(r.status >= 300 && r.status < 400 ? 502 : r.status, h); // a redirect from the server is never passed on
    res.end(method === 'HEAD' ? undefined : r.raw);
  }

  return async function handler(req: IncomingMessage, res: ServerResponse) {
    if (!carriesSecret(req, opts.secret)) { json(res, 403, { error: { code: 'no_secret', message: 'This engine only answers its own app.' } }); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    if (serveUi(uiRoot, req, res, url.pathname, checkLoopbackRequest)) return;
    try {
      checkLoopbackRequest(req);
      const path = url.pathname;
      if (!path.startsWith('/api/')) throw new ApiError(404, 'not_found', 'Not found');
      if (method === 'GET' && path === '/api/app/mode') { json(res, 200, { mode: opts.getMode() }); return; }
      if (method === 'POST' && path === '/api/app/mode/standalone') {
        if (opts.getMode() !== null) throw new ApiError(409, 'mode_chosen', 'This computer already has a mode. Forget the server first to choose again.');
        await opts.chooseStandalone();
        json(res, 200, { mode: 'standalone' });
        return;
      }
      if (method === 'GET' && path === '/api/app/spoke/status') { json(res, 200, await status(url.searchParams.get('fresh') === '1')); return; }
      if (method === 'GET' && path === '/api/app/spoke/discover') {
        if (opts.getLink()) throw new ApiError(409, 'already_connected', 'This computer is already connected to a server.');
        json(res, 200, { servers: await discover(url.searchParams.get('fresh') === '1') });
        return;
      }
      if (method === 'POST' && path === '/api/app/spoke/connect') {
        if (opts.getLink()) throw new ApiError(409, 'already_connected', 'This computer is already connected to a server. Forget it first.');
        json(res, 200, await connect(JSON.parse((await readAll(req, DEFAULT_BODY)).toString('utf8') || '{}')));
        return;
      }
      if (method === 'POST' && path === '/api/app/spoke/forget') { opts.saveLink(null); seen = null; client?.close(); client = null; json(res, 200, { linked: false }); return; }
      if (path.startsWith('/api/app/')) throw new ApiError(404, 'not_found', 'Not found');
      if (opts.getMode() !== 'spoke') throw new ApiError(409, 'no_mode', 'Choose how this computer is used first.');
      if (method === 'GET' && path === '/api/events') await relayEvents(req, res);
      else await forward(req, res, url, method);
    } catch (e) {
      if (e instanceof SyntaxError) { json(res, 400, { error: { code: 'bad_json', message: 'Request body is not valid JSON' } }); return; }
      if (e instanceof ApiError) { json(res, e.status, { error: { code: e.code, message: e.message, issues: e.issues } }); return; }
      console.error(e);
      json(res, 500, { error: { code: 'internal', message: 'Something went wrong' } });
    }
  };
}
