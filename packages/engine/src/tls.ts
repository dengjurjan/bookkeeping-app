// Everything the engine says is said over TLS, including to the app's own window on the same computer. This file makes the certificates,
// builds the servers and gives the clients (the desktop shell, the development proxy, the tests) a way to trust exactly one certificate.
// There is no setting that turns encryption off: the engine itself refuses a request that did not arrive over TLS (see isSecure, used by
// server.ts), whatever created the server.
import forge from 'node-forge';
import { createServer, Agent, type Server } from 'node:https';
import { X509Certificate, createHash, generateKeyPairSync, randomBytes } from 'node:crypto';
import { checkServerIdentity, type PeerCertificate, type TLSSocket } from 'node:tls';
import type { IncomingMessage, RequestListener } from 'node:http';

export type Credentials = {
  /** private key, PEM. Never logged, never sent anywhere. */
  key: string;
  /** the certificate, PEM (public). */
  cert: string;
  /** SHA-256 of the certificate, lower-case hex. What a client pins. */
  fingerprint: string;
  /** when it stops being valid */
  expires: Date;
};

export type CertificateOptions = {
  /** how long it lasts */
  years: number;
  /** the name inside the certificate (not used to find the server) */
  commonName: string;
  /** every name and address a client may use to reach it: DNS names and IP addresses */
  hosts: string[];
  /** RSA key size; 2048 by default */
  bits?: number;
  /** When it counts as made (default: now). Tests use it to make a certificate that has already expired. */
  from?: Date;
  /** The random bytes the serial number is made from. Tests use it to try the awkward first bytes; nothing else should set it. */
  serialSource?: Buffer;
};

/**
 * A certificate serial number as the hex text node-forge writes out: 16 random bytes whose first byte is kept between 0x40 and 0x7f.
 * Then the number is positive without a padding byte and is written in its shortest form. The padding byte matters: forge writes the text
 * as it is, so a serial that began 00 00 (one time in 256) was written with a redundant zero and Node refused the whole certificate
 * ("illegal padding"), which made turning the server on fail now and then.
 */
export function certificateSerial(source: Buffer = randomBytes(16)): string {
  if (source.length !== 16) throw new Error('A serial number is made from 16 bytes');
  const b = Buffer.from(source);
  b[0] = 0x40 | (b[0] & 0x3f);
  return b.toString('hex');
}

const isIp = (h: string) => /^\d{1,3}(\.\d{1,3}){3}$/.test(h) || h.includes(':');

/** The SHA-256 of a certificate (PEM or DER), as lower-case hex with no colons. */
export function fingerprintOf(cert: string | Buffer): string {
  const der = typeof cert === 'string' ? new X509Certificate(cert).raw : cert;
  return createHash('sha256').update(der).digest('hex');
}

/**
 * Makes a self-signed certificate for a server. The key pair is made by Node's own crypto (fast, native); node-forge is used only to
 * write and sign the certificate, never to check anything. The certificate is not a certificate authority, so even a computer that trusts
 * it as the only trusted certificate cannot use it to vouch for any other address.
 */
export function makeCertificate(o: CertificateOptions): Credentials {
  if (!(o.years > 0 && o.years <= 10)) throw new Error('A certificate lasts between a day and 10 years');
  if (o.hosts.length === 0) throw new Error('A certificate needs at least one name or address');
  const { privateKey: pem } = generateKeyPairSync('rsa', { modulusLength: o.bits ?? 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
  const priv = forge.pki.privateKeyFromPem(pem);
  const cert = forge.pki.createCertificate();
  cert.publicKey = forge.pki.setRsaPublicKey(priv.n, priv.e);
  cert.serialNumber = certificateSerial(o.serialSource); // positive, in its shortest form, unique, 126 bits
  const now = (o.from ?? new Date()).getTime();
  cert.validity.notBefore = new Date(now - 10 * 60_000); // a clock that is a little slow must still accept it
  const expires = new Date(now + o.years * 365.25 * 24 * 3600_000);
  cert.validity.notAfter = expires;
  const subject = [{ name: 'commonName', value: o.commonName }, { name: 'organizationName', value: 'Bookkeeping' }];
  cert.setSubject(subject);
  cert.setIssuer(subject);
  cert.setExtensions([
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true, critical: true },
    { name: 'extKeyUsage', serverAuth: true },
    { name: 'subjectAltName', altNames: o.hosts.map((h) => (isIp(h) ? { type: 7, ip: h } : { type: 2, value: h })) },
    { name: 'subjectKeyIdentifier' },
  ]);
  cert.sign(priv, forge.md.sha256.create());
  const certPem = forge.pki.certificateToPem(cert);
  return { key: pem, cert: certPem, fingerprint: fingerprintOf(certPem), expires };
}

/** The certificate for the engine on this computer's own loopback address: made fresh at every start and kept in memory only. */
export function makeLoopbackCertificate(): Credentials {
  return makeCertificate({ years: 2, commonName: 'Bookkeeping engine (this computer)', hosts: ['127.0.0.1', 'localhost', '::1'] });
}

/** True when the request arrived over TLS. The engine answers nothing else. */
export function isSecure(req: IncomingMessage): boolean {
  return (req.socket as TLSSocket).encrypted === true;
}

/** An HTTPS server: TLS 1.2 or later, nothing older. The only way this program makes a server for the engine. */
export function createSecureServer(creds: Pick<Credentials, 'key' | 'cert'>, handler: RequestListener, opts: { handshakeTimeoutMs?: number } = {}): Server {
  return createServer({ key: creds.key, cert: creds.cert, minVersion: 'TLSv1.2', ...(opts.handshakeTimeoutMs ? { handshakeTimeout: opts.handshakeTimeoutMs } : {}) }, handler);
}

/**
 * An agent that talks to one server and nothing else: the certificate it presents must be this exact one (the fingerprint is compared,
 * not just the signature), and its name must match the address used. A clever certificate for the same address from anyone else is refused.
 */
export function pinnedAgent(cert: string, opts: { keepAlive?: boolean } = {}): Agent {
  const wanted = fingerprintOf(cert);
  return new Agent({
    ca: cert,
    keepAlive: opts.keepAlive ?? true,
    minVersion: 'TLSv1.2',
    checkServerIdentity: (host: string, peer: PeerCertificate) => {
      if (!peer.raw || fingerprintOf(peer.raw) !== wanted) return new Error('This is not the server that was expected: its certificate is different.');
      return checkServerIdentity(host, peer);
    },
  });
}

/**
 * What the desktop window decides about a certificate: for the engine's own address the answer is "accept" only for the one certificate
 * made at this start (compared by fingerprint), "refuse" for any other certificate, however valid it looks; for every other address
 * it has no opinion ("default"), so the usual checks apply. Kept here, apart from Electron, so it can be tested.
 */
export function judgeEngineCertificate(hostname: string, certPem: string, pinnedFingerprint: string): 'accept' | 'refuse' | 'default' {
  if (hostname !== '127.0.0.1') return 'default';
  try { return pinnedFingerprint !== '' && fingerprintOf(certPem) === pinnedFingerprint ? 'accept' : 'refuse'; } catch { return 'refuse'; }
}
