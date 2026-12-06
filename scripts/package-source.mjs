// Makes a zip of the source to share (for an audit, a contractor, a backup elsewhere). It is built from what git tracks, so company files,
// their backups, secrets and local tools can never be in it. Usage: npm run package:source  ->  ../bookkeeping-source-<commit>.zip
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const git = (...a) => execFileSync('git', a, { cwd: root, encoding: 'utf8' }).trim();
const forbidden = git('ls-files').split('\n').filter((f) => /\.books($|[-.])|\.(pem|p12|pfx|key|cer|keystore)$|(^|\/)\.env(\.|$)/.test(f));
if (forbidden.length) { console.error('Refusing to package: git tracks files that must never be shared:\n  ' + forbidden.join('\n  ')); process.exit(1); }
if (git('status', '--porcelain')) console.log('Note: uncommitted changes are not in the package. Commit first to include them.');
const out = join(root, '..', `bookkeeping-source-${git('rev-parse', '--short', 'HEAD')}.zip`);
git('archive', '--format=zip', '-o', out, 'HEAD');
console.log(`Wrote ${out}`);
