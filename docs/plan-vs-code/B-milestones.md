# B-milestones: PLAN.md section 8, section 11 (M0-M9 and detail text up to "### Document intake"), section 9, section 10

Paths are relative to /Users/dmitriengjurjan/Claude/bookkeeping-app. E = packages/engine/src, T = packages/engine/test, UI = packages/ui/src. Nothing was run; test status is "a test exists that asserts it", not "it passes". Line numbers are as of the audit.

Statuses: BUILT+TESTED, BUILT (no test found), PARTIAL, NOT BUILT, CONTRADICTED.

## Section 8 / 11 milestone table

| Plan ref | Claim (short) | Status | Evidence | Notes/discrepancy |
|---|---|---|---|---|
| 8 M0 / 11 M0 | Repo, tooling, shared validation schema | BUILT+TESTED | packages/shared/src/schemas.ts (zod), money.ts; packages/shared/test/money.test.ts; npm workspaces in package.json | OK |
| M0 | Database layer + migration system | BUILT+TESTED | E/db.ts `MIGRATIONS`, `migrate()` (l.613-632); T/safeguards.test.ts l.302 (upgrade from any older version == fresh), l.364 (applied migrations frozen) | OK |
| M0 | Design tokens | BUILT (no test) | UI/styles.css `:root` CSS variables (l.1-11, light and dark) | No test; fine for CSS |
| M0 | Branding configuration (product name, accent colour) | PARTIAL | E/db.ts company_settings.product_name, accent_color (l.45, 94); UI/App.tsx l.238 sets `--accent`, l.1301 accent setting; T/product-name.test.ts; build-time BOOKS_PRODUCT_NAME / BOOKS_APP_ID in packages/desktop/pack.mjs | Decision 38 says "product name, logo and colors". No logo setting found (grep logo in sales-schema/pdf/service: nothing). |
| M0 | CI running tests on SQLite | PARTIAL | .github/workflows/test.yml: secret scan, typecheck, `npm test`; plus a macOS/Windows OCR parity job | Trigger is `workflow_dispatch` only: it does not run on push or PR. Plan says CI runs tests. Tests are SQLite-only (see SQL Server row). |
| M0 | "Decide SQL Server test setup early" | NOT BUILT | grep mssql/tedious/"SQL Server" in package.json, packages/*/package.json, E/*.ts: only a comment in E/db.ts l.2 | No decision recorded, no dialect abstraction or query builder. Raw SQL in E/*.ts. Matches Risk row "two dialects" (still open). |
| M0 | Running UI shell with hot reload talking to engine API | BUILT | package.json scripts `engine` (node --watch) and `ui` (vite); packages/ui/vite.config.ts; UI/api.ts | No test (n/a) |
| M0 | Company settings screen incl. decimal places | BUILT+TESTED | UI/App.tsx `decimals()` l.1262 (amountDecimals, unitDecimals); E/service.ts `updateSettings` l.298; T/ledger.test.ts l.133 (precision change allowed, logged, warned); T/sales.test.ts l.791 | OK |
| M0 | Developer panel: API calls, validation errors, **invariant checks live** | PARTIAL | UI/App.tsx `DevPanel` l.1364 polls `/api/dev/log` (method, path, status, request, response); gated by `SHOW_DEV_PANEL` UI/api.ts l.10; T/m3.test.ts l.599 (log hides secrets) | Shows API calls and error responses only. Invariants are not shown in the panel; they are in the separate Health screen and banner (UI/Health.tsx, App.tsx l.368). |
| 8 M1 / 11 M1 | Accounts, periods, journal entries, posting rules | BUILT+TESTED | E/service.ts `createAccount` l.397, `createDraft` l.514, `postEntry` l.559, `listPeriods` l.632, `closePeriod` l.669, `reopenPeriod` l.688; T/ledger.test.ts, T/m1.test.ts; UI/App.tsx journal screen, Accounts, Periods (l.1423-1465) | OK |
| M1 | Immutability triggers | BUILT+TESTED | E/db.ts triggers; T/ledger.test.ts l.78 (direct SQL blocked), T/safeguards.test.ts l.44, l.35 (recursive triggers) | OK |
| M1 | Reversal, reverse-and-re-enter | BUILT+TESTED | E/service.ts `reverseEntry` l.754, `reverseAndReenter` l.760, `checkReversal` l.727; routes server.ts l.534-536; T/m1.test.ts l.81, l.92; T/safeguards.test.ts l.230; UI/App.tsx (`reverse-and-reenter`) | OK |
| M1 | Audit and change log | BUILT+TESTED | E/service.ts `log()` l.177, `listAudit` l.866, `/api/audit` server.ts l.548; T/m1.test.ts l.152 (append-only); UI/App.tsx Audit trail and `EntryHistory` | OK |
| M1 | Invariant checker ("Check my books") | BUILT+TESTED | E/service.ts `checkBooks()` l.1693 plus addChecks in sales.ts, payables.ts, reports.ts, productivity.ts, profile.ts; `/api/books/check` server.ts l.567; T/m1.test.ts l.163, T/safeguards.test.ts l.187-215 | OK |
| M1 | First random-sequence tests | BUILT+TESTED | T/ledger.test.ts l.146-153 (per decimal places), T/m1.test.ts l.182 | OK |
| 8 M2 / 11 M2 | Trial balance, general ledger, balance sheet, income statement | BUILT+TESTED | E/service.ts `trialBalance` l.1414, `incomeStatement` l.1458, `balanceSheet` l.1478, `generalLedger` l.1502; server.ts l.552-559; T/m2.test.ts l.44, l.68; T/drill.test.ts; UI/App.tsx (reports tab; trial-balance, general-ledger, balance-sheet) | OK |
| M2 | Period close | BUILT+TESTED | E/service.ts `closePeriod` l.669; server.ts l.545 (with `withSafetyCopy`); T/m1.test.ts l.27-52; UI/App.tsx Periods | OK |
| M2 | Year-end close (preview, close, reopen) | BUILT+TESTED | E/service.ts `planYearClose` l.1565, `previewYearClose` l.1628, `closeFiscalYear` l.1634, `reopenFiscalYear` l.1670; server.ts l.561-566; T/m2.test.ts l.83-259; T/safeguards.test.ts l.72, l.94; UI/App.tsx l.1474-1517 (Close fiscal year, Reopen) | OK |
| 8 M3 / 11 M3 | Roles (viewer, bookkeeper, owner) | BUILT+TESTED | E/service.ts `ROLE_PERMS` l.~97; T/m3.test.ts l.93; T/security.test.ts l.60, l.231; UI/Auth.tsx, UI/Profile.tsx, UsersScreen | OK |
| M3 | Auto-signed-in owner; logins, 12 h sessions, lock after 5 wrong passwords | BUILT+TESTED | E/service.ts `login` l.959, `setAutoSignIn` l.1210, SESSION_HOURS l.~109, MAX_FAILED_LOGINS; T/m3.test.ts l.190-288; T/sessions.test.ts, T/lockouts.test.ts | Also a 2 h idle limit not stated in plan (T/m3.test.ts l.233) |
| M3 | Always one active owner, users never deleted | BUILT+TESTED | T/m3.test.ts l.141; E/db.ts triggers | OK |
| M3 | Engine answers only localhost, refuses other websites, requires JSON | BUILT+TESTED | server.ts origin checks, E/origin.ts; T/m3.test.ts l.539, T/security.test.ts l.125, l.290, T/hardening.test.ts l.18-71 | OK |
| M3 | Company files: new, open, backup, restore; restore always makes a new file; backups integrity-checked; safe file names | BUILT+TESTED | E/workspace.ts `create` l.342, `open` l.188, `backupNow` l.400, `restore` l.455, `importBackup` l.425; server.ts l.762-810; T/m3.test.ts l.355-423; T/hardening.test.ts l.134; UI/Company.tsx (`company/backups`, `company/restore`) | OK |
| M3 | Encryption optional per file, backups of encrypted file encrypted, lost password unrecoverable | BUILT+TESTED | E/workspace.ts `setPassword` l.523, `removePassword` l.536; driver better-sqlite3-multiple-ciphers (package.json); T/encryption.test.ts l.29-63; T/m3.test.ts l.423-459; UI/Company.tsx l.395 (warning banner) | Plan's "lost password cannot be recovered" is now superseded for the Administrator by a recovery seed (E/recovery.ts, T/first-run.test.ts l.59); plan text not updated |
| M3 | Driver: SQLCipher-compatible for every file | BUILT+TESTED | package.json dependency `better-sqlite3-multiple-ciphers`; T/encryption.test.ts | OK |
| M3 | Starter chart "29 accounts", editable, or empty; retained earnings always present | BUILT+TESTED | E/service.ts `STARTER_CHARTS` l.79 (counted 32 entries); T/m3.test.ts l.318, l.336 (asserts >= 25) | CONTRADICTED on the number only: 32 accounts in code, plan says 29. Test asserts >= 25, so the exact count is not pinned. |
| M3 | Automatic backup before upgrade | BUILT+TESTED | E/db.ts `backupBeforeMigration` l.607, `migrate` l.613; T/m3.test.ts l.58 | OK |
| 8 M4 / 11 M4 | Customers | BUILT+TESTED | E/sales.ts `createCustomer` l.108 etc.; server.ts l.664-673; T/sales.test.ts l.90, l.104; UI/Sales.tsx | OK |
| M4 | Tax rates | BUILT+TESTED | E/sales.ts `createTaxRate` l.182; T/sales.test.ts l.126; T/sales-safeguards.test.ts l.94; UI/Sales.tsx (`/api/tax-rates`) | OK |
| M4 | Invoices, draft then post with gap-free number | BUILT+TESTED | E/sales.ts `writeDraft` l.282, `postDoc` l.482; E/sales-schema.ts trigger l.102-103 (`MAX(number)+1`); server.ts l.680-695; T/sales.test.ts l.146, l.223, l.577; T/sales-http.test.ts l.43; UI/Sales.tsx | OK. Optional prefix per document type not separately traced. |
| M4 | Invoice PDF | BUILT+TESTED | E/pdf.ts `renderInvoicePdf` l.23; E/sales.ts `invoicePdfData` l.976; route server.ts l.696; T/sales-http.test.ts l.111 (text, totals, void and draft marks); UI/Sales.tsx l.676 (PDF button) | Standard fonts only (KP-3, known) |
| M4 | Credit memos | BUILT+TESTED | same shared code for 'credit-memos' in server.ts l.679-695; T/sales.test.ts l.416, l.437; UI/Sales.tsx | OK |
| M4 | Payments: partial, split across invoices, overpayment | BUILT+TESTED | E/sales.ts `recordPayment` l.609, `previewPayment` l.570, `suggestAllocations` l.596 (oldest first); T/sales.test.ts l.308-378; UI/Sales.tsx | OK |
| M4 | Deposits = unapplied payments; apply and unapply later | BUILT+TESTED | E/sales.ts `applyCredit` l.700, `unapply` l.739, `applyOptions` l.689; server.ts l.707-711; T/sales.test.ts l.378; UI/Sales.tsx l.521-544, l.703 | OK |
| M4 | Applications (credit memo to invoice, no money moves) | BUILT+TESTED | E/sales.ts `applyCredit('credit_memo')`; T/sales.test.ts l.416, l.451 | OK |
| M4 | Refunds | BUILT+TESTED | E/sales.ts `createRefund` l.765; server.ts l.713; T/sales.test.ts l.378, l.416; UI/Sales.tsx | OK |
| M4 | Write-offs | BUILT+TESTED | E/sales.ts `writeOffInvoice` l.802; server.ts l.697; T/sales.test.ts l.474; UI/Sales.tsx (write-off) | KP-4: direct write-off (known) |
| M4 | Void only when nothing depends on it; void entry mirror | BUILT+TESTED | E/sales.ts `voidProblem` l.513, `voidDocument` l.536; T/sales.test.ts l.257-297 | OK |
| M4 | Receivables controlled accounts (no manual entry) | BUILT+TESTED | T/sales.test.ts l.74, l.523; T/sales-safeguards.test.ts | OK |
| M4 | Tax rounding per line or per document; remainder shared; decimals remembered per document | BUILT+TESTED | E/sales.ts `buildLines` l.231; T/sales.test.ts l.179; random l.697 | OK |
| M4 | Lowering decimals refused while an open amount is finer | BUILT+TESTED | T/sales.test.ts l.791; T/payables.test.ts l.409 | OK |
| M4 | AR aging (with proof it ties to ledger) | BUILT+TESTED | E/sales.ts `arAging` l.827; server.ts l.719; T/sales.test.ts l.495; UI/Sales.tsx (`ar-aging`) | HTTP route calls `arAging()` with no date, so the report is "as of today" (KP-5); the function takes `asOfDate` and the dashboard uses it (T/dashboard-period.test.ts l.78) |
| 8 M5 / 11 M5 | Vendors | BUILT+TESTED | E/payables.ts `createVendor` l.102; server.ts l.722-731; T/payables.test.ts l.90; UI/Purchases.tsx | OK |
| M5 | Bills (draft, post, numbered BILL-) | BUILT+TESTED | E/payables.ts `writeDraft` l.217, `postDoc` l.373; T/payables.test.ts l.114, l.192, l.214; UI/Purchases.tsx (`/api/bills`) | OK |
| M5 | Vendor's own bill number unique per vendor (engine, DB index, health) | BUILT+TESTED | E/payables.ts `duplicateRef` l.185; T/payables.test.ts l.172; T/payables-safeguards.test.ts l.81 | OK |
| M5 | Bill payments: full, partial, split, overpayment | BUILT+TESTED | E/payables.ts `recordPayment` l.485, `previewPayment` l.448; T/payables.test.ts l.237-252; UI/Purchases.tsx | OK |
| M5 | Vendor credits (apply, refund, void) | BUILT+TESTED | E/payables.ts; server.ts l.744-745; T/payables.test.ts l.308, l.328; UI/Purchases.tsx | OK |
| M5 | Prepayments (apply, unapply, refund) and vendor refunds | BUILT+TESTED | E/payables.ts `applyCredit` l.571, `unapply` l.610, `createRefund` l.636; server.ts l.750-755; T/payables.test.ts l.275; UI/Purchases.tsx l.459-482, l.594, `/api/vendor-refunds` | OK |
| M5 | Nothing applied or paid before bill date (also added to receivables) | BUILT+TESTED | T/payables-safeguards.test.ts l.94 | OK |
| M5 | AP aging | BUILT+TESTED | E/payables.ts `apAging` l.667; server.ts l.759; T/payables.test.ts l.353; UI/Purchases.tsx (`ap-aging`) | Same as AR: route has no as-of date |
| M5 | "190 tests pass (27 payables, 6 attacks)", "25 health checks" | CONTRADICTED (stale) | `test(` counted across packages/engine/test and packages/shared/test: about 890. T/payables.test.ts has 23 tests and T/payables-safeguards.test.ts has 6. Health checks: `add('` calls 22 in service.ts plus others (not summed). | Progress-snapshot figures are history; not a defect, but out of date. |
| 8 M6 / 11 M6 | Cash flow statement (indirect, ties to cash exactly) | BUILT+TESTED | E/reports.ts `cashFlow` l.71; migration 9 REPORTS_MIGRATION (E/reports-schema.ts); server.ts l.556; T/reports-m6.test.ts l.49, l.107; UI/Reports2.tsx l.36 | OK. "Known textbook cases" (risk row) not found as named fixtures. |
| M6 | Cash flow class on accounts, forced operating for control accounts (engine, triggers, report, health) | BUILT+TESTED | E/reports.ts `defaultCashFlow` l.45, `cashFlowProblem` l.349; E/service.ts `setCashFlow` l.809; T/reports-m6.test.ts l.265-309; T/accounts-cashflow.test.ts; UI/App.tsx l.744 | OK |
| M6 | Owner's equity statement | BUILT+TESTED | E/reports.ts `equityStatement` l.116; server.ts l.557; T/reports-m6.test.ts l.84; UI/Reports2.tsx | OK |
| M6 | Sales tax summary, proven vs tax account | BUILT+TESTED | E/reports.ts `salesTaxSummary` l.139; server.ts l.558; T/reports-m6.test.ts l.129; UI/Reports2.tsx l.121 | OK |
| M6 | Cash-basis income statement toggle, with bridge | BUILT+TESTED | E/reports.ts `cashIncome` l.227, `recognise` l.209; `incomeStatement` in service.ts l.1458 switches on basis; T/reports-m6.test.ts l.168-232; UI/App.tsx l.993-1028 (Accrual / Cash basis tabs, bridge table) | OK |
| 8 M7 / 11 M7 | Attachments (types, 10 MB, magic bytes, SHA-256 re-checked, delete only on drafts) | BUILT+TESTED | E/productivity.ts `addAttachment` l.102, `readAttachment` l.141, `deleteAttachment` l.158, MAX_ATTACHMENT_BYTES l.38, signature table l.47; server.ts l.616-619; T/m7.test.ts l.42-113; UI/Productivity.tsx (attachments) | OK |
| M7 | Recurring templates (weekly/monthly/quarterly/yearly; run what is due; max 24 per run; unique key; draft or post; no drift on the 31st) | BUILT+TESTED | E/productivity.ts `occurrenceDate` l.75, `MAX_PER_RUN = 24` l.80, `runDue` l.270, `createTemplate` l.222; server.ts l.620-630; T/m7.test.ts l.131-249; UI/Productivity.tsx l.126-145 ("Run what is due") | OK. No background timer by design. |
| M7 | CSV export for every record kind and main reports (BOM, formula-safe, decimals) | BUILT+TESTED | E/dataio.ts `toCsv` l.52, `cell` l.46, `exportCsv` l.295; server.ts l.633; T/m7.test.ts l.264, l.285; UI/Productivity.tsx (Export to CSV tab) | OK |
| M7 | CSV import (accounts, customers, vendors, open invoices, open bills, journal drafts), check then import, all or nothing | BUILT+TESTED | E/dataio.ts `IMPORTS` l.124, `runImport` l.401 (preview rolls back); server.ts l.634-639; T/m7.test.ts l.319-419; T/crash.test.ts l.130 (duplicate-file refusal, extra) | OK |
| M7 | Full open export ZIP with manifest, refuses on bad fingerprint, owner only | BUILT+TESTED | E/dataio.ts `exportFull` l.306; server.ts l.632; T/m7.test.ts l.452, l.477; UI/Productivity.tsx l.429-434 | Beyond plan: optional password-protected export (UI l.434). Plan text does not mention it. |
| M7 | Nested transactions as savepoints | BUILT+TESTED | E/service.ts `tx` l.155-159 (SAVEPOINT); used by `postAllDrafts` l.587 and import; T/post-all.test.ts l.25; T/m7.test.ts l.337 | OK |
| 8 M8 / 11 M8 | Electron shell, locked-down window, single instance, 4 IPC things | PARTIAL | packages/desktop/src/main.ts (sandbox l.205, setWindowOpenHandler l.197/214, requestSingleInstanceLock l.311); packages/desktop/src/preload.cjs; T/desktop-shell.test.ts l.14-60 (static source pins) | Test is source-text matching; the shell is never run by a test (the file says so). Plan says the screens get "exactly four things"; the test pins SIX: isDesktop, pickBackupFile, pickBackupFolder, pickFolder, showCompanyFolder, info (T/desktop-shell.test.ts l.30). AUDIT-STATUS.md says three. Plan text is stale. |
| M8 | Engine serves built screens with strict CSP, traversal refused, GET/HEAD only | BUILT+TESTED | E/server.ts static server (l.119); T/desktop-engine.test.ts l.61, l.88; T/security.test.ts l.311 | OK |
| M8 | Data location ~/Bookkeeping/Data, legacy ~/Books folders honoured | BUILT+TESTED | E/data-dir.ts `EARLIER_PRODUCT_NAMES` l.9; T/data-dir.test.ts | OK |
| M8 | macOS installers (unsigned) | BUILT (no test) | packages/desktop/electron-builder.yml (mac dmg+zip, identity null); packages/desktop/release/Bookkeeping-0.0.0-arm64.dmg and .zip exist (built Dec 9) | Only arm64; built artefacts are older than the stage dir (Dec 13), so release/ may not match current source. T/desktop-shell.test.ts pins the config but nothing exercises a packaged app. Plan's "packaged app was launched for real" proof is not reproducible from the repo (no script or test). |
| M8 | Update + rollback safeguards: file from newer version refused untouched | BUILT+TESTED | E/db.ts `FileTooNewError` l.616; `checkCompanyFile` l.585; T/desktop-engine.test.ts l.19, l.129; T/hardening.test.ts l.134 | OK |
| M8 | Shell backs up open company before installing an update | BUILT (no test) | packages/desktop/src/main.ts l.277-307 (`autoUpdater`, `workspace?.backupNow()` before `quitAndInstall`) | No test (cannot run in suite). Plan itself says "untested (needs signed build and feed)". Also: no true program rollback/downgrade; "rollback" = refuse newer file + pre-update backup + restore from backup. |
| M8 | Unopenable company at start-up reported, nothing changed | BUILT (no test) | packages/desktop/src/main.ts l.329 | no test |
| M8 | Restore from outside the folder | BUILT+TESTED | E/workspace.ts `importBackup` l.425; T/desktop-engine.test.ts l.95; UI/Company.tsx | OK |
| M8 | Release must be signed, updates must use https | BUILT+TESTED | packages/desktop/release-guard.mjs; T/hardening.test.ts l.87 (V13) | OK |
| M8 | Signing, notarisation, update feed, Windows and Linux builds | NOT BUILT | electron-builder.yml has win (nsis) and linux targets, never built; no certificate; pack.mjs reads CSC_*, BOOKS_UPDATE_URL | Plan says exactly this ("needs the owner"). Matches. |
| 8 M9 / 11 M9 | Sample data (Northwind) via `npm run seed` | BUILT+TESTED | scripts/seed-sample.ts; package.json `seed`; T/random.test.ts l.25 (builds, 41 of 41 checks OK, deterministic, never overwritten, net income pinned) | Plan's counts (39 invoices, 46 bills) not individually re-counted. |
| M9 | Random runs (hurried user, 0 to 6 decimals), small run per pass, long run script | BUILT+TESTED | T/fuzz-lib.ts; scripts/long-run.ts; T/random.test.ts l.15 (places 0,2,3,6; 3 seeds x 140 ops) | Per-test run uses 0,2,3,6 only; long run covers 0,1,2,3,4,6. No place 5 in either. Plan's risk row says "at every precision from 0 to 6". |
| M9 | Security review (every route as viewer / nobody / foreign site; route list read from source) | BUILT+TESTED | T/security.test.ts l.53-290; SECURITY-AUDIT.md; AUDIT-STATUS.md | "Viewer could call run recurring" fix is covered by the all-routes viewer test (l.60). OK |
| M9 | Control characters in file passwords refused; download names encoded | BUILT+TESTED | T/security.test.ts l.140, l.164 | OK |
| M9 | Health screen with reminders (no recent backup, not encrypted) and banner and menu marker | BUILT (partial test) | UI/Health.tsx (reminders l.50-76), UI/App.tsx l.259 (menu marker), l.368 (banner), `useHealth`; engine checks tested via checkBooks tests (T/m1 l.163, T/safeguards l.187); route adds a backup line server.ts l.567-575, T/backup-plan.test.ts | UI behaviour itself untested (no UI test harness exists) |
| M9 | Keyboard entry grids (Enter, Shift+Enter, paste block) in journal, invoice, credit memo, bill, vendor credit | BUILT (no test) | UI/grid.ts `gridEnter` l.19, `gridPaste`; used in UI/App.tsx l.640 (journal), UI/Sales.tsx l.431, UI/Purchases.tsx l.372 | No test of any kind found for grid.ts (grep in engine/test, shared/test, ui). Not verified that invoice AND credit memo (and bill AND vendor credit) share the same editor component; both routed through the same screen file. |
| M9 | Accessibility: one watcher, labels, skip link, focus; audit over 17 screens | BUILT (no test) | UI/Accessibility.tsx | No script or test found for the "audit over 17 screens". Plan admits: no screen reader test, contrast not measured. Decision 39 targets WCAG AA, which is therefore unverified. |
| M9 | Beta with real books | NOT BUILT | n/a | Plan: needs real use. |

## UI-first check for milestones marked Done

| Milestone | UI screen present? | Engine test present? | Verdict |
|---|---|---|---|
| M0 | Yes: UI/App.tsx settings, DevPanel | Yes | OK, except invariants not in dev panel |
| M1 | Yes: journal, accounts, periods, audit (App.tsx) | Yes: m1, ledger | OK |
| M2 | Yes: reports (App.tsx), Periods and Fiscal years (App.tsx l.1474) | Yes: m2, drill | OK |
| M3 | Yes: Auth.tsx, Company.tsx (backup, restore, encryption), Users | Yes: m3, encryption | OK |
| M4 | Yes: Sales.tsx | Yes: sales*, sales-http | OK |
| M5 | Yes: Purchases.tsx | Yes: payables*, | OK |
| M6 | Yes: Reports2.tsx, App.tsx income statement toggle | Yes: reports-m6 | OK |
| M7 | Yes: Productivity.tsx | Yes: m7 | OK |
| M8 | Desktop shell only (no new screens beyond Company file picker) | Static source pins only | Shell and update path have no run-time test |
| M9 | Health.tsx, grid.ts, Accessibility.tsx | Engine side yes (random, security); UI side no | Keyboard grid and accessibility have no tests |

## Section 11 "decisions made while building" detail rows not covered above

| Plan ref | Claim (short) | Status | Evidence | Notes/discrepancy |
|---|---|---|---|---|
| 11 M3 | Engine uses scrypt hashed passwords | BUILT+TESTED | E/service.ts `hashPassword` l.112 (N=2^17); T/m3.test.ts l.175; T/encryption.test.ts l.73 | Plan does not say N=2^17 and upgrade-on-login; fine |
| 11 M4 | Void entry marked `void`; document entries not reversible by hand | BUILT+TESTED | T/sales.test.ts l.523 | OK |
| 11 M5 | Dates: apply not before bill date | BUILT+TESTED | T/payables-safeguards.test.ts l.94 | OK |
| 11 M5 | "Full bill, payment, prepayment cycle in the real screens on scratch company" | NOT BUILT (unverifiable) | no artefact | Manual proof claim only |
| 11 M5 | "Tax on purchases: no separate tax line" | BUILT | E/payables.ts `buildLines` l.161 (no tax rate input) | KP list covers it |
| 11 M7 | "Recurring tab shows how many items are due, checked at start and on window use" (M8 text) | BUILT (no test) | UI/Productivity.tsx, UI/App.tsx `/api/recurring` poll | no UI test |
| 11 M8 | Engine "developer panel is not part of the built app" | BUILT | UI/api.ts `SHOW_DEV_PANEL = !env.PROD`; E/server.ts `devLog` option | no test |
| 11 M9 | Seed refuses to finish unless every health check passes | BUILT+TESTED | T/random.test.ts l.25 asserts "41 of 41 OK" | OK |

## Section 9 Risks

| Risk | Plan mitigation | State | Evidence |
|---|---|---|---|
| Rounding errors | Exact scaled integers, remainder allocation, random tests 0 to 6 | Resolved in code, small gap | packages/shared/src/money.ts (BigInt, `allocate`); packages/shared/test/money.test.ts l.42; T/ledger.test.ts l.153; T/sales.test.ts l.697. Random tests cover places 0,1,2,3,4,6 (long run) and 0,2,3,6 (per pass); place 5 never. |
| Changing decimal places mid-life | New transactions only, owner permission, logged | Resolved in code | T/ledger.test.ts l.133; T/sales.test.ts l.791; E/service.ts `updateSettings` l.298 (settings.manage = owner) |
| Cash flow correctness | Reconciliation invariant, textbook cases | Resolved in code (invariant); "textbook cases" unknown | E/reports.ts addChecks l.360; T/reports-m6.test.ts l.49. No named textbook fixture found (searched reports-m6, m2, drill). |
| Two SQL dialects drift | Same suite on both, minimal DB logic, query builder | Still open (not started) | Only SQLite exists. No query builder; heavy trigger-based logic in SQL (E/*-schema.ts), which is the opposite of "minimal DB-level logic" and will be hard to port. |
| Sync complexity later | UUIDs, change log, number blocks | Partly resolved; CONTRADICTED for number blocks | UUIDs and `change_log` present (E/db.ts). Document numbers are `MAX(number)+1` triggers (E/sales-schema.ts l.102-103); no `number_sequences` table and no per-device block (grep number_sequence, sequence, per-device in E: nothing). PLAN.md l.121 and decision 21 claim blocks exist. A hub-and-spoke design (docs/HUB-AND-SPOKE-PLAN.md, E/hub.ts, E/spoke.ts) has since replaced two-way sync for now. |
| Bad update corrupts a file | Backup before every migration, rollback, migration tests | Resolved in code (except real update path unrun) | E/db.ts `backupBeforeMigration` l.607, per-migration BEGIN/ROLLBACK l.621-630; T/m3.test.ts l.58; T/safeguards.test.ts l.302, l.364; T/desktop-engine.test.ts l.19. Update-install path unrun (see M8). |
| Lost encryption password | Warnings, optional per file, recommend backups | Resolved in code | UI/Company.tsx l.395 banner; UI/Health.tsx l.76 reminder; E/recovery.ts adds recovery seed (T/first-run.test.ts l.59) for the Administrator password |
| Installer trust warnings | Budget for code signing | Still open | No certificate; electron-builder.yml `identity: null`; release-guard.mjs refuses an unsigned release |
| Scope creep | Section 6 is the contract | Still open / exceeded | The repo now holds mail intake, bank import, AI bill drop, tax return, hub and spoke, which are beyond v1 section 6 (E/mail*.ts, E/bank*.ts, E/tax*.ts, E/hub.ts). Plan sections 11 (M10), 15, 16 acknowledge part of this. |

## Section 10 Open items

| Item | State | Evidence |
|---|---|---|
| SQL Server edition and hosting (phase 3) | Still open | No SQL Server code anywhere (E/db.ts l.2 comment only) |
| Product name and final branding | Partly resolved in code, final decision open | Default product name "Bookkeeping" (T/product-name.test.ts l.39), PRODUCT_NAME_MIGRATION E/db.ts l.433, earlier name "Books" kept for data folders E/data-dir.ts l.9. No final brand or logo. |
| Licensing and pricing | Unknown (no code or doc trace) | grep licen in package.json, README.md, packages/*/package.json: nothing |
| Starter chart numbering (4-digit, 1000s assets ...) | Resolved in code as the proposed default; owner confirmation not recorded | E/service.ts `STARTER_CHARTS` l.79 uses exactly the proposed scheme (1xxx assets, 2xxx liabilities, 3xxx equity, 4xxx revenue, 5000 COGS, 6xxx expenses). Plan item still says "awaiting confirmation". |
| Per-device number blocks for sync (phase 3) | Still open | no code (see Risks) |
| Unit price and quantity decimal setting (0 to 6) separate from amounts | Resolved in code | `unitDecimals` E/sales.ts l.21, l.252; UI/App.tsx l.1262; T/sales.test.ts l.179 |
| "Live editing" meaning | Resolved (already marked in plan) | drafts and master data editable: E/service.ts `updateDraft` l.536, `updateAccount` l.796, customers/vendors update routes |

## Counts (milestone and detail tables, section 9/10 excluded)
BUILT+TESTED 68, BUILT (no test or partial test) 8 plus 3 plain BUILT rows, PARTIAL 4, NOT BUILT 4, CONTRADICTED 1 (stale test/health-check counts). Starter chart count (32 vs "29") and preload "four things" (actually six) are discrepancies noted inside rows rated BUILT+TESTED / PARTIAL.
