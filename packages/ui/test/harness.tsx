// What every UI test starts from: the real engine running in this process on a temporary folder, with the page's own `fetch('/api/…')` calls
// sent to it over TLS. So a screen is tested against the engine's real answers, not against a stand-in: a screen that asks for something the
// engine refuses fails here, the way it would for a person. (The fake browser itself is in dom.ts.)
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';

const g = globalThis as Record<string, unknown>;
/** Loaded by path, not by name, so the bundler leaves the engine alone (it runs as it is, with its native database module). */
const engineSrc = new URL('../../engine/src/', import.meta.url).pathname;
const engineTest = new URL('../../engine/test/', import.meta.url).pathname;
const load = async (p: string) => import(/* @vite-ignore */ p);

// Tests run side by side, so a screen can take longer than Testing Library's default second to appear. Waiting longer never hides a failure: a missing screen still fails, just later.
import { configure } from '@testing-library/react';
configure({ asyncUtilTimeout: 10_000 });

export type Engine = { dir: string; port: number; workspace: any; close: () => Promise<void> };

/** An engine on a fresh folder. `seed` makes the first company (and so the Administrator) before the screens start. */
export async function startEngine(seed?: (ws: any) => void, appOptions: Record<string, unknown> = {}): Promise<Engine> {
  const { createWorkspace } = await load(engineSrc + 'workspace.ts');
  const { createApp } = await load(engineSrc + 'server.ts');
  const secure = await load(engineTest + 'secure.ts');
  const dir = mkdtempSync(join(tmpdir(), 'books-ui-'));
  const workspace = createWorkspace({ dataDir: dir });
  seed?.(workspace);
  const server = secure.createServer(createApp(workspace, { withoutSecret: true, ...appOptions }));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const port = (server.address() as AddressInfo).port;
  const realFetch = secure.fetch as (u: string, i?: unknown) => Promise<Response>;
  g.fetch = (input: unknown, init?: unknown) => {
    const path = String(input);
    return realFetch(path.startsWith('/') ? `https://127.0.0.1:${port}${path}` : path, init);
  };
  return { dir, port, workspace, close: async () => { server.closeAllConnections?.(); await new Promise<void>((r) => server.close(() => r())); try { workspace.close(); } catch { /* already closed */ } rmSync(dir, { recursive: true, force: true }); } };
}

export const ADMIN = { username: 'admin', firstName: 'Test', lastName: 'Admin', password: 'ui test phrase of words 52' };
