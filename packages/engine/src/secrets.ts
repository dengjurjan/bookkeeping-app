// Secrets that belong to this computer, not to a company: the keys for outside AI services. They are kept OUTSIDE every company file, so a
// backup, an export or a company file sent to someone never carries them. On the desktop the operating system's keychain protects them
// (Electron's safeStorage, passed in as `protect`). Without a keychain a secret is REFUSED, never written in plain text (owner's decision,
// 2026-12-14: the server is supported on macOS only, where there is always a keychain). The one plain-file store, `createPlainSecretStore`,
// is for tests and the development engine and says so in its name.
// Nothing here ever returns a secret to a screen: callers get it only inside the engine, at the moment they use it.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ApiError } from './errors.ts';

/** The operating system's way to protect a secret at rest: Electron's safeStorage on the desktop. */
export type Protect = { available: () => boolean; encrypt: (plain: string) => Buffer; decrypt: (cipher: Buffer) => string };
export type SecretStore = {
  /** The secret, or null when there is none, or it was protected by another computer or account and cannot be opened here. */
  get(name: string): string | null;
  set(name: string, value: string): void;
  delete(name: string): void;
  has(name: string): boolean;
  /** How secrets are kept now: under the operating system's protection, or in a private file. */
  protection(): 'keychain' | 'file';
};

type Entry = { p: 'enc' | 'plain'; v: string };
const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;

export function createSecretStore(dir: string, protect?: Protect): SecretStore { return build(dir, protect, false); }
/** DEVELOPMENT AND TESTS ONLY: without a keychain it keeps secrets in a file only the current user can read. Never used by the desktop app. */
export function createPlainSecretStore(dir: string, protect?: Protect): SecretStore { return build(dir, protect, true); }

function build(dir: string, protect: Protect | undefined, allowPlain: boolean): SecretStore {
  const file = join(dir, 'secrets.json');
  const guard = (name: string) => { if (!NAME.test(name)) throw new Error('bad secret name'); };
  const read = (): Record<string, Entry> => {
    try {
      const v = JSON.parse(readFileSync(file, 'utf8')) as Record<string, Entry>;
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  };
  const write = (all: Record<string, Entry>) => {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { chmodSync(dir, 0o700); } catch { /* ignore */ }
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(all), { mode: 0o600 });
    try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
    renameSync(tmp, file);
  };
  const keychain = () => !!protect && protect.available();
  return {
    protection: () => (keychain() ? 'keychain' : 'file'),
    has: (name) => { guard(name); return Object.hasOwn(read(), name); },
    get(name) {
      guard(name);
      const e = read()[name];
      if (!e || typeof e.v !== 'string') return null;
      if (e.p === 'plain') {
        if (allowPlain) return e.v;
        // An entry written plain by an older version: opened once more, and put under the keychain at once when there is one; without one it is not given out.
        if (!keychain()) return null;
        try { const all = read(); all[name] = { p: 'enc', v: protect!.encrypt(e.v).toString('base64') }; write(all); } catch { /* still readable next time */ }
        return e.v;
      }
      if (!protect || !protect.available()) return null;
      try { return protect.decrypt(Buffer.from(e.v, 'base64')); } catch { return null; }
    },
    set(name, value) {
      guard(name);
      if (!value) throw new Error('empty secret');
      if (!keychain() && !allowPlain) throw new ApiError(409, 'no_keychain', 'This computer has no operating-system keychain available, so this secret cannot be kept safely. Nothing was stored.');
      const all = read();
      all[name] = keychain() ? { p: 'enc', v: protect!.encrypt(value).toString('base64') } : { p: 'plain', v: value };
      write(all);
    },
    delete(name) {
      guard(name);
      const all = read();
      if (!Object.hasOwn(all, name)) return;
      delete all[name];
      if (existsSync(file)) write(all);
    },
  };
}
