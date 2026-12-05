import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@shared': fileURLToPath(new URL('../shared/src', import.meta.url)) } },
  // changeOrigin must stay false: the engine only accepts requests whose Origin matches the Host the browser used.
  server: { port: 5173, proxy: { '/api': { target: process.env.BOOKS_API ?? 'http://127.0.0.1:4000', changeOrigin: false } } },
});
