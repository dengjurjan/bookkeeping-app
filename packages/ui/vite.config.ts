import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

/**
 * Everything is encrypted, in development too: this page is served over https, and so is the engine behind the proxy. Both use the
 * development certificate that `npm run dev:trust` makes once (see packages/engine/src/dev-cert.ts). The proxy trusts that exact certificate.
 */
const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (name: string) => { try { return readFileSync(`${root}.dev-certs/${name}`, 'utf8'); } catch { throw new Error('There is no development certificate yet. Make and trust one once with: npm run dev:trust'); } };

/** The secret the standalone engine made when it started (see packages/engine/src/secret.ts): added to every request the page sends through this proxy. */
const target = process.env.BOOKS_API ?? 'https://127.0.0.1:4000';
const secretFile = fileURLToPath(new URL(`../../.engine-secret-${new URL(target).port || '4000'}`, import.meta.url));
const engineSecret = () => { try { return process.env.BOOKS_SECRET?.trim() || readFileSync(secretFile, 'utf8').trim(); } catch { return ''; } };

export default defineConfig(({ command }) => {
  // Only the dev server needs the certificate; a production build (the desktop packaging) must not.
  if (command !== 'serve') return { plugins: [react()], resolve: { alias: { '@shared': fileURLToPath(new URL('../shared/src', import.meta.url)) } } };
  const https = { key: read('dev.key.pem'), cert: read('dev.cert.pem') };
  return {
  plugins: [react()],
  resolve: { alias: { '@shared': fileURLToPath(new URL('../shared/src', import.meta.url)) } },
  // changeOrigin must stay false: the engine only accepts requests whose Origin matches the Host the browser used.
  // secure stays true, with only the development certificate as the trusted one: the proxy will not talk to a different engine.
  server: { port: 5173, https, proxy: { '/api': { target, changeOrigin: false, secure: true, ca: https.cert,
    configure: (proxy) => { proxy.on('proxyReq', (req) => { const s = engineSecret(); if (s) req.setHeader('x-books-secret', s); }); } } } },
};
});
