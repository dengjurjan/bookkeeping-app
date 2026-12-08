// The second listener (stages 1 and 2 of the hub-and-spoke plan, docs/HUB-AND-SPOKE-PLAN.md).
//
// The first listener, on 127.0.0.1, is the app's own window talking to its own engine; it is untouched by anything here. This one answers on
// the local network, only while the switch is on, and the switch is OFF unless a file in the program folder says otherwise (there is still no
// screen for it). When it is on, the caller passes the app's network handler (createApp with channel 'network', see server.ts): a computer must
// hold a device credential from hub.ts, nobody is signed in automatically, and anything about this computer's files stays at the server.
// Without a handler every request is refused, which is what stage 1 shipped and what the tests of the listener itself use.
//
// Rules that are final:
//   - TLS 1.2 or later, always. A plain HTTP connection is dropped without a reply and there is no redirect.
//   - The certificate is the server's own, made once and kept in the secret store (under the operating system's protection on the desktop),
//     valid 5 years. It is never remade by itself: an expired one stops the listener until the owner makes a new one.
//   - The Host header must name this computer (its name or one of its addresses), never localhost: the server's own window uses the other listener.
//   - Hub mode (see workspace.setHubMode) is switched on before anything listens: it refuses while any user has no password, and turns
//     automatic sign-in off.
//   - Its own limits, tighter than the loopback listener's.
import { X509Certificate, createPrivateKey } from 'node:crypto';
import { networkInterfaces, hostname } from 'node:os';
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http';
import type { Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fingerprintOf, isSecure, makeCertificate, createSecureServer, type Credentials } from './tls.ts';
import type { SecretStore } from './secrets.ts';

export const NETWORK_CERT_YEARS = 5;
export const DEFAULT_HUB_PORT = 4443;
export const HUB_SWITCH_FILE = 'hub.json';
const CERT_ENTRY = 'network.cert';
const KEY_ENTRY = 'network.key';

export type HubSwitch = { enabled: boolean; port: number };
const OFF: HubSwitch = { enabled: false, port: DEFAULT_HUB_PORT };

/**
 * Reads the switch. Anything other than a file that says exactly `"enabled": true` is OFF: a missing file, damaged JSON, "true" as text, 1.
 * A port outside 1024-65535 (or not a whole number) is not used, and the default port stands in.
 */
export function readHubSwitch(dir: string): HubSwitch {
  try {
    const v = JSON.parse(readFileSync(join(dir, HUB_SWITCH_FILE), 'utf8')) as { enabled?: unknown; port?: unknown };
    if (!v || typeof v !== 'object' || v.enabled !== true) return OFF;
    const port = typeof v.port === 'number' && Number.isInteger(v.port) && v.port >= 1024 && v.port <= 65535 ? v.port : DEFAULT_HUB_PORT;
    return { enabled: true, port };
  } catch { return OFF; }
}

/** The names and addresses this computer answers to on the network: its name, name.local, and every non-loopback address. */
export function hostsOfThisComputer(): string[] {
  const out = new Set<string>();
  const name = hostname().toLowerCase();
  if (name) { out.add(name); out.add(`${name.split('.')[0]}.local`); }
  for (const list of Object.values(networkInterfaces()))
    for (const a of list ?? []) if (!a.internal) out.add(a.address.replace(/%.*$/, '').toLowerCase());
  return [...out];
}

/** The server's certificate: the one kept in the secret store, or a new one (5 years) made now and kept. Never remade by itself. */
export function loadOrMakeNetworkCredentials(secrets: SecretStore, hosts: string[] = hostsOfThisComputer()): Credentials {
  const cert = secrets.get(CERT_ENTRY);
  const key = secrets.get(KEY_ENTRY);
  if (cert && key) {
    try {
      const x = new X509Certificate(cert);
      if (!x.checkPrivateKey(createPrivateKey(key))) throw new Error('mismatch'); // a half-written renewal must not start a server nobody can pin
      return { key, cert, fingerprint: fingerprintOf(cert), expires: new Date(x.validTo) };
    } catch { /* damaged: refuse below rather than silently replace what clients have pinned */ }
    throw new Error('The server certificate is damaged. Make a new one at the server (every client will have to join again).');
  }
  // Kept but not readable (the keychain is locked or unavailable, or it belongs to another account): that is not "no certificate".
  // Making a new one here would silently break every computer that has joined, so the server does not start.
  if (secrets.has(CERT_ENTRY) && secrets.has(KEY_ENTRY))
    throw new Error('The server certificate is kept on this computer but cannot be opened now (the keychain may be locked or unavailable). It was not replaced. Unlock the keychain and try again.');
  return makeAndKeepNetworkCredentials(secrets, hosts);
}

/** Makes a new server certificate (5 years) and keeps it, replacing any before it. The old one cannot be pinned by anyone afterwards. */
export function makeAndKeepNetworkCredentials(secrets: SecretStore, hosts: string[] = hostsOfThisComputer()): Credentials {
  const made = makeCertificate({ years: NETWORK_CERT_YEARS, commonName: 'Bookkeeping server', hosts: hosts.length ? hosts : ['localhost'] });
  secrets.set(CERT_ENTRY, made.cert); // the certificate first: a crash between the two is caught at the next start (the pair must match)
  secrets.set(KEY_ENTRY, made.key);
  return made;
}

const HEADERS = {
  'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; frame-ancestors 'none'", connection: 'close',
};

/** The handler for the network listener. Stage 1: every request is refused. Nothing here reads a body or touches the company file. */
export function createNetworkHandler(allowedHosts: () => string[] = hostsOfThisComputer): RequestListener {
  return (req: IncomingMessage, res: ServerResponse) => {
    // The server only makes TLS connections, so this cannot happen; if it ever does, nothing is answered.
    if (!isSecure(req)) { req.socket.destroy(); return; }
    const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1');
    if (!allowedHosts().includes(host)) { res.writeHead(403, HEADERS); res.end(JSON.stringify({ error: { code: 'bad_host', message: 'This server does not answer to that name.' } })); return; }
    req.resume(); // the body, if any, is thrown away unread
    res.writeHead(503, HEADERS);
    res.end(JSON.stringify({ error: { code: 'hub_not_ready', message: 'This computer is not accepting other computers yet.' } }));
  };
}

export const HANDSHAKE_MS = 5_000;
export const MAX_CONNECTIONS_PER_ADDRESS = 16;

export type NetworkListener = { server: Server; port: number; fingerprint: string; expires: Date; close(): Promise<void> };

/**
 * Starts the network listener, or returns null: when the switch is off nothing is read, made or opened (no certificate, no socket).
 * It also refuses to start with an expired certificate. `bind` is the address to listen on; the default is every network interface.
 */
export async function startNetworkListener(o: {
  settings: HubSwitch; secrets: SecretStore; bind?: string; hosts?: string[]; allowedHosts?: () => string[]; now?: () => number;
  /** What answers requests. Without one, every request is refused (the stage 1 behavior). */
  handler?: RequestListener;
  /** Runs first, after the switch is found on and before anything is made or opened; throwing stops the listener. Hub mode is turned on here. */
  prepare?: () => void;
  /** Called once the listener is up and again (with null) when it closes. */
  onState?: (running: { fingerprint: string; expires: Date; renew: () => { fingerprint: string; expires: Date } } | null) => void;
}): Promise<NetworkListener | null> {
  if (!o.settings.enabled) return null;
  o.prepare?.();
  const creds = loadOrMakeNetworkCredentials(o.secrets, o.hosts);
  if (creds.expires.getTime() <= (o.now ?? Date.now)()) throw new Error('The server certificate has expired. Make a new one at the server (every client will have to join again).');
  // A connection that has not finished the TLS handshake in 5 seconds is dropped (the default is two minutes, long enough for 64 idle sockets to shut everyone out).
  const server = createSecureServer(creds, o.handler ?? createNetworkHandler(o.allowedHosts), { handshakeTimeoutMs: HANDSHAKE_MS });
  // Tighter than the loopback listener: no uploads exist on this side yet, and only a handful of people use it at once.
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 64;
  server.maxHeadersCount = 50;
  // No single address may hold more than a quarter of the connections, so one computer (or a stranger) cannot fill the listener for everyone.
  const open = new Map<string, number>();
  server.on('connection', (socket) => {
    const who = socket.remoteAddress ?? 'unknown';
    const n = (open.get(who) ?? 0) + 1;
    if (n > MAX_CONNECTIONS_PER_ADDRESS) { socket.destroy(); return; }
    open.set(who, n);
    socket.once('close', () => { const m = (open.get(who) ?? 1) - 1; if (m <= 0) open.delete(who); else open.set(who, m); });
  });
  // A connection that does not speak TLS (plain HTTP, a port scanner) is closed with no reply.
  server.on('tlsClientError', (_e, socket) => { socket.destroy(); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(o.settings.port, o.bind ?? '0.0.0.0', () => { server.off('error', reject); resolve(); }); });
  let current = creds;
  /** A new certificate, in force at once without stopping: every open connection is cut, and nobody can pin the old one any more. */
  const renew = () => {
    const fresh = makeAndKeepNetworkCredentials(o.secrets, o.hosts);
    server.setSecureContext({ key: fresh.key, cert: fresh.cert });
    current = fresh;
    server.closeAllConnections();
    return { fingerprint: fresh.fingerprint, expires: fresh.expires };
  };
  const state = () => ({ fingerprint: current.fingerprint, expires: current.expires, renew });
  o.onState?.(state());
  return {
    server, port: (server.address() as AddressInfo).port, get fingerprint() { return current.fingerprint; }, get expires() { return current.expires; },
    close: () => new Promise<void>((resolve) => { o.onState?.(null); server.close(() => resolve()); server.closeAllConnections(); }),
  };
}

/** Writes the switch (a whole new file beside it, then renamed over it, so a crash never leaves half of one). */
export function writeHubSwitch(dir: string, s: HubSwitch): void {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, HUB_SWITCH_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ enabled: s.enabled === true, port: s.port }, null, 2) + '\n');
  renameSync(tmp, file);
}

export type HubControl = {
  /** True while the network listener is up. */
  running(): boolean;
  /** Starts the listener from the switch file (at launch). Failure is thrown and leaves the file as it was. */
  startFromFile(): Promise<void>;
  /** Turns the server on: the switch file says so, the listener starts and (if wanted) the announcement begins. Throws, leaving it off, if it cannot. */
  enable(): Promise<void>;
  /** Turns the server off: the announcement stops, the listener closes, the switch file says off. */
  disable(): Promise<void>;
  /** The certificate was renewed: the announcement carries the new fingerprint. */
  certificateChanged(): void;
  /** The app is closing: everything stops, the switch file is left as it is. */
  close(): Promise<void>;
};

/**
 * The server's on/off, at runtime. The owner's screen turns it on and off (a PUT to /api/hub/enabled); the file hub.json in `dir` remembers the
 * choice for the next launch. `start` builds the listener (startNetworkListener with the app's own handler); `announce` lets nearby computers find it.
 */
export function createHubControl(o: {
  dir: string;
  start: (s: HubSwitch) => Promise<NetworkListener | null>;
  announce?: (l: NetworkListener) => { stop(): Promise<void> | void };
  afterEnable?: () => void;
  afterDisable?: () => void;
}): HubControl {
  let listener: NetworkListener | null = null;
  let announcing: { stop(): Promise<void> | void } | null = null;
  let busy: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => { const r = busy.then(fn, fn); busy = r.catch(() => undefined); return r; };
  const stopAnnouncing = async () => { const a = announcing; announcing = null; try { await a?.stop(); } catch { /* nothing more to do */ } };
  const startAnnouncing = () => { if (!listener || !o.announce) return; try { announcing = o.announce(listener); } catch { announcing = null; } };
  async function up(s: HubSwitch) {
    if (listener) return;
    const l = await o.start(s);
    if (!l) return;
    listener = l;
    startAnnouncing();
  }
  return {
    running: () => !!listener,
    startFromFile: () => serial(() => up(readHubSwitch(o.dir))),
    enable: () => serial(async () => {
      if (listener) return;
      const before = readHubSwitch(o.dir);
      await up({ enabled: true, port: before.port });
      const l = listener as NetworkListener | null;
      if (!l) throw new Error('The server could not start.');
      try { writeHubSwitch(o.dir, { enabled: true, port: before.port }); } catch (e) { await stopAnnouncing(); listener = null; await l.close(); throw e; }
      o.afterEnable?.();
    }),
    disable: () => serial(async () => {
      const port = readHubSwitch(o.dir).port;
      await stopAnnouncing();
      const l = listener; listener = null;
      if (l) await l.close();
      writeHubSwitch(o.dir, { enabled: false, port });
      o.afterDisable?.();
    }),
    certificateChanged() { void serial(async () => { await stopAnnouncing(); startAnnouncing(); }); },
    close: () => serial(async () => { await stopAnnouncing(); const l = listener; listener = null; if (l) await l.close(); }),
  };
}
