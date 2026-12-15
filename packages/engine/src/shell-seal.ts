// SEC-19 / plan addendum D4: shell.json (the desktop's own settings file) names the server a client computer connects to and the certificate it
// trusts. Any program running as the same user can rewrite a plain file, so those four values are signed with a key kept in the keychain (the
// same store as the device credential): a rewritten file does not match its signature and is ignored.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { SecretStore } from './secrets.ts';

export type HubTarget = { host: string; port: number; fingerprint: string; deviceId: string };
const KEY = 'shell.seal';
// Length-prefixed fields, so no value can run into the next one (a host ending in a port-like text cannot pose as a different host and port).
const canon = (h: HubTarget) => [h.host, String(h.port), h.fingerprint, h.deviceId].map((v) => `${v.length}:${v}`).join('|');

function keyOf(secrets: SecretStore, create: boolean): Buffer | null {
  const have = secrets.get(KEY);
  if (have && /^[0-9a-f]{64}$/.test(have)) return Buffer.from(have, 'hex');
  if (!create) return null;
  const fresh = randomBytes(32);
  secrets.set(KEY, fresh.toString('hex'));
  return fresh;
}

/** The signature to keep beside the target. Makes the key the first time. */
export function sealHub(secrets: SecretStore, hub: HubTarget): string {
  return createHmac('sha256', keyOf(secrets, true)!).update(canon(hub)).digest('hex');
}

/**
 * ok: the signature matches. unsigned: there is none (a pairing made before signatures existed). tampered: there is one and it does not match,
 * or the key it was made with is gone, so it cannot be told apart from a rewrite.
 */
export function checkHub(secrets: SecretStore, hub: HubTarget, seal: unknown): 'ok' | 'unsigned' | 'tampered' {
  if (seal === undefined || seal === null || seal === '') return 'unsigned';
  if (typeof seal !== 'string' || !/^[0-9a-f]{64}$/.test(seal)) return 'tampered';
  const key = keyOf(secrets, false);
  if (!key) return 'tampered';
  const want = createHmac('sha256', key).update(canon(hub)).digest();
  return timingSafeEqual(want, Buffer.from(seal, 'hex')) ? 'ok' : 'tampered';
}
