// How a client computer talks to a server computer (stage 3 of the hub-and-spoke plan, docs/HUB-AND-SPOKE-PLAN.md).
//
// The client knows three things about the server: where it is, the fingerprint of its certificate (it came with the join code), and, once it
// has joined, its device credential. It trusts exactly that certificate and nothing else, the way SSH trusts a host key it has seen before:
//   - The certificate is checked BEFORE a single byte of the request is written. Nothing (join code, credential, password, token) goes to
//     a server that has not proved it is the one expected. The connection is made and checked first, and only then handed to the request.
//   - It never falls back. A server that answers without TLS, with TLS older than 1.2, with a different certificate, or with one that has
//     expired or is not valid yet is refused, and the reason is told apart so the screen can say what is wrong. There are no redirects.
//   - The name or address used to reach the server does not matter, only the certificate: a server whose address changed is still found.
import { Agent, request as httpsRequest } from 'node:https';
import type { IncomingMessage } from 'node:http';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import { X509Certificate, timingSafeEqual } from 'node:crypto';
import { HUB_PROTOCOL, checkServerProof, makeJoinRequest } from './hub.ts';

export type HubConnectErrorCode = 'not_tls' | 'tls_version' | 'certificate_changed' | 'certificate_expired' | 'certificate_not_yet_valid' | 'unreachable' | 'timeout' | 'too_large' | 'server_unproven';

/** Why a connection to the server was refused. `code` is stable; the message is for people. */
export class HubConnectError extends Error {
  readonly code: HubConnectErrorCode;
  constructor(code: HubConnectErrorCode, message: string) { super(message); this.code = code; this.name = 'HubConnectError'; }
}

export type HubTarget = { host: string; port: number; /** SHA-256 of the server's certificate, hex; colons, spaces and capitals are fine */ fingerprint: string };

/** A fingerprint as typed or shown ("AB:CD ..."): lower-case hex, nothing else. Null when it is not a SHA-256. */
export function normalizeFingerprint(input: string): string | null {
  const s = input.toLowerCase().replace(/[\s:]/g, '');
  return /^[0-9a-f]{64}$/.test(s) ? s : null;
}

/**
 * Judges the certificate a server presented. Pure, so it can be tested without a network. Returns null when it is the pinned certificate and
 * is valid right now, otherwise the reason.
 */
export function judgeServerCertificate(der: Buffer, pinned: string, nowMs: number): HubConnectError | null {
  let x: X509Certificate;
  try { x = new X509Certificate(der); } catch { return new HubConnectError('certificate_changed', 'The server presented a certificate that could not be read.'); }
  const want = normalizeFingerprint(pinned);
  const got = Buffer.from(x.fingerprint256.replace(/:/g, ''), 'hex');
  if (!want || got.length !== 32 || !timingSafeEqual(got, Buffer.from(want, 'hex')))
    return new HubConnectError('certificate_changed', 'This is not the server that was expected: its certificate is different. If the server was reset, join it again with a new code.');
  if (nowMs > new Date(x.validTo).getTime()) return new HubConnectError('certificate_expired', 'The server\'s certificate has expired. The owner must make a new one at the server, and every computer joins again.');
  if (nowMs < new Date(x.validFrom).getTime()) return new HubConnectError('certificate_not_yet_valid', 'The server\'s certificate is not valid yet. Check that the date and time on this computer are right.');
  return null;
}

const mapNetworkError = (e: NodeJS.ErrnoException): HubConnectError => {
  const c = e.code ?? '';
  if (c === 'ERR_SSL_WRONG_VERSION_NUMBER' || c === 'ERR_SSL_PACKET_LENGTH_TOO_LONG' || /wrong version number|http request/i.test(e.message)) return new HubConnectError('not_tls', 'That address did not answer with a secure connection. Nothing was sent.');
  if (/protocol|version|alert/i.test(c + e.message) && /ssl|tls/i.test(c + e.message)) return new HubConnectError('tls_version', 'The server uses an old or unsupported kind of encryption. Nothing was sent.');
  if (c === 'ETIMEDOUT' || c === 'ECONNABORTED') return new HubConnectError('timeout', 'The server did not answer in time.');
  return new HubConnectError('unreachable', 'The server could not be reached. Check that it is running and on the same network.');
};

/**
 * An agent that connects, checks the certificate against the pin, and only then lets the request use the connection. Exported for tests and for
 * the desktop's own use; most callers want createHubClient.
 */
export class PinnedHubAgent extends Agent {
  constructor(target: HubTarget, o: { now?: () => number; connectTimeoutMs?: number } = {}) {
    super({ keepAlive: false, maxSockets: 6 });
    (this as unknown as { createConnection: unknown }).createConnection = (_options: unknown, cb: (err: Error | null, socket?: TLSSocket) => void) => {
      let done = false;
      const finish = (err: Error | null, s?: TLSSocket) => { if (done) return; done = true; clearTimeout(timer); if (err) { sock.destroy(); cb(err); } else cb(null, s); };
      const sock = tlsConnect({
        host: target.host, port: target.port, minVersion: 'TLSv1.2',
        // The usual name and authority checks cannot apply to a self-made certificate whose address may change; the pin below replaces them.
        // Nothing is written to this socket until that check has passed.
        rejectUnauthorized: false,
        servername: /^[\d.:]+$/.test(target.host) || target.host.includes(':') ? undefined : target.host,
      });
      const timer = setTimeout(() => finish(new HubConnectError('timeout', 'The server did not answer in time.')), o.connectTimeoutMs ?? 10_000);
      sock.once('secureConnect', () => {
        const peer = sock.getPeerCertificate(false);
        const bad = peer?.raw ? judgeServerCertificate(peer.raw, target.fingerprint, (o.now ?? Date.now)()) : new HubConnectError('certificate_changed', 'The server presented no certificate.');
        finish(bad, sock);
      });
      sock.once('error', (e) => finish(e instanceof HubConnectError ? e : mapNetworkError(e)));
      return undefined;
    };
  }
}

export type HubResponse = { status: number; headers: Record<string, string | string[] | undefined>; body: unknown; raw: Buffer };

const MAX_RESPONSE = 64 * 1024 * 1024;

export type HubClientOptions = { /** the device credential, once joined */ credential?: string; now?: () => number; timeoutMs?: number; connectTimeoutMs?: number };

/** A client for one server. Every request is sent only after the server's certificate has been checked against the pin. */
export function createHubClient(target: HubTarget, opts: HubClientOptions = {}) {
  if (!normalizeFingerprint(target.fingerprint)) throw new Error('A fingerprint is needed to connect: 64 hex digits');
  if (!Number.isInteger(target.port) || target.port < 1 || target.port > 65535) throw new Error('Not a port');
  const agent = new PinnedHubAgent(target, { now: opts.now, connectTimeoutMs: opts.connectTimeoutMs });
  const hostHeader = `${target.host.includes(':') ? `[${target.host}]` : target.host}:${target.port}`;

  function request(method: string, path: string, o: { body?: unknown; /** a body passed on as it came (a file), with its type, instead of JSON */ raw?: { body: Buffer; contentType?: string }; token?: string; credential?: string } = {}): Promise<HubResponse> {
    if (!path.startsWith('/api/')) return Promise.reject(new Error('Only /api/ paths are used'));
    const payload = o.raw ? o.raw.body : o.body === undefined ? null : Buffer.from(JSON.stringify(o.body));
    const contentType = o.raw ? o.raw.contentType ?? 'application/octet-stream' : 'application/json';
    const credential = o.credential ?? opts.credential;
    return new Promise<HubResponse>((resolve, reject) => {
      const req = httpsRequest({
        agent, host: target.host, port: target.port, path, method, timeout: opts.timeoutMs ?? 60_000,
        headers: {
          host: hostHeader, 'x-books-protocol': String(HUB_PROTOCOL),
          ...(credential ? { 'x-books-device': credential } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}),
          ...(payload ? { 'content-type': contentType, 'content-length': String(payload.length) } : {}),
        },
      }, (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => { size += c.length; if (size > MAX_RESPONSE) { req.destroy(new HubConnectError('too_large', 'The server sent more than this program accepts.')); } else chunks.push(c); });
        res.on('end', () => {
          const raw = Buffer.concat(chunks);
          let body: unknown = null;
          if (/^application\/json\b/i.test(String(res.headers['content-type'] ?? ''))) { try { body = JSON.parse(raw.toString('utf8')); } catch { body = null; } }
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body, raw }); // a redirect is returned as it is, never followed
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new HubConnectError('timeout', 'The server did not answer in time.')));
      req.on('error', (e) => reject(e instanceof HubConnectError ? e : mapNetworkError(e as NodeJS.ErrnoException)));
      req.end(payload ?? undefined);
    });
  }

  /**
   * Opens a response that stays open (the live channel) and hands it over as it is: the status, the headers and the response itself, which the
   * caller reads as it arrives and destroys when it has had enough. The certificate is checked first, exactly as for any request. A quiet
   * connection is dropped after `idleMs` (the server writes a line every 20 seconds, so a live one is never quiet that long).
   */
  function open(path: string, o: { token?: string; credential?: string; idleMs?: number } = {}): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; res: IncomingMessage; abort(): void }> {
    if (!path.startsWith('/api/')) return Promise.reject(new Error('Only /api/ paths are used'));
    const credential = o.credential ?? opts.credential;
    return new Promise((resolve, reject) => {
      const req = httpsRequest({
        agent, host: target.host, port: target.port, path, method: 'GET', timeout: o.idleMs ?? 70_000,
        headers: { host: hostHeader, 'x-books-protocol': String(HUB_PROTOCOL), accept: 'text/event-stream', ...(credential ? { 'x-books-device': credential } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
      }, (res) => resolve({ status: res.statusCode ?? 0, headers: res.headers, res, abort: () => req.destroy() }));
      req.on('timeout', () => req.destroy(new HubConnectError('timeout', 'The server did not answer in time.')));
      req.on('error', (e) => reject(e instanceof HubConnectError ? e : mapNetworkError(e as NodeJS.ErrnoException)));
      req.end();
    });
  }

  return {
    request,
    open,
    /**
     * Joins with the code from the server. The code itself is never sent: only a proof of it that is tied to the pinned certificate (see
     * pairingProof), and only to a server that has shown that certificate.
     */
    join: async (code: string, name: string) => {
      const fp = normalizeFingerprint(target.fingerprint)!;
      const body = makeJoinRequest(code, fp, name);
      const r = await request('POST', '/api/hub/join', { body });
      // A server that hands out a credential must also prove that it knows the code. One that does not (an impostor announced on the network, with
      // its own certificate) is refused before anything is kept, so nothing is ever sent to it afterwards.
      const out = (r.body ?? {}) as { credential?: unknown; serverProof?: unknown };
      if (r.status === 200 && !(typeof out.credential === 'string' && checkServerProof(code, fp, body, out.credential, out.serverProof)))
        throw new HubConnectError('server_unproven', 'This server did not prove that it knows the code, so it is not the server that showed it. Nothing was kept.');
      return r;
    },
    /** Whether the server is there and this computer is still allowed on it. */
    ping: () => request('GET', '/api/hub/ping'),
    close: () => agent.destroy(),
  };
}

export type HubClient = ReturnType<typeof createHubClient>;
