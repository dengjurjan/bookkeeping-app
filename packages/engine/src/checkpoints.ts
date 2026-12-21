// Audit-trail checkpoints kept OUTSIDE the company file (V11). The audit trail inside the file is a hash chain, which shows accidental damage
// and clumsy edits but cannot stop someone who can write to the file from cutting off its end or rebuilding it. So now and then the engine
// writes down "after N records the chain ended with this fingerprint" in the program's own data folder, signed with a key that also lives
// outside the company file. The health check then proves the file still contains those exact records.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import type { SecretStore } from './secrets.ts';

export type Checkpoint = { rows: number; head: string; at: string; mac: string };
export type CheckpointStore = {
  /** Every checkpoint, oldest first, each marked with whether its signature still holds. */
  load(): (Checkpoint & { genuine: boolean })[];
  save(rows: number, head: string, at: string): void;
  /** The newest checkpoint as the keychain remembers it, when there is one: a list that has lost it was cut back or deleted. */
  newestKept(): { rows: number; head: string } | null;
  /** Period seals (B3): a signed fingerprint of the posted lines of a closed month, kept outside the company file with the checkpoints. */
  loadSeals(): { period: string; fingerprint: string; at: string; genuine: boolean }[];
  saveSeal(period: string, fingerprint: string, at: string): void;
  dropSeal(period: string): void;
  /** Forgets the notes and the keychain's memory of the newest one, but not the month seals: the owner has accepted the file as it stands (a moved file), and fresh notes follow. */
  forgetNotes(): void;
  /** Forgets them all (the company file was deleted, so a new one of the same name starts clean). */
  clear(): void;
};

const KEEP = 60;

/**
 * The signing key lives in the operating-system keychain when there is one (docs/PLAN-ADDENDUM.md B2, SEC-11), so someone who can only reach the data
 * folder cannot sign a new history. A key an earlier version left in the folder is moved into the keychain the first time. With no keychain (tests,
 * the development engine) the key stays in its file as before. The keychain also remembers the newest checkpoint, so deleting or trimming the list
 * is noticed.
 */
export function createCheckpointStore(dataDir: string, file: string, secrets?: SecretStore): CheckpointStore {
  const dir = join(dataDir, 'checkpoints');
  const keyPath = join(dir, 'signing.key');
  const listPath = join(dir, `${file}.json`);
  const KEY_SECRET = 'audit.signing'; // secret-scan:allow (the name of the entry, not a secret)
  const markSecret = `audit.newest.${createHash('sha256').update(file).digest('hex').slice(0, 24)}`;
  const fileKey = () => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (!existsSync(keyPath)) { writeFileSync(keyPath, randomBytes(32).toString('hex'), { mode: 0o600 }); try { chmodSync(keyPath, 0o600); } catch { /* ignore */ } }
    return readFileSync(keyPath, 'utf8').trim();
  };
  const key = () => {
    if (!secrets) return fileKey();
    const have = secrets.get(KEY_SECRET);
    if (have) return have;
    try {
      const fresh = existsSync(keyPath) ? readFileSync(keyPath, 'utf8').trim() : randomBytes(32).toString('hex'); // an old key keeps old checkpoints genuine
      secrets.set(KEY_SECRET, fresh);
      try { rmSync(keyPath, { force: true }); } catch { /* the keychain has it now */ }
      return fresh;
    } catch { return fileKey(); } // no keychain here: the file key, as before
  };
  const sealsPath = join(dir, `${file}.seals.json`);
  const signSeal = (period: string, fp: string, at: string) => createHmac('sha256', key()).update(JSON.stringify(['seal', file, period, fp, at])).digest('hex');
  const readSeals = (): { period: string; fingerprint: string; at: string; mac: string }[] => {
    try { const v = JSON.parse(readFileSync(sealsPath, 'utf8')); return Array.isArray(v) ? v.filter((c) => c && typeof c.period === 'string' && typeof c.fingerprint === 'string' && typeof c.at === 'string' && typeof c.mac === 'string') : []; } catch { return []; }
  };
  const writeSeals = (list: unknown[]) => { mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(`${sealsPath}.tmp`, JSON.stringify(list), { mode: 0o600 }); renameSync(`${sealsPath}.tmp`, sealsPath); };
  const sign = (rows: number, head: string, at: string) => createHmac('sha256', key()).update(JSON.stringify([file, rows, head, at])).digest('hex');
  const read = (): Checkpoint[] => {
    try {
      const v = JSON.parse(readFileSync(listPath, 'utf8'));
      return Array.isArray(v) ? v.filter((c) => c && Number.isInteger(c.rows) && typeof c.head === 'string' && typeof c.at === 'string' && typeof c.mac === 'string') : [];
    } catch { return []; }
  };
  return {
    loadSeals() {
      return readSeals().map((c) => {
        const want = Buffer.from(signSeal(c.period, c.fingerprint, c.at), 'hex'), got = Buffer.from(c.mac, 'hex');
        return { period: c.period, fingerprint: c.fingerprint, at: c.at, genuine: want.length === got.length && timingSafeEqual(want, got) };
      });
    },
    saveSeal(period, fingerprint, at) {
      const list = readSeals().filter((c) => c.period !== period);
      list.push({ period, fingerprint, at, mac: signSeal(period, fingerprint, at) });
      list.sort((a, b) => a.period.localeCompare(b.period));
      writeSeals(list);
    },
    dropSeal(period) { writeSeals(readSeals().filter((c) => c.period !== period)); },
    forgetNotes() { try { rmSync(listPath, { force: true }); } catch { /* ignore */ } try { secrets?.delete(markSecret); } catch { /* ignore */ } },
    clear() { try { rmSync(sealsPath, { force: true }); } catch { /* ignore */ } try { rmSync(listPath, { force: true }); } catch { /* ignore */ } try { secrets?.delete(markSecret); } catch { /* ignore */ } },
    newestKept() {
      try { const raw = secrets?.get(markSecret); const v = raw ? JSON.parse(raw) : null; return v && Number.isInteger(v.rows) && typeof v.head === 'string' ? { rows: v.rows, head: v.head } : null; } catch { return null; }
    },
    load() {
      return read().map((c) => {
        const want = Buffer.from(sign(c.rows, c.head, c.at), 'hex'), got = Buffer.from(c.mac, 'hex');
        return { ...c, genuine: want.length === got.length && timingSafeEqual(want, got) };
      });
    },
    save(rows, head, at) {
      const list = read().filter((c) => c.rows !== rows);
      list.push({ rows, head, at, mac: sign(rows, head, at) });
      list.sort((a, b) => a.rows - b.rows);
      // Keep the first one (it anchors the start), and the most recent ones.
      const kept = list.length > KEEP ? [list[0], ...list.slice(list.length - (KEEP - 1))] : list;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      writeFileSync(`${listPath}.tmp`, JSON.stringify(kept), { mode: 0o600 });
      renameSync(`${listPath}.tmp`, listPath);
      try { const top = kept[kept.length - 1]!; if (secrets && secrets.get(KEY_SECRET)) secrets.set(markSecret, JSON.stringify({ rows: top.rows, head: top.head })); } catch { /* no keychain: nothing to remember it in */ }
    },
  };
}
