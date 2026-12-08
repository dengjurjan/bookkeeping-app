// What every test that starts the engine over a network port uses. The engine speaks TLS only (see ../src/tls.ts), so a test starts it
// through createServer here, and talks to it through request and fetch here, which trust exactly the one certificate this process made.
// Nothing in the tests may start the engine without TLS.
import { request as httpsRequest, type RequestOptions } from 'node:https';
import type { ClientRequest, IncomingMessage, RequestListener, Server } from 'node:http';
import { createSecureServer, makeLoopbackCertificate, pinnedAgent } from '../src/tls.ts';

/** One certificate for the whole test process: making one takes a moment and the tests start many servers. */
const creds = makeLoopbackCertificate();
// A new connection for every request: a test that gets a refusal for a huge body must not hand the next one a connection the engine closed.
const agent = pinnedAgent(creds.cert, { keepAlive: false });

/** The fingerprint of the certificate the test servers present. */
export const testFingerprint = creds.fingerprint;
/** The certificate itself, for a test that needs to check or pin it by hand. */
export const testCert = creds.cert;

/** A drop-in for node:http's createServer that serves TLS. */
export function createServer(handler: RequestListener): Server {
  return createSecureServer(creds, handler);
}

/** A drop-in for node:http's request that speaks TLS and trusts the test certificate only. */
export function request(options: RequestOptions, cb?: (res: IncomingMessage) => void): ClientRequest {
  // The name checked against the certificate is the address connected to, even when a test sends a different Host header on purpose.
  return httpsRequest({ agent, servername: typeof options.host === 'string' && !/^[\d.:]+$/.test(options.host) ? options.host : '', ...options }, cb);
}

type Init = { method?: string; headers?: Record<string, string> | Headers | [string, string][]; body?: string | Buffer | Uint8Array | null };

/** A fetch that speaks TLS and trusts the test certificate only. Returns a real Response, so tests read it the way they always did. */
export function fetch(input: string | URL, init: Init = {}): Promise<Response> {
  const url = new URL(String(input));
  if (url.protocol !== 'https:') return Promise.reject(new Error(`The tests only talk to the engine over https, not ${url.protocol}`));
  const headers: Record<string, string> = {};
  const h = init.headers;
  if (h instanceof Headers) h.forEach((v, k) => { headers[k] = v; });
  else if (Array.isArray(h)) for (const [k, v] of h) headers[k] = v;
  else if (h) Object.assign(headers, h);
  const body = init.body == null ? null : typeof init.body === 'string' ? Buffer.from(init.body) : Buffer.from(init.body);
  if (body && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) headers['content-length'] = String(body.length);
  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest({ agent, host: url.hostname, port: url.port, path: url.pathname + url.search, method: init.method ?? 'GET', headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        const out = new Headers();
        for (const [k, v] of Object.entries(res.headers)) for (const one of Array.isArray(v) ? v : v === undefined ? [] : [v]) out.append(k, one);
        const status = res.statusCode ?? 0;
        const empty = init.method === 'HEAD' || status === 204 || status === 205 || status === 304;
        resolve(new Response(empty ? null : Buffer.concat(chunks), { status, headers: out }));
      });
      res.on('error', reject);
    });
    // An engine that refuses a huge body early answers and hangs up while the rest is still being sent, as a browser sees it too. The body is
    // sent in pieces, stopping as soon as the answer has started to arrive, so the answer is read before the connection is gone.
    let answered = false;
    req.on('response', () => { answered = true; });
    req.on('error', (e: NodeJS.ErrnoException) => {
      if (answered) return; // the answer is already being read; a failed write after it does not matter
      if (e.code === 'EPIPE' || e.code === 'ECONNRESET') setTimeout(() => { if (!answered) reject(e); }, 200); else reject(e);
    });
    void (async () => {
      if (body) {
        for (let i = 0; i < body.length && !answered && !req.destroyed; i += 16_384) {
          if (!req.write(body.subarray(i, i + 16_384))) await new Promise<void>((r) => { req.once('drain', r); req.once('error', () => r()); });
          await new Promise<void>((r) => setImmediate(r));
        }
      }
      if (!req.destroyed) req.end();
    })();
  });
}
