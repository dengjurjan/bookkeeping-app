# Plan addendum: correct, bring up to speed, close the gaps, prevent unauthorized actions

Date: 2026-12-14. Companion to `PLAN.md`. It changes nothing in the plan by itself; it is the work order that follows from reading the plan against the code and attacking the code. Nothing here is built yet unless a line says so.

## 0. How this was made, and how far to trust it

- **Plan side.** `PLAN.md` (all sections), `SECURITY-AUDIT.md`, `AUDIT-STATUS.md`, `docs/HUB-AND-SPOKE-PLAN.md`, `docs/NETWORK.md`, `docs/MAIL-INTAKE-*.md`, and the earlier row-by-row audit `docs/PLAN-VS-CODE.md` with its tables in `docs/plan-vs-code/` (about 480 rows).
- **Code side.** Three read-only reviews of the code (access control and route gating; data, mail, hub, tax and supply chain; every use of SQL). Nothing was run and nothing was edited by the reviews.
- **Evidence labels.** **[V]** = I re-read the code myself and the finding holds. **[R]** = reported by a reviewer from reading, not yet reproduced. Every [R] must be reproduced by a failing test before it is fixed (the rule of this project: a failing test first, then the fix). Two claims by the reviewers were wrong and are corrected in 3.4.
- **"Both bindings".** I read this as the two analyses you asked for: the plan side (sections 1 and 2) and the code side (sections 3 and 4). Tell me if you meant something else.

---

## 1. Original requirements against what exists

The contract is `PLAN.md` section 1 (vision and three principles), section 6 (v1 scope), the decisions log (39 rows), section 15 (mail intake) and your later standing rules. The standing rules are part of the requirements:

1. Trust at every layer: every rule in the database, the engine, the screen mirror, the health check and a test. Quality over speed.
2. The tax return must conform to IRS, Treasury and other legal rules; never show an unverified or partial figure as correct.
3. No real personal files or values in any repository.
4. Nothing runs on GitHub unless you ask; workflows are manual; never publish a draft release.
5. No guessing; ask at a fork; ask questions one at a time.

### 1.1 Where the code does not match what was promised

| # | Promise (plan) | What exists | Kind |
|---|---|---|---|
| D1 | Decision 15, section 6: PDF and Excel report export | CSV only; PDF only for invoices; no Excel writer | built (MI-83) |
| D2 | Decision 8: cash basis labeled "not GAAP"; toggle for reports | Label not shown; cash basis covers the income statement only (KP-8) | label built (MI-84); balance sheet and equity statement built (MI-85); drill-down on cash figures and refusal of a basis a report lacks built (MI-100); cash flow and sales tax stay accrual only until the owner decides the tax rules |
| D3 | Decision 21 and section 4: per-device number blocks, sync-ready numbering | Numbers are `MAX(number)+1` under triggers; no sequence table; sync (decision 20) cannot start without it | dropped by owner 2026-12-15 (MI-86): server alone numbers documents, no sync |
| D4 | Decision 26: update rollback; signed installers | Backup before migration built; no rollback; installers unsigned, arm64 only; Windows and Linux configured, never run | partial |
| D5 | Decision 28: all UI text in language files | Text is in the screens | contradicted |
| D6 | Decision 38: logo is a setting | Name and accent colour only | built (MI-87) |
| D7 | Decision 39: WCAG AA | Helpers and ARIA only; no contrast measurement, no screen-reader test | unverified |
| D8 | Section 3: query-builder layer; screens use the shared validation schemas | Raw SQL; the screens do not import the schemas (the engine re-validates) | contradicted, now explained in 4 |
| D9 | Section 4 data model (void as status, deposits table, old and new values in the change log) | Void is a reversing entry; a deposit is an unapplied payment; the change log keeps a JSON detail | differs |
| D10 | Section 12: every rule enforced in the database too | Closed for reversals, line updates, period reopen, fiscal start by migration 37 (MI-73). KP-1 and the draft-with-document-source gap remain | partial |
| D11 | Decisions 5 and 34: bank import comes after v1 | Built early (CSV and PDF, matching); OFX built (MI-88) | built early |
| D12 | Decision 13: desktop signs in as owner | Optional and off after the wizard; start-up Administrator login instead (MI-71) | changed on purpose |
| D13 | Mail 15.3 rights (connector approves a document for outside AI; viewers see captured documents; connector cannot disconnect) | Connector can disconnect and request an access change; viewers are refused documents (matches MI-48); owner or bookkeeper presses "Ask" | owner decision pending (3 differences) |
| D14 | Mail MI-8 document-type detector, MI-10 link-in-body invoices, MI-36 sender confirm, MI-37 timer restart, MI-39 personal starter chart, MI-59 routing number masking | MI-8, MI-10 and MI-39 built (MI-109); invoice matching and launch at login built (MI-109). MI-36, MI-37 and MI-59 not built here (only the IBAN is masked) | partly built |
| D15 | Tax: Business income, Investments & gifts, State return, readers, OCR, filed forms | Business income and Investments & gifts steps built (MI-74, MI-75); the rest not built | in progress |
| D16 | Parameter packs verified | 2025 verified for A1 and A2 only; A3 (reconcile to a filed return), A4 (independent calculator), A5 (CPA review) not done; 2026 pack provisional | open |
| D17 | Plan text is a true record | Fixed on 2026-12-14 (sections 2.1 to 2.3). One new wrong sentence found by this review: see 3.4 | corrected |

### 1.2 Owner decisions already taken (do not reopen)

- Deferred: make `release.yml` manual-only (it also starts on a pushed `v*` tag). Waits for your word. Section 6, phase C asks to bring it forward because of SEC-12.
- Dropped: foreign currency in mail (MI-11).
- Opt-in keychain per file for open at start (MI-72).
- Agreed order: database gaps and tests, plan text, tax stage 5 starting with Business income, then mail gaps.

---

## 2. Catalogue of what is left

### 2.1 Left behind (promised, silently not done)

- Report PDF and Excel export; OFX import; language files; logo setting; update rollback; number blocks; "not GAAP" label; accessibility proof (D1 to D7).
- Mail: MI-8, MI-10, MI-36, MI-37, MI-39, MI-59; invoice linking in phase 5 (receipts only); launch at login; measured extraction accuracy on your real documents; a real sign-in test with a personal and a work Microsoft account; a shared mail package.
- Tests that do not exist: UI (0 tests, about 10,450 lines), desktop shell behaviour in a real run, native helpers, build scripts, Microsoft Graph against the real service (fake only).
- Windows and Linux builds, Intel Mac build, signing and notarisation.
- The beta with real books (KP-11).
- Sales tax rate lookup (optional improvement in section 13).
- `package:source` never run outside the sandbox; bank PDF table extraction still synchronous (also SEC-9).

### 2.2 Deferred or dropped (decided)

See 1.2, plus the later phases of the roadmap (bank reconciliation proper, cloud and SQL Server, fixed assets, inventory, payroll, multi-currency, extra languages) and section 16, the background service. Nothing in those phases exists.

### 2.3 Known problems (section 13 plus found since)

| ID | Problem | State |
|---|---|---|
| KP-1 | Raw database access can defeat the safeguards (rewrite posted data, restore the safeguards). Health check compares trigger names, not bodies; posted data is not hashed; backups only as trustworthy as their source | open; audit chain and signed checkpoints exist but the key sits beside the data (SEC-11) |
| KP-1b | A draft can be replaced by a draft with a document source and then posted without a document; only the health check sees it | open |
| KP-2, KP-2b | Receivables or payables posted by hand before the sub-ledgers cannot be moved onto customers or vendors | yes: opening invoices/bills go against Opening balance equity (MI-89); a hand-posted balance is moved onto customers or vendors by one action with a before/after proof (MI-106) |
| KP-3 | Invoice PDFs: standard fonts, no Unicode | fixed for Latin, Greek, Cyrillic (MI-90); CJK, Arabic, Hebrew, Indic not covered by owner's choice |
| KP-4 | Bad debt written off directly; no allowance | allowance method built (MI-91); sales tax on written-off invoices still not recovered |
| KP-5 | Aging only as of today | fixed (MI-92): the engine already worked out earlier days; the web routes, CSV, PDF and Excel exports and both screens now take the date, and a date that is not real is refused |
| KP-6 to KP-9 | Missing features of M4 to M7 (statements, recurring invoices, discounts, bill attachments, opening balance equity, recurring timer, and others) | open; KP-6: date format on screens done (MI-93), customer statements done (MI-94), line discounts on invoices and credit memos done (MI-95), tax-inclusive prices done (MI-96), emailing invoices and statements as drafts done (MI-97; real Microsoft check waits for Phase G), recurring invoices already existed (M7), several currencies skipped by the owner's decision, the rest open; KP-7: recurring bills and bill attachments already existed (M7), bill write-offs done (MI-98), bank-only payment accounts and check printing from a bill payment done (MI-99), the rest (recoverable input tax, 1099 reporting, batch or standalone checks) open; KP-9: opening balances done (MI-89), CSV import of payments, vendor payments, sales tax rates, credit memos and vendor credits done (MI-101); opt-in recurring timer (off by default, per file, signed as the system) and files chosen when a draft is made done (MI-102); scanning or reading attached files not built, the plan does not define it (MI-102 lists the options); import of a full export into a new company not built, it needs a design decision (MI-101) |
| KP-10 | No Windows, Linux or Intel Mac builds run, update path untested; web version and desktop app can open the same file at once | partly open |
| KP-11 | Beta with real books; dev tool advisories; no screen reader test; random runs only test what the harness knows | open |
| KP-12 | A reversed draft line stays "drafted"; matching is exact amount, same account, 30 days; statement original is a BLOB in the row | part A done (MI-103): reversed lines flagged and releasable, matching rules that only suggest, statement files in the full export; part B done (MI-104): full bank reconciliation (opening balance chain, frozen finished ones, undo of the latest only, cleared entries cannot be reversed or voided, report and CSV, health check 47); open: matching to manual entries, rules for vendors or customers, reconciling card accounts |
| LP-1 | Stale error toast after a wrong recovery seed | done (MI-80) |
| LP-2 | "Cannot reach the engine" toast on the Tax page in the desktop app, once, never reproduced | not reproduced; a reading is asked again once (MI-105) |
| LP-3 | No screen to create a recovery seed after the Administrator exists | done (MI-80, `new-seed.test.ts`) |
| LP-4 | "New" menu in a return file shows Books items | done (MI-80), UI test added (MI-105) |
| LP-5 | `.DS_Store` tracked in `packages/desktop`; old `.engine-secret-*` files in the project folder | nothing tracked; `.engine-secret-*` ignored by git and left (MI-105) |
| LP-6 | Desktop app is the build from `836ffcd`: it lacks the mail monitor, open at start and migration 37 | rebuild needed |

---

## 3. The code attacked

### 3.1 Defences that hold (keep their tests)

- The shell's per-launch secret and constant-time check before every route; exact Host and Origin checks; TLS 1.2 or later with the certificate pinned by the window.
- The network gate: a device credential first, `/api/company/*`, `/api/hub/*`, `/api/devices*`, `/api/dev/*` refused on the network, no automatic user over the network.
- Sessions: 256-bit tokens stored as hashes, 12 hours or 2 idle, bound to the device, ended on password or role change, no fallback to the automatic user on a bad token.
- Sign-in throttle that treats real and unknown names alike; file names that cannot carry a path; network and device paths refused; paths in the desktop app only from the shell's own chooser.
- Writes in the service all call `requirePerm` (sampled widely); exports need `data.export`; CSV formulas neutralised; full export excludes users, sessions, mail and secrets tables.
- Mail: HTML sanitised then shown in an empty-sandbox iframe with no network; attachments typed by magic bytes; nothing fetched from a link in a body (no server-side request path); AI answers validated, drafts only, human starts every read; tokens never in the file or export (test exists since MI-73).
- Hub pairing: the code is bound to the certificate in both directions; single use; burns after 5 wrong tries.
- Electron: context isolation, sandbox, no node integration, five narrow calls, navigation and window-open blocked, permissions denied, fuses set, no downgrade updates.
- SQL: see 4.

### 3.2 Findings, ranked

Ranking is by what an attacker gains, then by how easy it is. "Who" says who could do it today. All paths are under `packages/engine/src` unless stated.

**High priority (close before any second computer is connected or any outside person is given access)**

| ID | Finding | Evidence |
|---|---|---|
| SEC-1 | **The start-up Administrator login is a screen gate; authority in one company is enough to act on another.** `appLogin` returns a name and keeps no state. `files.manage` is checked against the user of the currently open company, not the target file, so an owner of any one company can open, delete, restore or download backups of any other company on the machine (the `backups/` folder is shared). A company with automatic sign-in still on is reachable by anything carrying the shell secret. | [R] `workspace.ts:189,265,391-420,456,489`; `server.ts:851-883`. The gate structure was read by me [V]; the cross-company effect is not yet reproduced |
| SEC-2 | **The secret store falls back to a plaintext file** (0600) when there is no keychain, and holds the AI keys, mail refresh tokens, the hub TLS private key and the device credential. `get` returns a plaintext entry even when a keychain exists. On Linux the keychain can be a fixed-key "basic text" backend and still report available. | [V] `secrets.ts:40-58` (set writes `plain` when no keychain; get returns `plain` unconditionally); Linux backend [R] `desktop/src/main.ts:57,125` |
| SEC-3 | **A full export is plaintext unless a password is typed, even when the company file is encrypted**, and it is reachable from a network device holding `files.manage`. One click defeats file encryption. | [R] `dataio.ts:306-347`, `server.ts:649` |
| SEC-4 | **File-password guess oracles without a throttle**: `autoUnlock`, `setPassword`, `removePassword` compare against the in-memory key with no lock or counter (`open` and `restore` have both). A signed-in person who does not know the file password can guess at full speed; a right guess lets them strip or change the encryption. | [V] `workspace.ts:537-548,570-580` |
| SEC-5 | **No step-up for account-takeover actions.** An owner session can set another user's password, create an owner, change roles, run a full export, change encryption or enable open at start with no password re-entry. A stolen or left-open session lasts up to 12 hours (2 idle). | [R] `service.ts:1140,1161,1188-1206`; `dataio.ts:306` |
| SEC-6 | **Tax routes skip the mail rules.** `taxDocument` returns the bytes of a mail document with only `read`, bypassing the role, connector and held/rejected rules of `getCaptureFile`; `/api/tax/export` needs no `data.export`; `readAttachment` allows any `read`. | [V] `tax.ts:142-151`; [R] `server.ts:327-328`, `productivity.ts:141` |
| SEC-7 | **A restored or imported `.books` file is trusted.** `trusted_schema` and defensive mode are not set; the health check compares trigger names only, so a file from a third party can carry weakened or extra triggers, views and its own users (this is KP-1 arriving through the front door). | [V] no `trusted_schema` or defensive pragma in `db.ts`; [R] `service.ts:1793`, `workspace.ts:459-479` |

**Medium**

| ID | Finding | Evidence |
|---|---|---|
| SEC-8 | Trusted-sender auto release depends on the `From` header; no check that the message passed authentication. A spoofed trusted vendor skips the hold. (A draft is still only a draft, and new bank details need confirmation, so this is a gap, not a hole.) | [R] `mail.ts:504-520`, `mail-graph.ts:144,234,249` |
| SEC-9 | Synchronous PDF and OCR calls can freeze the whole engine for 30 seconds or more per request (every window and every connected computer). Worker limits cap the JavaScript heap only, not a decompression bomb. | [R] `pdf-text.ts:26-46`, `bank.ts:89`, `bill-scan.ts:84`, `ocr.ts:119`, `ai-suggest.ts:118` |
| SEC-10 | Administrator, recovery seed and file throttles are weaker than the user login: fixed 5 tries per 30 seconds, no escalation, and all counters reset when the program restarts. The program-wide 30-a-minute limit lets one local client lock everybody out. | [R] `workspace.ts:53,250-263,294`; `service.ts:940-946` |
| SEC-11 | Tamper evidence does not stop someone with write access: the checkpoint signing key lives beside the data and the audit chain is an unkeyed SHA-256. | [R] `checkpoints.ts:20-28`, `service.ts:176-195` |
| SEC-12 | Supply chain: actions pinned by tag not commit; signing secrets in scope of a step that runs dependency scripts; `release.yml` also starts on `v*` tags; no proof of branch or tag protection; the release guard runs inside `pack.mjs`, not as its own required step; installers unsigned so an update's integrity is only the checksum on the same host. | [R] `.github/workflows/release.yml`, `desktop/electron-builder.yml`, `desktop/pack.mjs` (the guard call there is [V]) |
| SEC-13 | `carriesSecret` fails open: with no secret configured every request passes. The desktop and standalone entries pass one, but any new caller of `createApp` that forgets it exposes the engine. | [V] `server.ts:169-173` |
| SEC-14 | Environment variables redirect trust in a packaged build: `BOOKS_OCR_BIN` (executed), `BOOKS_ANTHROPIC_URL` and `BOOKS_OPENAI_URL` (where the API key is sent, http allowed), `BOOKS_DATA_DIR`, `BOOKS_PORT_FILE`. | [V] `ocr.ts:25`, `ai-cloud.ts:22`; the rest [R] |
| SEC-15 | Data files and backups depend on the umask: `.books` files, automatic backups, checkpoints (only `private/` is 0700); the data folder may be inside a synced folder. | [R] `auto-backup.ts:119` and others |
| SEC-16 | Raw error text can leak: any message matching words like "cannot be" or "constraint" is passed to the screen; one error shows a folder path before sign-in. | [R] `server.ts:973-978`, `workspace.ts:211` |

**Low**

| ID | Finding |
|---|---|
| SEC-17 | Standalone server builds the workspace without `requireApprovedPaths`, so import and new-company accept any absolute path (dev and standalone only). [R] `server.ts:1016`, `workspace.ts:114,434` |
| SEC-18 | File-chooser approvals never expire and are not tied to a caller. [R] `workspace.ts:55-58,625` |
| SEC-19 | `shell.json` (spoke host, port and pinned fingerprint) is a plain file a same-user write can repoint; the blob popup does not turn devtools off; `chrome-extension:` and `devtools:` requests are allowed in production. [R] `desktop/src/main.ts:46-54,186,220` |
| SEC-20 | Large bodies are parsed before the session is checked on the paired-device path; failures are not throttled per device. [R] `server.ts:905`, `service.ts:937` |
| SEC-21 | Join-code source map can be evicted (cap 500); code characters use modulo (negligible bias). [R] `hub.ts:139-152` |
| SEC-22 | A viewer holding the mail `connector` flag can organise a mailbox. By design (MI-33) but outside "viewer is read-only". [R] `mail.ts:140-150` |
| SEC-23 | The UI keeps every company's token in `sessionStorage`; no way to exploit it was found (no `innerHTML`, strict CSP). Acceptable; keep it that way with a test (see 5.3). |
| SEC-24 | On the loopback path, a linked company with automatic sign-in is read without its own token. By design; the toggle should say so. [R] `server.ts:271-279` |
| SEC-25 | An imported backup is accepted if it looks like 4096-byte pages; junk is refused at restore. Record its hash in the audit log. [R] `workspace.ts:446-447` |

### 3.3 How the defences could still be circumvented (the attack paths, in plain words)

1. **Walk through the side door.** The strongest defences guard the front (shell secret, sign-in, network gate). The weak side is anything the *engine does for a signed-in person on a different file*: open, restore, delete, back up (SEC-1), full export (SEC-3), tax reads that skip rights (SEC-6).
2. **Use the person, not the password.** A left-open or stolen owner session can create a second owner and take everything (SEC-5). Step-up closes it.
3. **Guess where nobody counts.** The file password can be guessed through three routes that never count misses (SEC-4); the Administrator and seed counters forget on restart (SEC-10).
4. **Bring your own file.** A crafted backup is trusted (SEC-7). Raw access to a file defeats the triggers (KP-1) because nothing signs the data (SEC-11).
5. **Read what is lying around.** Plaintext fallback secrets (SEC-2), unencrypted full exports (SEC-3), files readable under a loose umask (SEC-15).
6. **Poison the update path.** Unsigned installers plus tag-pinned actions (SEC-12).
7. **Freeze everyone.** One hostile PDF blocks the engine thread (SEC-9).

### 3.4 Corrections to the reviewers and to the plan

- A reviewer said "frozen migration checksums is a convention, not code". **Wrong**: `FROZEN_MIGRATION_CHECKSUMS` in `test/safeguards.test.ts` pins every migration's text (37 of them).
- Both claims in `PLAN.md` that now need a note: section 9's risk row says "minimal DB-level logic, query builder" while decision 18 and section 12 require triggers in the database. The two cannot both be literally true (see 4).
- Section "Security audit" says all findings are "fixed or consciously deferred". This review adds SEC-1 to SEC-25. The old S1 to S16 remain valid.

---

## 4. Why there is raw SQL

**Short answer.** The plan never decided it; it happened, and the plan recorded the result without a reason (section 2.1: "No query-builder layer (raw SQL)"). Section 3 drew a box "query builder, e.g. Kysely" and decision 19 wanted one SQLite and SQL Server test suite, the only thing that argues for a builder. What the code actually chose is a thin wrapper (`Db`: `exec` and `prepare().run/get/all`) over the SQLCipher driver (`better-sqlite3-multiple-ciphers`), because Node's built-in SQLite cannot encrypt (decision 22; PLAN.md around line 259).

**The reasons that can be defended from the plan** (decide whether to adopt them as the recorded reason):
1. Decision 18 and section 12: the second line of defence is triggers and constraints that hold even against raw SQL, `INSERT OR REPLACE` and `DELETE`. That is DDL and no query builder models it; the schema had to be hand-written SQL anyway.
2. Migrations are frozen SQL strings with a checksum test (so a reviewed migration cannot be silently edited).
3. `PRAGMA recursive_triggers = ON` and the cipher key pragmas are driver-level statements.
4. Per-company SQLite files and decimal amounts as scaled integers fit simple prepared statements.

**What the reviewer found.** About 700 prepared statements across the engine, none in the desktop or UI packages. Every value that reaches SQL text is a constant or an in-code allow-list; every user value is a bound parameter. No injectable statement was found. SQL-injection probes exist in `security.test.ts`.

**What to harden anyway (cheap):**
- `sqlQuote` hand-quotes the file key, rekey and `VACUUM INTO` path because SQLite cannot bind them. Pass the key as hex (`x'...'`) so nothing needs escaping, and add the missing test: open and rekey a file with a password such as `a'b"c;--` and a path containing a quote.
- `reports.ts` `inList` interpolates quoted literals: switch to bound placeholders.
- `sales.ts` and `payables.ts` select table names by `kind` from fixed maps: add a runtime `Object.hasOwn` guard at each entry point so a hostile `kind` fails with a clear 422, not a SQL error.
- Add a test that scans the engine source and fails on any `${` inside `prepare(` or `exec(` that is not on a short allow-list of reviewed constants.
- Record the decision (below, section 5 item P1).

---

## 5. The work: what to build, in order

Every item follows the project rule: a failing test first (database, engine, screen mirror, health check where it applies), then the fix, then the plan row. Nothing here is committed or run on GitHub without your word.

### Phase A. Close unauthorized-action paths (blocks everything that exposes the app to a second person or computer)

| Item | Work | Done when |
|---|---|---|
| A1 (SEC-1) | Make the engine, not the screen, the Administrator gate. `appLogin` issues a short-lived server-side "Administrator verified" state. While an Administrator exists, `files` listing, `open`, `new`, `restore`, `remove`, backup list, download and import require it. Opening a company with automatic sign-in on requires it as well. Filter backups by the current company unless Administrator. | A test as owner of company A fails to open, delete, restore or download company B or its backups; a test with no Administrator proof fails to open any file |
| A2 (SEC-4, SEC-10) | Route `autoUnlock`, `setPassword`, `removePassword` through the same lock and miss counter as `open`. Escalate the Administrator and seed locks (60 s, 5 min, 15 min). Persist counters and lock rounds across restarts. | Guessing through any of the three routes locks; a restart does not reset a lock |
| A3 (SEC-5) | Step-up: re-enter the caller's own password (audited) to create or promote an owner, reset another person's password, full export, change or remove file encryption, enable open at start. | Each action refuses without the password, with a plain message; screen mirrored |
| A4 (SEC-2) | The secret store refuses to write when there is no real keychain (the pattern `workspace.ts` already uses for file passwords), unless the owner opts in per secret with a warning. Refuse Linux "basic text". Migrate existing `plain` entries when a keychain appears; stop returning `plain` when a keychain exists. | Test with a fake keychain absent: set fails; present: plain entries are re-encrypted |
| A5 (SEC-3) | Full export of an encrypted company, or from the network channel, requires a password. Warn clearly otherwise. | Test: encrypted file plus no password refuses |
| A6 (SEC-6) | `taxDocument` for `kind: 'mail'` goes through the same checks as `getCaptureFile`; `/api/tax/export` needs `data.export`; decide whether `readAttachment` needs `data.export` (owner decision, 6.2). | Viewer test per route |
| A7 (SEC-13, SEC-14) | `createApp` requires a secret (an explicit test-only flag allows none); packaged builds ignore the `BOOKS_*` overrides and require https for AI base URLs. | Test: no secret throws; packaged flag ignores overrides |
| A8 (SEC-16, SEC-17, SEC-18) | Allow-list the engine's own safeguard messages (an error class instead of a pattern); require approved paths in the standalone server; expire chooser approvals after 60 s. | Tests for each |
| A9 | A route inventory test: every route is listed with its required right and on-network behaviour, and the test fails when a route exists without an entry. This is the structural "prevent unauthorized actions" control (see 5.3). | Adding a route without an entry fails the suite |

**Phase A status (2026-12-14, PLAN.md MI-76).** A1 to A8 and A10 are built and tested. Notes where the build differs from the wording above:
- A4: no per-secret opt-in was built; the owner decided to refuse outright (macOS server only). `createPlainSecretStore` exists only for tests and the standalone development engine, and a test pins that the desktop program never uses it.
- A5: the owner chose "warn only", so there is a warning on the export screen and no forced password.
- A6: `readAttachment` now needs `data.export`, per decision 6 (viewers: screens only); the attachment list shows a viewer the file names without a link.
- A9: routes in `server.ts` are partly generated (loops over document kinds), so a text scan cannot list them reliably. The control built is behavioural and sits one level down: `viewer-sweep.test.ts` calls every action the service offers as a viewer, with junk input and with valid input for the main writes, and fails if the database changes (exempt actions are named and justified, and must still exist). Mutation checks (permission removed from `updateSettings`, `createAccount`, `createUser`) each make it fail. A route-by-route table of rights and on-network behaviour is still to do.
- A10: migration 38. A viewer who already held the right and owns a mailbox keeps the flag until the owner next saves that person, which hands the mailbox over on the record.

### Phase B. Integrity (KP-1 made real)

| Item | Work | Done when |
|---|---|---|
| B1 (SEC-7) | Set `trusted_schema=OFF` and defensive mode on every open; compare every trigger's body (`sqlite_master.sql`) with the migration text, reject unexpected triggers and views; do this on open, restore and import, and show the result in the Company screen. | A file with a weakened same-name trigger, an extra trigger, or an extra view is refused with a plain message |
| B2 (SEC-11) | Keep the checkpoint key in the keychain secret store; key the audit chain (HMAC) with it; offer a second checkpoint place. | Rewriting the chain with only the data folder fails |
| B3 (KP-1b) | Database refusal of a draft whose document source has no document; period seals (signed fingerprint of a closed month or year, re-verified by "Check my books"). | Direct-SQL tests of both |
| B4 (SEC-25) | Record the hash of every imported backup in the audit log. | Test |

**Phase B status (2026-12-14, PLAN.md MI-77).** B1, B3 and B4 are built and tested. Where the build differs from the wording above:
- B1: the comparison covers tables and indexes as well as triggers and views, and runs against a pristine copy built from the migrations at the file's own version. The result shows in "Check my books" and as the refusal message on open; there is no separate line on the Company screen. SQLite's defensive mode is not exposed by the driver (it already refuses writes to `sqlite_master`), so only `trusted_schema=OFF` was set.
- B2: the key and the newest-checkpoint marker live in the keychain; the in-file chain hash was left unkeyed, because someone who rewrites the chain still cannot make it match the keychain-held checkpoint. A second checkpoint place (another disk) was not built. With no keychain (tests, the development engine) the key stays in the folder as before.
- B3 (MI-105 adds migration 53): the rest of KP-1b is built as far as SQLite allows: tickets only for draft document entries, a source never changes, and no further document entry or closing while the last has no document. The database still cannot refuse the posting itself (no check at the end of a transaction); see PLAN.md KP-1.
- B3: period seals are kept outside the file with the checkpoints. The KP-1b database rule is a ticket the program writes when it makes a document's entry; it stops the ordinary post route, not a person who writes both the draft and a ticket in SQL, who is still caught by the one-document-per-entry health check, the schema comparison and the seals.

### Phase C. Release and supply chain (needs your decision on `release.yml`)

C1 Make `release.yml` manual-only (already agreed in principle; deferred by you). C2 pin every action to a commit; put signing in a protected environment; `npm ci --ignore-scripts` plus an explicit rebuild of the one native module; make the release guard its own required step. C3 branch and tag protection on `prod` (needs your GitHub settings; I cannot prove them from the repository). C4 signing and notarisation (needs your certificates). C5 `npm audit --omit=dev` before each release. C6 update rollback.

**Phase C status (2026-12-15, PLAN.md MI-78).** Built: C1 (already done); C2 in part: every action pinned to a full commit (looked up from each action's own repository, not typed from memory), `npm ci --ignore-scripts` everywhere (checked on a clean copy: the tests and the desktop build run without any package script, because the database library ships its compiled files and electron-builder rebuilds natives itself), the release guard as its own visible step (`packages/desktop/release-guard-cli.mjs`); C5: `npm audit --omit=dev --audit-level=low` in the release checks (0 findings today); a source test, `workflows.test.ts`, keeps all of this from loosening. Owner decisions: the guard **warns, it does not refuse** (unsigned installers can still reach a draft; `--refuse` exists to flip it); the protected `release` environment is **left out for now** (signing secrets stay repository secrets, used only on the packaging step); C6 update rollback **waits for C4**. Still waiting on you: C3 (branch and tag protection on `prod`, your GitHub settings) and C4 (certificates).

### Phase D. Robustness and data hygiene

D1 (SEC-9) async PDF and OCR everywhere, an RSS limit on the worker, a per-user concurrency cap. D2 (SEC-15) file mode 0600 and folder 0700 at creation; warn when the data folder is inside iCloud or Dropbox. D3 (SEC-8) honour a trusted sender only when the message passed authentication, and show "unverified sender". D4 (SEC-19 to SEC-21) shell.json integrity, popup devtools off, pre-session body limit and per-device throttle, join-code limits by /64. D5 the raw SQL hardening of section 4.

**Phase E status (2026-12-15, PLAN.md MI-80 to MI-83), E1 first part: report PDF and Excel export built (MI-83). E3 first part and E4 first part.** E4: UI test harness built (happy-dom, real engine); sign-in, first-screen delete, unlock and the first-run wizard covered; MI-108 (2026-12-17) added behaviour tests for: invoice create/post/payment (with the mismatch block)/credit memo apply/write-off/void with reason and the engine's void refusal, deposit apply and unapply; bills, bill payment, vendor credit, prepayment and bill void; journal entry create (out of balance blocked), post and reverse; period close with drafts as blockers, a closed period refusing a new entry, reopen with a reason, year-end close blockers; viewer, bookkeeper and owner on the main screens (nothing offered the engine refuses); the new recovery seed dialog (step-up password, check groups, wrong current seed, cancel); the full export (step-up, wrong password, cancel, ZIP and sealed file); the tax return home, filing status, fact entry with the engine's refusal and the working-figures notices; reports (dates, basis, drill-down to entries, CSV/PDF/Excel export requests and files); and the Users screen (New user, last-owner guard, role change). MI-113 (2026-12-19) covered the rest: tax return Documents (a made-up W-2 and an unsupported form picked as files), Business income, Investments & gifts, Payments, and the lines and facts spreadsheets; every record export and every report as CSV, PDF and Excel; the CSV import of the chart and of journal entries; Settings (Company, Numbers and dates, Documents, Special accounts, Tax rates, AI, and a change saved by someone else); the bank import wizard and decisions on lines; mail Review, Senders and Documents tabs; recurring templates; and the trial balance, general ledger, cash flow, equity statement, sales tax and tax year reports. Still not covered: reading a real mailbox or a real scanned document, the AI tab with a connected service (no network), mail 'Read into a draft bill' and 'Read into a draft entry' (they run the bill reader), the bank PDF and OFX import paths and the 'Suggest accounts' proposals screen, the sales statement beyond the existing test, and everything that needs a person (screen reader, real devices). E5 first part (MI-82): labels tied to their fields (`labels.ts`) and text contrast measured and fixed in the dark theme; MI-107 (2026-12-17) did the screen-by-screen scan, keyboard patterns, full contrast measurement, reduced motion, narrow-window menu and a brand-colour safeguard; only the real screen-reader pass (VoiceOver, NVDA) and contrast over images still need a person. LP-1, LP-3 (with seed replacement, decision by the owner), LP-4 built; LP-5 nothing tracked to remove; LP-2 not reproduced; LP-6 rebuild, E1, E2, E4 and E5 not started.

**Phase D status (2026-12-15, PLAN.md MI-79).** All five items are built and tested (full suite 1022 passing). Where the build differs from the wording above, and what is left:
- D1 (SEC-9): statement PDFs on the three routes that take one (`/api/bank/pdf`, `/preview`, import) are read ahead in the worker without holding the engine still, and the result is kept for two minutes so the import after the preview does not read it again; the scan fallback is awaited too, and the on-device model's readiness check is awaited. The worker is stopped when the program's memory grows by more than 1.5 GB while it runs (a worker thread shares the program's memory, so the program's own resident size is what is watched; the heap limit of 768 MB stays). One person may have at most 4 files reading or waiting (half of the engine's capacity of 2 running and 6 waiting). Still waiting reads: the first status call of each minute for Apple Intelligence and the recognition helper (`appleReady`, `ocrStatus`), and the direct (non-route) forms used by tests; a source test pins that every PDF route reads ahead.
- D2 (SEC-15): company files, their `-wal` and `-shm` files, backups, the second backup place, registry, checkpoint and seal files are 0600; the program's own folders (data folder it creates, backups, a company's own folder) are 0700; files already there are tightened at start and when opened. A folder you chose is left as it was. Windows has no modes, so nothing is done there. The synced-folder warning (iCloud Drive, Dropbox, OneDrive, Google Drive, Box, by folder name) shows on the Company screen and in the file list data. iCloud's "Desktop and Documents" sync cannot be seen from the path and is not detected. Not browser-checked.
- D3 (SEC-8): a trusted sender skips the hold only when the top `Authentication-Results` header of that email shows DMARC passing, or an aligned DKIM or SPF pass, and no DMARC failure (`mail-auth.ts`); otherwise the email is held and marked "Unverified sender" (migration 40). The headers are fetched only for trusted senders, with a separate documented call (not added to the delta query, whose behaviour with that property I could not confirm). **To confirm with one real message (Phase G):** that Microsoft returns the header at all, that it is first in the list, and its wording; until then a trusted sender may simply be held. Not browser-checked.
- D4 (SEC-19 to SEC-21): `shell.json`'s server address, port, certificate and device are signed with a keychain key (`shell-seal.ts`); an unsigned pairing from before is signed at first start (your decision), a mismatch is ignored. The pop-up window has developer tools off and an installed program refuses `devtools:` and `chrome-extension:` addresses. From the network a big upload with no sign-in is refused unread and anything else before sign-in is limited to 64 KB; a paired computer causing 60 refusals in a minute is told to slow down. Join attempts count per IPv4 address or IPv6 /64, a lock cannot be washed away by a flood of addresses, and join codes no longer have a modulo bias.
- D5: the file key is given to the driver as bytes (`key()` and `rekey()`), and `VACUUM INTO` takes its path as a bound value; the "hex key" idea in section 4 was not used, because `x'..'` in this cipher means a raw key and would not open existing files. A test opens files made the old way with awkward passwords. `inList` is now bound placeholders, document and attachment kinds are checked as own keys (422), and `sql-hardening.test.ts` fails on any new `${...}` inside `prepare(` or `exec(` that is not on the reviewed list.

### Phase E. Bring the app up to what was promised

E1 the plan-promised features still missing: report PDF and Excel export, "not GAAP" label and full cash basis (KP-8), logo setting, language files (dropped: English only, MI-111), number blocks (needed before any sync), OFX. E2 the known problems KP-2 to KP-12 that you choose to keep (which to drop is yours, 6.3). E3 the loose ends LP-1 to LP-6, and a desktop rebuild so the running app has the monitor, open at start and migration 37. E4 UI tests (none exist) starting with the screens that guard rights: sign-in, unlock, Administrator, export, tax return. E5 accessibility: measure contrast (done, MI-82 and MI-107), scan the screens (done, MI-107), a screen-reader pass (a person).

### Phase F. Tax return (must conform to the rules)

F1 State return step, F2 1099-INT and 1099-DIV readers, then 1099-R, Schwab and UBS composites, F3 unsupported-form blockers so an unread form can never be silently left out, F4 review screen with page images, F5 scenarios and report snapshot export, F6 filled IRS forms. F7 verification of parameter packs: A3 reconcile to a filed return, A4 independent calculator, A5 CPA review; 2026 stays provisional until then. Every step shows what it left out; no partial figure is shown as correct.

### Phase G. Mail gaps

MI-10 link-only invoices flagged, MI-8 detector, MI-36 sender confirm, MI-37 timer restart on disconnect, MI-39 personal starter chart, MI-59 routing number masking, invoice linking in phase 5, launch at login, extraction accuracy measured on your real documents (you supply them; they never enter a repository), a real Microsoft sign-in test with a personal and a work account (you do the sign-in), the three rights decisions of 15.3.

### Phase H. Background service (section 16)

Last, as agreed. It reuses open at start (MI-72). Do not start before A1 to A5, because a headless service raises the stakes of every item there.

### 5.3 Controls that keep this from drifting back (prevent, not just fix)

1. **Deny by default.** The route inventory (A9) and a source test that every service write calls `requirePerm`.
2. **No new SQL without review.** The interpolation scan (section 4).
3. **Security regression suite.** Every SEC item gets a permanent test named after it; the existing `security.test.ts` sweeps are extended with the roles nobody, viewer, bookkeeper, owner, other-company owner, and network device.
4. **Pins on the shell.** Source pins for the desktop (as S7, S12, S14 now) cover the new rules, including no plaintext secret fallback in a packaged build.
5. **UI token rule.** A test that fails if `innerHTML`, `dangerouslySetInnerHTML` or `eval` appears in `packages/ui/src`.
6. **Plan discipline.** Each item closes with a plan row and, for security, a status line under `SECURITY-AUDIT.md`.
7. Workflows stay manual; tests are run by you or on request.

---

## 6. Owner decisions (answered 2026-12-14, one at a time)

### 6.1 Security design
1. **Administrator gate (A1): every file action.** List, open, new, restore, delete, backup download and import all need the Administrator's proof, enforced by the engine. Each company's own users still sign in as before.
2. **Step-up (A3): all four.** Re-entering one's own password is required to create or promote an owner, reset someone else's password, make a full export, and change or remove file encryption or enable open at start.
3. **No keychain (A4): refuse to store secrets.** Together with a platform decision: **from now on the server is supported on Apple (macOS) only; Windows is supported as a client only.** The plaintext fallback therefore goes away. Linux and a Windows server are out of scope (their installers and the Linux "basic text" case are no longer a concern; plan rows that promise them are dropped).
4. **Full export (A5): warn only.** An encrypted company may still be exported without a password after a clear warning. (This keeps SEC-3 partly open on purpose: the warning is the control.)

### 6.2 Rights
5. **Mail rights that differ from 15.3: keep as built.** A connector may disconnect their mailbox and request an access change; the owner or bookkeeper presses "Ask" for outside AI. The plan text (15.3) is to be corrected to say so.
6. **Viewers: screens only.** A view-only person cannot open attachments or captured mail documents (the same right as exporting data).
7. **Mail connector flag on a viewer: bookkeeper or owner only to organise a mailbox.** A viewer with the flag may connect and see mail but not move or rename.

### 6.3 Scope
8. **Known problems: none dropped yet** (the question was skipped, so KP-2 to KP-12 all stay open).
9. **`release.yml` manual-only: done** (2026-12-14; see `.github/workflows/release.yml`).
10. **Order: unchanged** (phase A first). Not asked; say if you want another.

Effects on the work list: A4 becomes "refuse, no opt-in"; A5 becomes a warning; A1 and A3 take the wide form; A6 becomes "viewers refused"; the mail connector change goes into phase A as A10; phase C drops C1 (done), Linux and Windows-server items; the packaging targets become macOS (server and client) and Windows (client).

---

## 7. Summary in numbers

- Plan: 39 decisions, 17 differences from the plan listed in 1.1, 12 known problems, 6 loose ends, 4 owner decisions already taken.
- Code: 25 findings (7 high priority, 9 medium, 9 low); six were at least partly re-read by me (SEC-1 gate structure, 2, 4, 6, 7, 13) and the rest are reviewer reports awaiting a failing test.
- SQL: no injectable statement found; five cheap hardenings.
- Work: eight phases, 9 items in phase A.
