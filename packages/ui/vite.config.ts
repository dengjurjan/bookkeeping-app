import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

/** The secret the standalone engine made when it started (see packages/engine/src/secret.ts): added to every request the page sends through this proxy. */
const target = process.env.BOOKS_API ?? 'http://127.0.0.1:4000';
const secretFile = fileURLToPath(new URL(`../../.engine-secret-${new URL(target).port || '4000'}`, import.meta.url));
const engineSecret = () => { try { return process.env.BOOKS_SECRET?.trim() || readFileSync(secretFile, 'utf8').trim(); } catch { return ''; } };

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@shared': fileURLToPath(new URL('../shared/src', import.meta.url)) } },
  // changeOrigin must stay false: the engine only accepts requests whose Origin matches the Host the browser used.
  server: { port: 5173, proxy: { '/api': { target, changeOrigin: false,
    configure: (proxy) => { proxy.on('proxyReq', (req) => { const s = engineSecret(); if (s) req.setHeader('x-books-secret', s); }); } } } },
});
