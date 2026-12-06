import { chmodSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

/**
 * The secret the standalone (development) engine requires on every request. It is made fresh each time the engine starts and written to a
 * file only this user can read, where the development screen's proxy picks it up. BOOKS_SECRET overrides it for setups that pass it themselves.
 * Without it, anything on this computer that can reach the port could act as the automatic user.
 */
export function engineSecret(file: string, env: Record<string, string | undefined> = process.env): string {
  const given = env.BOOKS_SECRET?.trim();
  if (given) {
    if (given.length < 32) throw new Error('BOOKS_SECRET must be at least 32 characters.');
    return given;
  }
  const secret = randomBytes(32).toString('hex');
  writeFileSync(file, secret + '\n', { mode: 0o600 });
  chmodSync(file, 0o600); // a file that already existed keeps its old mode otherwise
  return secret;
}
