# Bookkeeping App: Product and Build Plan

Status: brainstorm complete, revised after review (decimal precision, UI-first build, open items). Ready to start building. Date: 2026-12-05.

## 1. Vision

A GAAP-minded, accrual-based bookkeeping application for small business owners and bookkeepers.

- Downloadable and fully independent on macOS, Windows and Linux. No server or internet needed.
- One company is one portable file.
- Built as an engine with an API, so the same engine later runs in the cloud for mobile and on-the-go apps.
- GAAP is a set of principles, not a feature list. The app enforces the mechanics GAAP depends on: double-entry, accrual basis, period cutoffs, an immutable audit trail and the full set of financial statements. It does not claim to make a user "GAAP compliant".

### Guiding principles

- **Trust at every layer.** The app is positioned as solid and trustworthy, so trust must hold at each layer, never only at the top. If a failure scenario can be imagined, it will happen, so it is addressed ahead of time, not after.
- **Quality over speed.** A fast app full of holes and bugs is worthless and nobody will use it. We ship only what is solid and reliable, even if it takes longer.
- **No single layer is the guard.** Every rule is enforced in the database and the engine, mirrored by the screen, checked by the health check and covered by tests (see section 12).

## 2. Decisions log

| # | Topic | Decision |
|---|-------|----------|
| 1 | Audience | Small business owners doing their own books, and bookkeepers serving clients |
| 2 | Multi-company | One company per file. Bookkeepers open a different file per client |
| 3 | Delivery | Installable desktop app (Electron) bundling the engine. Cloud later |
| 4 | Cloud audience | You and your clients first. Designed so multi-customer hosting (B) can be added later |
| 5 | v1 scope | Ledger plus invoices, bills and payments. Bank import and reconciliation come right after |
| 6 | Posted entries | Immutable. Mistakes are fixed by reversal, with a one-click "reverse and re-enter" |
| 7 | Period close | Hard lock per period. Reopen needs permission. Automatic year-end close into retained earnings |
| 8 | Basis | Accrual underneath, with an optional cash-basis report toggle labeled "not GAAP" |
| 9 | Sales tax | Simple: user-defined rates, tracked in a Sales Tax Payable account |
| 10 | Currency | One currency per company file, stored with a currency code. Multi-currency later. See decision 35 for how amounts are stored |
| 11 | Reports | Full set: trial balance, balance sheet, income statement, general ledger, cash flow statement, owner's equity statement, AR and AP aging, sales tax summary |
| 12 | Scheduled entries | Recurring entry templates in v1. Prepaid and fixed-asset schedules later |
| 13 | Users | Users and roles from day one (owner, bookkeeper, view-only). Desktop auto-signs in as owner. Every entry is stamped with its user |
| 14 | Attachments | Files can be attached to invoices, bills and journal entries, and travel with the company file |
| 15 | Data in and out | CSV import for setup data, PDF and Excel/CSV report export, full open-format export, one-click backup and restore |
| 16 | Stack | TypeScript everywhere: Node engine, React UI, Electron shell. SQLite on the desktop |
| 17 | Trust rule | The engine is the single source of truth. The UI never computes totals. The engine re-validates and sanitizes every input. Front-end validation is for user experience only |
| 18 | DB guardrails | Database constraints and triggers on the critical rules, as a second line of defense behind the engine |
| 19 | Databases | SQLite (desktop) and SQL Server (cloud). Not SQL Express on the desktop, since it is not cross-platform or single-file. The same test suite runs on both |
| 20 | Sync | Eventually true two-way sync with the cloud acting as referee. Not in v1 |
| 21 | Sync timing | v1 is desktop only, built sync-ready (UUIDs, change log). Per-device number blocks dropped 2026-12-15 (MI-86): the server alone numbers documents |
| 22 | Encryption | Optional per-file encryption using SQLCipher |
| 23 | Starter data | One standard small-business starter chart of accounts, editable |
| 24 | Fiscal year | User picks the fiscal year start month. All periods, closes and reports follow it |
| 25 | Invoice delivery | App creates the PDF and the user sends it. Email and online payment links come with the cloud phase |
| 26 | Updates | Auto-update with an automatic backup before any database change, and rollback. Code-signed installers (budget roughly $100 to $400 a year) |
| 27 | Licensing | Undecided. Build as closed. Use only permissively licensed libraries (MIT, Apache or similar) |
| 28 | Locale | English only. User-selectable date and number formats. All UI text in language files |
| 29 | Deleting | Records with history can only be archived. Unused ones can be deleted |
| 30 | Numbering | Automatic, locked, gap-free, with an optional prefix. Cancelled documents are voided and remain in the list. Vendor bills store the vendor's own number as a reference |
| 31 | Payments | Partial payments, split payments, credit memos, overpayments and deposits. Bad-debt write-off fits the same design |
| 32 | UI feel | Xero-style simplicity plus fast keyboard entry. Layouts must be swappable later |
| 33 | Testing | Standard tests, accounting invariant checks, and generated random testing. Also exposed as a user-facing "check my books" health check |
| 34 | After v1 | Bank import and reconciliation first, then cloud and sync, then fixed assets and inventory, then payroll |
| 35 | Decimal precision | Up to 6 decimal places supported. The number of decimal places is an end-user preference in company settings. Amounts are stored as exact scaled integers (6 implied decimals), never floating point. See section 3 |
| 36 | Tax rounding | Both methods supported (round per line, or round once per document). User setting in company settings, applied to new documents only |
| 37 | UI first | A working UI exists from the first milestone (M0) and grows with every milestone. It is used to test and verify the engine live as features are built |
| 38 | Branding | The application is brandable. Product name, logo and colors are settings, not hard-coded. Final name decided later |
| 39 | Accessibility | Target WCAG AA |

### 2.1 Where the code differs from these decisions (audit, 2026-12-14)

The decisions above are the plan as written. `docs/PLAN-VS-CODE.md` checked each against the code; these are the differences, so this log is a true record. Row-by-row evidence is in `docs/plan-vs-code/`.

| Decision | As built |
|----------|----------|
| 5, 34 (bank import "after v1") | Built: CSV and PDF statements, matching suggestions and journal drafts (M10a, M10b, MI-64). OFX import is built (MI-88). |
| 8 (cash basis) | The "not GAAP" label is not shown; the cash-basis report covers the income statement only. |
| 13 (desktop signs in as the owner) | Automatic sign-in is optional and the first-launch wizard leaves it off; the app starts at the Administrator login (MI-71). |
| 15 (PDF and Excel export) | Reports export as CSV only; PDF exists for invoices; there is no Excel writer. |
| 21 and the data model (per-device number blocks) | Not built. Document numbers are `MAX(number)+1` under database triggers; there is no number-sequence table. Two-way sync (decision 20) will need this first. |
| 26 (updates with rollback) | Backup before a database change is built and tested; update rollback is not built; installers are unsigned and arm64 only. |
| 28 (language files) | UI text is in the screens; there are no language files. |
| 38 (branding) | Product name, accent colour and logo are settings (logo: MI-87). |
| 39 (WCAG AA) | Accessibility helpers and ARIA are in place; no contrast measurement or screen-reader test was done, so AA is unverified. |
| Section 4 (data model) | Void is a separate reversing entry, not a status; payments, applications and credit memos are separate sales and purchase tables; there is no deposits table (a deposit is an unapplied payment); the change log keeps a JSON detail, not old and new values. |
| Section 3 (architecture) | No query-builder layer (raw SQL); the screens do not import the shared validation schemas, only the engine does. |

### 2.2 Built outside the numbered plan

These exist in the code and are described elsewhere or not at all: the AI controls (consent, one AI at a time, a cost ceiling per search, per-service switches; migrations 15 to 20, `/api/ai/*`, `AiSettings.tsx`); the connected-computers hub and spoke (`docs/HUB-AND-SPOKE-PLAN.md`, `docs/NETWORK.md`; migration 22); the desktop shell's own behaviour (`shell.json`, first-run mode choice, backup and relaunch after an uncaught error); automatic backups with retention and a second folder, audit checkpoints kept outside the file, and the password-sealed export (`SECURITY-AUDIT.md`, `AUDIT-STATUS.md`); the secret check and pre-commit hook (`scripts/check-secrets.ts`, `.githooks`); `/api/capabilities`; the Windows text-recognition helper (`engine/native/windows`).

### 2.3 Deferred and dropped (owner's decisions, 2026-12-14)

- **Deferred:** make `release.yml` manual-only. It currently also starts when a tag matching `v*` is pushed (it builds installers and a draft release only; `test.yml` is manual). Nobody pushes tags without asking, so nothing runs; the change waits until the owner says.
- **Dropped:** foreign currency in mail (MI-11) is not needed.

## 3. Architecture

```
 UI layer (React)                      swappable presentation layers
   logic layer (view models, forms)    no visual styling, no accounting math
        |
        |  API (HTTP/JSON, same contract locally and in the cloud)
        v
 Engine (Node + TypeScript)            the only place that computes or decides
   - validation and sanitization       re-checks every input
   - accounting rules and posting
   - reports
   - auth, roles, audit stamping
   - sync-ready change log
        |
        v
 Database access layer (query builder, e.g. Kysely)
        |
   SQLite / SQLCipher (desktop)   |   SQL Server (cloud)
   constraints and triggers on the critical rules, written once per dialect
```

Key rules:

1. The UI never touches the database. It only talks to the API, locally and in the cloud.
2. Validation rules live in one shared schema (for example Zod), used by both layers. The engine runs them independently on every request.
3. Money is exact, never floating point. Every amount is stored as a whole number of the smallest internal unit (one millionth, so 6 decimal places). The company setting "decimal places" (0 to 6, default 2) controls how amounts are rounded when documents and entries are created, and how they are displayed. Details:
   - Posted amounts are stored at full internal precision, so changing the preference later never rewrites history. A change applies to new transactions only, needs owner permission, and is recorded in the change log.
   - The engine uses BigInt or a decimal library. JavaScript's normal numbers cannot hold these values safely. The API sends amounts as strings, not JSON numbers.
   - Rounding happens only in the engine. Tax is rounded per line or per document, according to the company setting (decision 36). When an amount is split (payments across invoices, tax across lines), the engine allocates the remainder so the parts always add up to the whole.
   - Assumption to confirm: a second setting for unit prices and quantities (also 0 to 6) so a unit price can have more decimals than the totals.
4. All IDs are UUIDs. Every change is recorded in a change log with user, device and time.
5. Design tokens (colors, spacing, fonts) live in one place, so themes and dark mode are easy.
6. Libraries must be permissively licensed.
7. Branding (product name, logo, colors) comes from one branding configuration, read at runtime by the UI. Installer names and icons come from the same configuration at build time.
8. The UI is built from the start (see section 8) and is the day-to-day way we verify every engine feature.

## 4. Data model outline

Core entities (all with UUID, created and updated by, device ID, timestamps):

- **company_settings**: name, currency, fiscal-year start month, date and number formats, decimal places for amounts (0 to 6), decimal places for unit prices and quantities (0 to 6), tax rounding method (per line or per document), tax defaults, numbering prefixes, branding (product name, logo, colors).
- **users, roles, permissions**: owner, bookkeeper, view-only. Desktop has an auto-signed-in owner.
- **accounts**: code, name, type (asset, liability, equity, revenue, expense), normal balance, parent, archived flag.
- **periods**: start, end, status (open or closed), closed by and when.
- **journal_entries**: number, date, period, status (posted or voided), source (manual, invoice, bill, payment, recurring, year-end close), `reversal_of`, memo.
- **journal_lines**: entry, account, debit amount, credit amount (scaled integers, 6 implied decimals), memo, optional customer or vendor.
- **customers, vendors**: contact details, terms, archived flag.
- **tax_rates**: name, rate, payable account.
- **invoices and invoice_lines**: customer, dates, terms, tax, status, posted entry.
- **bills and bill_lines**: vendor, vendor reference number, dates, terms, tax, status, posted entry.
- **payments**: direction (received or paid), date, method, amount, bank account.
- **payment_applications**: payment to document, amount applied (enables partial, split and overpayment).
- **credit_memos**: customer or vendor side, applied to documents or refunded.
- **deposits**: money received before an invoice exists, held as a liability until applied.
- **recurring_templates**: entry template, schedule, next run, end.
- **attachments**: linked record, filename, content hash, stored with the company file.
- **number_sequences**: per document type, with per-device blocks reserved for later sync.
- **change_log**: record, field, old and new value, user, device, time.

## 5. Accounting invariants

These must always be true. They are enforced in the engine, partly enforced by database triggers, run after every automated test, and exposed to users as the "check my books" health check.

1. Every journal entry has total debits equal to total credits.
2. Posted entries are never updated or deleted. Corrections are new reversing entries.
3. Nothing can be posted into a closed period.
4. Assets equal liabilities plus equity on every balance sheet.
5. Trial balance totals match the ledger. Subledgers (AR, AP) match their control accounts.
6. Document numbers are sequential and gap-free per type.
7. Payment applications never exceed the payment or the document balance.
8. The cash flow statement reconciles to the change in cash on the balance sheet.
9. After year-end close, all income statement accounts are zero and retained earnings absorbs the result.
10. Archived records still appear in historical reports.
11. Every stored amount is a whole number of internal units and respects the rounding precision in force when it was posted. Allocated parts (split payments, tax on lines) always sum exactly to the whole.

## 6. v1 scope

Included:

- Company file creation, settings (fiscal year, decimal places, tax rounding method, formats, branding), optional encryption, starter chart of accounts.
- Users and roles with audit stamping.
- Chart of accounts management (with archive).
- Journal entries: manual, reversing, "reverse and re-enter", recurring templates.
- Customers and vendors.
- Invoices (PDF output), bills, payments, credit memos, overpayments, deposits, bad-debt write-off.
- Simple sales tax.
- Period locking and automatic year-end close.
- Reports: trial balance, balance sheet, income statement, general ledger, cash flow, owner's equity, AR and AP aging, sales tax summary. Cash-basis toggle.
- Attachments.
- CSV import (setup data), report export (PDF, Excel/CSV), full open-format export, backup and restore.
- "Check my books" health check.
- Installers for Mac, Windows and Linux, auto-update with pre-migration backup.

Not in v1 (later phases): bank import and reconciliation, cloud, sync, multi-currency, fixed asset and prepaid schedules, inventory, payroll, email sending, online payments, extra languages, multi-customer hosting.

## 7. Roadmap

| Phase | Theme | Contents |
|-------|-------|----------|
| 1 | v1 desktop | Everything in section 6 |
| 2 | Bank reconciliation | Bank import (CSV and OFX), matching rules, reconciliation reports |
| 3 | Cloud and sync | Server (SQL Server), API auth, mobile-ready API, two-way sync, email invoices, online payment links |
| 4 | Fixed assets and inventory | Depreciation schedules, prepaid schedules, stock tracking, cost of goods sold |
| 5 | Payroll | Pay runs, withholding, payroll liabilities (a product of its own) |
| Later | Extras | Multi-currency, extra languages, multi-customer hosting, extra UI layouts |

## 8. Build order for v1

Each milestone ends with the invariant tests green.

- **M0 Foundations and walking skeleton.** Repo and tooling, shared validation schema, database layer, migration system, design tokens, branding configuration, CI running tests on SQLite. Decide SQL Server test setup early. Also a running UI shell from day one: a React app with hot reload, talking to the engine API, with a company settings screen (including decimal places) and a developer panel that shows API calls, validation errors and the invariant checks live.
- **M1 Ledger core.** Accounts, periods, journal entries, posting rules, immutability triggers, reversal, audit and change log. Invariant checker and the first random-sequence tests.
- **M2 Reports foundation.** Trial balance, general ledger, balance sheet, income statement. Period close and year-end close.
- **M3 Users, roles, company file.** Roles, auto-signed-in owner, settings, encryption option, starter chart of accounts, backup and restore.
- **M4 Receivables.** Customers, invoices (PDF), tax rates, payments, partial and split application, credit memos, deposits, overpayments, write-offs. Numbering. AR aging.
- **M5 Payables.** Vendors, bills, payments, vendor credits. AP aging.
- **M6 Remaining reports.** Cash flow statement, owner's equity statement, sales tax summary, cash-basis toggle.
- **M7 Productivity.** Recurring templates, attachments, CSV import and export, full open export.
- **M8 Desktop packaging.** Electron shell, installers, code signing, auto-update with pre-migration backup.
- **M9 UI polish and hardening.** Keyboard entry grids, accessibility, health-check screen, full random-test runs, security review, beta with real books.

**UI-first rule:** the UI is built from M0 and alongside every milestone. A milestone is not done until its features can be used and checked by hand in the UI, not only through automated tests. The UI never computes accounting results. It shows what the engine returns, so what we see live is what the engine really did. M9 is polish only, not the first time the UI exists.

## 9. Risks and mitigations

| Risk | Mitigation |
|------|-----------|
| Rounding errors (taxes, splits, up to 6 decimals) | Exact scaled integers, BigInt or decimal library (never JS numbers), amounts as strings in the API, remainder allocation, random tests on splits at every precision from 0 to 6 |
| Changing decimal places mid-life | Applies to new transactions only, owner permission, logged. History is stored at full precision and is never rewritten |
| Cash flow statement correctness | Reconciliation invariant, test against known textbook cases |
| Two SQL dialects drift apart | Same suite on both, minimal DB-level logic, query builder |
| Sync complexity later | Sync-ready model now (UUIDs, change log, number blocks). Immutable entries make most merges conflict-free |
| Bad update corrupts a company file | Backup before every migration, rollback, migration tests |
| Lost encryption password | Clear warnings, optional per file, recommend backups |
| Installer trust warnings (Mac, Windows) | Budget for code signing from the start |
| Scope creep | v1 list in section 6 is the contract. Everything else is a later phase |

## 10. Open items to revisit

Decided since the first draft: tax rounding is a user setting with both methods supported (decision 36). Accessibility target is WCAG AA (decision 39). The product is brandable (decision 38).

Still open:
- Which SQL Server edition and hosting for the cloud phase. Decide at the start of phase 3.
- Product name and final branding. Decide later.
- Licensing and pricing. Decide later.
- Account numbering conventions in the starter chart. Proposed default: four-digit codes, 1000s assets, 2000s liabilities, 3000s equity, 4000s revenue, 5000s cost of sales, 6000s and up expenses, all editable. Awaiting confirmation.
- Per-device document number blocks for sync (phase 3). Note the tension with gap-free numbering. Options to decide later: provisional numbers offline with the final gap-free number assigned on sync, or a per-device prefix.
- Confirm the assumption that unit prices and quantities have their own decimal-places setting (0 to 6), separate from the amount setting.
- (Resolved) "Live editing" means hot reload in development, and free editing of drafts and master data in the app, with posted entries immutable (see section 11).

## 11. Build status

| Milestone | Status |
|-----------|--------|
| M0 Foundations and walking skeleton | Done |
| M1 Ledger core (periods, account rules, audit trail, reverse and re-enter) | Done |
| M2 Reports and year-end close | Done |
| M3 Users, roles, company files, backup and restore, encryption, starter chart | Done |
| M4 Receivables: customers, tax rates, invoices (with PDF), credit memos, payments, applications, refunds, write-offs, aging | Done |
| M5 Payables: vendors, bills, bill payments, vendor credits, prepayments, vendor refunds, AP aging | Done |
| M6 Remaining reports: cash flow statement, owner's equity statement, sales tax summary, cash-basis income statement | Done |
| M7 Productivity: attachments, recurring templates, CSV export and import, full open export | Done |
| M8 Desktop packaging: Electron shell, macOS installers (unsigned), update and rollback safeguards | Done for macOS; signing, update feed, Windows and Linux builds need the owner (see "Shipping") |
| M9 UI polish and hardening: sample data, long random runs, security review, health screen, keyboard grids, accessibility | Done, except the beta with real books (needs real use) |

Decisions made while building M3:

- **Driver.** The engine now uses a SQLCipher-compatible SQLite driver (`better-sqlite3-multiple-ciphers`, SQLCipher v4 format) for every file, encrypted or not. It replaced Node's built-in SQLite, which cannot encrypt.
- **Sign-in.** Every request is signed in. Automatic sign-in (a company setting, on by default for the desktop app) acts as one chosen user without a password. Turning it off requires logins (scrypt-hashed passwords, 12-hour sessions, a one-minute lock after five wrong passwords). The owner must have a password before it can be turned off.
- **Roles.** Viewer reads only. Bookkeeper enters, posts and reverses transactions and manages accounts. Owner also manages periods, fiscal years, settings, users and company files. Enforced in the engine on every action; the UI only hides what would be refused.
- **Safeguards.** There is always one active owner, and users are never deleted. The engine answers only requests to localhost, refuses requests from other websites, and requires JSON bodies.
- **Company files.** Many files in one folder; new, open, back up, restore. A restore always creates a new file. Every backup is integrity-checked. File names are validated so nothing can reach outside the folder.
- **Encryption.** Optional per file, set from the Company screen or when creating a company. The file is unreadable without the password, and a lost password cannot be recovered by the program itself, only with the recovery seed made at first launch (MI-71). Backups of an encrypted file are encrypted.
- **Starter chart.** New companies get a 32-account standard small-business chart (editable), or an empty one. Retained earnings is always present.

Decisions made while building M4:

- **Documents.** Invoices and credit memos are drafts until posted. Posting assigns a number (sequential with no gaps, with an optional prefix per document type) and creates the document's own journal entry. A posted document is frozen. The only change allowed is a void, which keeps the record and its number and adds a mirror entry marked `void`.
- **Receivables are controlled.** Accounts receivable and customer deposits can be touched only by sales documents, never by a manual entry, so the customer ledger and the general ledger cannot drift apart. They cannot change once documents exist. Document entries cannot be reversed by hand; the document is voided instead.
- **Money flow.** Invoice: debit receivables, credit revenue and tax payable. Payment: debit the bank account, credit receivables for what is applied and customer deposits for the rest (overpayments and deposits are the same thing: an unapplied payment, held as a liability). Applying that balance later debits deposits and credits receivables. Credit memo: the mirror of an invoice; applying it to an invoice moves no money; refunding it debits receivables. Write-off: debit bad debt expense, credit receivables.
- **Arithmetic.** Line net is quantity times unit price, rounded to the company's decimal places. Tax is rounded per line or once per tax rate per document (a company setting), with the remainder shared back to the lines so parts always add up. Each document remembers the decimal places and tax method it was made with.
- **Undoing.** A document can be voided only when nothing depends on it (no payments, credits, write-offs or refunds applied). Dependents are undone first, newest first. Lowering the decimal places is refused while any open amount is finer than the new setting, because it could never be paid off.
- **Screens.** They show only figures the engine returns, and switch a button off whenever the engine says the action would be refused. The engine supplies suggested amounts (apply, allocate oldest first, refund balance).

Decisions made while building M5:

- **Payables mirror receivables.** Bills and vendor credits are drafts until posted, then numbered (BILL-, VC- by default), frozen, and voidable only when nothing depends on them. Accounts payable and vendor prepayments are controlled accounts: no manual entry may touch them, document entries cannot be reversed by hand, and the two accounts lock once purchase documents exist.
- **Money flow.** Bill: debit the expense or asset lines, credit payables. Vendor credit: the mirror. Payment: credit the bank account, debit payables for what is applied and vendor prepayments for the rest. Applying a prepayment later debits payables, credits prepayments. Vendor refund: debit the bank account, credit prepayments (or payables for a vendor credit). Applying a vendor credit to a bill moves no money.
- **Vendor's own number.** A vendor's bill number can be entered only once per vendor (case ignored), enforced in the engine, by a database index and by the health check, because paying the same bill twice is the classic payables mistake.
- **Dates.** Nothing can be applied or paid before the bill's date. The same rule was added to receivables (an application cannot predate its credit memo or payment).
- **Tax on purchases.** There is no separate tax line on a bill: tax paid to a vendor is part of the line cost. Recoverable input tax (VAT style) comes later.
- **Screens.** Vendors, Bills, Bill payments, Vendor credits and a Payables aging report with a proof that it ties to the ledger. Manual journal entries no longer offer any of the four controlled accounts. The Settings screen reads the lock flags fresh each time it opens.
- **Proof.** 190 tests passed at that milestone (the suite is now over 900), 25 health checks then (42 now), and a full bill, payment and prepayment cycle was run in the real screens on a scratch company upgraded from the M4 file.

Decisions made while building M6:

- **Cash flow classes.** Every asset, liability and equity account carries a class (stored on the account, migration 9): assets are cash, operating or investing; liabilities operating or financing; equity financing. New accounts start with a sensible class from their name (a "loan" is financing, "equipment" investing, "bank" cash) and the Accounts screen can change it. Receivables, customer deposits, payables and vendor prepayments are always operating, enforced in the engine, by database triggers, by the report itself and by the health check.
- **Cash flow statement.** Indirect method for any date range: net income, plus the movement of every other account grouped by class. It must equal the change in the cash accounts exactly, and says so on the report (and in the health check) instead of looking right when it is not.
- **Owner's equity statement.** Opening equity (including earnings not yet closed) plus net income plus each equity account's own movements (contributions, drawings) equals closing equity, proven against the balance sheet. Year-end closing entries are left out of the movements so the answer does not depend on when a year was closed.
- **Sales tax summary.** Per tax rate: taxable sales, tax charged, credit memos, net tax due, plus sales with no tax. A voided document counts at its own date and is reversed at its void date. Each tax account is proven against the ledger; payments to the tax authority show as "other entries" and never break the proof. Accrual only.
- **Cash basis (income statement only).** A toggle on the income statement. Revenue and expense are recognised when money moves, in proportion to what each payment settles (the tax part of a payment is never revenue). Rounding uses the running total, so a fully settled document recognises exactly its lines. Deposits and prepayments count only when applied to a document. Credit memo refunds take revenue back and vendor-credit refunds take expense back. Write-offs change nothing until cash does. Voiding a payment takes its revenue back on the date it was voided. Manual entries count as posted. A bridge lists every account that differs from the accrual figure.

Decisions made while building M7:

- **Attachments.** Files (PDF, images, text, CSV, Word, Excel; at most 10 MB) are stored inside the company file next to their record (invoices, credit memos, payments, bills, vendor credits, bill payments, journal entries, customers, vendors), so every backup carries them. The type is checked by extension and, where possible, by the file's first bytes; they are only ever served back as downloads. Each keeps a SHA-256, re-checked on every download, in the full export and by "Check my books". They are evidence: they can be added at any time, and removed only while the record is a draft (or a customer or vendor). A posted record's files cannot be deleted or edited, by the engine or by the database. Discarding a draft takes its files with it.
- **Recurring templates.** Invoices, bills and journal entries that repeat weekly, monthly, quarterly or yearly. Nothing runs by itself (there is no background clock until the desktop shell, M8): "Run what is due" creates every occurrence up to today, oldest first, at most 24 per template per run. Each occurrence is recorded once under a unique key, so running twice can never create a document twice. A template either saves drafts for review or posts; if posting is not possible (closed period) it keeps a draft with the reason. A template that cannot create an occurrence stops there and says why, so no date is silently skipped. Dates are counted from the start date, so a template on the 31st does not drift to the 28th. A template that has created documents cannot change its start or interval, cannot be deleted (pause it), and its record of what it created cannot change.
- **CSV export.** Every kind of record and the main reports, as UTF-8 CSV with a byte order mark, amounts in the company's decimal places, and text that a spreadsheet could run as a formula made harmless.
- **CSV import.** Chart of accounts, customers, vendors, open invoices, open bills, and journal entries (as drafts). Every row goes through the same engine function a person's click uses, so it gets the same rules and database safeguards. "Check the file" runs everything for real inside a transaction and rolls it back; "Import" runs it again and keeps it only if every row succeeded. A file with any problem changes nothing, and neither preview nor failure uses up document numbers.
- **Full open export.** One ZIP with every record as CSV (including voided documents and every journal line), the complete audit trail, every attached file byte for byte, settings, a README and a manifest with a SHA-256 for each file. The export refuses to run if an attachment no longer matches its fingerprint. Owners only.
- **Nested transactions.** The engine's transaction helper now nests (as savepoints), which is what lets an import fail one row without losing the others while it reports every problem.

Decisions made while building M8:

- **Shell.** Electron (version fixed in the build). The shell starts the engine inside the app on a private port that only this computer can reach, serves the built screens from the same engine, and opens one locked-down window: no Node access in the page, a sandbox, no permissions granted, every request to anywhere but the app cancelled, links never navigate the window away (a web link opens in the user's browser, a generated PDF opens in a plain window), developer tools off. The settings that keep it safe are pinned by a test. The screens get exactly four things from the shell (pick a file, show the folder, app info, and a flag that this is the desktop app), and the shell checks who is asking.
- **Where the books live.** `~/Bookkeeping/Data/<Company name>` by default (visible, and covered by the user's own backups), one file per company; a computer that already has files in `~/Books/Data` or `Documents/Books` (the program was called Books at first) keeps using them. The last company open is reopened at launch; an encrypted one asks for its password.
- **One copy only.** A second launch just brings the first window forward, because two copies on one folder could corrupt it.
- **Engine serves the screens** with a strict content policy (own scripts only, no framing, files only as blob for the PDF viewer), refuses anything outside the screens folder (traversal attempts are tested), serves only GET and HEAD, and still answers only to localhost host names. The developer panel is not part of the built app.
- **Updates and rollback.** The engine already makes a copy before any structure change. New: a company file made by a newer version is refused untouched (so going back to an older program can never damage a file), the shell backs up the open company before installing an update, and a company that cannot be opened at start-up is reported with where the automatic copies are, without changing anything.
- **Recurring.** There is still no timer by design (auto-creating or posting without the user looking is a surprise); instead the Recurring tab shows how many items are due, checked at start and whenever the window is used again.
- **Restoring from outside the folder** (open since M3) is done: the desktop file chooser adds a backup file from anywhere to the backups list, it is checked, and restoring it makes a new company file.
- **Staging.** The app is built in its own folder with its own copy of the native database library, rebuilt for Electron, so the copy the tests use is never touched.
- **Proof.** The packaged app was launched for real: it created a company through its own engine (so the native database works inside Electron), served its screens under the strict policy, reopened the company after a restart, refused a second copy, blocked requests and navigation to other sites, exposed no Node to the page, and refused to import a non-company file. 238 tests passed then (the suite is now over 900). Not reproducible from the repository: the shell's tests are source pins, and nothing runs a packaged app.

Decisions made while building M9:

- **Sample company.** `npm run seed` builds `data/northwind-trading-co.books`: a small trading company's year (8 customers, 6 vendors, 39 invoices, 46 bills, partial and late payments, a deposit, a credit memo, a write-off, a voided invoice, a vendor credit, a prepayment and refund, attachments, a recurring rent template that is due, drafts, and books closed through September). It goes through the same engine functions as the screens, comes out identical every time, never overwrites a file, and refuses to finish unless it passes every health check. A test pins it.
- **Random runs.** A harness (`packages/engine/test/fuzz-lib.ts`) acts like a hurried, sometimes wrong user: posts, overpays, voids, backdates into closed periods, applies credit to the wrong thing, reverses, imports, attaches and changes settings, in random order, at 0 to 6 decimal places. Two things must hold: the books stay healthy (all checks, trial balance, statements tie) and every mistake is refused by the engine in plain language, never first by the database ("leak"). A small run is part of every test pass; `node scripts/long-run.ts [seeds] [ops]` is the long one.
- **Security review.** Every web address is tried as a viewer, as nobody (sign-in required) and from a foreign website, with the list of addresses read from the server's own source so a new route cannot be forgotten. Found and fixed: a viewer could call "run recurring" (it did nothing without templates, but it should be refused up front); a file password with a hidden control character would have been cut short by the encryption library (now refused); download names are encoded so a name can never break out of the header. Checked and sound: all SQL is parameterised (the only built-in text is constants or quoted), hostile text is stored as typed and never runs, the foreign-site and JSON-only rules hold on every route, the shipped dependencies have no known vulnerabilities, and the packaged app has its "run as plain Node" and outside-archive doors switched off (fuses). Unsigned builds are re-sealed with an ad hoc signature, because changing those switches otherwise makes macOS kill the app.
- **Health screen.** A top-level Health screen: every check with what to do about a failure, plus reminders (no recent backup, file not encrypted). The program also checks when it opens and when the window is used again, and shows a warning banner and a marker on the menu if anything fails.
- **Keyboard entry.** In the journal and in invoice, credit memo, bill and vendor credit lines: Enter moves down a row (adding one at the end), Shift+Enter up, and a block copied from a spreadsheet can be pasted (account by code or name, currency signs and thousands separators removed). The engine still checks every value.
- **Accessibility.** One watcher gives every screen the same wiring: labels tied to boxes, boxes in tables named by column and row, problems marked invalid and tied to their message, clickable rows reachable with Tab and opened with Enter or Space, messages announced, the current page marked, a skip link, visible focus. An audit over 17 screens found every control named (after fixing the two it first missed). Not done: a test with a real screen reader, and colour contrast was reasoned about rather than measured.

### Profile, menu and avatar (after M9)

- **Dashboard.** You land on it after signing in (menu: Dashboard, first). `GET /api/dashboard` (any signed-in reader) returns figures the engine already worked out, using the same functions as the reports so it can never disagree with them (`dashboard.test.ts` pins every figure to the report that owns it): cash in the cash-class accounts, receivables and payables owed with the overdue part and count, net income this fiscal year, revenue and expenses for each of the last 12 months, both agings by bucket, and what needs attention (overdue items, recurring due, drafts). Each of the four figures is a click target for the report behind it (Cash & Bank: Cash flow; Owed to you: Receivables aging; You owe: Payables aging; Net income: Income statement). The screen shows four figures in a short form with the currency symbol (`formatCompact` in shared: two significant digits and a letter, $300, $1.2K, $12K, $570K, $1.5M, $3B, rounded half away from zero, the decimal mark following the number style; the exact amount is the tooltip; Cash & Bank and Net income get a muted green border and 5% tint above zero, red below, plain at exactly zero; Owed to you and You owe are red whenever there is any balance, plain at zero), a column chart of revenue against expenses by month (hover or focus for the month, a table view below, colours checked for colour-blind separation), two aging bar charts and the attention list. It refreshes when the window is shown again, once a minute, and on Refresh. The only arithmetic in the screen is scaling bars to the chart.
- **Dashboard period.** "Period <choice>" sits left of the Refresh icon, as plain inline text in two groups, Current (Month, Quarter, Year to date) and Previous (Month, Quarter, Year); `GET /api/dashboard?period=this_month|this_quarter|this_year|last_month|last_quarter|last_year` (default this year, anything else is a 422). Periods follow the fiscal year start in Settings: the current ones run to today (a fiscal quarter is three months from the year's start); the previous ones are the whole month, fiscal quarter or fiscal year before, crossing a year end where needed. Everything is shown as of the period's last day: net income, revenue and expenses are the period's (the same income statement as the report), Cash & Bank is the ledger balance on that day, Owed to you and You owe and both agings are what the books said on that day (`arAging(asOf)` and `apAging(asOf)`: documents dated later do not exist yet, a void counts only from its own entry's date, and every as-of total ties to the ledger of that day, shown in the same reconciliation), and the chart is the 12 months ending with the month of that day. `dashboard-period.test.ts` lives a history forward day by day (payments, credits, deposits, write-offs, refunds, voids, unapplies), snapshots the live aging each day, and requires the as-of figures worked out afterwards to equal every snapshot exactly, for customers and for vendors. For an earlier period the tiles and Open report links are not click targets, because the reports they open show today (a known gap: the aging and income reports could take the same date).
- **Menu.** The left menu has collapsible groups (Dashboard, Sales, Purchases, Accounting, Reports, Administration; Administration holds Overview, Health, Audit trail, Import & export, Users, Company and Settings; Administration is a single entry that opens the Overview page directly, which lists the pages this person may open, each with a line about it, like All reports; it sits at the foot of the menu above the signed-in person, under a separator line). Each report is its own item under Reports, with an "All reports" landing page that lists them by kind with a line about each. Only one group is open at a time: the one holding the current page, unless a person opens another. The menu is 264 px wide with 15 to 16.5 px text. The signed-in person is at the bottom (picture or initials, first name, and an icon that signs out and switches user). The developer panel starts collapsed.
- **Menu details (later changes).** The menu can be collapsed with the button at the left of the breadcrumb row (the trail "Group › Page" above each page); the choice is remembered in the browser. Collapsed, it is a column of the six group icons, your picture and the switch-user icon; pointing at it opens it over the page, and choosing a page folds it back. Clicking a group icon while it is only an icon column opens the menu with that group.
- **Settings page.** One row per setting, in sections (Company, Numbers and dates, Special accounts, Documents, Appearance): the name with its description on the left, the control on the right. There is no Save button. Text boxes save when you leave them, drop-downs when you choose; each save sends the one changed setting on top of what the engine holds, so the engine's checks (the six special accounts must differ, locks once documents exist) still run on every change, and a refused value stays in its box with the reason beside it and in an error toast. Found while writing the descriptions: "Default payment terms" was stored but used nowhere (new customers and vendors always started at 30). They now start with the setting.
- **Messages.** Every answer to something the person just did ("Name saved.", "Settings saved.", "Imported 12 rows.") appears as a toast at the top right (`Toast.tsx`) with a title (Success, Warning or Error): a few seconds, held while pointed at or focused, announced to screen readers, dismissible. A pin (angled outline when loose, upright and filled when pinned) keeps a toast on screen until it is dismissed. Nothing starts pinned; an error stays 7 seconds, a warning 9, a success 1 (`Toast.tsx`), held while pointed at or focused, and a pinned one stays. Errors and warnings that answer an action are toasts too, with any field details added to the text. Field messages stay beside their fields, and standing notices stay on the page: a voided document, a closed period, the forgotten-password warning, the import preview, a recurring template's last error, the health banner, and errors that stop a whole screen from loading.
- **Shown name.** A person has an optional first and last name (both or neither). They are shown as "First Last" when both are filled in and by username otherwise. `users.name` still exists and is read everywhere (audit trail, sign-in, menu), but it is always that shown name: the engine writes it in the same statement as the parts and a trigger refuses any other value. People who existed before are shown by username (the old free-text name was dropped by the migration).
- **Names save by themselves** when focus leaves the first/last name pair (or Enter is pressed), once both are filled in or both are empty; a half-filled pair is held back with a hint beside the empty box. There is no Save button.
- **Picture.** Stored in the company file (so a backup carries it), PNG, JPEG or WebP only (never SVG), at most 128 KB and 1024 by 1024 pixels, checked by content and by the size in the header, with a fingerprint the health check re-reads. The screen crops it to a square and shrinks it before sending. Without a picture the initials are shown (two letters from a full name or from the username parts, one for a plain username). Only the person themselves or an owner may change, read or remove it; the picture bytes never go into the audit trail (only the fingerprint) and are not sent with the session.
- **Enforcement (migration 11, `users_profile_valid_insert/update`).** Database: names go together, 1 to 39 characters, no padding, double spaces or control characters; picture, type and fingerprint go together; type matches the file signature; shown name rule. Engine: the same with plain-language messages, permission (self or owner, 403 before 404 so nothing leaks), pixel limits. Health check `profiles_valid`. Tests: `profile.test.ts` (13: rules at every layer, raw-SQL attacks, upgrade of an older company, permissions, pictures of each type, oversize and disguised files, audit, health check, HTTP).
- **Where this is stored.** Per-person settings that are not part of the books (for example menu preferences) would belong in the person's own record in the company file; today the menu keeps no state, so nothing is stored.

### Document intake: bank and card statements, receipts, invoices (M10; M10a and M10b built; M10c partly built: a supplier invoice becomes a draft bill, see MI-54 to MI-58; standalone receipt intake and invoices the company issued are not)

**M10b status (built).** A statement can be a PDF with text in it. `pdf-worker.mjs` (pdfjs-dist 6.5.438, Apache-2.0, run with scripts, eval, font loading and fetching switched off) reads where each piece of text sits, in a worker thread with a memory limit and a 30-second wait limit (a child process was not possible because the packaged app has the run-as-node fuse off on purpose). `pdf-text.ts` lays the text out as a table: lines by height, columns from the vertical gaps no text crosses, so an empty cell does not shift the others. The table then goes through the same mapping, reader and add-up proof as a CSV; rows that do not start with a date are left out for PDFs only, and a real row lost that way makes the statement fail to add up. Limits: 10 MB, 60 pages, no password-protected files, no scans (no text means refused, in plain words). The original PDF is stored byte for byte and served back as a PDF. 6 tests in `bank-pdf.test.ts`. A second reader handles statements printed as lines of text (`pdf-lines.ts`): each transaction on one line under credit and debit headings, dates without a year (the year comes from the statement period, across New Year too), daily-balance tables ignored. It also reads what the statement says about itself (opening and closing balance, number and total of credits and debits) and requires the lines to reproduce those totals, which is a check independent of the balances. The reader that finds more transactions wins. Tried on one real checking statement (a credit union's, 17 transactions): it reproduced the printed counts and totals exactly. Scans (no text layer) are read by Apple's on-device text recognition (Vision) through a small helper, `books-ocr` (`packages/engine/native/books-ocr.swift`): it takes the PDF on standard input and prints each word with its position, nothing else; the engine runs it with no shell, a 4-minute limit and a scrubbed environment, at most 20 pages, and the words go through the same readers and the same add-up proof, with a note that recognition can misread a digit. The helper is compiled on first use in a development checkout (`.build/`) and into the app by the desktop build on a Mac; other platforms refuse scans in plain words. The PDF worker, pdfjs-dist and the helper are unpacked from the app archive. A scan that is not a statement (the owner's CTX scan turned out to be an ACH payment advice) is refused with "may not be a bank or card statement"; telling a receipt, invoice or advice apart is M10c. Otherwise not yet tried on a real bank's PDF; layouts vary, and statements with two lines per transaction or columns that overlap in width will need the person to check the preview or use the bank's CSV. The packaged app's PDF reading was checked only as far as the staged bundle running the worker, not inside the installed app.

**M10a status (built).** Statements from CSV, end to end: migration 13 (`bank_statements`, `bank_lines`, 17 triggers), the reader (`bank-read.ts`), the engine (`bank.ts`), right `bank.write` (owner, bookkeeper), routes under `/api/bank/...`, two health checks (`bank_totals`, `bank_links`), the Bank screen (import wizard with column mapping and the add-up proof, lines workbench: match, make a draft entry, ignore, undo) and a dashboard attention item. 30 tests in `bank.test.ts`, including direct-SQL attacks on each trigger and the HTTP routes. The Bank screen has been type-checked but not yet looked at in a running window.

One thing the arithmetic cannot settle: a file whose balances only follow when read with the opposite sign is consistent either way, so the import refuses it until the person types the closing balance as printed on the statement.

**Decided with the owner.** First version = import and match (not full reconciliation). Formats: CSV and PDF. Journal entries from statement lines are created as drafts. A PDF is read by Apple's on-device model (nothing leaves the computer), shown on a review screen, and only becomes drafts when the person confirms. The model also says what kind of document it is: bank statement, credit card statement, receipt or invoice.

**Probed on the owner's Mac (2026-12-05).** Swift 6.4 with the Command Line Tools builds against `FoundationModels`; the model is available (Apple M4, macOS 27.2); context is 8,192 tokens; structured output works through the runtime schema API (`DynamicGenerationSchema`), which needs no macros (the `@Generable` macro plugin is not in the Command Line Tools); a sample invoice was classified correctly in 2.3 seconds. Not yet tried: long or messy documents and number accuracy.

**Rule 1: the model proposes, the engine decides.** The model's output is data, never an instruction. It is parsed against a fixed schema; it has no tools and cannot call anything. A PDF can contain text written to steer a model, so nothing in the model's answer is trusted: every figure must appear verbatim in the text extracted from the PDF (otherwise it is flagged and cannot be confirmed), amounts and dates go through the same parsers as typed input, and every record is created through the same engine functions a click uses (same validation, same database safeguards).

**Rule 2: numbers are read by code where code can do it.** Statements are long and a small model can slip on digits, so for statement tables the model only identifies the document and its structure (kind, bank, period, which column is what, date format); a deterministic reader pulls the rows by position. The model reads the few fields of a receipt or invoice (supplier, date, number, lines, tax, total), and each one is verified against the text.

**Rule 3: a statement must add up.** Opening balance plus every line must equal the closing balance, to the cent, or the import is refused with the exact difference; with a running-balance column every row must follow from the one before, so the first misread row is named. The opening balance must equal the previous statement's closing for that account (a gap needs an explicit reason). Whatever read the file (CSV mapping, PDF reader, model), this check is the same, so a wrong read can never be saved.

**Data.** `bank_statements` (account, source, file name, SHA-256 of the file, period, opening and closing balance, who and when; the same file cannot be imported twice for an account) and `bank_lines` (statement, sequence, date, description, signed amount, running balance if given, a fingerprint of account + date + amount + description + occurrence so overlapping statements never double-count, a state: new, matched, drafted, ignored, and the one record it points to). Lines never change after import; only their state does. A line points at exactly one of: an existing customer payment, an existing bill payment, or a draft journal entry (database CHECKs and unique indexes). The original PDF or CSV is stored as an attachment, so every number can be traced to its source. New right `bank.write` (owner and bookkeeper). Everything is written to the audit trail, and the health check re-proves the control totals and the links.

**Kinds of document.**
- Bank statement: lines for a bank (asset) account. A deposit can be matched to a customer payment already in the books (same account, same amount, nearby date), a withdrawal to a bill payment; anything else is coded to an account and becomes a draft entry (bank account against the chosen account).
- Credit card statement: the same, for a card (liability) account, where a purchase raises what is owed and a payment lowers it, so signs follow the account's normal balance.
- Receipt: money already spent: a draft journal entry (expense account against the paying account: cash, bank or card).
- Invoice: a bill from a supplier becomes a draft bill for a vendor (existing or named for creation on confirm); an invoice the company issued is shown but is not created here (it belongs in Sales), and the review says so.

**Platform.** The model is behind one small interface the engine defines; the desktop shell supplies it. On a Mac it is a Swift helper program bundled in the app (it reads a request on stdin and answers on stdout; the engine spawns it with no shell and a time limit). Where there is no model (Windows, Linux, an older Mac, Apple Intelligence off) CSV import still works in full, and a PDF is read by the deterministic reader alone, with the document kind chosen by the person.

**Build order.** M10a statements from CSV end to end (database, engine, checks, review, matching, drafts, tests, screens). M10b PDF text reading and the deterministic statement reader. M10c the Apple model helper, document kinds, receipts and invoices. Each ends with its tests passing and the screens used by hand.

### Shipping (what only the owner can do)

The build makes `Bookkeeping-<version>-arm64.dmg` and `.zip` with `npm run desktop:dist` (and an unpacked app with `npm run desktop:pack`). These are **unsigned**, so macOS will warn on first launch (open with right-click, Open). To ship properly:

1. **Sign and notarise (Mac).** Needs an Apple Developer ID certificate in your keychain: set `CSC_NAME` to its name (plus notarisation credentials), then run `npm run desktop:dist`. `pack.mjs` turns on signing and the hardened runtime only when `CSC_NAME` is set. Not done or tested here: no certificate exists.
2. **Windows and Linux.** The configuration is in `packages/desktop/electron-builder.yml` (NSIS installer, AppImage and deb) and `node packages/desktop/pack.mjs win` or `linux` makes them, but they were not built or run here (this was built on a Mac). Windows signing needs a code-signing certificate (`CSC_LINK`, `CSC_KEY_PASSWORD`).
3. **Updates.** Build with `BOOKS_UPDATE_URL` set to a folder on a web server that holds the release files. Without it the update check never runs. The update code path is written but untested (it needs a signed build and a feed). On a Mac, updates only work for signed apps.
4. **Branding.** `BOOKS_PRODUCT_NAME` and `BOOKS_APP_ID` name the installer and app. The icon is Electron's default until an icon is supplied.

## 12. How every rule is enforced (the "no single layer" principle)

No rule rests on one layer. If one layer has a bug, the next must still stop the bad action.

| Layer | Job |
|-------|-----|
| 1. Screen | Mirrors each rule it can know, using the engine's own answers (for example `checkReversal`, `hasBalance`, `inClosedYear`, `drafts`), so it never offers a button that cannot work. The screen is a convenience, never the guard. |
| 2. Engine | Validates and re-checks everything, and gives plain-language refusals. |
| 3. Database | Triggers and constraints enforce the same rules, even against raw SQL, `INSERT OR REPLACE` and `DELETE`. `PRAGMA recursive_triggers = ON` is mandatory on every connection. |
| 4. Health check | "Check my books" verifies the safeguards themselves are installed and switched on, and that the data obeys the rules. |
| 5. Tests | Every rule is tested at the engine level and by attacking the database directly (`safeguards.test.ts`). |

Rules and where they are enforced (all of them in layers 2, 3 and 5; screen mirror in layer 1 where it can know):

| Rule | Screen mirror |
|------|---------------|
| Posted entries and their lines cannot change or be deleted (including replace) | Posted entries are read-only |
| Debits equal credits, at least two lines, numbers sequential with no gaps | Post disabled until balanced |
| Nothing posts into a closed period | Post disabled with a reason |
| Closed periods and fiscal-year records cannot be deleted, replaced or silently reopened | Reopen disabled inside a closed year |
| A fiscal year closes only when all 12 months are closed and it has no drafts | Blockers listed, button disabled |
| Reversal rules (once, not a reversal, open period, accounts active) | One shared check; buttons follow it |
| Accounts: valid code and name, type matches normal balance, archive only at zero balance, archived accounts take no new lines, no delete with history, retained earnings account protected | Archive/Delete disabled with a reason |
| Users: valid names, always one active owner, never deleted, automatic-sign-in user stays active | Buttons disabled with a reason |
| Settings: valid currency, colors, formats, names; retained earnings must be an active equity account; sign-in user active | Fiscal start month locked once a year is closed |
| Entries: real date, memo and line memo length, amount ceiling | Fields validated as you type |
| Audit trail is append-only | No edit screen exists |

Migrations: an upgrade script is never edited once it has been applied to any real file. A change always goes in a new one. (The health check caught exactly this mistake once: a safeguard added by editing an applied migration was missing from an existing company file.) A test builds a file from every migration in order and compares it with the safeguard list.

Every rule above applies to the sales documents too: numbers and totals, frozen posted documents, balances that cannot be overspent, a document and its journal entry matching exactly, and delete or replace attacks on every table (`sales-safeguards.test.ts`). "Check my books" adds six sales checks: receivables equal what customers owe less unused credit memos; customer deposits equal unapplied payments; no gaps in any number sequence; each document and its entry belong together one to one; every invoice and credit memo recomputes exactly from its lines; and nothing is over-applied.

Honest limit: the database safeguards stop bugs and accidental or casual direct edits. Someone with raw access to an unencrypted file can still drop a safeguard, so the health check reports any missing one, and an encrypted file keeps such a person out.

## 13. Known problems to address later

Recorded on purpose so they are not forgotten. Each one must be resolved before the app is offered to anyone outside your own use, and in any case before the cloud phase.

### KP-1. Raw database access can defeat the safeguards

**The problem.** Anyone who can open the company file directly with another tool (an unencrypted file, or an encrypted one once they have the password) can drop or rewrite a database safeguard, change posted amounts, and then restore the safeguard. The engine and the screens are bypassed completely. The books would look healthy again afterwards.

**What exists today.** The health check lists any safeguard that is missing by name, and an encrypted file keeps casual readers out. Everything the engine and database enforce is tested, including direct attacks on the database.

**Known gaps in today's detection (be honest about them).**
- The health check compares safeguard *names* only. A safeguard replaced by one with the same name but a weakened body would pass. Compare the definitions too.
- Nothing proves posted data was not changed while the safeguards were switched off and then restored.
- Backups and exports are as trustworthy as the file they came from.

**Ideas to evaluate when we address it (not decided).**
1. A tamper-evident ledger: every posted entry and audit record stores a hash that includes the previous one, so any later change anywhere breaks the chain and is detected, even with raw access.
2. Period seals: when a month or year is closed, store a signed fingerprint of its contents. Reports can print the seal, and "Check my books" re-verifies it.
3. A signing key that lives outside the company file (for example in the operating system's keychain), so someone who only has the file cannot forge a valid chain or seal.
4. Verify safeguard definitions, not just names, every time a file is opened, and refuse to open or open read-only with a clear warning if they differ.
5. Encryption on by default for new companies, with a plain explanation of the password trade-off.
6. Cloud phase: the engine's database account must not be allowed to drop or alter safeguards (separate migration account), and every change is attributable.
7. Verify integrity on restore and on import, and surface the seal status in the Company screen.

**One more known gap found while building sales.** A draft journal entry can be replaced by a draft with a document source such as `invoice`, and then posted without a document. The health check reports it as an entry without a document, but the database does not prevent it. Closing this properly needs the tamper-evident ledger above.

**Done when.** An attempt to alter posted data by any route, including raw access, is detected the next time the books are opened, tells the owner exactly what changed, and has a test that tries it.

### KP-2. Receivables already posted by hand

A company file that posted to its receivables account with manual entries before M4 has a ledger balance that no customer owns. "Check my books" reports the difference and nothing breaks, but there is no way yet to move that balance onto customers. The CSV import of open invoices (M7) fixes this only for a company that has not yet posted receivables by hand: it creates real invoices, so on top of an existing hand-posted balance it would count the money twice. A file that already holds such a balance needs that balance cleared first (not possible for a controlled account without a dedicated opening-balance step, which is not built).

Payables have the same limit: a file that posted to the payables account by hand before M5 shows a difference in "Check my books" (`ap_ledger`) until its open bills are imported (M7), with the same limit as KP-2: the import suits a company starting out, not one that already posted payables by hand.

### KP-3. Invoice PDFs use standard fonts

Customer and company text outside the Western European range will not print correctly. Fix by embedding a Unicode font.

### KP-4. Bad debt is a direct write-off

An uncollectible balance is written off to bad debt expense when it is known. GAAP prefers an allowance for doubtful accounts when amounts are material. Sales tax already paid on a written-off invoice is not recovered automatically.

### KP-5. Aging is as of today

Aging by an earlier date needs the dates applications and voids took effect. The report says "as of today" and proves it ties to the ledger.

### KP-6. Not in M4

Customer statements, emailing invoices, recurring invoices, line discounts, tax-inclusive prices, and several currencies. Document and payment dates follow the screen's date format only in the PDF; other screens show ISO dates.

### KP-7. Not in M5

Bill write-offs (a vendor forgiving a debt is entered as a vendor credit instead), recoverable input tax, recurring bills, check printing, and 1099-style vendor reporting. Bills have no PDF or attachment yet (a scanned copy cannot be stored with a bill). Payment accounts offer any active asset account, as on the sales side, not only bank and cash accounts.

### KP-8. Not in M6

The balance sheet and the equity and cash flow statements are accrual only; cash basis applies to the income statement. The sales tax summary is accrual only, so a cash-basis taxpayer cannot file from it yet. The cash basis follows the day an unapply was recorded (the engine stores its time, not a chosen date). No comparison columns, no budget reports, and no statements by class or project.

### KP-9. Not in M7

Importing open invoices and bills credits a revenue (or debits an expense or asset) account you name, so the amounts show as that period's sales and costs unless you date them before your first fiscal year and close it. There is no opening-balance equity account yet. Recurring templates do not run on a timer (M8). There is no way to attach a file at the moment a draft is first created (save the draft, then attach), no scanning or reading of attached files, no bank statement import, and no import of payments, tax rates or credit memos. The full export is one way: there is no import of a full export (restore uses the backup files).

### KP-10. Not in M8

No app icon, no Intel Mac build, no Windows or Linux build (configured, not run), no signing or notarisation (needs the owner's certificates), and the update path is untested. Nothing stops the web version run from the repository and the desktop app from opening the same company file at once. The window's menu is minimal (no print, no preferences). The folder name `Books` is fixed, not taken from the branding.

### KP-11. Not in M9

The **beta with real books** is still open: it needs someone to keep real books in it and report what is awkward. The development tools used for building (not shipped) carry known advisories. The accessibility work has not been tried with a screen reader or measured for contrast. The random runs find nothing today, but they only exercise what the harness knows to try; new features need new operations added to it. KP-1 (raw database access) is unchanged.

### KP-12. Not in M10a

A line whose draft entry was posted and later reversed stays "drafted" (the line keeps pointing at the posted entry; nothing flags it). Matching is by exact amount, same account and 30 days only; no rules, no OFX, no full reconciliation (ticking lines off against a closing balance). A statement's original file is kept as a BLOB inside the statement row, so it is covered by the company-file backup but not by the attachment export. PDF statements, receipts and invoices are M10b and M10c.

### Optional improvement: sales tax rate lookup

Researched 2026-12-05, to revisit after the core accounting is finished. Free sources give rates, not decisions:

- State-published data is authoritative but covers one state each (Washington DOR rate files, California CDTFA rate-by-address API).
- Avalara publishes free monthly ZIP-level rate tables for all states; they are approximate because a ZIP can span several jurisdictions.
- No free address-level calculation API could be confirmed. Ziptax has a free account but its limits were not verified. TaxJar, Avalara and Stripe Tax are paid.

How it would fit: an optional "suggest a rate" helper that fills a percentage for the user to confirm and saves it as an ordinary tax rate (frozen once used). It must work without internet, send only an address and never the books, and never decide tax silently. Whether a product or service is taxable at all varies by state and stays the user's call.

## 14. Suggested next step

M0 was started as a walking skeleton that already included the UI. A first deliverable would be a small proof of concept that runs end to end: a company settings screen in the UI (with the decimal-places preference), a journal entry form, the engine validating it again on the server side, a posted-entry rule enforced by the engine and again by a database trigger, and a developer panel that shows the result live. Tested with random sequences on SQLite, at several decimal-place settings. That shows the "never trust the input" architecture works before the larger build.

"Live editing" is interpreted as: in development, UI changes show instantly (hot reload), and in the running app, users can edit drafts and master data (customers, vendors, accounts, settings) live, while posted entries stay immutable and are corrected only by reversal. If you meant something else, tell me and I will adjust.

## 15. Mail intake and the Postmark merge (phases 1 to 6 built; see MI-51 to MI-65 and MI-72, and `docs/PLAN-VS-CODE.md` for what is still open)

Status: planning only, agreed in a design conversation on 2026-12-13. No code exists for this section. It extends M10 (document intake) with a mail client that finds financial email and feeds the books. Decisions here are labelled MI-n so they do not collide with the numbers in section 2.

### 15.1 Shape

- **Books is the base.** The mail client is a module inside it. The Postmark app (a separate Tauri app, at `PostmarkCross`) is ported in as a shared package and is **kept as a standalone lightweight mail client** for people who do not need the ledger. Linking standalone Postmark to a hub is deferred.
- **Monorepo.** One repository holds Books and Postmark, plus a **shared TypeScript mail package** (Graph client, classification, cleanup engine, review logic). Each app supplies thin adapters: sign-in, token storage, AI, file storage. This keeps the two apps from drifting apart.
- **The hub is an always-on Mac.** It runs the engine, holds every mail token, watches the mailboxes and runs the AI extraction. Windows is a client over the existing hub-and-spoke mode and never holds a mail token.
- **Microsoft only at launch** (Outlook.com and Microsoft 365), built behind a provider interface so Gmail or IMAP can be added later.
- **Several mailboxes, several company files.** A business mailbox feeds the business file, a personal mailbox feeds a personal file. One mailbox feeds one file at launch.

### 15.2 Decisions

**Mailboxes and access**

| # | Topic | Decision |
|---|-------|----------|
| MI-1 | Connecting | Microsoft device-code sign-in: the person signs in on microsoft.com in their own browser and the hub receives the token directly. A token never touches a client. |
| MI-2 | Access level | Chosen per mailbox when it is connected: "read only" (ingest only) or "full" (also organize, file and clean up). Only that permission is requested from Microsoft. Enforced by the engine and the database, not only by the screen. |
| MI-3 | Who sees mail | The owner sees every connected mailbox. A person with the connector role sees only the mailboxes they connected. The connect screen says the owner can see it. Every owner read of another person's mailbox is recorded in the audit trail. |
| MI-4 | Feeding a file | A connector requests a feed from a mailbox to a company file and the owner approves it. Nothing is captured before approval. Changing the file or the access level needs a new approval. |
| MI-5 | Disconnecting | Tokens are deleted and capture stops. Captured documents and posted entries stay (they are accounting records). Held items go to the owner. |
| MI-6 | Hub loss | Tokens are in the Mac's keychain, never in a company file or backup, so a stolen backup cannot hold mail access. After a restore everyone reconnects. Mappings and approvals travel with the company file. |
| MI-7 | Mailbox rights vs Books roles | Mailbox access is its own layer, separate from the Books roles. A bookkeeper can see captured documents without seeing any mail. |

**Capture**

| # | Topic | Decision |
|---|-------|----------|
| MI-8 | Document types | Invoices, receipts, and bank or card statements. |
| MI-9 | Attachments | PDF, images (JPG, PNG, HEIC) and CSV only. Anything else (Word, Excel, ZIP and so on) is captured as a flagged item for a person to handle. |
| MI-10 | Link-only invoices | Captured as a flagged item ("invoice is online, download and drop it in"). Links in email are never opened. |
| MI-11 | Foreign currency (DROPPED 2026-12-14: the owner does not need it; the `foreign_currency` flag stays in the schema, unused) | Captured and flagged for manual handling, because a company file has one currency (decision 10). |
| MI-12 | First connection | Backfill from the start of the current fiscal year of the company file the mailbox feeds (MI-35). |
| MI-13 | Monitoring | Every 15 minutes, using Microsoft's delta sync, so a restart or outage loses nothing. |
| MI-14 | Duplicates | Exact duplicates (same file) are linked automatically and recorded as one document. Likely duplicates (same vendor, invoice number and amount, different file) go to a person. |
| MI-15 | What is kept | The document, always, with a reference to the message (sender, date, subject, message id). The email body only when the body is itself the document, such as an emailed receipt. |
| MI-16 | Encryption | A company file cannot receive mail captures unless encryption (decision on password encryption) is switched on. |

**Filing the email in the mailbox**

| # | Topic | Decision |
|---|-------|----------|
| MI-17 | Who can file | Only "full" mailboxes. A "read only" mailbox is never changed: capture works, the email stays where it is. |
| MI-18 | Folders | Under the Inbox: `Invoices`, `Receipts`, `Statements` and `Needs attention` (link-only, foreign currency, unsupported attachment, possible duplicate). Books creates them if missing. |
| MI-19 | When | At capture. If the connector marks it "not financial", Books moves it back to where it came from, so the original folder is stored for every move. |
| MI-20 | Marking | Move only. Read or unread state, flags and categories are left untouched. |
| MI-21 | Backfill | Only mail still in the Inbox is moved. Mail already filed elsewhere is captured and left in place. |
| MI-22 | Resolving a flag | When a person resolves a `Needs attention` item, the email moves to its proper type folder. |

**Privacy, trust and review**

| # | Topic | Decision |
|---|-------|----------|
| MI-23 | Hold step | A new capture is visible only to the connector (and the owner) until the connector confirms it is a financial document. After **7 days** without review it releases automatically to the company file's bookkeepers. |
| MI-24 | Trusted senders | Per mailbox, set by its connector. A trusted sender skips the hold. A sender can be marked "never capture". |
| MI-25 | Visibility after release | Captured documents and the entries made from them are visible by Books role on the company file, whichever mailbox they came from. The mail itself stays with the connector and the owner. |
| MI-26 | Confirming entries | Bookkeepers and the owner confirm an entry made from a document. Connectors confirm only that a document is financial. |
| MI-27 | Auto-posting | Never. A person always confirms. Drafts are never posted automatically. |
| MI-28 | AI | On the Mac first (Apple's on-device model plus the deterministic readers, as in M10). Outside AI (ChatGPT through Codex, or the person's own key) is a fallback only: the owner turns the feature on, and the connector approves it per sender or per document for their own mailbox. Consent is recorded. |
| MI-29 | Fraud checks | A bill from a **new** vendor, a **changed** bank detail, or a sender whose domain does not match the vendor's earlier mail needs an explicit bookkeeper confirmation. |
| MI-30 | Email is hostile | Model output is data, parsed against a fixed schema, with no tools. Every figure must appear verbatim in the extracted text (Rule 1 of M10). Links are never followed (MI-10). |
| MI-31 | Notifications | In-app badges and counts only. Nothing is sent outside Books. |
| MI-32 | Tax time | A combined tax-year report across the business and personal files, with drill-down to source documents. Built as MI-66. |

**Second pass (open questions settled 2026-12-13)**

| # | Topic | Decision |
|---|-------|----------|
| MI-33 | Connector | "Connector" is a right that can be added to any existing Books role, not a role of its own. The mail layer stays independent of the accounting roles. |
| MI-34 | Read and organize | One right. On a "full" mailbox, reading and organizing (moving mail, creating the Books folders, undoing a move) go together. |
| MI-35 | Tax year | The fiscal year set in the company file the mailbox feeds. |
| MI-36 | Reviewing held items | The held queue groups items by sender, so a connector can confirm or "never capture" a sender in one action, and can still open any item on its own. This is how a large backfill is reviewed. The hold applies to the backfill too. |
| MI-37 | A connector who leaves | Their held items go to the owner at once, the owner reviews them as the connector would, and the 7-day timer restarts from the hand-over. |
| MI-38 | Owner as connector | The hold applies to every mailbox, including one the owner connected. One rule, easier to test. |
| MI-39 | Personal file | Same engine, with a personal starter chart of accounts (groceries, utilities, medical and so on) and the same Books roles. Only the people added to that file see its captured documents. |
| MI-40 | Size and retention | Attachments over 10 MB (the existing PDF limit) are captured as flagged items. Nothing is ever deleted, because posted entries need their source documents. |
| MI-41 | Account types | Both personal Microsoft accounts (Outlook.com, Hotmail) and work or school accounts. The Microsoft app registration must therefore be multi-tenant and allow personal accounts, with public client flows on for device-code sign-in. |
| MI-42 | Remote clients | Windows clients may connect from outside the local network, through the owner's own site-to-site VPN. The hub is never exposed to the internet, and the client-to-hub encryption and certificate pinning stay on inside the tunnel. |
| MI-43 | Testing extraction | The owner supplies a real document set (see 15.7), kept on the Mac outside the repository. Anything saved into the repository is scrubbed of names and account numbers first. |
| MI-44 | Who builds it | Claude writes the code. This changes nothing in the product: the outside-AI fallback in MI-28 is unchanged (ChatGPT through the Codex sign-in already in Postmark, or the person's own key). |

**Third pass (settled with the owner 2026-12-13, see `docs/MAIL-INTAKE-PHASE-1.md` section 8)**

| # | Topic | Decision |
|---|-------|----------|
| MI-45 | Several companies | The hub keeps several companies open at once so every company with an approved mailbox captures all the time. One is active (what the window and clients see); the others are watching. A prerequisite step before capture (Phase 1.5). |
| MI-46 | Reopening encrypted companies | File passwords for companies with an approved mailbox are kept in the hub Mac's keychain so the hub reopens them unattended. This protects the file from a stolen copy, not from someone already signed in to the hub; the screen says so. |
| MI-47 | Where a mailbox lives | In the company file it was connected from, so approval, holds and captures travel with the file and its backups. Tokens and file passwords stay in the keychain. |
| MI-48 | Viewers | Released captures are visible to bookkeepers and the owner, not viewers. |
| MI-49 | The message reference | A bookkeeper sees the sender, date and subject of the message a document came from; never the body unless the body is the document. |
| MI-50 | A connector who leaves | The owner becomes the connector at once and capture continues; held items go to the owner and the 7-day timer restarts (MI-37). This replaces the pause in the first reading of MI-37. |
| MI-51 | Sign-in order (2026-12-13) | A mailbox is made by signing in, never by typing an address. The connector signs in on microsoft.com, Books confirms the account, and only then does the mailbox wait for the owner. The owner can approve only a mailbox confirmed at the access level asked for. Moving up to full needs a new sign-in (new consent); moving down to read only deletes the broader token. The device code lives only in the hub's memory and the tokens only in the hub's protected store. |
| MI-52 | The monitor, first slice (2026-12-13) | Every 15 minutes, and on "Check now", the Inbox of each approved mailbox is read through Microsoft Graph's delta sync, read only, on every company that is open (MI-45). Only the Inbox is read. Real attachments are taken; pictures inside the text, drafts, attached emails and mail with no attachment are not. A file over 10 MB is left on the server and flagged, a OneDrive-style link is flagged and never opened (MI-10). The cursor moves only after a whole page is recorded, so a stop loses nothing and a replay changes nothing. Microsoft's refusals are noted by a short code (never an address); a withdrawn sign-in sets the mailbox to "needs reconnect". Nothing is captured into a company file that is not encrypted (MI-16). Not in this slice: filing mail into folders (2c), the detector that kinds a document, and an email body that is itself the document. Known limit: Microsoft returns at most 5,000 messages for a filtered first round (its documented limit), so a mailbox with more than 5,000 messages since the start day needs a second look. |
| MI-53 | Filing, first slice (2026-12-13) | Only a full mailbox is ever filed. Books files only when a person has decided something and never guesses a type. **Confirming always picks a type** (invoice, receipt or statement) and files the email in that folder under the Inbox, made if missing, found case-insensitively. A flagged email goes to Needs attention at capture and stays there until the flag is marked done, then moves to its type folder. Mail released without a type (a trusted sender, the 7-day release) stays in the Inbox until a person sets its type, once, from Documents. "Not financial" moves the email back to the folder it came from (the Inbox if that folder is gone), but only when every capture of that email is rejected; every move is recorded and the undo is recorded on it. A failed move stays pending or failed and is tried again every 15 minutes up to ten times, then only when a person asks for a check. Every Graph request asks for immutable ids, so a moved email keeps its id and is never captured twice. Move only: read state, flags and categories are never touched. Not in this slice: an undo button for an email already confirmed, and filing mail captured before a mailbox was moved to full access. |
| MI-54 | Reading invoices, first slice (2026-12-13) | A bookkeeper or owner presses **Read into a draft bill** on a released invoice in Documents. The reading is the existing bill reader's (the file's own text, every value checked against it), run as the person who pressed it; the result is a DRAFT bill, never posted by the program (MI-27). The capture and the draft are linked (`mail_drafts`, migration 26); deleting the draft frees the capture to be read again. **Sender checks (MI-29):** a draft from a vendor Books has not had before, or from an email domain not seen with that vendor (the vendor's own email, or a confirmed or clear earlier draft), is marked *needs confirmation*, and the database refuses to post that bill until an owner or a bookkeeper confirms the sender; the screen says why. Receipts, statements, changed bank details (needs a bank-detail reader), the outside-AI fallback and HEIC/CSV are later slices. Accuracy is measured on the owner's own documents by `scripts/extract-eval.ts` against an answer sheet kept outside the repository (`docs/EXTRACTION-TEST-SET.md`, MI-43). |
| MI-55 | Reading receipts, second slice (2026-12-13) | **Read into a draft entry** on a released receipt (`mail_entry_drafts`, migration 27). A receipt is already paid, so the bookkeeper chooses, in the dialog, the expense account it is charged to and the bank, card or cash account it was paid from (a receipt does not reliably say; nothing is guessed). The reading is the bill reader's; the result is an ordinary DRAFT journal entry (debit expense, credit the paying account) with the file attached, never posted (MI-27). The database refuses a link to anything but a released receipt, a draft entry, an expense charge account or an asset or liability paying account. Deleting the draft frees the receipt to be read again. Statements, mapping card last-4 to an account, and refunds are later. |
| MI-56 | Statements, third slice (2026-12-13) | On a released statement, **Import as statement** in Documents hands the captured PDF to the Bank importer exactly as if it had been dropped there: the account is worked out (or chosen), the preview shows the checks that it adds up, and only a statement that adds up is saved. Nothing is imported without that review. Documents shows **Statement imported** when a statement holding the very same file exists (derived from the file's checksum, so it cannot drift; removing the statement makes it importable again). No migration. Not in this slice: matching statement lines to captured receipts and invoices (Phase 5). |
| MI-57 | Outside AI for one document (2026-12-13) | Per document, on demand, never automatic. The owner allows a connected service to be sent **documents** (Settings, AI; its own switch, off until turned on, separate from bank lines; works for the service chosen there). Only after the plain rules and Apple's model could not read an invoice or receipt does the bookkeeper see **Ask <service>**, with a notice of what is sent (the document's full text, cut at 30,000 characters). Every use is recorded at the moment the text is about to leave the computer (`mail_ai_uses`: who, which capture, service, model, purpose, characters), in the audit trail too, and the record cannot be changed or removed (migration 28, with database triggers that refuse a use the settings would not allow). The answer is only a suggestion: a value is kept only if the document's own text holds it (MI-30). |
| MI-58 | Photos and tables (2026-12-13) | A HEIC photo is read by the same on-device text recognition as a JPEG (it opens the format on a Mac) and can be attached under a name the books accept; a file with a missing or wrong extension is kept under the right one. A CSV is never read as a bill or receipt (it says so and points to Statement, imported on the Bank screen, which already reads CSV). |
| MI-59 | Changed bank details (2026-12-13) | Where an invoice asks to be paid (IBAN with its check digits, US routing number with its check and account number, UK sort code and account number) is found **by code** in the document's text, never by a model, and an account number counts only with bank words nearby (a customer's account number is not one). The first details seen for a vendor, and any later details that differ from the confirmed ones, need an owner or a bookkeeper to confirm before the bill can be posted, even from a known sender (`mail_draft_bank`, `vendor_bank_details`, migration 29; the database refuses the post). A vendor's known details are only added by a person confirming, never automatically, and are kept as a hash plus a masked display (account ending 1234). |
| MI-60 | Emailed receipts (2026-12-13) | An email with no usable attachment (or only inline pictures) is captured as a **body document** only when its subject or text reads as a receipt or invoice (receipt, invoice, order confirmation, payment received, and the like) **and** shows an amount of money. It is held for the connector like everything else, and its text (markup, scripts and styles removed) is the only part of the mail kept; all other mail without an attachment is still never kept. A confirmed body receipt is read into a draft entry like a file, with the text kept as an attachment, and its flag is cleared. A body invoice is not read into a bill (enter it by hand). Migration 30 lets the two database rules that required a file accept a body document. |
| MI-61 | Mail client, reading (2026-12-13) | Phase 4 slice 4a. A Mail tab shows a mailbox's folders (with unread counts), its messages 25 at a time, newest first, and one email to read, with its files downloadable (25 MB cap). Read only, on read-only and full mailboxes alike: Books never sends (decided: no Mail.Send) and does not even mark an email read. Only the mailbox's connector and the owner may read; an owner reading another person's mailbox leaves one record per act (MI-5). Email is hostile input: the engine strips scripts, forms, styles that load, and remote pictures, and the screen shows it in a frame with every permission off and a policy allowing no network (one definition in the shared package). Moving, folders, undo and AI cleanup follow in 4b and 4c; cleanup will use Books' own AI settings under a new owner switch, off by default. |
| MI-62 | Mail client, organizing (2026-12-13) | Phase 4b. On a mailbox approved with full access (and signed in with it) PostMark can move emails by drag and drop, by Move to… or by Delete, make folders anywhere, rename folders, and Undo. Delete is a move to Deleted Items: Books never deletes mail or a folder for good. Who: the mailbox's connector and the owner (15.3); an owner's act in another person's mailbox is also written to the audit trail. Every act is written to `mail_actions` first as pending and then settled (done or failed), so there is a journal behind Undo and a Recent changes list. An undo is allowed only while it is still the latest thing done to that email (or the latest rename of that folder) and only if Outlook has not changed it since; making a folder is not undone. Microsoft's own folders and the Invoices, Receipts, Statements and Needs attention folders under the Inbox keep their names, and those names are not given to other Inbox folders, because filing finds them by name. All of this is held by the database (migration 31), the engine, the screen and tests. Marking read/unread stays out: Books never changes the read flag. |
| MI-63 | Mailbox cleanup (2026-12-13) | Phase 4c. "Clean up…" on a folder of a full-access mailbox proposes where its newest 300 emails could go; it never moves anything itself. Two sources: Postmark's plain rules (an unsubscribe link, marketing words, high-confidence junk, all proposing Deleted Items) and, if the owner has allowed it, the outside AI service chosen in Settings (Anthropic or OpenAI, reusing Books' own AI settings, key and consent). Decided with the user: no Postmark ChatGPT path; Apple's on-device model is not used for cleanup in this slice (its helpers each do one fixed task and a mail planner would be a new helper; the session did not answer the question, so the recommended default was taken). A new owner switch per service, "Mail for cleanup", is OFF by default; only the sender, subject and first 600 characters of the preview of each email, the folder names and the person's goal are sent, never bodies or files, in batches of 30. An email with a file, a picture inside it, or an unsent draft is never proposed. The answer is untrusted: it is checked against the real folders (no Deleted Items, Sent, Drafts, the folder being cleaned or Books' own folders as a destination; no two proposals for one email; Books' folder names under the Inbox are not given to new folders). The person ticks what to apply (moves to folders start ticked, Deleted Items starts unticked) and the moves are the ordinary journaled moves, so each can be undone. Every run is written to `mail_cleanup_runs` before anything is sent (who, folder, plain rules or which service and model, emails scanned and handed over); the database refuses a run through a service that is not allowed. Categories (Outlook labels) are not ported. Migration 32. |
| MI-64 | Receipts and invoices meet the statement (2026-12-13) | Phase 5, first slice. **The statement is the source of truth, so the money is entered once.** A receipt read from mail already has a draft entry (expense against the account it was paid from). On the Bank screen, a waiting line for exactly that amount on that account, within 30 days, is offered that receipt, and **Link** makes the line point at the receipt's entry instead of making a second one (`POST /api/bank/lines/:id/match` with `entryId`). A posted receipt entry can be linked too; one that was reversed, or is a reversal, cannot. Undoing a link only lets go of the receipt: its entry is never deleted (the line's own coded drafts are still deleted on undo, as before). Migration 33: the database itself refuses a line whose entry does not move its account by exactly the line's amount, and a line standing for a reversed entry. The other order is covered too: reading a receipt warns at once if a statement line of the same amount is waiting (link it) or already has its own entry or payment (posting both would count it twice), and a line that already has its own entry is never offered a receipt. **Invoices are shown, not linked:** a withdrawal line also lists an unpaid posted bill for exactly that amount (or a draft bill of that total) within 90 days of its date, with a button to open the bill; money is paid through the bill, and the payment then matches the line as before. Decided without asking (reversible, to be confirmed): no automatic payment is created from a line, and no automatic linking; every link is a person's click. The Documents list shows "on the statement, <date>" beside a linked receipt. Not in this slice: statement lines for card accounts were not separately probed, ordinary manual entries cannot be linked, and a reversed receipt leaves its line pointing at it (KP-12). |
| MI-65 | Several companies open at once (2026-12-13) | MI-45, built (the step Phase 6 needs). Every company you open **stays open until you close it** (or quit, or its file lock is lost); the one you work in is *active*, the rest *watch* in the background, each with its own database, lock, audit trail and mail. **Rules:** (1) opening a company that is already open just makes it active; (2) an encrypted company left open **still asks for its file password** to become active again, with the usual five-tries lockout, so a background company is no way round the password; (3) only a background company can be closed from the list (the active one is left by switching), which frees its file lock and forgets its key, so a closed encrypted file asks for its password again; (4) a company that is open, active or watching, **cannot be deleted**; (5) a watching company whose lock is taken over is closed alone and the active one carries on; (6) turning the network listener on is refused (and nothing changes) while **any** open company is unfit; (7) the mail monitor looks at every open company in turn, the active one first, and one that fails never stops the rest. The company list and the header menu show *active*, *open in the background* and a Close icon; file dates there now follow the company's date format. **Not yet:** automatic backups and safety copies still follow the active company only. |
| MI-66 | Tax year report (2026-12-14) | Phase 6, built (MI-32). **Tax category on every income and expense account** (migration 34, `accounts.tax_category`, NULL = not set): taxapp's own Schedule C line keys (`income`, `cogs`, `8` ... `27a`, `exclude`) plus personal ones (`interest`, `dividends`, `other_income`, Schedule A: medical, taxes, mortgage interest, charity). Held at three layers: database triggers (revenue takes income keys, expense takes expense keys, balance sheet accounts take none), the engine (`setTaxCategory`, refusals name the field) and the Accounts screen. A NEW account gets a category only when its name says it plainly (`defaultTaxCategory`, taxapp's own wording; mixed names like "Travel and Meals" stay unset); existing files are NOT back-filled, so nothing is guessed. **Report** (Reports, Tax year): for every OPEN company, posted figures of its fiscal year that starts in the chosen year (year-end closing entries left out, drafts counted in a warning), grouped by category, side by side with a combined column only when the currencies agree; accounts with no category are listed on their own and in a warning, never added into a line. **Drill-down** account to entries to documents (files on the entry, on the invoice/bill/payment it came from, and the mailed receipt). **Trust:** the report reads another company only as a user signed in to THAT company: the screen sends the sign-ins it remembers (MI-65), the engine checks each against that company's own sessions and lists any other as `sign_in_needed` without returning anything of its books; the routes (`POST /api/tax/report|entries|document|export`) only read. **Export:** each company's year as a Profit and Loss spreadsheet in the layout taxapp already imports, with an extra `Tax line` column carrying the chosen category (taxapp ignores it today). |
| MI-67 | taxapp joins this application (decided 2026-12-14) | The sibling taxapp (Python, proof of concept) is to be **rewritten in this application's own stack** (TypeScript), not embedded. Staging: (1) MI-66 is the seam: the books speak taxapp's line keys. (2) A tax-return workspace in the app (year, filer, linked companies, facts with source and confirmed state). (3) Port the calculation engine (`form1040`, `engine`, `params`) with taxapp's tests as the reference and a parity run of both on the same facts; the tax parameters stay UNVERIFIED until taxapp's checks A1 to A5 are done, so accuracy work is not duplicated. (4) Document readers and the review screen (values drawn over the source page), reading the documents mail intake already captures. (5) Wizard, scenarios, filled IRS forms. Decided 2026-12-14: a return lives in its **own file**, like a company; a joint return is one return that **links companies, each tagged with whose it is** (taxpayer or spouse). Stage (2) is built as MI-68. Stage (5) is begun with the Business income step (MI-74) and Investments & gifts (MI-75). |

### 15.3 Draft mail rights (settled in `docs/MAIL-INTAKE-PHASE-1.md` section 4)

| Right | Who |
|-------|-----|
| Connect a mailbox and request a feed | Anyone given the connector right (MI-33) |
| Read, organize and file mail (one right; organizing only on full mailboxes) | Its connector, and the owner |
| Approve or change a feed, disconnect any mailbox | Owner |
| Review held captures | The connector, and the owner |
| See captured documents | Anyone with a Books role on that file |
| Confirm an entry made from a document | Bookkeeper, owner |
| Enable outside AI | Owner |
| Approve a document or sender for outside AI | The connector |

**As built (audit 2026-12-14, `docs/plan-vs-code/D-mail-MI1-31.md`), differences from the table above, awaiting the owner's decision on each:** a connector may disconnect their own mailbox and may request an access-level change (the owner approves again; `mail-records.test.ts`); captured documents are seen by the owner and bookkeepers only, viewers are refused (MI-48); nobody approves a single document or sender for outside AI: an owner or bookkeeper presses "Ask <service>" (MI-57). Route-level proof of the rights: `mail-routes.test.ts`.

### 15.4 Phases

1. **Contract and groundwork.** Records for mailbox, access list, feed approval, capture, hold and sender trust, with the failure scenarios written first (section 12: every rule in the database, the engine, the screen mirror, the health check and tests). Restructure into a monorepo and create the shared mail package. Settle the rights in 15.3.
2. **First milestone: capture and filing.** Device-code sign-in, token vault, per-mailbox scopes, owner approval, the hold step with its 7-day release, the 15-minute monitor, the detector (rules first, the on-device model second), attachment and duplicate handling, folder creation and filing with undo, and the captured-documents queue for bookkeepers on Mac and Windows. No extraction and no full mail client yet: this proves the hardest parts (security, permissions, capture) first.
3. **Extraction (M10c, extended to mail).** Deterministic readers, the on-device model, the verified-against-source rule, the outside-AI fallback with consent, and the fraud checks. Produces draft bills and expense entries for a bookkeeper to confirm.
4. **Full mail client in Books.** Port Postmark's folders, reader, drag and drop and AI cleanup through the shared package, honouring "read only" and "full" mailboxes.
5. **Match and reconcile.** Link receipts and invoices to statement lines. Statements are the source of truth, so nothing is counted twice.
6. **Combined tax-year report** across the business and personal files.

### 15.5 Parked

- An iOS mail app (offline queue, hand-off when on the home Wi-Fi), kept possible by writing the mail core in plain TypeScript.
- Gmail and IMAP.
- One mailbox routing to several company files.
- Linking standalone Postmark to a Books hub.
- Automatic foreign-currency conversion.
- Notifications outside the app.
- Following links from approved vendors.

### 15.6 Risks and unverified

- **Mail tokens on the hub** are the highest-value target. They must never reach a client, and keychain protection on the hub needs to be checked.
- **Visibility rules** are the likeliest place for a leak. They need direct-database and route-by-route tests, as the other rights have.
- **"Read only" must hold** even if a bug asks to write. The permission scope guarantees it, and a test must prove it.
- **Microsoft app registration.** Device-code sign-in needs public client flows allowed on the registration, which must cover every mailbox, including any personal Outlook.com one. Moving a mailbox from "read only" to "full" needs a new consent.
- **Auto-release after 7 days** can expose a wrongly captured private email to bookkeepers. This is a deliberate trade-off.
- **Owner access to all mail** is deliberate. It is disclosed on connect and audited.
- **Filing can surprise.** The connect screen must say filing happens on "full" mailboxes. Folders can be deleted or renamed, a person can move a filed email, and Microsoft can throttle moves: capture must never be blocked by a failed move, and the "last checked" indicator should show pending and failed filings. The undo needs the stored original folder and a test that "not financial" always restores it.
- **Always-on Mac.** Monitoring stops if the Mac sleeps or the app is not running. The app launches at login and shows when it last checked.
- **Extraction accuracy** on real invoices, receipts and statements is untested. Phase 3 should start with a test set of the owner's own documents.
- **Remote clients over a VPN.** Local discovery (multicast DNS) does not cross a routed tunnel, so a client needs to join the hub by typed address. Whether Books' join flow supports that is not yet checked. The VPN is one layer, not the only one.
- **App registration.** Client ID `c15feff7-b5ac-4fa9-a77d-473777b9481f`. Checked 2026-12-13: Microsoft accepted a device-code request for it, so public client flows are on. Not yet checked with a real sign-in: a personal Outlook.com account and a work account, and the `Mail.Read` / `Mail.ReadWrite` consent for each.
- **Porting Postmark** to the shared package is real work. Postmark's Rust parts (Microsoft sign-in, Graph proxy, the Codex client, the cleanup journal) become TypeScript adapters.

### 15.7 Test document set (supplied by the owner)

About 30 real documents, kept on the Mac outside the repository (for example `~/Claude/bookkeeping-test-docs`), mixing business and personal, with at least three vendors that appear more than once. For each, the owner writes the correct answer (kind, vendor, date, number, total, currency) in a small answer sheet, so accuracy can be measured rather than judged by eye.

- **Invoices (about 8):** a text PDF from a large vendor; a small vendor with an unusual layout; a multi-page invoice with many lines; one with sales tax; a scanned or photographed one; a credit note; a foreign-currency one; an email that only links to the invoice.
- **Receipts (about 8):** an emailed receipt with no attachment; a PDF receipt from an online store; a subscription or app-store receipt; a photo of a paper receipt (JPG or HEIC); a utility auto-pay confirmation; one with tip and tax lines; a refund.
- **Statements (about 6):** a bank statement PDF with text; a credit card statement PDF; a scanned one; a CSV export; two different banks; one with two lines per transaction.
- **Traps (about 8):** a marketing email that says "invoice" or "statement"; a newsletter; an order confirmation that is not an invoice; the same invoice emailed twice; a password-protected PDF; an oversized attachment; a phishing-style fake invoice (one you actually received, never a live one to act on); an invoice from a known vendor with changed bank details (made by editing a copy).

## 16. Last phase: run as a background service (planned, nothing built; start only after everything else is done)

**Why.** Today the hub is part of the desktop app. The engine, the open company files and the network listener (port 4443) live in the one running window process, so quitting the app, sleeping, logging out or a restart stops serving the other computers, and an encrypted file stays locked until someone at that computer types its password. The headless engine (`packages/engine/src/server.ts`) exists but is a development tool: not packaged, not started at boot, and with no way to unlock an encrypted file.

**Goal.** The files stay open and available to the other computers without anyone keeping a window open on the host.

**Shape (to be settled before building).**
- A packaged headless engine installed as a background service (launchd on macOS, with the equivalents elsewhere), started at boot, restarted if it stops. The desktop app becomes a client of that service on its own computer when one is present, and still hosts itself when none is.
- Encrypted files are the hard part. The key is held only in memory and never written to disk, so after a boot the service has the files **locked** and the other computers see "waiting to be unlocked". An Administrator unlocks them from any connected client, or from the app on the host (the unlock modal and the start-up Administrator login are built in the app, MI-71). The service never stores a file password. Whether to offer an opt-in "keep the key in the operating system's keychain so it unlocks itself at boot" is a decision for the owner, with the trade-off stated: it is the only way to survive an unattended reboot, and it weakens protection against someone with access to the logged-in account. **Built as MI-72** (opt-in per file, desktop app) ahead of this phase; this phase would reuse it.
- Hub mode rules stay: every user needs a password; automatic sign-in stays off while serving others.
- Updates, backups and the file lock must behave when the service and the app both exist (one writer per file: the existing lock).

**Before this, a lighter step can be taken on its own** (not part of this phase): launch the app at login and keep the Mac awake.

**Open questions for the owner.** Keychain opt-in or never; which operating systems first; whether the service serves the app's own window too, or only other computers.

## Security audit
A full attacker's-eye review is in `SECURITY-AUDIT.md` (S1 to S16, two high, six medium). All findings are fixed or consciously deferred (approvals and separation of duties; signing certificates at release time); see the status line under each one. Pinned by `security-fixes.test.ts`. The desktop shell gives the engine a per-launch secret (`x-books-secret`), so the engine answers only its own window.
| MI-68 | Tax return files (stage 2 of MI-67) | A tax return is a company-format file whose settings say `kind = 'return'` (migration 35): same users and roles, audit trail, password, lock, backups, several-open and registry as any company, but no chart of accounts and no books screens. It holds one `tax_returns` row (tax year, never changes; filing status), `tax_filers` (taxpayer; spouse only on a married status), `tax_links` (company file name, tagged with a filer; the link only names the file) and `tax_facts` (key, value, origin typed/extracted, confirmed, source). The database refuses these tables in a books file, a change of kind, a year change, deleting the return or taxpayer, a spouse on a non-married status, an unconfirmed typed fact and a path-like link name. The engine repeats each rule with a plain message and audits every change. `POST /api/tax/return-report` reads each linked company for the return's year as someone signed in to THAT company (same rule as the Tax year report). UI: New tax return in the company list, a Tax return screen (status, filers, linked companies with read state, combined figures, facts), Tax is its own application in the application switcher (Books, PostMark, Tax): each lists only its own kind of file, and a file open in the other application is said so with that application's own files offered. The menu in Tax holds the return and the file's administration. Not yet: reading documents into facts (stage 4), the calculation (stage 3). Tests: `tax-return.test.ts`. |
| MI-69 | Tax calculation (stage 3 of MI-67) | taxapp's Form 1040 calculation is ported to TypeScript (`engine/src/tax-calc/`): an exact decimal type that behaves like Python's `Decimal` (28 digits, same rounding and same printed form), the parameter packs and their verified/unverified state, the line-by-line calculation, and the Form 1040 working view. A parity test (`tax-parity.test.ts`) runs 65 recorded scenarios plus 300 seeded random ones against answers recorded from the Python engine (`scripts/tax-parity-generate.py`) and requires every amount, warning and explanation text to match; hand-worked figures are tested separately (`tax-calc.test.ts`). Business figures come from the linked companies' tax categories, owner by owner; a company that cannot be read is named as missing from the figures. Typed facts are checked for the kind of value the calculation reads. **Rule from the user (2026-12-14): the return MUST conform to all IRS, Treasury and other legal rules.** So every figure is shown with the parameter-pack status, the list of rules this calculation does not apply, and the companies not read; nothing is called filing-ready. All eight sections of the 2025 pack were checked on 2026-12-14 against IRS documents (Rev. Proc. 2024-40 and 2024-25, the 2025 Form 1040, Schedule 8812, Schedule A, Schedule SE, Form 8959 and 8960 instructions, Publications 526 and 936) and are recorded as verified with their sources in `packs.ts`; the whole 2025 Tax Table (2,062 rows, four statuses) is a permanent test (`tax-table.test.ts`). Verified means the values were read at the source, not that the calculation applies every rule: the rules it leaves out are listed on screen (`NOT_MODELED`), including ones found during this check (additional standard deduction for age or blindness, the 2025 deductions from P.L. 119-21 such as tips and overtime, dependent eligibility, qualifying surviving spouse). Added after that (2026-12-14): the standard deduction now applies the additional amount for age 65 or older or blind, the dependent's limit and the zero for a separate return whose spouse itemizes (chart and worksheet in the 2025 Form 1040 instructions; `tax-std-deduction.test.ts`, worked by hand). The user chose to prepare **tax year 2026** (2025 was the training year with real documents): a provisional 2026 pack was built from Rev. Proc. 2025-32, Rev. Proc. 2025-19, the SSA wage base table and IRC 164(b)(7) and then checked against the IRS early drafts (see CORRECTION below). The pack carries a `provisional` note, shown on every working view. When the final 2026 instructions are published: re-check every section against them and clear `provisional`. Schedule 1-A (Form 1040 line 13b: qualified tips, overtime, passenger vehicle loan interest, deduction for seniors) is built from the 2025 form's lines 1 to 38 and tested by hand (`tax-sch1a.test.ts`); its `sch1a` pack section is verified for 2025 and, against the 2026 form, for 2026. It takes the qualified amounts as entered (occupation list, FLSA premium and vehicle tests are the person's to confirm), and leaves out self-employed tips and contractor overtime. Qualifying surviving spouse is a working filing status: joint rate table, standard deduction and capital gain thresholds; Form 8959, QBI thresholds and the child credit phase-out use the "all other" amounts; the investment income tax uses 250,000 (Form 8960 instructions); not treated as joint for Schedule 1-A (`tax-qss.test.ts`). Whether a person qualifies is confirmed by them (warning shown). CORRECTION (2026-12-14): earlier in this session the 2026 forms were reported as unpublished; that was wrong, my check looked in the wrong IRS folder. The IRS has early-release drafts in /pub/irs-dft/ (Form 1040 instructions with the 2026 Tax Table posted 11/24/2026, Schedule A and instructions, Schedule 8812 instructions) and near-final Form 1040 and Schedule 1-A in /pub/irs-pdf/. The 2026 pack was re-checked against them: every row of the 2026 Tax Table (tax-table-2026.json) matches; credits, sch1a and the new law_2026 section are verified against the drafts; only high_income stays unverified (no draft of Forms 8959/8960 yet). 2026 rules now applied: 0.5% charity floor, line 12f charity for non-itemizers, mortgage insurance premiums, the itemized-deduction limit at the 37% bracket (5.4% as the IRS worksheet says; statute says 2/37), and the Form 1040 rows follow the real 2025 and 2026 forms. The 400 minimum QBI deduction is applied when the fact qbi.active.<who> says the person materially participates (Form 8995 lines 16 and 17). Not applied: P.L. 119-108 disaster losses, wagering 90% limit, educator itemized deduction, AMT/dependent-care/EBL changes. Still open: dependent eligibility; read the enrolled text of P.L. 119-21 itself (the checks used IRS instructions and the Code); verify each new year's pack the same way. Not yet (as of 2026-12-14, after MI-70 and MI-71 built the W-2 and 1098 readers and the guided steps): interest, dividends and itemized amounts from the books (categories exist, mapping to facts needs a decision), the remaining readers and wizard steps (see MI-67 stage 5), scenarios, filled forms. |
| MI-70 | Tax documents (stage 4 of MI-67) | Forms are picked from the person's computer (Documents on the return screen; PDF, up to 10 MB) and read on the engine; nothing is sent anywhere. `engine/src/tax-docs/` holds the readers, which work from the PDF text layer by where words sit (`words.ts`), starting with the W-2 (boxes 1 to 6, box 12 codes, state and local rows, cross-checked against the printed earnings summary) and the Form 1098 (boxes 1 to 3, the lender's balance and escrow property taxes; a second copy of the same account is skipped). Never read: names, SSNs, EINs, account numbers. Values are stored as **unconfirmed** facts (`origin` extracted) with their source (file, page, box); the calculation uses only confirmed facts and the working view says how many it left out; a person confirms each value (or all) or removes it. Migration 36 `tax_documents` keeps only a file's name, SHA-256 and form kind (never the document), so the same file cannot be read twice; numbering continues (a second W-2 is `w2.1`), and a value the return already holds is never replaced silently. Found and fixed on the way: fact keys must be lower case in the file, so box 12 codes are stored as `box12.d`/`w` and capitalised for the calculation (before this a W-2 with box 12 could not be stored). Checked against taxapp's Python readers on the real inbox: W-2 13 of 13 values and 1098 5 of 5 equal. Tests use made-up layouts only; no real document is in any repository. The return screen is now guided like taxapp: Home (progress, return summary tiles, needs attention) and steps Basics, Documents, Review extracted data, Payments & withholding, Deductions, Dependents & credits, Retirement & HSA, Results, plus All facts; each step's state comes from the engine (`tax-calc/steps.ts`) and a step is done only when its values are confirmed. Steps of the old taxapp not built yet (Business income, Investments & gifts, State return) are named on Home so the progress bar never claims a finished return. Not yet: scanned forms (1099-INT/DIV and donation letters in the inbox are images and need the text recognition helper), 1099-INT/DIV/B/R composites (Schwab, UBS), donation letters, a review screen with page images. |
| MI-71 | First-launch Administrator wizard | Found on the real desktop app: hub mode was on (`hub.json`), and hub mode refuses any file that has a user without a password, but a new company's owner starts without one and there was no users screen before a file exists, so no company could be made. The Administrator belongs to the application: chosen once (first launch, or the first New company when none exists yet), kept as a password hash in the program's private folder (`administrator.json`), and every company made afterwards starts with that same account (`owner` in the request only while none exists; `GET /api/company/setup` says whether one does), automatic sign-in off. On a first launch (no company file at all) the Choose-a-company screen is replaced by a five-step wizard (`ui/src/Setup.tsx`): Administrator, Recovery seed (shown, with Print and Copy), Check seed (the seed is not on the page; two groups are typed from the printed copy), Company or Tax return, Protection (file password: the Administrator's, another, or none), then it signs the Administrator in and lands on the new file's first page. The New company dialog shows the Administrator fields only while the application has none. The wizard's second step shows a recovery seed (160 random bits as eight groups of four, `engine/src/recovery.ts`) to print or copy, confirmed by typing two groups; it is not stored. A key pair is made: the private half is locked with the seed, the public half seals every encrypted file's password (`private/recovery.json`, kept current on create, open, set and remove password). "Forgot password?" on the sign-in screen takes the seed and a new password and, in every company file, sets the owner's password and re-keys the encrypted files to it (files not covered are reported, not touched). Messages (toasts) are now a popover in the top layer, so an error raised while a dialog is open is no longer hidden behind it. `server.ts --empty` starts the dev engine with no company, like the desktop app's first launch. |
| MI-72 | Mail monitor in the desktop app; open at start (2026-12-14) | Found by the plan-against-code audit (`docs/PLAN-VS-CODE.md`). (1) The 15-minute mail check was started only by the standalone server entry, so the desktop app never ran it: `startMailMonitor` in `server.ts` is now the one place it starts, called by both (`workspace-multi.test.ts`). (2) MI-46 and MI-47 said file passwords live in the keychain; they did not, so an encrypted file stayed closed after a restart. Decided with the owner: **opt-in per file**. On the Encryption tab, "Open at start" asks for the file password once (proved against the open file) and keeps it in the operating system's keychain (Electron safeStorage); it is refused where there is no keychain, so the password is never written to a plain file. `workspace.unlockStored` opens those files when the app starts (so they are served and their mailboxes watched). A changed password is kept in step; removing encryption, deleting the file or turning it off forgets it; recovery re-keys it. Network clients cannot change it. A screen opened on the file still asks for the password. `first-run.test.ts`. |
| MI-73 | Database safeguards for rules that lived only in the engine (2026-12-14) | Migration 37 (`integrity-schema.ts`, `integrity-triggers.test.ts`): an entry is reversed once and a reversal is never reversed (insert and update triggers, plus the health check `reversals_once`); a journal line update is held to the same amount ceiling and memo length as an insert; reopening a closed period needs a reason (a month of a closed year is still refused by its own earlier rule); the fiscal year start month cannot change once a year is closed. Tests added for audit items that had none: S7, S12 and S14 as source pins (`desktop-shell.test.ts`), mail rights over the web interface (`mail-routes.test.ts`), mail tokens never in the file or the full export (`mail-monitor.test.ts`), random runs at every decimal place from 0 to 6. |
| MI-74 | Tax return: Business income step (stage 5 of MI-67, first piece; 2026-12-14) | The step page exists (`TaxReturn.tsx`, step `business`; status in `tax-calc/steps.ts`, a port of taxapp's `biz_missing`): per owner it shows what the linked books say (income, cost of goods, expenses), takes Form 1099-NEC box 1 typed per form with its owner (there is no 1099-NEC reader yet), other business receipts and expenses (`bus.receipts.<owner>` and `bus.expenses.<owner>`, as taxapp), and shows the resulting Schedule C profit, Schedule SE tax and its deductible half from the calculation (already ported and parity-tested). The step is open while an owner has receipts but no expenses answer (an answer of 0 counts) unless their books supply the expenses, and while any linked company cannot be read (its income would be missing). Checked by hand in the browser: a 1099-NEC of 5,000 and expenses of 1,000 give profit 4,000, SE earnings 3,694, SE tax 565, deductible half 283. `tax-docs.test.ts`. Still not built in stage 5: Investments & gifts, State return, 1099 readers, scanned-form OCR, donation letters, scenarios, filled IRS forms. |
| MI-75 | Tax return: Investments & gifts step (stage 5 of MI-67, second piece; 2026-12-14) | The step page exists (`TaxReturn.tsx`, step `investments`; status in `tax-calc/steps.ts`): net short-term and long-term gain or loss (`capgain.short/long`), last year's capital loss carryover (`carryover.capital_loss_short/long`), and stock given to charity (`donation.N.*` plus the fair market value `charity.stock_ltcg_fmv`). The four sales and carryover answers must each be given (0 counts) or the step stays open; a stock gift without its fair market value shows a warning. The calculation was already ported (Schedule D netting, the 3,000 loss cap, carryover, the 30% AGI limit on stock gifts). Checked by hand in the browser: short -1,000, long 10,000, long carryover 2,000 give line 7 = 7,000, total income 11,000, AGI 10,717. Only long-term stock gifts are supported (short-term gifts are limited to cost and are not modeled; the page says so). There is no 1099-B or gift-letter reader yet, so totals are typed; lot detail, wash sales and the foreign tax credit are not modeled. `tax-docs.test.ts`. |
| MI-76 | Phase A of the plan addendum: unauthorized-action paths closed (2026-12-14) | Engine-enforced Administrator proof on every file action (`x-books-admin`, issued by app login, idle 2 h / max 12 h, cleared when the Administrator changes); step-up with the caller's own password for creating or promoting an owner, resetting another person's password, full export, changing or removing file encryption and open-at-start (`x-books-confirm`, `StepUp.tsx`); persistent, escalating guess limits for file passwords, the Administrator and the recovery seed (`private/locks.json`); the secret store refuses to keep a secret without a keychain (`createPlainSecretStore` is for tests and the development engine only), plain entries from older versions are sealed on first read; viewers cannot take files out (attachments, tax documents, tax export) and a mail document is handed over only once released; a warning on the full export of an encrypted company; `createApp` refuses to serve without a shell secret; a packaged program scrubs the `BOOKS_*` development overrides and accepts an AI stand-in address only if https or local (`lockdown.ts`); database messages are chosen by error kind (triggers speak, everything else is general); file-chooser approvals lapse after 60 s and the standalone engine requires them; a viewer cannot hold the mailbox connector right (migration 38, service, mail code, people list, screen). Tests: `admin-gate`, `guess-limits`, `step-up`, `secrets-refuse`, `lockdown`, `approvals`, `mail-rights`, `viewer-sweep`, plus changes in older files. | Built; full suite 961 passing. Not yet hand-checked in the browser. |
| MI-77 | Phase B of the plan addendum: integrity (2026-12-14) | A company file's own rules are compared with this program's migrations (every table, index, trigger and view, by text) on open and on inspection of a restored or imported file, `trusted_schema` is off, and "Check my books" reports differences (`db.ts` `schemaProblems`, `TamperedFileError`). The checkpoint signing key moves into the keychain and the keychain remembers the newest checkpoint, so deleting or trimming the list is noticed (`checkpoints.ts`). Closing a month writes a signed fingerprint of its posted lines outside the file (period seals); "Check my books" re-verifies each, flags a month reopened outside the program, and seals months closed before seals existed. Migration 39: a draft whose source is a document is posted only with its ticket, made when the program makes the entry. The SHA-256 of every imported backup is in the audit record. Tests: `schema-guard`, `audit-keychain`, `period-seals`, plus the import test. | Built; full suite 974 passing. The chain itself is not keyed and no second checkpoint place was built (see the addendum). |
| MI-78 | Phase C of the plan addendum: release and supply chain (2026-12-15) | Both workflows pin every action to a full commit, install with `npm ci --ignore-scripts`, and stay hand-started; the release runs `npm audit --omit=dev` and the release guard as its own step (`release-guard-cli.mjs`, warns only by your decision). Test: `workflows.test.ts`. | Built. Open: C3 branch and tag protection and C4 signing (yours to supply), protected `release` environment (left out by your decision), C6 update rollback (after C4). |
| MI-79 | Phase D of the plan addendum: robustness and data hygiene (2026-12-15) | Statement PDFs are read ahead without holding the engine still, with a memory stop and a per-person cap (`pdf-text.ts`, `helpers.ts`, `bank.ts`). Files and folders the program makes are owner-only, and a company in a syncing folder is flagged (`private-files.ts`). A trusted sender skips the hold only when the email passed sender authentication (`mail-auth.ts`, migration 40, "Unverified sender"). `shell.json`'s pairing is signed (`shell-seal.ts`), devtools and extension addresses are off in an installed program, network bodies before sign-in are limited, refusals per paired computer are throttled, join attempts count per /64. The file key and copy path are no longer written into SQL text; `inList` is bound; document kinds are own-key checked; a scan test guards new SQL interpolation. Tests: `read-limits`, `file-modes`, `mail-auth`, `shell-seal`, `network-limits`, `sql-hardening`, plus additions to `mail-records`, `mail-filing`, `desktop-shell`. | Built; full suite 1022 passing. Open: sender-header wording to confirm on a real mailbox (Phase G); the screens (synced-folder banner, "Unverified sender" chip) are not browser-checked. |
| MI-80 | Phase E3 of the plan addendum, first part: loose ends (2026-12-15) | LP-1: an error message is taken back when the screen replaces or clears it, so a wrong recovery seed no longer stays over the success (`Toast.tsx`). LP-3: a new recovery seed for an existing Administrator, able to replace an old one: shown once, only made real after two groups are typed back, old seed carries every sealed file password over, without it only open files are carried over and the rest are named; needs the Administrator proof and the person's own password; this computer only (`workspace.ts`, `server.ts`, `Company.tsx`, `new-seed.test.ts`). LP-4: no "New" menu in a tax return file or the Tax app. LP-5: `.DS_Store` was already untracked; old `.engine-secret-*` files are ignored by git and left. LP-2 never reproduced; LP-6 rebuild not done (needs go-ahead). | Full suite 1029 passing. UI screens not yet browser-checked. |
| MI-81 | Phase E4 of the plan addendum, first part: UI tests (2026-12-15) | The first UI tests: `npm run test:ui` (also run by `npm test`) puts the real screens in a fake browser (happy-dom, Testing Library; dev-only packages) over the real engine on a temporary folder, so a screen the engine refuses fails here as it would for a person. Covered: start-up sign-in (wrong password refused and the message taken back), the first screen's company list, single and multiple delete, unlock of an encrypted company (wrong password refused, right one opens), the whole first-run wizard (weak or mismatched password blocked, seed shown once and typed back, company made encrypted) (the test fails when the engine bug that blocked delete with no company open is put back). Files in `packages/ui/test/`. | 5 UI tests passing; full engine suite 1030. Not yet covered: Administrator settings (new seed dialog), export, tax return screens. Found for E5: about 120 form labels are not tied to their field, so a screen reader announces the field without a name. Test files are not type-checked. |
| MI-82 | Phase E5 of the plan addendum, first part: labels and contrast (2026-12-15) | Every visible label is now tied to its field (about 120 were not, so a screen reader announced fields without a name): `labels.ts` ties each label to the first field after it in the same block, on first draw and on every page change (`App.tsx`); 4 tests. Colour contrast is measured from `styles.css` in both themes against the 4.5 to 1 line (`contrast.test.tsx`): the dark theme's blue text and links were 3.2 to 1 on cards and 3.5 on the page, so the dark theme now has a lighter `--accent` (#7ea6ff) and buttons keep their own `--accent-fill` (an owner's chosen brand colour still sets both). | 11 UI tests passing. Not done: a screen-by-screen crawl for unnamed fields (a first try stopped on the menu opening one group at a time), a real screen reader pass (VoiceOver, by a person), contrast of colours chosen by the owner, and the colours used inline in screens. |
| MI-83 | Phase E1 of the plan addendum, first part: report PDF and Excel export (2026-12-15) | Each report (trial balance, income statement, balance sheet, cash flow, sales tax, receivables and payables aging) can be downloaded as a PDF and as an Excel file, laid out like the screen: company, title, period or as-of date, sections with totals, amounts to the right (`report-export.ts`, `dataio.ts`, route `GET /api/export/report/{name}?format=pdf|xlsx`). Both come from the same rows as the CSV, so the figures agree; Excel holds amounts as numbers in the company's decimals, writes no formulas, and is made by a small writer (no library); the PDF breaks pages with the header repeated and numbers the pages. Same right as the CSV (`data.export`). The cash-basis income statement carries a note that it is not GAAP. Buttons CSV, PDF, Excel on the Reports tab of Import & export. | 5 new engine tests; checked in the running app (both downloads answered 200) and by looking at rendered PDFs. Not yet: equity statement and general ledger exports, the cash-basis bridge table, drill-down; invoices' PDF fonts (KP-3) apply here too; the 'not GAAP' label on the screens and full cash basis (KP-8) are the next E1 item. |
| MI-84 | Phase E1, "not GAAP" label (2026-12-15) | A cash-basis view or file now says so everywhere: a "Not GAAP" chip beside the Cash basis tab on the income statement, and "cash basis, not GAAP" in the CSV heading and the PDF/Excel subtitle (accrual ones never say it). | 1 new engine test. Not yet: cash basis for the balance sheet, equity statement, cash flow and sales tax (KP-8 stays open). |
| MI-85 | Phase E1, cash basis for the balance sheet and equity statement (2026-12-15) | `basis=cash` now works on the balance sheet and the statement of owner's equity (Cash basis tab and "Not GAAP" chip on both screens; CSV, PDF and Excel of the balance sheet). Left out until money moves: unpaid receivables, unpaid payables, and the sales tax on unpaid invoices (tax counts when collected). Equity takes the difference as one visible line, "Timing difference to cash basis", so the sheet balances by construction, and the line equals the cash income statement's timing difference over the same span (tested). The equity statement uses cash earnings and takes the same timing from the opening and closing equity; it agrees with the cash balance sheet (tested, two periods chain). A report without a cash basis (trial balance, cash flow, sales tax, aging) now refuses `basis=cash` in the CSV, PDF and Excel exports instead of answering on the accrual basis; the export screen sends the basis only to the two that have it. | 2 new report tests, 2 export tests. Not yet: cash basis for cash flow and sales tax (tax rules for when sales tax is due need your decision); no ledger drill-down on cash figures; the on-screen API for the other reports still ignores `basis`. KP-8 stays open for those. |
| MI-86 | Phase E1, number blocks: dropped by the owner (2026-12-15) | Decision: with one macOS server and Windows clients, only the server assigns document numbers, so the existing gap-free numbering (`MAX(number)+1` under database triggers, checked by Check my books) is enough and per-computer number blocks are not built. Offline two-way sync (decision 20) is no longer planned; if it ever returns, numbering is its first piece of work (sequence table, or provisional numbers). Plan rows 21 and 30 and the open question on line 238 are settled by this. | No code change. |
| MI-87 | Phase E1, logo setting (2026-12-15) | A company logo is a setting (decision 38): Settings, company tab, Logo row (choose, change, remove; needs the settings right, everyone signed in can see it). PNG or JPEG only (never SVG, which can carry scripts; WebP cannot be drawn on a PDF), up to 1 MB and 2000 by 2000 pixels, checked by content, kept inside the company file with a fingerprint (migration 41, table `company_logo`, triggers refuse anything else even around the engine). Shown in the top bar, at the top of invoice PDFs and of report PDFs (Excel and CSV carry none). Check my books re-reads the fingerprint; the audit trail holds the fingerprint, never the picture; a damaged logo never stops a PDF from being made. | 8 new engine tests, 1 UI test; migration checksum frozen. Not yet: a logo on the sign-in screen, in the installer or app icon (build-time branding), or in emails. |
| MI-88 | Phase E1, OFX bank-file import (2026-12-15) | A bank or card statement can be imported from an OFX or QFX file (old SGML style and XML), by choosing it in the import wizard or dropping it on the Bank page (`bank-ofx.ts`, `bank.ts`). The file says itself which part is the date, description and amount, so there is nothing to map. It still must add up (decision 5): the closing balance is the file's ledger balance when it is dated for the end of the period; there is no opening balance in an OFX file and none is worked out backwards (that would prove nothing), so it is the person's, or the previous statement's closing balance. Refused in plain words: investment files, several accounts in one file, a bad date or amount, a credit card file for a bank account (and the reverse), a different currency. Stored as source `ofx` with the original file, served back as `application/x-ofx`. Migration 42 rebuilds `bank_statements` to allow `ofx`, keeping every row, link, index and safeguard (tested with a real older file). | 7 new engine tests; checked in the running app by dropping an OFX file (wizard opened, preview read the lines). Not yet: using FITID to spot duplicates (the same line fingerprint as CSV is used), OFX for the on-screen account guess beyond the file name and text hints, multi-account files. |
| MI-89 | Phase E2, opening balances against equity (KP-9, part of KP-2) (2026-12-15) | Open-invoice and open-bill imports no longer need a revenue or expense account. Left empty, the balance is posted against clearing accounts (4990 sales, 6990 costs) and one balancing entry moves it to "Opening balance equity" (3900), so brought-forward balances never show as sales or costs. Accounts are found or made by code; a code already used for another type stops the row in plain words and nothing is changed. Only ordinary engine operations are used. Not done: clearing a hand-posted receivable or payable balance (KP-2 stays open for that). | `opening-balances.test.ts` (5) |
| MI-90 | Phase E2, Unicode text in PDFs (KP-3) (2026-12-15) | Invoice and report PDFs are set in an embedded Liberation Sans (Latin, Greek, Cyrillic), taken from the PDF reader library already in the app, so names, addresses and currency signs such as Łukasz, Иванов, Ωμέγα or € print as written. Nothing is downloaded or added to the repository. Liberation Sans 1.x is licensed GPL v2 with a font exception that allows embedding in documents (LICENSE_LIBERATION ships with the library). Chinese, Japanese, Korean, Arabic, Hebrew and Indic scripts are not covered (owner chose Latin, Greek, Cyrillic); a character the font lacks prints as an empty box. If the font files cannot be found the PDFs fall back to the old built-in fonts. Not yet checked inside a rebuilt desktop app. | `pdf-fonts.test.ts` (3) |
| MI-91 | Phase E2, allowance for doubtful accounts (KP-4) (2026-12-15) | Migration 43. A contra-asset account (the engine can make "Allowance for Doubtful Accounts") plus a percentage per receivables aging bucket, set in Settings, Special accounts. Under Receivables aging the engine shows the estimate (balance × percent per bucket, rounded to the company's decimals), the allowance now in the books and the difference; "Post adjustment" posts an ordinary journal entry (bad debt expense and the allowance, or the reverse when the estimate falls), only if the figure the person saw is still the figure (otherwise refused and shown again). While an allowance account is set, a write-off is taken against the allowance instead of expense (the database trigger for write-offs was replaced to match). The allowance account is guarded in the database: active asset account, cash flow class operating, not the receivables or vendor prepayments account, cannot be archived, retyped, deleted, replaced or switched off once it has entries; adjustments are append-only. The cash basis leaves the allowance and its adjusting entries out (timing difference uses receivables net of allowance). Check my books gained a check (debit balance in the allowance means write-offs exceeded it). Not done: tax treatment of bad debts (the return follows IRS rules separately); sales tax already paid on a written-off invoice is still not recovered (see KP-4 text). | `allowance.test.ts` (10), `allowance.test.tsx` (1) |

