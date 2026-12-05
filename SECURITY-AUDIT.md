# Security audit: findings to fix

Reviewed as an attacker with local access to the machine (another program, another user account, a malicious web page in the
user's browser) and as a signed-in person with too few rights. Reviewed: the HTTP engine, sign-in and sessions, permissions on every
route, file handling, the Electron shell, the screens. Probe scripts live in the session scratchpad; each "Proved" line below was run
against a real engine, not only read in the code. Status below: each finding says FIXED (with the test that pins it in `packages/engine/test/security-fixes.test.ts`), or what is deliberately left.

Severity: **High** = fix before anyone else uses the app. **Medium** = fix before release. **Low** = hardening.

## High

**S1. Out of the box there is no authentication at all.** A new company has a password-less owner and automatic sign-in on, so a

> **Status: FIXED (engine, shell, test). The shell makes a random 256-bit secret every launch and adds it to every request its own window makes, below the page's scripts; the engine refuses every request without it (constant-time compare), including static files and with automatic sign-in on. Left: the standalone dev engine (`node server.ts`, port 4000) has no secret on purpose, because it is for development with test data only; a first-run nudge to set an owner password is not built (the secret closes the hole; the password remains the way to protect a shared computer).**
request with no token acts as the owner. Any other program on the computer (or another user account on a shared machine) can read
everything, change anything and download the whole company (`GET /api/export/full`). The desktop picks a random port, but a port is
easy to find (`lsof`, `netstat`); the dev engine is always port 4000. *Proved:* no token -> `GET /api/users` 200, `GET /api/export/full` 200.
Fix: a random per-launch secret created by the shell, required on every request (the window gets it through a header or SameSite=Strict
cookie set by the shell, never in a URL); first run makes the person set an owner password and offers file encryption; automatic
sign-in is then a per-device convenience that still needs the secret.

**S2. The "choose a company file" routes need no sign-in and are not limited to the owner.** `GET /api/company`, `/api/company/files`,

> **Status: FIXED. Once someone is signed in (token or automatic) listing, opening and creating company files need `files.manage`; company info shows only name and encryption state to anyone else (no folder path). At the sign-in screen the chooser still works, and each file asks for its own sign-in. Wrong passwords for an encrypted file lock that file (5 tries, then 1, 5, 15 minutes).**
`POST /api/company/new`, `POST /api/company/open` are public. *Proved* with sign-in required: no token -> files and company names listed;
no token -> `company/new` closes the open company, and every signed-in person's token stops working (401); no token -> `company/open`
switches back. So any local program can log everyone out, create unlimited files, switch the books under a person's hands, and
guess the password of an encrypted file at full speed (nothing throttles `open`). `GET /api/company` also reveals the data folder path.
Fix: these need the S1 secret; while a company is open, switching or creating needs a signed-in person with `files.manage`; throttle
and log failed file-password attempts; do not return the folder path to anyone but the shell.

## Medium

**S3. The developer log endpoint has no permission check and holds full responses.** `GET /api/dev/log` returns the last 100 requests

> **Status: FIXED. Owner only (`settings.manage`); csv text, file contents and secrets are redacted. Left: it is still on by default in the standalone dev engine, off in the packaged app.**
and responses to any signed-in role. *Proved:* a viewer reads the owner's `/api/users` response (and everything else the owner
fetched). The standalone engine always starts with the log on (`devLog: true`). Fix: owner only, off unless `BOOKS_DEV_LOG=1`, never
in a packaged build (already off there), and redact more than keys named password or token.

**S4. A deeply nested JSON body crashes the dev engine.** *Proved:* a 1 MB body of `[[[[...` makes `redact()` recurse until the stack

> **Status: FIXED. `redact` has a depth limit and arrays are cut; tested with the log on and off.**
overflows, outside any try/catch, and the whole process exits. (A packaged build has the log off and survived the same body with a 422,
and the shell swallows uncaught errors; see S12.) Fix: depth limit in `redact`, a try/catch around logging, and no log of bodies that fail to parse.

**S5. Sign-in lockout can be used against the owner, and it reveals which usernames exist.** Five wrong passwords lock that account for

> **Status: FIXED. Real and unknown names lock identically, each lock longer than the last (1, 2, 4... up to 15 min), a program-wide limit of 30 failures a minute, nothing hashed while locked, failed sign-ins of real people are in the audit trail. Trade-off kept on purpose: a lock still stops the right password too (otherwise guessing could continue through it), so someone who keeps guessing can keep an account waiting, but never learns anything and pays the same delay as everyone else.**
60 seconds. *Proved:* after five guesses the real user answers `429 locked` even when given the right password, while an unknown name answers
`401 bad_credentials`, so (a) anyone can keep the owner locked out by guessing once a minute, and (b) the different answer confirms the
username. There is also no global throttle: 30 guesses at unknown names were all answered, each costing a full password hash (CPU
exhaustion). Fix: answer the same for locked, wrong and unknown; count failures per name AND per source with growing delays; keep a
correct password working during a lock only through a delay, not a refusal; log failed sign-ins in the audit trail (today only the lock is logged).

**S6. Passwords are only checked for length 8, and the file password is the real wall.** The encrypted file uses SQLCipher 4 settings

> **Status: FIXED. 12 or more characters, no trivial patterns or common passwords, no username inside it, for people and for company files; the screens say so. Existing shorter passwords still sign in until changed.**
(good), but anyone who copies the file (backups folder, cloud sync, stolen laptop) can guess offline, so a short guessable password is
the weakest link. No strength check, no breach check, no hint. Fix: minimum 12 (or a strength meter that refuses the weak), refuse
common passwords, say plainly in the screen that this password cannot be recovered.

**S7. Company files and backups are plaintext by default**, in the user's Documents folder, and backups copy the file as it is

> **Status: FIXED in the screens (the engine keeps encryption optional, so tests and the sample company stay simple): new companies are protected by default and creating one needs a password unless the box is unticked with a warning; the Company page shows a red warning while the file is not encrypted. Left: keeping backups out of cloud-synced folders is advice only.**
(encrypted only if the company is). Fix: offer encryption at company creation (default on for new companies), warn on the Company
page when a plaintext backup exists, keep backups out of folders that sync to the cloud unless encrypted.

**S8. "Import a backup" takes any absolute path from the request body.** `POST /api/company/backups/import { path }` copies any `.books`

> **Status: FIXED. Network and device paths are refused; in the desktop app a path is accepted only if the shell's own file chooser just returned it (each once).**
file readable by the engine into the backups folder, from any program that can reach the engine (owner-level). On Windows a UNC path such as
`\\attacker\share\x.books` passes the "absolute" check and makes the engine open a network connection (credential leak). Fix: only accept
a path that the shell's own file chooser returned (one-time token), refuse `\\` and `//` prefixes and device paths, and copy through a
file handle opened once.

## Low and hardening

**S9. A malformed percent sign in a backup name returns 500 and prints a stack.** `GET /api/company/backups/%E0%A4%A`. Wrap the decode, return 404/422.

> **Status: FIXED.**

**S10. The audit trail is append-only but not tamper-evident.** Triggers stop updates and deletes through the engine, but someone with the

> **Status: FIXED. Migration 12: every audit record carries a SHA-256 chained to the one before; the database refuses a record without a fingerprint; the health check re-reads the chain and names the first broken record. Sign-outs, failed sign-ins and refused requests are recorded. Left: someone with the file can rebuild the whole chain from scratch, so the chain head shown by the health check should be noted somewhere safe now and then (not automated yet); records before migration 12 are kept but unchained.**
file can drop a trigger and rewrite history undetected. Fix: a hash chain (each row carries the hash of the previous row and its own
content, checked by the health check) and an export of the chain head with every backup. Also log: failed sign-ins, denied actions (403), sign-outs.

**S11. Sessions:** fixed 12 hours, no idle timeout, expired sessions are removed only when someone signs in, no list of active sessions

> **Status: FIXED. Idle sign-ins end after two hours (12 in all); expired ones are removed at sign-in; My profile lists where you are signed in and ends every other place; an owner can end anyone's.**
or "sign out everywhere" (a password change does sign the person out everywhere, which is right).

**S12. The shell keeps running after an uncaught error** (`process.on('uncaughtException')` only logs). After an unknown failure the books

> **Status: FIXED in the shell (not testable without Electron): an unexpected error makes a backup, tells the person, and restarts the app.**
may be in an unknown state. Fix: log, make an automatic backup, tell the person, and restart the engine.

**S13. Roles are coarse.** A bookkeeper can create, post and void anything, and nobody approves anything (no separation of duties).

> **Status: PARTLY FIXED. New right `data.export` (owner, bookkeeper) is needed for every CSV export; viewers can still read screens. Left on purpose as a product feature, not a patch: approvals and separation of duties (e.g. a second person approves voids and period closes), to be built when more than one person works in a company.**
A viewer can export every table as CSV (only the full export is owner-only): decide if that is intended; if not, make exports need a
separate right. Add an approval step for voiding posted documents and for closing periods if more than one person will use a company.

**S14. Builds are unsigned** (macOS `identity: null`, hardened runtime off). Fuses and asar integrity are already set, which is good.

> **Status: NEEDS THE PERSON WHO SHIPS: signing and notarizing need their certificates (see PLAN.md, Shipping). Done now: the updater refuses downgrades and pre-releases.**
Before shipping: sign and notarize, and make the updater accept only signed releases from the company's own address.

**S15. Database rule errors reach the screen with the database's own wording** (`409 database_rule`). It never contains data, but it names

> **Status: FIXED. Raw SQLite messages are replaced by a general one; the books' own plain-worded safeguards are shown as written.**
internals. Map each trigger to a plain message and return a generic one for the rest.

**S16. CSP allows inline styles** (`style-src 'unsafe-inline'`, needed by React inline `style=`). Scripts, framing, forms, base and outside

> **Status: FIXED. `style-src 'self'; style-src-attr 'unsafe-inline'`: inline style blocks are refused, only style attributes are allowed.**
connections are already blocked, so the risk is small; move to hashed or class-based styles when convenient.

## Checked and found solid (keep the tests that pin these)

Only `127.0.0.1` is bound; the Host check blocks DNS rebinding; any cross-origin request is refused whatever the address or method
(foreign, `null`, look-alike origins all 403); bodies must be JSON; every write route refuses a viewer (a test reads the route list from
the source so a new route cannot be forgotten); everything needs a token once sign-in is required (except S2); passwords are scrypt with
a per-user salt and constant-time compare; session tokens are 256 random bits stored only as a hash; changing a password or role ends
that person's sessions; the last owner cannot be removed; every SQL statement with a built-in name uses constants, values are always
bound; uploads are type-listed, size-limited, sniffed by content, stored in the file and downloaded as attachments with `nosniff`;
spreadsheet formula text is neutralized on export; file names cannot leave the company folder; downloads cannot break out of a header;
the Electron window is sandboxed with context isolation, no Node, no permissions, no outside requests, no navigation away, and the
burned-in fuses are set; posted entries, the audit trail and closed years are protected by database triggers.
