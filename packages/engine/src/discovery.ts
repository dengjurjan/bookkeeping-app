// Auto-find (stage 5 of the hub-and-spoke plan, decision 5): a server announces itself on the local network, and a client lists the servers it
// hears. Uses mDNS (the same thing "Bonjour" is), through the multicast-dns library, which only encodes and decodes the packets.
//
// What is announced: the server's name, its port, and the fingerprint of its certificate. Never the company's name, never anything secret.
// What a client does with it: shows it, and, once the person chooses one and types the code, joins. Everything announced is UNTRUSTED (anyone
// on the network can announce anything); what keeps a client safe is the pairing proof in both directions (see hub.ts pairingProof and
// serverProof): the client's proof never reveals the code, and the server must prove back that it knows it before the client keeps anything.
// So the worst a false announcement can do is appear in the list, and be refused when the person tries to join it.
import mdns from 'multicast-dns';
import { hostname, networkInterfaces } from 'node:os';

export const SERVICE = '_books._tcp.local';
export const DISCOVERY_VERSION = '1';
const TTL = 120;
const MAX_FOUND = 25;

/** The small part of the multicast-dns object that is used, so tests can stand in for the network. */
export type MdnsLike = {
  on(event: 'query' | 'response', fn: (packet: any, rinfo: { address: string; port: number }) => void): unknown;
  on(event: 'error', fn: (e: Error) => void): unknown;
  respond(res: unknown, rinfo?: { address: string; port: number }): unknown;
  query(q: unknown, rinfo?: { address: string; port: number }): unknown;
  destroy(cb?: () => void): unknown;
};
export type Discovered = { name: string; address: string; port: number; fingerprint: string };

const cleanName = (s: unknown): string | null => {
  if (typeof s !== 'string') return null;
  const t = s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
  return t || null;
};

/** An address a server on a local network or VPN can have: private, link-local or shared-address IPv4. Nothing public, nothing odd. */
export function isLocalNetworkAddress(ip: string, allowLoopback = false): boolean {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return false;
  const [a, b, c, d] = m.slice(1).map(Number);
  if ([a, b, c, d].some((n) => n > 255)) return false;
  if (a === 127) return allowLoopback;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
}

const ownAddresses = (): string[] => {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) for (const a of list ?? []) if (!a.internal && a.family === 'IPv4') out.push(a.address);
  return out;
};

export type Announcement = { name?: string; port: number; fingerprint: string; addresses?: string[] };
export type Announcer = { stop(): Promise<void> };

/**
 * Starts announcing this server. Answers questions for the service, and says hello once at the start and goodbye at the end. A client that
 * asked from an ordinary port (not 5353) is answered directly; one asking from 5353 gets a multicast answer, as the standard says.
 */
export function announce(a: Announcement, o: { create?: () => MdnsLike } = {}): Announcer {
  if (!/^[0-9a-f]{64}$/.test(a.fingerprint)) throw new Error('A fingerprint is 64 hex digits');
  if (!Number.isInteger(a.port) || a.port < 1 || a.port > 65535) throw new Error('Not a port');
  const m = (o.create ?? (() => mdns() as unknown as MdnsLike))();
  m.on('error', () => { /* a network that will not carry mDNS must never stop the program */ });
  const label = (cleanName(a.name ?? hostname().replace(/\.local$/i, '')) ?? 'Bookkeeping server').replace(/\./g, ' ');
  const instance = `${label}.${SERVICE}`;
  const host = `${(label.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'books-server').slice(0, 50)}.local`;
  const records = (ttl: number) => ({
    answers: [{ name: SERVICE, type: 'PTR', ttl, data: instance }],
    additionals: [
      { name: instance, type: 'SRV', ttl, data: { port: a.port, target: host, priority: 0, weight: 0 } },
      { name: instance, type: 'TXT', ttl, data: [`v=${DISCOVERY_VERSION}`, `fp=${a.fingerprint}`] },
      ...(a.addresses ?? ownAddresses()).map((ip) => ({ name: host, type: 'A', ttl, data: ip })),
    ],
  });
  m.on('query', (packet, rinfo) => {
    const asked = (packet?.questions ?? []).some((q: any) => typeof q?.name === 'string' && q.name.toLowerCase() === SERVICE && (q.type === 'PTR' || q.type === 'ANY'));
    if (!asked) return;
    if (rinfo && rinfo.port !== 5353) m.respond(records(TTL), rinfo); else m.respond(records(TTL));
  });
  m.respond(records(TTL)); // hello
  return {
    stop: () => new Promise<void>((resolve) => { try { m.respond(records(0)); } catch { /* going anyway */ } m.destroy(() => resolve()); }), // goodbye
  };
}

/**
 * Listens for servers for a short time and returns what it heard, checked: a name, a port, a 64-digit fingerprint, a local-network address,
 * at most 25, none twice. Anything that does not fit is ignored. `target` sends the question to one place instead of the whole network.
 */
export async function browse(o: { timeoutMs?: number; create?: () => MdnsLike; target?: { address: string; port: number }; allowLoopback?: boolean } = {}): Promise<Discovered[]> {
  const m = (o.create ?? (() => mdns() as unknown as MdnsLike))();
  m.on('error', () => { /* ignored: the list is simply shorter */ });
  const ptr = new Set<string>();
  const orig = new Map<string, string>(); // the name as announced, with its capitals
  const srv = new Map<string, { port: number; target: string }>();
  const txt = new Map<string, Record<string, string>>();
  const addr = new Map<string, string>();
  const from = new Map<string, string>();
  m.on('response', (packet, rinfo) => {
    for (const r of [...(packet?.answers ?? []), ...(packet?.additionals ?? [])]) {
      if (!r || typeof r.name !== 'string' || typeof r.type !== 'string') continue;
      const name = r.name.toLowerCase();
      if (r.type === 'PTR' && name === SERVICE && typeof r.data === 'string') { if (r.ttl === 0) ptr.delete(r.data.toLowerCase()); else { ptr.add(r.data.toLowerCase()); orig.set(r.data.toLowerCase(), r.data); from.set(r.data.toLowerCase(), rinfo?.address ?? ''); } }
      else if (r.type === 'SRV' && r.data && Number.isInteger(r.data.port) && typeof r.data.target === 'string') srv.set(name, { port: r.data.port, target: r.data.target.toLowerCase() });
      else if (r.type === 'TXT' && Array.isArray(r.data)) {
        const kv: Record<string, string> = {};
        for (const item of r.data) { const s = Buffer.isBuffer(item) ? item.toString('utf8') : String(item); const i = s.indexOf('='); if (i > 0) kv[s.slice(0, i)] = s.slice(i + 1); }
        txt.set(name, kv);
      } else if (r.type === 'A' && typeof r.data === 'string' && !addr.has(name)) addr.set(name, r.data);
    }
  });
  const ask = () => m.query({ questions: [{ name: SERVICE, type: 'PTR' }] }, o.target);
  const total = o.timeoutMs ?? 2500;
  ask();
  const timers = [setTimeout(ask, Math.min(500, total / 3)), setTimeout(ask, Math.min(1500, (2 * total) / 3))];
  await new Promise((r) => setTimeout(r, total));
  timers.forEach(clearTimeout);
  await new Promise<void>((r) => { try { m.destroy(() => r()); } catch { r(); } });
  const found: Discovered[] = [];
  const seen = new Set<string>();
  for (const inst of ptr) {
    const s = srv.get(inst); const t = txt.get(inst);
    if (!s || !t || t.v !== DISCOVERY_VERSION || !/^[0-9a-f]{64}$/.test(t.fp ?? '')) continue;
    if (!Number.isInteger(s.port) || s.port < 1024 || s.port > 65535) continue;
    // the address: the one the server announced for its own name, else the one the answer came from
    const ip = [addr.get(s.target), from.get(inst)].find((x) => x && isLocalNetworkAddress(x, o.allowLoopback));
    const shown = orig.get(inst) ?? inst;
    const name = cleanName(shown.toLowerCase().endsWith(`.${SERVICE}`) ? shown.slice(0, -(SERVICE.length + 1)) : shown);
    if (!ip || !name) continue;
    const key = `${t.fp}|${ip}|${s.port}`;
    if (seen.has(key)) continue;
    seen.add(key);
    found.push({ name, address: ip, port: s.port, fingerprint: t.fp });
    if (found.length >= MAX_FOUND) break;
  }
  return found.sort((x, y) => x.name.localeCompare(y.name));
}
