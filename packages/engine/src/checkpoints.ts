// Audit-trail checkpoints kept OUTSIDE the company file (V11). The audit trail inside the file is a hash chain, which shows accidental damage
// and clumsy edits but cannot stop someone who can write to the file from cutting off its end or rebuilding it. So now and then the engine
// writes down "after N records the chain ended with this fingerprint" in the program's own data folder, signed with a key that also lives
// outside the company file. The health check then proves the file still contains those exact records.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Checkpoint = { rows: number; head: string; at: string; mac: string };
export type CheckpointStore = {
  /** Every checkpoint, oldest first, each marked with whether its signature still holds. */
  load(): (Checkpoint & { genuine: boolean })[];
  save(rows: number, head: string, at: string): void;
  /** Forgets them all (the company file was deleted, so a new one of the same name starts clean). */
  clear(): void;
};

const KEEP = 60;

export function createCheckpointStore(dataDir: string, file: string): CheckpointStore {
  const dir = join(dataDir, 'checkpoints');
  const keyPath = join(dir, 'signing.key');
  const listPath = join(dir, `${file}.json`);
  const key = () => {
    mkdirSync(dir, { recursive: true });
    if (!existsSync(keyPath)) { writeFileSync(keyPath, randomBytes(32).toString('hex'), { mode: 0o600 }); try { chmodSync(keyPath, 0o600); } catch { /* ignore */ } }
    return readFileSync(keyPath, 'utf8').trim();
  };
  const sign = (rows: number, head: string, at: string) => createHmac('sha256', key()).update(JSON.stringify([file, rows, head, at])).digest('hex');
  const read = (): Checkpoint[] => {
    try {
      const v = JSON.parse(readFileSync(listPath, 'utf8'));
      return Array.isArray(v) ? v.filter((c) => c && Number.isInteger(c.rows) && typeof c.head === 'string' && typeof c.at === 'string' && typeof c.mac === 'string') : [];
    } catch { return []; }
  };
  return {
    clear() { try { rmSync(listPath, { force: true }); } catch { /* ignore */ } },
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
      mkdirSync(dir, { recursive: true });
      writeFileSync(`${listPath}.tmp`, JSON.stringify(kept));
      renameSync(`${listPath}.tmp`, listPath);
    },
  };
}
