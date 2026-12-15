# G. What exists in the code, checked against PLAN.md and the other docs (read-only audit)

Repo: /Users/dmitriengjurjan/Claude/bookkeeping-app. Method: file listing, grep of comments and names, line counts. Nothing was run. "Plan" = PLAN.md; "Docs" = README.md, AUDIT-STATUS.md, SECURITY-AUDIT.md, docs/*.md. Name-match counts are by grep, so a "covered" verdict is by name or a clear description; a few are judgement calls and marked "partial".

## 0. Sizes

| Package | Source lines (ts/tsx/mjs/cjs) | Tests |
|---|---|---|
| packages/engine/src (incl. tax-calc/, tax-docs/) | 19,695 | 91 test files, about 877 test()/it() calls, 17,851 lines of tests |
| packages/engine/native | 219 (3 Swift helpers) + a C# Windows OCR helper (native/windows/books-ocr: Program.cs, csproj) | none |
| packages/ui/src | about 10,450 ts/tsx plus 710 lines styles.css (46 .tsx + 6 .ts) | 0 test files |
| packages/shared/src | about 1,260 (9 files) | 4 files, 19 tests |
| packages/desktop (src/main.ts 362 + build/pack/guard scripts; total 498) | 498 | none (covered indirectly by engine/test/desktop-*.test.ts) |
| scripts/ | 8 files | n/a |
| PLAN.md | 662 lines | |

Total tests: about 896 (877 engine + 19 shared). `npm test` runs shared and engine tests only. The UI has no automated tests.
Note: packages/desktop/stage/main.mjs is a bundled build artefact (it holds third-party TODO text); excluded everywhere below.

## 1. SQL migrations (36, all inline template strings, no .sql files)

Migrations live in packages/engine/src/db.ts (`MIGRATIONS` array, line 437) and the `*-schema.ts` files. The plan names only some numbers (9, 11, 13, 27, 34, 35); the other rows are covered by area or not at all.

| # | Constant (file) | Creates | Plan coverage |
|---|---|---|---|
| 1 | BASE (db.ts) | users, accounts, journal entries and lines, change_log, company_settings, base tables | Covered (M0/M1, sections 4, 5) |
| 2 | BASE | periods (hard locks), account protections, append-only audit trail triggers | Covered (M1) |
| 3 | BASE | fiscal years, retained earnings | Covered (M2) |
| 4 | BASE | passwords, sessions, auto sign-in | Covered (M3) |
| 5 | BASE | defense-in-depth triggers | Covered (section 12) |
| 6 | BASE | protect retained earnings account | Covered by principle (no number) |
| 7 | SALES (sales-schema.ts) | customers, tax_rates, invoices(+lines), credit_memos(+lines), payments, applications, refunds, write_offs, prefixes | Covered (M4) |
| 8 | PAYABLES (payables-schema.ts) | vendors, bills(+lines), vendor_credits(+lines), bill_payments, bill_applications, vendor_refunds | Covered (M5) |
| 9 | REPORTS (reports-schema.ts) | accounts.cash_flow class | Covered, number cited (M6) |
| 10 | PRODUCTIVITY (productivity-schema.ts) | attachments, recurring_templates, recurring_runs | Covered (M7) |
| 11 | PROFILE (profile-schema.ts) | users first/last name, avatar, type, sha256 | Covered, number cited |
| 12 | SECURITY (security-schema.ts) | change_log.hash (tamper-evident chain), sessions.last_seen_at | Partial: KP-1 describes the hash chain idea; SECURITY-AUDIT.md covers it; migration number not named |
| 13 | BANK (bank-schema.ts) | bank_statements, bank_lines, 17 triggers | Covered, number cited (M10a) |
| 14 | SIGN_IN (db.ts) | triggers: no new users while auto sign-in is on or the only user has no password | Partial: the rule is in AUDIT-STATUS.md ("hard rule"); not in the plan |
| 15 | AI (db.ts) | company_settings.apple_intelligence | Partial (M10c text mentions Apple model); the setting itself is NOT IN PLAN |
| 16 | AI_CHOICE (db.ts) | ai_provider, ai_model, ai_consents table + consent triggers | NOT IN PLAN as a design (plan has only one line on outside AI) |
| 17 | AI_SPLIT (db.ts) | replaces ai_provider with apple_intelligence + ai_remote | NOT IN PLAN |
| 18 | AI_ONE (db.ts) | trigger: only one AI at a time | NOT IN PLAN |
| 19 | AI_LINES (db.ts) | ai_max_lines (cost ceiling per search) | NOT IN PLAN |
| 20 | AI_SERVICE (db.ts) | ai_service_settings (enabled, send_bank_lines, anonymize), triggers | NOT IN PLAN |
| 21 | PRODUCT_NAME (db.ts) | data fix: "Books" becomes "Bookkeeping" | Partial (plan notes the rename in M8 and "Branding") |
| 22 | SESSION_DEVICE (security-schema.ts) | sessions.device_id | NOT IN PLAN (hub-and-spoke doc covers devices) |
| 23 | MAIL (mail-schema.ts) | users.connector, mailboxes, mail_senders, mail_messages, mail_documents, mail_captures, mail_filings | Covered (section 15, MI-n) |
| 24 | MAIL_SIGNIN | mailboxes.signed_in_at / access | Covered (MI-51) |
| 25 | MAIL_FILING | mail_captures.kind_set_by / at | Covered (MI-54 area) |
| 26 | MAIL_DRAFT | mail_drafts | Covered (15.3, MI-54) |
| 27 | MAIL_RECEIPT | mail_entry_drafts | Covered, number cited (MI-55) |
| 28 | MAIL_OUTSIDE_AI | ai_service_settings.send_documents, mail_ai_uses | Covered (MI-57) |
| 29 | MAIL_BANK_DETAIL | vendor_bank_details, mail_draft_bank | Covered (MI-59) |
| 30 | MAIL_BODY_DOCUMENT | email body captured as a document | Covered (MI-60) |
| 31 | MAIL_ACTION | mail_actions (move/delete/undo log) | Covered (MI-62) |
| 32 | MAIL_CLEANUP | ai_service_settings.send_mail, mail_cleanup_runs | Covered (MI-63) |
| 33 | BANK_LINK (bank-schema.ts) | links between bank lines and mail documents | Covered (MI-64) |
| 34 | TAX (tax-schema.ts) | accounts.tax_category | Covered, number cited (MI-66) |
| 35 | TAX_RETURN (tax-return-schema.ts) | company_settings.kind, tax_returns, tax_filers, tax_links, tax_facts | Covered, number cited (MI-68) |
| 36 | TAX_DOCUMENTS (tax-return-schema.ts) | tax_documents | Covered (MI-70; number not cited) |

Plan numbering drift: PLAN.md section 11 and the comment at db.ts line 332 say "migrations 1-6 base, 7 sales ... 11 profile" and the plan then jumps to 13 (bank). Migration 12 and 14 to 22 are never listed in the plan.

## 2. API routes (all registered in packages/engine/src/server.ts, 1,040 lines; no separate route files; about 200 route lines)

Counts are of distinct path strings per area from grep. The sales, payables and others delegate to service.ts, not to route files.

| Area (prefix) | Count | What | Plan covers? |
|---|---|---|---|
| /api/company/* | 25 | new/open/close/delete/files/backups/restore/import/password/recover/recovery-seed/setup/app-login/default-folder/backup-settings | Covered (M3, MI-71); company delete, backup-settings (auto-backups) and recover are only in docs/HUB-AND-SPOKE-PLAN.md or MI-71 |
| /api/mail/* | 33 | mailboxes, signins, approve/access/hand-over, senders, held, captures (read, resolve, type, file, confirm-sender, read-receipt), documents, folders, messages, move, undo, cleanup, outside-ai | Covered (section 15) |
| /api/bank/* | 14 | statements, preview, lines, detect, pdf, proposals(+start/apply) | Covered (M10a/b) |
| /api/tax-return/* | 12 | filer, spouse, filing-status, facts(+confirm/remove), links, documents | Covered (MI-68..70) |
| /api/tax/* | 6 | report, return-report, entries, document, export | Covered (MI-66) |
| /api/reports/* | 9 | trial-balance, balance-sheet, income-statement, general-ledger, ar/ap-aging, cash-flow, equity-statement, sales-tax | Covered (M2, M4..M6) |
| /api/customers, invoices, credit-memos, payments, applications, refunds, tax-rates | about 25 | sales | Covered (M4) |
| /api/vendors, bills, vendor-credits, bill-payments, bill-applications, vendor-refunds, bills/scan/start | about 18 | payables, incl. bill scan | Covered (M5); bill scan/drop only briefly (3 mentions) |
| /api/entries, accounts, periods, fiscal-years, audit, books/check | about 20 | ledger, health | Covered (M1..M3, M9) |
| /api/recurring, attachments, export, import | about 16 | productivity | Covered (M7) |
| /api/session, sessions, users | about 10 | sign in/out, auto sign-in, sign out others, user profile/avatar/password | Covered (M3, profile section) |
| /api/settings, dashboard, capabilities | 4 | settings, dashboard, platform capabilities | Settings and dashboard covered; /api/capabilities NOT IN PLAN |
| /api/ai/* | about 6 | connect/verify/models/disconnect/allowed (outside AI keys and switches) | NOT IN PLAN (only 1 plan mention of Anthropic/OpenAI) |
| /api/hub/*, /api/devices*, /api/app/mode | about 14 | server mode on/off, join code, device list/remove, certificate renew, ping, join; app mode | NOT IN PLAN; covered by docs/HUB-AND-SPOKE-PLAN.md and docs/NETWORK.md (plan has 1 pointer in 15.x and section 16) |
| /api/changes, /api/presence, /api/presence/viewing, /api/events | 4 | live updates, who is here, push channel | NOT IN PLAN; covered in docs/HUB-AND-SPOKE-PLAN.md stage 6 |
| /api/dev/* | 3 | developer log | Mentioned (developer panel, M0) |

## 3. UI files (packages/ui/src)

| File | For | In plan? |
|---|---|---|
| App.tsx (1,616) | shell, menu, routing, ledger/journal/settings/audit screens | Yes (menu, sections 11) |
| Sales.tsx (991) | customers, invoices, credit memos, payments | Yes (M4) |
| Purchases.tsx (830) | vendors, bills, bill payments, vendor credits | Yes (M5) |
| Mail.tsx (699) | mail intake: review, documents, senders | Yes (section 15) |
| Bank.tsx (656) | statement import and matching | Yes (M10a) |
| Productivity.tsx (474) | attachments, recurring, CSV/export | Partly (file named only twice; features in M7) |
| Company.tsx (462) | choose/create/open company files, password, backups | Yes |
| MailClient.tsx (421) | read-only/organizing mail client | Yes by description (MI-61..63; filename not named) |
| Dashboard.tsx (261) | dashboard with period | Yes |
| TaxReturn.tsx (334) | tax return file screen | Described (MI-68), filename not named |
| TaxYear.tsx (160) | tax-year report across open companies | Described (MI-66) |
| AiSettings.tsx (344) | outside AI connect, consent, switches, prices | NOT IN PLAN |
| Auth.tsx (304) | sign-in, permissions helper | Yes (M3) |
| Setup.tsx (208) | first-launch wizard | Yes (MI-71) |
| Spoke.tsx (209) | connect this computer to a server | NOT IN PLAN (docs/HUB-AND-SPOKE-PLAN.md) |
| Computers.tsx (142) | "Connected computers": server switch, codes, devices | NOT IN PLAN (docs/NETWORK.md) |
| Live.tsx (169) | live refresh, presence, conflict warnings | NOT IN PLAN (docs/HUB-AND-SPOKE-PLAN.md) |
| AutoBackups.tsx (94) | automatic backup status and second folder | NOT IN PLAN as screen (plan has 5 hits for auto backup in decisions; design in docs) |
| BillDrop.tsx (105), StatementDrop.tsx (112) | drop a bill / statement file | Feature mentioned (3 hits), files not named |
| Profile.tsx, UserMenu.tsx, Avatar.tsx | profile, user panel, picture | Yes (profile section); UserMenu/Avatar by description |
| Health.tsx | "Check my books" | Yes (M9) |
| Reports2.tsx | M6 reports | Yes (M6), name not used |
| AppSwitcher.tsx (45), CompanySwitcher.tsx (94) | switch application (Books/PostMark), switch open company | Company switcher: described under MI-65; AppSwitcher NOT IN PLAN (PostMark as separate app is in 15.1) |
| Toast.tsx, Toggle.tsx, Confirm.tsx, Field.tsx, Modal.tsx, Accessibility.tsx | shared UI pieces | Yes (messages, accessibility) |
| Slideout.tsx, ReasonModal.tsx, Combobox.tsx, FitCard.tsx, FillPane.tsx, ListBar.tsx, AddBtn.tsx, Crumbs.tsx, NavIcon.tsx, PasswordInput.tsx | small shared widgets | NOT IN PLAN by name (minor; menu/breadcrumb described) |
| api.ts, appAdmin.ts, dates.tsx, fit.ts, grid.ts, handoff.ts, textWidth.ts, main.tsx, styles.css | API client, admin login memory, date format, helpers | dates and grid covered (settings, keyboard entry); others minor |

## 4. Engine modules (packages/engine/src; lines)

| Module | Does |
|---|---|
| service.ts (1,866) | all business logic |
| mail.ts (1,522) | mail intake records and rules |
| server.ts (1,040) | HTTPS API, origin/secret checks, route table |
| sales.ts (1,022), payables.ts (832) | receivables, payables |
| bank.ts (728) | statements and proposals |
| db.ts (632) | database layer, migrations, trigger list |
| workspace.ts (589) | company folder, open files, registry |
| tax-calc/ (calc 580, packs 584, decimal 167, form1040, assemble, facts, params, steps) | Form 1040 calculation port with exact decimals |
| tax-docs/ (index, w2, f1098, words, types) | read W-2 and 1098 PDFs |
| tax.ts, tax-return.ts, tax-schema, tax-return-schema | tax-year report, return file |
| bill-scan.ts (479), dataio.ts (481) | read a dropped bill; CSV/export/import |
| mail-graph, mail-microsoft, mail-reader, mail-cleanup, mail-schema | Microsoft Graph mail, sign-in, safe viewing, cleanup |
| reports.ts, dashboard.ts, productivity.ts, profile.ts, pdf.ts | M6 reports, dashboard, attachments/recurring, profile, invoice PDF |
| bank-read, bank-detect, bank-suggest, bank-details, pdf-text, pdf-lines, pdf-worker.mjs, ocr.ts | statement reading, detection, suggestions, IBAN etc., PDF text, OCR helper |
| ai-cloud, ai-service, ai-suggest, ai-document, ai-prices | outside/Apple AI, keys, document reading, price table |
| hub, hub-client, network, spoke, discovery, live, tls, dev-cert | server mode, client mode, second listener, mDNS, live channel, certificates |
| auto-backup, backup-plan, checkpoints, seal, recovery, lock, secret, secrets, origin, helpers, data-dir, errors, extract-eval | automatic backups and retention, external audit checkpoints, password-sealed export, recovery seed, file lock, per-launch secret, key store, origin check, helper runner, data folder, error type, extraction scoring |
| native/books-ocr, books-suggest, books-bill (.swift), native/windows/books-ocr (C#) | Apple OCR, on-device model, bill reader, Windows OCR |

## 5. Tests (packages/engine/test: 91 files, about 877 tests; shared: 4 files, 19 tests)

Largest: sales.test.ts 38, m3.test.ts 33, bank.test.ts 30, m7.test.ts 26, ai-cloud.test.ts 24, payables.test.ts 23, mail-filing 23, security-fixes 20, mail-monitor 20, bill-drop 19, mail-records 18, hub 16, security 16, safeguards 15. Names map to areas: m1/m2/m3/m7 are the milestone suites (ledger, reports, users/files/encryption, productivity); sales*, payables*, reports-m6; bank*; mail-* (14 files); tax-* (11 files); hub*, spoke, network, discovery, tls, live, workspace-multi, lock (network side); security*, hardening, lockouts, sessions, crash, concurrency, drill, random (fuzz); auto-backup*, backup-plan; ai-*; desktop-engine, desktop-shell; dashboard*, profile, first-run, capabilities, data-dir, date-format, product-name, secret-scan, extract-eval. Helpers (not tests): fuzz-lib.ts, mail-fake.ts, secure.ts, support.ts, remove-dir.ts, tax-docs-fixtures.ts, fixtures/.

Engine modules with NO test file importing them directly (a test may still hit them through server or service): 

| Module | Indirectly exercised by |
|---|---|
| ai-document.ts, ai-service.ts | ai-cloud/ai-setting/mail-outside-ai tests (via service) |
| bank.ts, sales.ts, payables.ts, productivity.ts, reports.ts, tax.ts, dataio.ts | sales/payables/m7/reports-m6/tax-year tests through the service or HTTP |
| recovery.ts | first-run.test.ts (by behaviour; no direct import) |
| pdf-worker.mjs | bank-pdf.test.ts via pdf-text |
| all *-schema.ts files (sales, payables, productivity, profile, reports, security, tax, tax-return, bank) | safeguard tests via db migration |
| tax-calc/assemble.ts, tax-docs/types.ts | tax-return and tax-docs tests |
| mail-graph.ts, mail-microsoft.ts | tested only with the fake (mail-fake.ts); no live Microsoft test (plan 15.6 lists this as unverified) |

Truly untested by any direct or obvious indirect test: the UI (no tests at all), `packages/desktop/src/main.ts` (only its pieces: tls, workspace, spoke), the Swift and C# helpers, scripts/make-media.cjs, scripts/dev-trust.ts, packages/desktop/pack.mjs, build.mjs, release-guard.mjs.

## 6. Desktop (packages/desktop/src/main.ts, 362 lines, plus preload.cjs, build.mjs, pack.mjs, after-sign.cjs, release-guard.mjs, electron-builder.yml)

| Feature | In plan? |
|---|---|
| Engine inside the app on a private HTTPS port with in-memory certificate pinned by fingerprint | Partly (M8 "private port"); TLS pinning is in docs/NETWORK.md and SECURITY-AUDIT.md |
| Per-launch secret header injected below the page (x-books-secret) | Yes (1 mention) and AUDIT-STATUS V01 |
| Locked-down window: sandbox, no Node, no permissions, requests only to the engine, no webview, external links to browser | Yes (M8) |
| Single-instance lock | Yes (M8 "One copy only") |
| shell.json (lastCompany, port, mode, spoke link; credential kept separately in the secret store) | NOT IN PLAN (0 hits) |
| Same port reused across starts (so the UI remembers settings) | NOT IN PLAN |
| First-run mode choice: standalone or spoke (client of another computer) | Docs only (HUB-AND-SPOKE-PLAN.md) |
| Hub (server) mode: network listener port 4443, mDNS announce, join codes, hub.json switch file | Docs only; plan section 16 and 15 refer to it |
| Spoke mode proxy (createShellApp) | Docs only |
| IPC: pick backup file, pick folder, pick second backup folder, show folder, info | Partly (M8 "file chooser") |
| Menu: appMenu (Mac), File (Show company folder, Close/Quit), Edit, View (zoom, fullscreen; reload/devtools only in dev), Window | NOT IN PLAN as a list |
| Auto-update (electron-updater, download then ask, backup before install, no downgrade, runs only with app-update.yml) | Yes (decision 26, M8, Shipping) |
| Automatic backup 20 s after start, hourly, and at quit | Plan has 5 "auto backup" hits (decisions); schedule detail in docs |
| Backup then relaunch on uncaught exception; no restart loop | NOT IN PLAN (docs have 5 hits) |
| Startup-problem dialog pointing at the pre-update backups | Yes in spirit (M8 "Updates and rollback") |
| Reopen last company on launch; companies.json registry; legacy "Books" folder names kept | Yes (M8) |
| Release guard / after-sign / electron-builder (mac dmg+zip, NSIS, AppImage, deb) | Yes (Shipping); release-guard.mjs in docs once (V13) |

## 7. Scripts, package.json scripts, CI

| Item | What | In plan? |
|---|---|---|
| npm engine | node --watch server.ts with dev logging | Partly (M0) |
| npm ui | vite dev page | Partly |
| npm test | shared + engine tests | Partly |
| npm typecheck | tsc for engine, ui, desktop | NOT IN PLAN by name |
| npm desktop:build / pack / dist / release | build and installers | Yes (Shipping names desktop:dist and desktop:pack; desktop:release and BOOKS_RELEASE NOT IN PLAN) |
| npm package:source (scripts/package-source.mjs) | zip of tracked source | Docs only (AUDIT-STATUS V03) |
| npm seed (scripts/seed-sample.ts) | Northwind sample company | Yes (M9) |
| npm dev:trust / dev:untrust (scripts/dev-trust.ts) | trust the dev certificate | NOT IN PLAN (0 hits) |
| scripts/check-secrets.ts + .githooks/pre-commit | secret scanner; also run in CI | Docs only (AUDIT-STATUS); NOT IN PLAN |
| scripts/extract-eval.ts | score document reading against answer sheet | Yes (15.7, MI-43) |
| scripts/long-run.ts | long random runs | Yes (M9) |
| scripts/make-media.cjs | draws logo/banner/installer art via Electron | NOT IN PLAN |
| scripts/tax-parity-generate.py | makes tax parity fixtures from the Python taxapp | Yes (MI-69, parity) |
| env.sh | environment setup helper at repo root | NOT IN PLAN (not inspected in detail) |

packages/ui, packages/shared and packages/engine package.json files have no scripts; packages/desktop has no package.json.

GitHub workflows (under .github/workflows). The owner requires that nothing runs on GitHub without being asked:

| File | Trigger | Runs automatically? | In plan? |
|---|---|---|---|
| test.yml | `workflow_dispatch` only (header comment says started by hand only; no push or pull_request) | No | NOT IN PLAN (plan M0 says "CI running tests on SQLite" but names no workflow) |
| release.yml | `push: tags: ['v*']` and `workflow_dispatch` | YES, in one case: pushing a tag starting with `v` starts it automatically (checks the tag is on prod, runs tests, builds mac and Windows installers, creates a DRAFT release; nothing is published). Hand-start also possible. | NOT IN PLAN |

So release.yml is not strictly "only when asked": it starts when a version tag is pushed. That is a person's own action (a tag push), but it is an automatic trigger by the owner's strict definition; the only fully manual workflow is test.yml. To satisfy a strict "nothing runs unless asked" rule, remove the `push.tags` trigger. Neither file has `pull_request`, `schedule`, or `push` to branches. Releases and prod/main branch policy are described only inside release.yml comments.

## 8. TODO / FIXME / not implemented / stub markers

In the project's own source (packages/*/src, scripts, tests, native): none. Only matches:

| File:line | Marker | Verdict |
|---|---|---|
| packages/engine/test/hub-control.test.ts:117,130,159 | `stubControl()` | test helper, not a gap |
| packages/ui/src/*.tsx `placeholder` | HTML attribute | not a marker |
| packages/engine/src/server.ts:577 | comment "Nothing here reads mail yet." | stale comment, mail reading exists now |
| packages/engine/src/mail-schema.ts header | "No mail is read by this migration or by anything..." | stale in the same way (about the first migration) |
| packages/engine/src/tax-docs/index.ts:~1 | "Scanned pages (no text layer) are not read yet" | real stated limitation (plan MI-70 says the same) |
| packages/desktop/stage/main.mjs (many) | TODO/FIXME/"not yet implemented" in bundled node-forge and others | third-party build output, ignore |

Plan states "nothing built" for section 15 header ("Mail intake ... planned, nothing built") and section 16 (background service), while 15's table shows MI-51 to MI-71 built: stale heading in PLAN.md. Section 16 is truly unbuilt.

## Summary of NOT IN PLAN (code that exists without a plan entry)

1. Outside-AI control system: migrations 15 to 20 (consent, one-at-a-time, cost ceiling per search, per-service switches), /api/ai/*, AiSettings.tsx, ai-cloud/ai-service/ai-prices modules.
2. Hub-and-spoke / connected computers (server mode on port 4443, join codes, device list, mDNS discovery, client mode, live updates, presence, conflict check, migration 22): large (hub, hub-client, network, spoke, discovery, live, tls = about 1,300 engine lines plus Computers/Spoke/Live screens). Documented only in docs/HUB-AND-SPOKE-PLAN.md and docs/NETWORK.md, and the plan itself says almost nothing.
3. shell.json, first-run standalone/spoke choice, reused port, crash-backup-and-relaunch, menus.
4. Automatic backups with retention plus a second folder (auto-backup, backup-plan, AutoBackups.tsx); external audit checkpoints (checkpoints.ts); password-sealed export (seal.ts, .obx).
5. Both GitHub workflows; release.yml has an automatic tag trigger.
6. Scripts dev-trust, make-media, check-secrets and the pre-commit hook, npm typecheck, desktop:release.
7. Windows OCR helper (C# project) and the `/api/capabilities` endpoint.
8. Tests: UI has 0; mail Microsoft Graph code is only tested against a fake.
