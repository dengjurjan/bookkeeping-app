# Plan against code (2026-12-14)

A read-only audit of every claim in `PLAN.md` against the code, plus a reverse pass listing what exists in the code but not in the plan. Nothing was run: "tested" means a test exists that asserts the claim, not that it was executed for this audit. Row-by-row tables with file evidence are in `docs/plan-vs-code/` (A to G, named below). The UI has no tests at all, so UI-only behaviour is never "tested" here.

| Slice | Plan part | File | Rows | Built+tested | Built, no test | Partial | Not built | Contradicted |
|---|---|---|---|---|---|---|---|---|
| A | Decisions 1-39, sections 3-7 | `A-decisions.md` | 109 | 57 | 5 | 26 | 10 | 11 |
| B | Milestones M0-M9, risks, open items | `B-milestones.md` | 88 | 68 | 11 | 4 | 4 | 1 |
| C | M10 intake, section 12, known problems, security audit | `C-intake-enforcement-kp.md` | 105 | 56 | 17 | 9 | 2 | 6 |
| D | Mail MI-1 to MI-31, 15.1, 15.3 | `D-mail-MI1-31.md` | 47 | 30 | 2 | 9 | 2 | 4 |
| E | Mail MI-32 to MI-65, 15.4, 15.6 | `E-mail-MI32-65.md` | 34 | 20 | 4 | 4 | 2 | 0 |
| F | Tax, wizard, service (MI-66 to MI-71, 16) and the taxapp port gap | `F-tax-wizard.md` | see file | | | | | |
| G | Code the plan does not mention | `G-code-not-in-plan.md` | inventory | | | | | |

Size today: engine 19,695 lines, 91 test files with about 877 tests; UI about 10,450 lines and 0 tests; shared 1,260 lines with 19 tests; desktop 498 lines; 36 migrations, all inline in TypeScript.

## What is solid
Ledger, invoices and bills with payments and credits, reports, year-end close, users and roles, encrypted files, backups, bank statements (CSV and PDF) with matching, mail capture, filing, reading, mail client, cleanup, statement matching, the Form 1040 calculation (65 parity cases, 300 sweep scenarios, 2,062 tax-table rows), tax return files, W-2 and 1098 readers, the first-launch wizard, recovery seed, start-up login. Every milestone marked Done has a screen and an engine test. 18 of 22 enforcement rules checked in section 12 exist in all four layers.

## Things that are wrong or at risk (act on these)
1. **The mail monitor probably does not run in the desktop app.** The 15-minute check (with the 7-day auto-release and filing retries) is started only in the standalone server entry (`server.ts`, inside the run-directly guard). `desktop/src/main.ts` never calls `mailTick`. Confirmed by reading the code and the built bundle; not confirmed at runtime. "Check now" works. This matters most for a server PC.
2. **Encrypted files are not remembered across a restart** (MI-46 and MI-47 claim keychain storage for file passwords; only mail tokens, TLS key and AI keys are stored). A restarted host serves nothing until the Administrator unlocks each file.
3. **GitHub:** `release.yml` also starts on a pushed tag matching `v*`. It builds installers and makes a draft release only, but it conflicts with "nothing runs unless asked". `test.yml` is manual only.
4. **Reversal rules and fiscal-start lock exist only in the engine and UI**, not in the database (section 12 claims a DB layer). Journal lines have an INSERT trigger but no UPDATE trigger for the amount ceiling and memo length. Reopening a closed month outside a closed year needs no reason at the database level.
5. **Mail rights differ from 15.3:** the connector can disconnect their own mailbox (test asserts it) and request an access-level change; viewers are refused captured documents (matches MI-48, not 15.3); "connector approves a document for outside AI" is not built (the owner or bookkeeper presses "Ask"). No test calls any `/api/mail/*` route; rights are proven at the service layer only. No test proves a backup or export holds no mail token. Without Electron, tokens fall back to a 0600 plaintext file.
6. **Numbering:** document numbers are `MAX(number)+1` under triggers. There is no number-sequence table and no per-device number blocks, which the sync design (D21) and the data model depend on.
7. **Not as promised:** reports export as CSV only (plan: PDF and Excel); no "not GAAP" label on the cash-basis report, which covers the income statement only; no language files (text is hard-coded); no logo setting; no update rollback; installers unsigned and arm64 only; no contrast or screen-reader check, so WCAG AA is unverified; OFX import not found.
8. **Foreign currency (MI-11) is not built**; the `foreign_currency` and `possible_duplicate` flags are never set. Link-only invoices in the email body are skipped, not flagged (MI-10). There is no automatic document-type detector (MI-8). The personal starter chart (MI-39) is not built. MI-59 masks only the IBAN.
9. **Tests missing:** no UI tests; desktop shell, native helpers and build scripts have no direct tests; the Microsoft Graph code is tested only against a fake; S7, S12 and S14 of the security audit are not in `security-fixes.test.ts`.
10. **Open known problems:** KP-1 changed (hash-chained audit with signed checkpoints outside the file) but posted data is not hashed and the health check compares trigger names only; KP-5 (aging always as of today) open; KP-9 recurring timer open; KP-12 reversal gap open; the sales-tax rate lookup is not built.

## What is left to build
- **Tax return stage 5:** Business income step (calculation exists, step not built), Investments and gifts, State return, 1099-INT/DIV text readers, scanned-form OCR, Schwab/UBS composites and 1099-R, donation letters, unsupported-form blockers, the review screen with page images, scenarios, the report snapshot export, filled IRS forms (new work; taxapp never had them). Parameter packs: 2025 verified for A1 and A2 only; A3 (reconcile to a filed return), A4 (independent calculator) and A5 (CPA review) have no evidence; 2026 is provisional.
- **Mail:** foreign currency, link-in-body invoices, detector, invoice linking in Phase 5 (receipts only today), launch at login, measured extraction accuracy on real documents, real sign-in with a personal and a work Microsoft account, a shared mail package.
- **Later phases in the plan:** SQL Server, cloud and sync, fixed assets, inventory, payroll, multi-currency, the background service (section 16, nothing exists).

## Code that exists but the plan does not describe
AI controls (consent, one-AI-at-a-time, cost ceiling, per-service switches; migrations 15-20, `/api/ai/*`, `AiSettings.tsx`); the connected-computers hub and spoke (port 4443, join codes, discovery, live updates, presence, edit-conflict check; described only in `docs/HUB-AND-SPOKE-PLAN.md`); desktop shell behaviour (shell.json, first-run mode choice, crash backup and relaunch, menus); automatic backups with retention and a second folder, audit checkpoints, the password-sealed export; scripts (secret check and pre-commit hook, dev-trust, make-media, package-source); `/api/capabilities` and the `AppSwitcher` screen; the Windows OCR helper (the plan says other platforms refuse scans).

## Stale text in the plan and docs
Section 15 heading and `docs/MAIL-INTAKE-HANDOFF.md` line 1 ("nothing built"); a comment in `Mail.tsx` line 5, `server.ts` line 577 and the `mail-schema.ts` header; M10c heading ("not yet") although a supplier invoice becomes a draft bill; the first-launch wizard has five steps, not three (MI-71), and MI-71 omits the start-up login, the password modals and the once-per-start picker; section 16 calls the start-up login "already planned" (it is built); the end of MI-69 ("not yet: readers, wizard"); the Toast timings (code: no pin, error 7 s, warning 9 s, success 1 s); starter chart has 32 accounts, not 29; test counts in M5 and M8 are far behind; "lost password is unrecoverable" is now partly replaced by the recovery seed; migrations 12, 14-22 and 36 are never listed; bank import and reconciliation are built though decisions 5 and 34 call them later.

## Suggested order
1. Decide and fix the desktop mail monitor and the encrypted-file restart problem (items 1 and 2), because both decide whether the host can serve unattended.
2. Make `release.yml` manual-only (item 3).
3. Close the database-layer gaps in section 12 (item 4) and add the missing tests (item 9).
4. Correct the plan text (stale list above) so it is a true record.
5. Then continue with tax stage 5 and the mail gaps.

## Update (same day, after the audit)
Done since: the desktop mail monitor and open-at-start keychain opt-in (PLAN.md MI-72); migration 37 database safeguards for reversals, line updates, period reopen and fiscal start (MI-73); new tests for S7, S12, S14, mail rights over the web interface, mail tokens kept out of the file and export, random runs at every decimal place; the stale plan text is corrected and sections 2.1 to 2.3 record where the code differs from the decisions, what exists outside the plan, and what the owner deferred (`release.yml` manual-only) or dropped (foreign currency).
Still open from this report: tax stage 5, the mail gaps other than foreign currency, signed installers and update rollback, language files, report PDF and Excel export, per-device number blocks, UI tests, the mail rights that differ from 15.3 (an owner decision on each), and everything in the later phases.
