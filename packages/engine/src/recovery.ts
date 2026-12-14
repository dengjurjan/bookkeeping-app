// The recovery seed: a random code the Administrator is shown once and must keep (printed or written down). It is the only way back in after the
// Administrator password is forgotten, and, unlike a reset by an administrator, it also opens the encrypted company files.
//
// How: a key pair is made. The private half is stored locked with the seed (so only the seed opens it); the public half is stored in the clear.
// Whenever a company file gets its password the password is also sealed with the public half, which needs no seed and so can happen at any time.
// With the seed, the private half opens, the file passwords are unsealed, and everything is re-keyed to the new password.
// The seed itself is never stored anywhere on this computer.
import { constants, createPrivateKey, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes, type KeyObject } from 'node:crypto';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; // 32 symbols, so one random byte maps evenly (byte & 31); no 0/1/8/9 to misread
export const SEED_LENGTH = 32; // 32 symbols x 5 bits = 160 bits

/** A new seed, written in eight groups of four: ABCD-EFGH-... */
export function newSeed(): string {
  const b = randomBytes(SEED_LENGTH);
  let s = '';
  for (let i = 0; i < SEED_LENGTH; i++) s += ALPHABET[b[i]! & 31];
  return s.match(/.{4}/g)!.join('-');
}
/** What was typed, reduced to the symbols a seed is made of (case, spaces and dashes do not matter), or null when it cannot be a seed. */
export function normalizeSeed(typed: string): string | null {
  const s = typed.toUpperCase().replace(/[\s-]/g, '');
  return s.length === SEED_LENGTH && [...s].every((c) => ALPHABET.includes(c)) ? s : null;
}

export type Recovery = { publicKey: string; privateKey: string; wraps: Record<string, string> };

export function createRecovery(seed: string): Recovery {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 3072,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: normalizeSeed(seed) ?? seed },
  });
  return { publicKey, privateKey, wraps: {} };
}
export function seal(rec: Recovery, secret: string): string {
  return publicEncrypt({ key: rec.publicKey, oaepHash: 'sha256', padding: constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(secret, 'utf8')).toString('base64');
}
/** The private key, opened with the seed; throws when the seed is not the one this was made with. */
export function openWith(rec: Recovery, seed: string): KeyObject {
  return createPrivateKey({ key: rec.privateKey, format: 'pem', passphrase: seed });
}
export function unseal(key: KeyObject, sealed: string): string {
  return privateDecrypt({ key, oaepHash: 'sha256', padding: constants.RSA_PKCS1_OAEP_PADDING }, Buffer.from(sealed, 'base64')).toString('utf8');
}
