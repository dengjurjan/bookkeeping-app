// Refuses commits that contain keys, passwords, tokens or credential files. It runs in three places: as the git pre-commit hook
// (staged files only), in CI (every tracked file), and by hand:  node scripts/check-secrets.ts [--all]
// A line that is a deliberate fake (a test password, a documented example) can carry the marker  secret-scan:allow  to pass.
// Test folders may hold fake passwords without the marker (they are all test values), but are still checked for real key shapes and forbidden files.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export type Finding = { file: string; line: number; rule: string };

/** Files that must never be committed, whatever they contain. */
const FORBIDDEN_FILES: [RegExp, string][] = [
  [/(^|\/)\.env(\..*)?$/, 'environment file (.env)'],
  [/\.(pem|p12|pfx|key|cer|keystore|jks|mobileprovision)$/i, 'key or certificate file'],
  [/(^|\/)id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/, 'SSH key'],
  [/(^|\/)(\.npmrc|\.netrc|credentials(\.json)?|service-account.*\.json)$/i, 'credentials file'],
  [/\.books(-wal|-shm)?$/i, 'company data file'],
  [/(^|\/)\.claude\/settings\.local\.json$/, 'local assistant settings'],
];

/** Content that is a secret by its shape alone. */
const SECRET_SHAPES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----/, 'private key'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key id'],
  [/\b(ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/, 'GitHub token'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/, 'Slack token'],
  [/\bsk-(ant-|proj-)?[A-Za-z0-9_-]{24,}/, 'API key (sk-…)'],
  [/\bAIza[0-9A-Za-z_-]{35}\b/, 'Google API key'],
  [/\b(sk|rk|pk)_live_[0-9A-Za-z]{16,}/, 'live payment key'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/, 'JSON web token'],
  [/[a-z][a-z0-9+.-]*:\/\/[^\s/:@'"]+:[^\s/@'"]{3,}@[^\s'"]+/i, 'URL with a password in it'],
];

/** A secret-sounding name given a literal value (a quoted string, four or more characters, no spaces). Values read from elsewhere (variables, env) do not match. */
const NAMED_LITERAL = /\b[A-Za-z_]*(password|passphrase|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|auth[_-]?token|bearer)["']?\s*[:=]\s*(["'`])([^"'`\s$]{4,})\2/i;
/** Values that are plainly not secrets: empty-ish, placeholders, form field labels. */
const PLACEHOLDER = /^(x{3,}|\*{3,}|\.{3,}|<.*>|your[-_ ].*|changeme|example|placeholder|password|string|text|none|null|undefined)$/i;

const ALLOW = 'secret-scan:allow';
const SKIP_CONTENT = /(^|\/)package-lock\.json$|\.(png|jpe?g|gif|ico|icns|pdf|zip|dmg|woff2?|ttf)$/i;

const TEST_DIR = /(^|\/)(test|tests)\//;

export function scanText(file: string, text: string): Finding[] {
  const out: Finding[] = [];
  const inTests = TEST_DIR.test(file);
  text.split('\n').forEach((line, i) => {
    if (line.includes(ALLOW)) return;
    for (const [re, rule] of SECRET_SHAPES) if (re.test(line)) out.push({ file, line: i + 1, rule });
    const m = inTests ? null : NAMED_LITERAL.exec(line);
    if (m && !PLACEHOLDER.test(m[3]!)) out.push({ file, line: i + 1, rule: `literal value for “${m[1]}”` });
  });
  return out;
}

export function scanFileName(file: string): Finding[] {
  for (const [re, rule] of FORBIDDEN_FILES) if (re.test(file)) return [{ file, line: 0, rule }];
  return [];
}

const git = (...args: string[]) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });

function run(all: boolean): number {
  const files = all
    ? git('ls-files', '-z').split('\0').filter(Boolean)
    : git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z').split('\0').filter(Boolean);
  const found: Finding[] = [];
  for (const f of files) {
    found.push(...scanFileName(f));
    if (SKIP_CONTENT.test(f)) continue;
    let text: string;
    try { text = all ? readFileSync(f, 'utf8') : git('show', `:${f}`); } catch { continue; }
    if (text.includes('\0')) continue; // binary
    found.push(...scanText(f, text));
  }
  if (!found.length) { console.log(`Secret check: ${files.length} file(s) clean.`); return 0; }
  console.error('\nSecret check FAILED. Nothing was committed.\n');
  for (const f of found) console.error(`  ${f.file}${f.line ? `:${f.line}` : ''}  ${f.rule}`);
  console.error(`\nRemove the secret and read it from the environment instead. If a line is a deliberate fake (a test value), add the marker "${ALLOW}" to that line.\n`);
  return 1;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) process.exit(run(process.argv.includes('--all')));
