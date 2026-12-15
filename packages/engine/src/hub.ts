// Which other computers may talk to this one (stage 2 of the hub-and-spoke plan, docs/HUB-AND-SPOKE-PLAN.md).
//
// A computer joins with a **join code**: shown on this computer to its owner, good for one use and 10 minutes, typed once on the other
// computer. In return it gets a **device credential**, a long random key shown to it once. This computer keeps only a hash of the key, so
// a copy of devices.json cannot be used to act as a device. Removing a device deletes its hash: the very next request from it is refused.
//
// The credential only says "this computer may talk to the server". Who is acting is still decided by the user's own sign-in.
// Both the device list and the pending code live in the program folder / memory, never in a company file: they belong to this computer.
import { createHash, createHmac, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join as pathJoin } from 'node:path';

export const JOIN_CODE_MINUTES = 10;
export const MAX_DEVICES = 25;
/** The owner is warned this long before the server certificate ends. */
export const CERT_WARN_DAYS = 90;
/** The client sends this with every request; a server and a client that disagree on it refuse each other (decision 12). */
export const HUB_PROTOCOL = 1;
export const DEVICES_FILE = 'devices.json';

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const sha = (t: string) => createHash('sha256').update(t).digest();
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

export type Device = { id: string; name: string; createdAt: string; lastSeen: string | null };
type Stored = Device & { hash: string };

/** A device name as shown in the owner's list: plain text, trimmed, no control characters, 1 to 60 characters. */
export function cleanDeviceName(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const s = input.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').replace(/\s+/g, ' ').trim();
  return s.length >= 1 && s.length <= 60 ? s : null;
}

/** A join code as typed: capitals, no dash or spaces. */
export const normalizeJoinCode = (code: string) => code.toUpperCase().replace(/[\s-]/g, '');

/**
 * What a computer sends to join: not the code, a proof that it knows the code, tied to the certificate it is talking to.
 * The key is made from the code and the server's certificate fingerprint (slowly, so a stolen proof cannot be tried against every code), and
 * signs a fresh random value and the name. A program that only pretends to be the server, with a certificate of its own, receives a proof
 * for ITS certificate: it never learns the code, and the real server rejects the proof. This is why the code is safe to use even when the
 * server's address and fingerprint came from auto-find on the network, where anyone can announce anything.
 */
const pairingKey = (code: string, certificateFingerprint: string) => scryptSync(normalizeJoinCode(code), `books-pairing-v1|${certificateFingerprint.toLowerCase()}`, 32, { N: 16384, r: 8, p: 1 });
export function pairingProof(code: string, certificateFingerprint: string, nonce: string, name: string): string {
  return createHmac('sha256', pairingKey(code, certificateFingerprint)).update(`${nonce}|${name}`).digest('hex');
}
/**
 * The same proof the other way round: the server shows that it knows the code too, over the same fresh value, the name and the credential it is
 * handing out. Without this a program that only announced itself on the network (with a certificate of its own, whose fingerprint the person
 * picked from the list of servers found) could say "joined", be remembered, and then receive the person's password at the next sign-in.
 * The prefix keeps it from ever being the same value as the computer's own proof.
 */
export function serverProof(code: string, certificateFingerprint: string, nonce: string, name: string, credential: string): string {
  return createHmac('sha256', pairingKey(code, certificateFingerprint)).update(`server|${nonce}|${name}|${credential}`).digest('hex');
}
/** Whether the server's answer to a join really came from a server that knows the code (compared in constant time). */
export function checkServerProof(code: string, certificateFingerprint: string, request: { nonce: string; name: string }, credential: string, got: unknown): boolean {
  if (typeof got !== 'string' || !/^[0-9a-f]{64}$/i.test(got)) return false;
  return same(Buffer.from(got.toLowerCase(), 'hex'), Buffer.from(serverProof(code, certificateFingerprint, request.nonce, request.name, credential), 'hex'));
}
/** The body of a join request: the proof, the fresh value it covers, and the name. The code itself is never in it. */
export function makeJoinRequest(code: string, certificateFingerprint: string, name: string): { proof: string; nonce: string; name: string } {
  const nonce = randomBytes(16).toString('hex');
  return { proof: pairingProof(code, certificateFingerprint, nonce, name), nonce, name };
}

export type JoinResult =
  | { ok: true; device: Device; credential: string; serverProof: string }
  | { ok: false; reason: 'wrong_code' | 'no_code' | 'expired' | 'locked' | 'bad_request' | 'too_many_devices'; retryAfterSeconds?: number };

export type HubOptions = { dir: string; clock?: () => Date };

/**
 * The place a join request counts against. An IPv4 address counts as itself (an IPv4-mapped IPv6 address is turned back into it); an IPv6 address
 * counts as its whole /64, because one computer is normally given a whole /64 and can move between its addresses at will (SEC-21).
 */
export function joinSourceOf(address: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  if (mapped) return mapped[1];
  if (!address.includes(':')) return address;
  const [head, tail = ''] = address.replace(/%.*$/, '').toLowerCase().split('::');
  const first = head ? head.split(':') : [];
  const last = address.includes('::') && tail ? tail.split(':') : [];
  const groups = address.includes('::') ? [...first, ...Array(Math.max(0, 8 - first.length - last.length)).fill('0'), ...last] : first;
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return address;
  return groups.slice(0, 4).map((g) => g.padStart(4, '0')).join(':') + '::/64';
}

export function createHub(opts: HubOptions) {
  const file = pathJoin(opts.dir, DEVICES_FILE);
  const now = () => (opts.clock ? opts.clock() : new Date()).getTime();
  let on = false;
  let fingerprint = '';
  let certificate: { expires: Date; renew: () => { fingerprint: string; expires: Date } } | null = null;

  // ---- devices ----
  const read = (): Stored[] => {
    try {
      const v = JSON.parse(readFileSync(file, 'utf8')) as { devices?: unknown };
      if (!Array.isArray(v.devices)) return [];
      return v.devices.filter((d): d is Stored => !!d && typeof d.id === 'string' && typeof d.name === 'string' && typeof d.hash === 'string' && /^[0-9a-f]{64}$/.test(d.hash) && typeof d.createdAt === 'string')
        .map((d) => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastSeen: typeof d.lastSeen === 'string' ? d.lastSeen : null, hash: d.hash }));
    } catch { return []; }
  };
  const write = (all: Stored[]) => {
    mkdirSync(opts.dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ devices: all }), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* not on Windows */ }
    renameSync(tmp, file);
  };
  const pub = (d: Stored): Device => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastSeen: d.lastSeen });

  const list = (): Device[] => read().map(pub);

  /** The device that owns this credential, or null. Every stored hash is compared, in constant time, whether or not one matches. */
  function verify(credential: unknown): Device | null {
    if (typeof credential !== 'string' || credential.length < 20 || credential.length > 200) return null;
    const given = sha(credential);
    let found: Stored | null = null;
    for (const d of read()) if (same(given, Buffer.from(d.hash, 'hex')) && !found) found = d;
    return found ? pub(found) : null;
  }

  const seen = new Map<string, number>();
  /** Notes that a device was just used. Written to disk at most once a minute per device, so reading is not a write every time. */
  function touch(id: string) {
    const t = now();
    if ((seen.get(id) ?? 0) > t - 60_000) return;
    seen.set(id, t);
    const all = read();
    const d = all.find((x) => x.id === id);
    if (!d) return;
    d.lastSeen = new Date(t).toISOString();
    write(all);
  }

  /** Removes a device. Its credential stops working at once. Returns the device that was removed, or null. */
  function remove(id: string): Device | null {
    const all = read();
    const d = all.find((x) => x.id === id);
    if (!d) return null;
    write(all.filter((x) => x.id !== id));
    seen.delete(id);
    return pub(d);
  }

  // ---- join codes: one pending code at a time, in memory only, one use, ten minutes ----
  let pending: { raw: string; expires: number; wrong: number } | null = null;
  // Limits are kept per place the request came from (its network address), so one computer cannot lock the others out of joining.
  // Only a wrong code counts as a guess; requests with no code pending, an old code or a badly shaped body are not guesses, but a flood of
  // them from one place is slowed down all the same.
  const sources = new Map<string, { fails: number; until: number; rounds: number; hits: number[] }>();
  const MAX_WRONG_PER_CODE = 5;
  const MAX_REQUESTS_PER_MINUTE = 20;
  const MAX_SOURCES = 500;
  const sourceOf = (source: string) => {
    let s = sources.get(source);
    if (!s) {
      s = { fails: 0, until: 0, rounds: 0, hits: [] };
      if (sources.size >= MAX_SOURCES) {
        // Make room by forgetting a place that is neither locked nor busy. A place that is locked, or has just been trying, is never the one forgotten:
        // otherwise a flood of made-up addresses would wash a lock away (SEC-21). If every place is locked or busy, a newcomer shares the one "crowded" record.
        const t = now();
        const idle = [...sources.entries()].find(([, v]) => v.until <= t && v.fails === 0 && v.rounds === 0 && !v.hits.some((x) => t - x < 60_000));
        if (idle) sources.delete(idle[0]);
        else { const crowded = sources.get('crowded') ?? { fails: 0, until: 0, rounds: 0, hits: [] }; sources.set('crowded', crowded); return crowded; }
      }
      sources.set(source, s);
    }
    return s;
  };

  /** Makes a new code (the previous one, if any, stops working) and returns it once. */
  function issueJoinCode(): { code: string; expiresAt: string } {
    let raw = '';
    // Each character is one of 31; a byte is used only below the largest multiple of 31 that fits (248), so no character is likelier than another.
    while (raw.length < 10) for (const b of randomBytes(16)) if (b < 248 && raw.length < 10) raw += ALPHABET[b % ALPHABET.length];
    pending = { raw, expires: now() + JOIN_CODE_MINUTES * 60_000, wrong: 0 };
    return { code: `${raw.slice(0, 5)}-${raw.slice(5)}`, expiresAt: new Date(pending.expires).toISOString() };
  }
  const pendingCode = (): { expiresAt: string } | null => (pending && pending.expires > now() ? { expiresAt: new Date(pending.expires).toISOString() } : null);
  function cancelJoinCode() { pending = null; }

  /**
   * A computer presents a proof of the code and a name. A wrong code counts against the code (five wrong tries burn it) and against the server as a whole
   * (five wrong tries in a row lock all joining, for longer each time), so the code cannot be guessed. While locked nothing is compared.
   */
  function join(input: { proof?: unknown; nonce?: unknown; name?: unknown }, address = 'local'): JoinResult {
    const t = now();
    const source = joinSourceOf(address);
    const src = sourceOf(source);
    if (t < src.until) return { ok: false, reason: 'locked', retryAfterSeconds: Math.ceil((src.until - t) / 1000) };
    src.hits = src.hits.filter((x) => t - x < 60_000);
    if (src.hits.length >= MAX_REQUESTS_PER_MINUTE) return { ok: false, reason: 'locked', retryAfterSeconds: Math.ceil((src.hits[0]! + 60_000 - t) / 1000) };
    src.hits.push(t);
    const name = cleanDeviceName(input.name);
    const proof = typeof input.proof === 'string' ? input.proof.toLowerCase() : '';
    const nonce = typeof input.nonce === 'string' ? input.nonce.toLowerCase() : '';
    if (!name || !/^[0-9a-f]{64}$/.test(proof) || !/^[0-9a-f]{32}$/.test(nonce)) return { ok: false, reason: 'bad_request' };
    const miss = (reason: 'wrong_code' | 'no_code' | 'expired'): JoinResult => {
      if (reason === 'wrong_code') {
        if (pending) { pending.wrong += 1; if (pending.wrong >= MAX_WRONG_PER_CODE) pending = null; }
        src.fails += 1;
        if (src.fails >= MAX_WRONG_PER_CODE) { src.until = t + Math.min(60 * 2 ** src.rounds, 900) * 1000; src.rounds += 1; src.fails = 0; }
      }
      return { ok: false, reason };
    };
    if (!pending) return miss('no_code');
    if (pending.expires <= t) { pending = null; return miss('expired'); }
    // The proof is checked against THIS server's own certificate: one made for a different certificate does not match.
    if (!fingerprint || !same(Buffer.from(proof, 'hex'), Buffer.from(pairingProof(pending.raw, fingerprint, nonce, name), 'hex'))) return miss('wrong_code');
    if (read().length >= MAX_DEVICES) return { ok: false, reason: 'too_many_devices' };
    const raw = pending.raw;
    pending = null; // one use
    sources.delete(source);
    const credential = randomBytes(32).toString('base64url');
    const stored: Stored = { id: randomUUID(), name, createdAt: new Date(t).toISOString(), lastSeen: null, hash: sha(credential).toString('hex') };
    write([...read(), stored]);
    return { ok: true, device: pub(stored), credential, serverProof: serverProof(raw, fingerprint, nonce, name, credential) };
  }

  return {
    list, verify, touch, remove, issueJoinCode, pendingCode, cancelJoinCode, join,
    /** Removes every device (they must all join again) and forgets the pending code. Returns how many there were. */
    removeAll(): number { const n = read().length; write([]); seen.clear(); pending = null; return n; },
    /** Whether the network listener is running, and the fingerprint of its certificate (shown with the join code). */
    get enabled() { return on; },
    get fingerprint() { return fingerprint; },
    setRunning(running: boolean, certFingerprint = '', cert?: { expires: Date; renew: () => { fingerprint: string; expires: Date } }) {
      on = running; fingerprint = running ? certFingerprint : ''; certificate = running ? cert ?? null : null; if (!running) pending = null;
    },
    /** The server certificate as the owner sees it: when it ends, and whether it is time to renew (90 days before, or past). */
    certificateInfo(): { fingerprint: string; expires: string; daysLeft: number; warn: boolean; expired: boolean } | null {
      if (!certificate) return null;
      const daysLeft = Math.floor((certificate.expires.getTime() - now()) / 86_400_000);
      return { fingerprint, expires: certificate.expires.toISOString(), daysLeft, warn: daysLeft <= CERT_WARN_DAYS, expired: daysLeft < 0 };
    },
    /** Makes a new certificate: every client was pinned to the old one, so every device is removed and must join again with a new code. */
    renewCertificate(): { fingerprint: string; expires: string; devicesRemoved: number } {
      if (!certificate) throw new Error('The server is not running');
      const fresh = certificate.renew();
      fingerprint = fresh.fingerprint;
      certificate = { ...certificate, expires: fresh.expires };
      return { fingerprint: fresh.fingerprint, expires: fresh.expires.toISOString(), devicesRemoved: this.removeAll() };
    },
  };
}

export type Hub = ReturnType<typeof createHub>;
