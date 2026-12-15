// SEC-15 / plan addendum D2: company files, backups and the program's own records are for their owner only, whatever umask started the program,
// and a company kept inside a syncing folder is flagged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { syncedFolderName } from '../src/private-files.ts';
import { removeDir } from './remove-dir.ts';

const mode = (p: string) => statSync(p).mode & 0o777;
const posix = process.platform !== 'win32';
const world = (name = 'books-modes-') => {
  const dir = mkdtempSync(join(tmpdir(), name));
  return { dir, done: (...ws: { close(): void }[]) => { ws.forEach((w) => w.close()); removeDir(dir); } };
};

test('D2: a new company file and everything beside it is owner-only, even with a loose umask', { skip: !posix }, () => {
  const { dir, done } = world();
  const before = process.umask(0o000); // the worst case: everything made would be world-writable
  try {
    const ws = createWorkspace({ dataDir: join(dir, 'Data') });
    const file = ws.create({ name: 'Modes Co' }).file as string;
    const path = join(dir, 'Data', file);
    assert.equal(mode(path), 0o600, 'the company file');
    for (const extra of ['-wal', '-shm']) if (existsSync(path + extra)) assert.equal(mode(path + extra), 0o600, `the ${extra} file`);
    assert.equal(mode(join(dir, 'Data')), 0o700, 'the data folder the program made');
    assert.equal(mode(join(dir, 'Data', 'backups')), 0o700, 'the backups folder');
    const b = ws.backupNow();
    assert.equal(mode(join(dir, 'Data', 'backups', b.file)), 0o600, 'a backup');
    done(ws);
  } finally { process.umask(before); }
});

test('D2: files and folders lying there from an older version are tightened when the program starts', { skip: !posix }, () => {
  const { dir, done } = world();
  const data = join(dir, 'Data');
  const first = createWorkspace({ dataDir: data });
  const file = first.create({ name: 'Old Co' }).file as string;
  const b = first.backupNow();
  first.close();
  chmodSync(join(data, file), 0o644); chmodSync(join(data, 'backups'), 0o755); chmodSync(join(data, 'backups', b.file), 0o644);
  const again = createWorkspace({ dataDir: data });
  assert.equal(mode(join(data, file)), 0o600);
  assert.equal(mode(join(data, 'backups')), 0o700);
  assert.equal(mode(join(data, 'backups', b.file)), 0o600);
  done(again);
});

test('D2: opening a loose company file closes it', { skip: !posix }, () => {
  const { dir, done } = world();
  const data = join(dir, 'Data');
  const ws = createWorkspace({ dataDir: data });
  const file = ws.create({ name: 'Loose Co' }).file as string;
  ws.close();
  chmodSync(join(data, file), 0o666);
  const ws2 = createWorkspace({ dataDir: data });
  ws2.open({ file });
  assert.equal(mode(join(data, file)), 0o600);
  done(ws2);
});

test('D2: a company made in a folder the person chose gets a folder of its own, closed to others', { skip: !posix }, () => {
  const { dir, done } = world();
  const chosen = join(dir, 'chosen'); mkdirSync(chosen, { mode: 0o755 });
  const ws = createWorkspace({ dataDir: join(dir, 'Data') });
  const out = ws.create({ name: 'Elsewhere Co', folder: chosen }) as { file: string };
  const own = readdirSync(chosen).find((n) => n.startsWith('Elsewhere'))!;
  assert.equal(mode(join(chosen, own)), 0o700);
  assert.equal(mode(join(chosen, own, out.file)), 0o600);
  assert.equal(mode(chosen), 0o755, 'the folder the person chose is left as they had it');
  done(ws);
});

test('D2: folders of the syncing services are recognised, ordinary ones are not', () => {
  const yes: [string, string][] = [
    ['/Users/ana/Library/Mobile Documents/com~apple~CloudDocs/Books', 'iCloud Drive'],
    ['/Users/ana/Library/CloudStorage/Dropbox-Work/Books', 'Dropbox'],
    ['/Users/ana/Dropbox/Books', 'Dropbox'],
    ['/Users/ana/Library/CloudStorage/OneDrive-Contoso/Books', 'OneDrive'],
    ['/Users/ana/OneDrive/Books', 'OneDrive'],
    ['/Users/ana/Library/CloudStorage/GoogleDrive-ana@example.com/My Drive/Books', 'Google Drive'],
    ['/Users/ana/Box/Books', 'Box'],
  ];
  for (const [p, name] of yes) assert.equal(syncedFolderName(p), name, p);
  for (const p of ['/Users/ana/Bookkeeping/Data', '/Users/ana/Documents/Books', '/Volumes/Backup/Books', '/Users/ana/Boxes/Books', '/Users/ana/My Dropbox Notes/Books'])
    assert.equal(syncedFolderName(p), null, p);
});

test('D2: the file list and the open company say when the folder is synced', () => {
  const { dir, done } = world();
  const synced = join(dir, 'Dropbox', 'Data');
  const ws = createWorkspace({ dataDir: synced });
  ws.create({ name: 'Cloudy Co' });
  assert.equal((ws.info() as { syncedFolder?: string | null }).syncedFolder, 'Dropbox');
  assert.equal(ws.listFiles()[0].syncedFolder, 'Dropbox');
  done(ws);
  const { dir: d2, done: done2 } = world();
  const plain = createWorkspace({ dataDir: join(d2, 'Data') });
  plain.create({ name: 'Plain Co' });
  assert.equal((plain.info() as { syncedFolder?: string | null }).syncedFolder, null);
  done2(plain);
});
