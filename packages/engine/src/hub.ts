// Which other computers may talk to this one (stage 2 of the hub-and-spoke plan, docs/HUB-AND-SPOKE-PLAN.md).
//
// A computer joins with a **join code**: shown on this computer to its owner, good for one use and 10 minutes, typed once on the other
// computer. In return it gets a **device credential**, a long random key shown to it once. This computer keeps only a hash of the key, so
// a copy of devices.json cannot be used to act as a device. Removing a device deletes its hash: the very next request from it is refused.
//
// The credential only says "this computer may talk to the server". Who is acting is still decided by the user's own sign-in.
// Both the device list and the pending code live in the program folder / memory, never in a company file: they belong to this computer.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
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

export type JoinResult =
  | { ok: true; device: Device; credential: string }
  | { ok: false; reason: 'wrong_code' | 'no_code' | 'expired' | 'locked' | 'bad_request' | 'too_many_devices'; retryAfterSeconds?: number };

export type HubOptions = { dir: string; clock?: () => Date };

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
  let pending: { hash: Buffer; expires: number; wrong: number } | null = null;
  let fails = 0;
  let lockedUntil = 0;
  let rounds = 0;
  const MAX_WRONG_PER_CODE = 5;

  /** Makes a new code (the previous one, if any, stops working) and returns it once. */
  function issueJoinCode(): { code: string; expiresAt: string } {
    const bytes = randomBytes(10);
    let raw = '';
    for (const b of bytes) raw += ALPHABET[b % ALPHABET.length];
    pending = { hash: sha(raw), expires: now() + JOIN_CODE_MINUTES * 60_000, wrong: 0 };
    return { code: `${raw.slice(0, 5)}-${raw.slice(5)}`, expiresAt: new Date(pending.expires).toISOString() };
  }
  const pendingCode = (): { expiresAt: string } | null => (pending && pending.expires > now() ? { expiresAt: new Date(pending.expires).toISOString() } : null);
  function cancelJoinCode() { pending = null; }

  /**
   * A computer presents a code and a name. A wrong code counts against the code (five wrong tries burn it) and against the server as a whole
   * (five wrong tries in a row lock all joining, for longer each time), so the code cannot be guessed. While locked nothing is compared.
   */
  function join(input: { code?: unknown; name?: unknown }): JoinResult {
    const t = now();
    if (t < lockedUntil) return { ok: false, reason: 'locked', retryAfterSeconds: Math.ceil((lockedUntil - t) / 1000) };
    const name = cleanDeviceName(input.name);
    const code = typeof input.code === 'string' ? input.code.toUpperCase().replace(/[\s-]/g, '') : '';
    if (!name || !/^[A-Z0-9]{10}$/.test(code)) return { ok: false, reason: 'bad_request' };
    const miss = (reason: 'wrong_code' | 'no_code' | 'expired'): JoinResult => {
      fails += 1;
      if (pending && reason === 'wrong_code') { pending.wrong += 1; if (pending.wrong >= MAX_WRONG_PER_CODE) pending = null; }
      if (fails >= MAX_WRONG_PER_CODE) { lockedUntil = t + Math.min(60 * 2 ** rounds, 900) * 1000; rounds += 1; fails = 0; }
      return { ok: false, reason };
    };
    if (!pending) return miss('no_code');
    if (pending.expires <= t) { pending = null; return miss('expired'); }
    if (!same(sha(code), pending.hash)) return miss('wrong_code');
    if (read().length >= MAX_DEVICES) return { ok: false, reason: 'too_many_devices' };
    pending = null; // one use
    fails = 0; rounds = 0;
    const credential = randomBytes(32).toString('base64url');
    const stored: Stored = { id: randomUUID(), name, createdAt: new Date(t).toISOString(), lastSeen: null, hash: sha(credential).toString('hex') };
    write([...read(), stored]);
    return { ok: true, device: pub(stored), credential };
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
