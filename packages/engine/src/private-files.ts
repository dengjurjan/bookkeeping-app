// SEC-15 / plan addendum D2: the books are private to the person who owns them. Files are made readable by their owner only (0600) and the folders
// the program makes for them closed to everybody else (0700), whatever the umask of the program that started it. On Windows these modes mean
// nothing (a profile folder is protected by its permissions), so nothing is done there.
import { chmodSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';

const posix = () => process.platform !== 'win32';

/** Owner-only read and write. Quiet when the place cannot take modes (a network share, an exFAT disk): the file is still made. */
export function ownerOnlyFile(path: string): void {
  if (!posix()) return;
  try { chmodSync(path, 0o600); } catch { /* the volume has no modes */ }
}

export function ownerOnlyDir(path: string): void {
  if (!posix()) return;
  try { chmodSync(path, 0o700); } catch { /* the volume has no modes */ }
}

/** The company file with the files SQLite keeps beside it while it is open. */
export function ownerOnlyDatabase(path: string): void {
  ownerOnlyFile(path);
  for (const extra of ['-wal', '-shm', '-journal']) if (existsSync(path + extra)) ownerOnlyFile(path + extra);
}

/** Tightens what is already lying in a folder, one level deep: files to 0600, the folder to 0700. Used once on the program's own folders. */
export function tightenFolder(dir: string): void {
  if (!posix() || !existsSync(dir)) return;
  ownerOnlyDir(dir);
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return; }
  for (const n of names) {
    const p = join(dir, n);
    try { if (statSync(p).isFile()) ownerOnlyFile(p); } catch { /* gone meanwhile */ }
  }
}

/**
 * The name of the file-syncing service whose folder a path is inside, or null. A synced folder copies the books to somebody's servers and to
 * other computers, outside this program's control. Recognised by the folder names those services use (iCloud Drive, Dropbox, OneDrive, Google
 * Drive, Box, and the macOS "CloudStorage" folder they all use now). The Desktop and Documents folders can also be synced by iCloud
 * ("Desktop & Documents Folders"); that is a setting of the operating system and is not visible from the path, so it is not detected.
 */
export function syncedFolderName(path: string): string | null {
  const parts = path.split(sep === '\\' ? /[\\/]/ : '/').map((p) => p.toLowerCase());
  for (const p of parts) {
    if (p === 'mobile documents' || p === 'icloud drive' || p === 'iclouddrive' || p.startsWith('com~apple~clouddocs')) return 'iCloud Drive';
    if (p === 'dropbox' || p.startsWith('dropbox-') || p.startsWith('dropbox (')) return 'Dropbox';
    if (p === 'onedrive' || p.startsWith('onedrive-') || p.startsWith('onedrive -')) return 'OneDrive';
    if (p === 'google drive' || p === 'googledrive' || p.startsWith('googledrive-') || p === 'my drive') return 'Google Drive';
    if (p === 'box' || p.startsWith('box-') || p === 'box sync') return 'Box';
  }
  return null;
}
