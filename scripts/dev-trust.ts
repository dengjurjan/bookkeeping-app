// Makes the development certificate (once) and asks this computer to trust it, so the browser, the development page and the standalone
// engine can talk over TLS while you work. Only this one certificate is added, for this user only, after you confirm.
//   npm run dev:trust        make it (if needed) and trust it
//   npm run dev:untrust      stop trusting it and delete it from the trust list
// The packaged app does not use this: it makes its own certificate in memory at every start.
import { spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEV_CERT_NAME, devCertPaths, loadDevCredentials, makeDevCredentials, trustCommands } from '../packages/engine/src/dev-cert.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const remove = process.argv.includes('--remove');
const yes = process.argv.includes('--yes');
const paths = devCertPaths(root);
const cmds = trustCommands(process.platform, paths.cert);

const run = (c: { cmd: string; args: string[] }) => {
  console.log(`  > ${c.cmd} ${c.args.join(' ')}`);
  return spawnSync(c.cmd, c.args, { stdio: 'inherit' }).status === 0;
};

if (!remove) {
  const had = loadDevCredentials(root);
  const creds = had ?? makeDevCredentials(root);
  console.log(`${had ? 'The development certificate is in place' : 'Made a development certificate'}: ${paths.cert}`);
  console.log(`  fingerprint ${creds.fingerprint}\n  valid until ${creds.expires.toISOString().slice(0, 10)}, for localhost, 127.0.0.1 and ::1 only. It cannot vouch for any other site.`);
}

if (!cmds) {
  console.log(`\nThis system has no single way to trust a certificate. ${remove ? 'Remove' : 'Add'} ${paths.cert} ${remove ? 'from' : 'to'} your browser's or system's trusted certificates yourself.`);
  process.exit(0);
}

const steps = remove ? cmds.remove : cmds.add;
console.log(`\nThis will ${remove ? 'stop trusting and remove' : 'trust'} "${DEV_CERT_NAME}" for your user account:`);
for (const s of steps) console.log(`  ${s.cmd} ${s.args.join(' ')}`);
if (!yes) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question('Go ahead? (y/N) ')).trim().toLowerCase();
  rl.close();
  if (answer !== 'y' && answer !== 'yes') { console.log('Nothing was changed on this computer (the certificate file was left as it is).'); process.exit(0); }
}
let ok = true;
for (const s of steps) ok = run(s) && ok;
console.log(ok ? `\nDone. ${remove ? 'The certificate is no longer trusted.' : 'Restart the engine and the development page.'}` : '\nA step did not finish. Read the message above; nothing else was changed.');
process.exit(ok ? 0 : 1);
