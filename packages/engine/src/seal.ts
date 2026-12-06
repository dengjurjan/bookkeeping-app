// Wrapping a finished export in a password. The file is "OBX1", a salt, a nonce, the ciphertext and a tag: a key is stretched from the
// password with scrypt and the zip is sealed with AES-256-GCM, so a wrong password or a changed byte is noticed rather than read as junk.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';

const MAGIC = Buffer.from('OBX1');
const KEY = { N: 1 << 15, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };

export function sealExport(bytes: Buffer, password: string): Buffer {
  const salt = randomBytes(16), iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', scryptSync(password, salt, 32, KEY), iv);
  const body = Buffer.concat([c.update(bytes), c.final()]);
  return Buffer.concat([MAGIC, salt, iv, body, c.getAuthTag()]);
}

/** Returns the zip, or null when the password is wrong or the file was changed. */
export function openSealedExport(file: Buffer, password: string): Buffer | null {
  if (file.length < 4 + 16 + 12 + 16 || !file.subarray(0, 4).equals(MAGIC)) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', scryptSync(password, file.subarray(4, 20), 32, KEY), file.subarray(20, 32));
    d.setAuthTag(file.subarray(file.length - 16));
    return Buffer.concat([d.update(file.subarray(32, file.length - 16)), d.final()]);
  } catch { return null; }
}
