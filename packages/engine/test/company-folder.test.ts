// Choosing where a new company is saved: the file goes in the chosen folder, the program remembers it, and a bad folder is refused.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWorkspace } from '../src/workspace.ts';
import { removeDir } from './remove-dir.ts';

const code = (fn: () => unknown) => { try { fn(); return 'no error'; } catch (e: any) { return e.code ?? e.message; } };
const world = (requireApprovedPaths = false) => {
  const root = mkdtempSync(join(tmpdir(), 'books-folder-'));
  const home = join(root, 'home'); const away = join(root, 'away');
  mkdirSync(home); mkdirSync(away);
  const registryPath = join(root, 'ui', 'companies.json');
  const make = () => createWorkspace({ dataDir: home, registryPath, requireApprovedPaths });
  return { root, home, away, registryPath, make, done: (...w: ReturnType<typeof make>[]) => { w.forEach((x) => x.close()); removeDir(root); } };
};

test('a new company is saved in the chosen folder, listed with it, and found again after a restart', () => {
  const { home, away, make, done } = world();
  const ws = make();
  const r = ws.create({ name: 'Away Co', folder: away }) as { file: string; folder: string };
  assert.ok(existsSync(join(away, 'Away Co', r.file)) && !existsSync(join(home, r.file)), 'the company gets a folder of its own, named after it');
  assert.ok(r.folder.endsWith(join('away', 'Away Co')));
  const listed = ws.listFiles().find((f) => f.file === r.file)!;
  assert.equal(listed.missing, false);
  assert.ok(listed.folder.endsWith(join('away', 'Away Co')) && listed.current);
  ws.close();
  const again = make();
  assert.ok(again.listFiles().some((f) => f.file === r.file));
  assert.equal(again.open({ file: r.file }).name, 'Away Co');
  done(again);
});

test('without a folder the company goes in the main folder, and the same name never collides across folders', () => {
  const { home, away, make, done } = world();
  const ws = make();
  const a = ws.create({ name: 'Twin' }) as { file: string; folder: string };
  const b = ws.create({ name: 'Twin', folder: away }) as { file: string; folder: string };
  const c = ws.create({ name: 'Twin', folder: away }) as { file: string; folder: string };
  assert.ok(existsSync(join(home, a.file)), 'with no folder given the file goes straight in the main folder');
  assert.equal(new Set([a.file, b.file, c.file]).size, 3, 'a file name identifies one company everywhere');
  assert.notEqual(b.folder, c.folder, 'two companies with one name do not share a folder');
  assert.ok(c.folder.endsWith('Twin-2'));
  assert.equal(ws.listFiles().length, 3);
  done(ws);
});

test('a folder that is not a usable place is refused and nothing is left behind', () => {
  const { home, away, root, make, done } = world();
  const ws = make();
  writeFileSync(join(root, 'plain.txt'), 'x');
  for (const folder of ['relative/path', join(root, 'nowhere'), join(root, 'plain.txt'), '//server/share', 'C:folder', `${away}\0`, join(home, 'backups'), join(home, 'private'), join(home, 'checkpoints')])
    assert.match(code(() => ws.create({ name: 'Nope', folder })), /bad_folder|validation_failed/, folder);
  assert.equal(ws.listFiles().length, 0);
  assert.equal(readdirSync(away).length, 0, 'no folder is left behind');
  done(ws);
});

test('in the desktop app only a folder picked in the chooser is accepted, and each pick is good for one company', () => {
  const { away, make, done } = world(true);
  const ws = make();
  assert.equal(code(() => ws.create({ name: 'Sneaky', folder: away })), 'path_not_chosen');
  ws.approveFolder(away);
  assert.equal(code(() => ws.create({ name: 'Picked', folder: away })), 'no error');
  assert.equal(code(() => ws.create({ name: 'Again', folder: away })), 'path_not_chosen');
  assert.equal(code(() => ws.create({ name: 'Main folder' })), 'no error', 'the main folder needs no pick');
  done(ws);
});

test('a company on a drive that is not there is listed as unreachable, cannot be opened, and can be taken off the list', () => {
  const { away, make, done } = world();
  const ws = make();
  const r = ws.create({ name: 'Drive Co', folder: away }) as { file: string; folder: string };
  ws.create({ name: 'Other' }); // another company is open now
  ws.closeBackground({ file: r.file }); // the drive company was left open in the background; close it, then the drive goes away
  removeDir(away);
  const f = ws.listFiles().find((x) => x.file === r.file)!;
  assert.equal(f.missing, true);
  assert.equal(code(() => ws.open({ file: r.file })), 'not_found');
  assert.equal(code(() => ws.remove({ file: r.file, confirm: 'wrong' })), 'validation_failed');
  ws.remove({ file: r.file, confirm: r.file });
  assert.ok(!ws.listFiles().some((x) => x.file === r.file));
  done(ws);
});

test('deleting a company kept elsewhere removes its file and its pointer, and keeps a safety copy in backups', () => {
  const { away, make, done } = world();
  const ws = make();
  const r = ws.create({ name: 'Delete Away', folder: away }) as { file: string; folder: string };
  ws.create({ name: 'Open One' });
  ws.closeBackground({ file: r.file });
  const out = ws.remove({ file: r.file, confirm: 'Delete Away' });
  assert.ok(!existsSync(join(away, r.file)) && !existsSync(r.folder), 'the file and its now empty folder are gone');
  assert.ok(existsSync(away), 'the folder it was made in is left alone');
  assert.ok(out.backup && ws.listBackups().some((b) => b.file === out.backup));
  assert.ok(!ws.listFiles().some((x) => x.file === r.file));
  done(ws);
});

test('a damaged or tampered list of companies can only lose pointers: junk entries are ignored, no company is exposed', () => {
  const { home, root, registryPath, make, done } = world();
  mkdirSync(join(root, 'ui'));
  writeFileSync(registryPath, JSON.stringify({ companies: { '../escape.books': '/etc', 'ok.books': 'relative', 'fine.books': 42, 'x.txt': '/tmp' } }));
  const ws = make();
  assert.equal(ws.listFiles().length, 0);
  writeFileSync(registryPath, '{ not json');
  assert.equal(ws.listFiles().length, 0);
  ws.create({ name: 'Still Works' });
  assert.equal(readdirSync(home).filter((f) => f.endsWith('.books')).length, 1);
  done(ws);
});

test('the tamper-detecting checkpoints stay in the program folder, not beside a company kept elsewhere', () => {
  const { home, away, make, done } = world();
  const ws = make();
  const r = ws.create({ name: 'Checkpointed', folder: away }) as { file: string; folder: string };
  assert.ok(!existsSync(join(away, 'checkpoints')));
  assert.ok(existsSync(join(home, 'checkpoints', `${r.file}.json`)));
  done(ws);
});

test('the main folder can be given as the place: the company still gets its own folder inside it, without a pick in the desktop app', () => {
  const { home, make, done } = world(true);
  const ws = make();
  const r = ws.create({ name: 'Home Co', folder: home }) as { file: string; folder: string };
  assert.ok(existsSync(join(home, 'Home Co', r.file)));
  assert.ok(ws.listFiles().some((f) => f.file === r.file && f.folder === join(home, 'Home Co')));
  done(ws);
});

test('a company name that is not a safe folder name is made safe, and never takes a folder the program uses', () => {
  const { home, away, make, done } = world();
  const ws = make();
  const names = { 'A/B: "C"?': 'A B C', '  ..Hidden..  ': 'Hidden', 'CON': 'CON company', 'Backups': 'Backups company', '???': 'Company' } as Record<string, string>;
  for (const [name, folder] of Object.entries(names)) {
    const r = ws.create({ name, folder: home }) as { folder: string };
    assert.equal(r.folder, join(home, folder), name);
  }
  const elsewhere = ws.create({ name: 'Backups', folder: away }) as { folder: string };
  assert.equal(elsewhere.folder, join(realpathSync(away), 'Backups'), 'the program-folder names are only reserved in the main folder');
  assert.ok(existsSync(join(home, 'backups')) && !existsSync(join(home, 'Backups company', 'backups')));
  done(ws);
});
