// The certificate used while developing: the standalone engine (`npm run engine`) and the development page (`npm run ui`) both use it, so the
// browser, the page's proxy and the engine all agree. It is made once by `npm run dev:trust`, which also asks the computer to trust it.
// The packaged app never uses it: the app makes a new certificate in memory at every start (see tls.ts).
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { X509Certificate } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { fingerprintOf, makeCertificate, type Credentials } from './tls.ts';

export const DEV_CERT_DIR = '.dev-certs';
const KEY = 'dev.key.pem';
const CERT = 'dev.cert.pem';
const HOSTS = ['localhost', '127.0.0.1', '::1'];
/** Two years: operating systems refuse to trust a certificate that someone added themselves if it lasts much longer than this. */
const YEARS = 2;
const RENEW_BEFORE_DAYS = 30;

export const devCertPaths = (root: string) => ({ dir: join(root, DEV_CERT_DIR), key: join(root, DEV_CERT_DIR, KEY), cert: join(root, DEV_CERT_DIR, CERT) });

/** The development certificate, or null when it has not been made yet (or is about to run out). */
export function loadDevCredentials(root: string): Credentials | null {
  const p = devCertPaths(root);
  if (!existsSync(p.key) || !existsSync(p.cert)) return null;
  try {
    const cert = readFileSync(p.cert, 'utf8');
    const expires = new Date(new X509Certificate(cert).validTo);
    if (expires.getTime() - Date.now() < RENEW_BEFORE_DAYS * 86400_000) return null;
    return { key: readFileSync(p.key, 'utf8'), cert, fingerprint: fingerprintOf(cert), expires };
  } catch { return null; }
}

/** Makes the development certificate (and replaces an old one). The key is readable by this user only. */
export function makeDevCredentials(root: string): Credentials {
  const p = devCertPaths(root);
  const c = makeCertificate({ years: YEARS, commonName: 'Books development (this computer)', hosts: HOSTS });
  mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  writeFileSync(p.key, c.key, { mode: 0o600 });
  try { chmodSync(p.key, 0o600); } catch { /* ignore */ }
  writeFileSync(p.cert, c.cert);
  return c;
}

export const DEV_CERT_HELP = 'There is no development certificate yet. Make and trust one once with: npm run dev:trust';

export const DEV_CERT_NAME = 'Books development (this computer)';
type Command = { cmd: string; args: string[] };

/**
 * The commands that make this computer trust (or stop trusting) the development certificate. Only this one certificate is touched, and
 * for this user only. Linux has no single way to do it, so there the answer is null and the person is told what to do.
 */
export function trustCommands(platform: NodeJS.Platform, certPath: string): { add: Command[]; remove: Command[] } | null {
  if (platform === 'darwin') {
    const keychain = join(homedir(), 'Library', 'Keychains', 'login.keychain-db');
    return {
      add: [{ cmd: 'security', args: ['add-trusted-cert', '-r', 'trustRoot', '-p', 'ssl', '-k', keychain, certPath] }],
      remove: [
        { cmd: 'security', args: ['remove-trusted-cert', certPath] },
        { cmd: 'security', args: ['delete-certificate', '-c', DEV_CERT_NAME, keychain] },
      ],
    };
  }
  if (platform === 'win32') {
    return {
      add: [{ cmd: 'certutil', args: ['-user', '-addstore', 'Root', certPath] }],
      remove: [{ cmd: 'certutil', args: ['-user', '-delstore', 'Root', DEV_CERT_NAME] }],
    };
  }
  return null;
}
