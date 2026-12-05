// An unsigned Mac build still needs a valid seal, or macOS refuses to start it (changing the safety switches in the program breaks the old seal).
// This re-seals it with an "ad hoc" signature, which proves nothing about who made it but keeps the files consistent.
// When a real signing identity is used, electron-builder has already signed it properly and this does nothing.
const { execFileSync } = require('node:child_process');
const { join } = require('node:path');
exports.default = async function afterSign(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const signed = !!(context.packager.config.mac && context.packager.config.mac.identity);
  if (signed) return;
  const app = join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  console.log(`  • re-sealed the unsigned build with an ad hoc signature: ${app}`);
};
