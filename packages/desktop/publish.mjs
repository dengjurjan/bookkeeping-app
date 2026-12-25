// Copies a release into the folder your update web server serves. Usage: npm run desktop:publish
// The folder is BOOKS_UPDATE_DIR (for example a mounted network share). The files are checked against latest-mac.yml first, and
// latest-mac.yml is copied last, so an installed copy is never told about a version whose files are not all there yet.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FEED = 'latest-mac.yml';
const sha512 = (file) => createHash('sha512').update(readFileSync(file)).digest('base64');

export function publishUpdate(from, to) {
  if (!existsSync(to) || !statSync(to).isDirectory()) throw new Error(`The update folder ${to} is not there. Connect the share first.`);
  const feed = readFileSync(join(from, FEED), 'utf8');
  const listed = [...feed.matchAll(/^\s*- url: (.+)\r?\n\s*sha512: (.+?)\s*$/gm)].map((m) => ({ name: m[1].trim(), hash: m[2] }));
  if (!listed.length) throw new Error(`${FEED} names no files.`);
  const names = [];
  for (const { name, hash } of listed) {
    if (name !== basename(name)) throw new Error(`${FEED} names a path, not a file: ${name}`);
    const file = join(from, name);
    // a disk image stapled after the build no longer matches; the Mac updater only downloads the zip, which must
    if (name.endsWith('.zip') && sha512(file) !== hash) throw new Error(`${name} does not match ${FEED}. Build again.`);
    names.push(name);
    if (existsSync(`${file}.blockmap`)) names.push(`${name}.blockmap`);
  }
  if (!names.some((n) => n.endsWith('.zip'))) throw new Error(`${FEED} has no zip, which the Mac updater needs.`);
  for (const name of names) copyFileSync(join(from, name), join(to, name));
  const part = join(to, `${FEED}.part`);
  copyFileSync(join(from, FEED), part);
  renameSync(part, join(to, FEED));
  return [...names, FEED];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const release = join(dirname(fileURLToPath(import.meta.url)), 'release');
  const to = process.env.BOOKS_UPDATE_DIR;
  if (!to) { console.error('Set BOOKS_UPDATE_DIR to the folder your update server serves.'); process.exit(1); }
  try { for (const name of publishUpdate(release, to)) console.log('published ' + name); }
  catch (e) { console.error(e.message); process.exit(1); }
}
