# Audit A: PLAN.md sections 2 (rows 1-39), 3, 4, 5, 6, 7

Paths are under /Users/dmitriengjurjan/Claude/bookkeeping-app/packages. E = engine/src, T = engine/test. There is no migrations folder: migrations are in-code arrays (E/db.ts BASE_MIGRATIONS plus E/*-schema.ts). Tests are in T/ and shared/test/.
Status key: BT = BUILT+TESTED, B = BUILT (no test found), P = PARTIAL, NB = NOT BUILT, C = CONTRADICTED.

## Section 2: Decisions log

| Plan ref | Claim (short) | Status | Evidence | Notes/discrepancy |
|---|---|---|---|---|
| D1 | Audience: owners and bookkeepers | BT | Roles in E/service.ts:98-100; T/m3.test.ts "each role can do exactly what it should" | Product positioning only. Roles exist. |
| D2 | One company per file | BT | E/workspace.ts (company files); T/m3.test.ts "data stays in its own company file", T/workspace-multi.test.ts | |
| D3 | Electron desktop bundling the engine | BT | desktop/src/main.ts, desktop/electron-builder.yml; T/desktop-shell.test.ts, T/desktop-engine.test.ts | "Cloud later" not built (see D4). |
| D4 | Cloud audience / multi-customer later | NB | No cloud server code; E/db.ts:2 comment only | Matches the plan (later). |
| D5 | v1: ledger + invoices, bills, payments; bank import right after | BT | E/sales.ts, E/payables.ts; T/sales.test.ts, T/payables.test.ts | Bank import is already built (E/bank.ts, T/bank.test.ts), ahead of the plan's "after v1" order. |
| D6 | Posted entries immutable; reverse; one-click reverse and re-enter | BT | E/db.ts:143-176 (entries_posted_no_update, entries_posted_no_delete, lines_posted_*); E/service.ts reverseEntry:754, reverseAndReenter:760; server.ts:541; ui/src/App.tsx:566,684 ("Reverse and re-enter"); T/m1.test.ts:92, T/ledger.test.ts:71,78 | |
| D7 | Hard period lock; reopen needs permission; auto year-end close to retained earnings | BT | periods table E/db.ts:184, trigger entries_no_post_in_closed_period:194; service closePeriod:669, reopenPeriod:688 (needs reason, 'periods.manage' = owner only), closeFiscalYear:1634, reopenFiscalYear:1670; T/m1.test.ts:38,52, T/m2.test.ts:101 | "Automatic" = one-click close that creates the closing entry. It is not done by itself on a date. |
| D8 | Accrual with optional cash-basis report toggle labeled "not GAAP" | P | E/reports.ts cashIncome:227; ui/src/App.tsx:1005 "Cash basis" tab; T/reports-m6.test.ts, T/m7.test.ts | Cash basis covers the income statement only (reports.ts:1). The "not GAAP" label is NOT FOUND (grep -i gaap over engine and ui: 0 hits). The balance sheet has no cash-basis view. |
| D9 | Sales tax: user-defined rates in a Sales Tax Payable account | BT | tax_rates table E/sales-schema.ts:183 (rate_ppm, account_id); UI TaxRates in ui/src/Sales.tsx; T/sales.test.ts, T/reports-m6.test.ts | Each rate points to its own liability account. There is no single fixed "Sales Tax Payable" account. |
| D10 | One currency per file, stored with a code | BT | company_settings.currency E/db.ts:83-96; T/ledger.test.ts:133 | Changing currency after posting only warns and does not convert (service.ts:362). |
| D11 | Full report set (TB, BS, IS, GL, cash flow, equity, AR/AP aging, sales tax) | BT | server.ts:552-559 trial-balance, income-statement, balance-sheet, general-ledger; reports.ts cashFlow:71, equityStatement:116, salesTaxSummary:139; AR/AP aging (dataio.ts:285, ui/src/App.tsx:867-868); T/m2.test.ts:44,68, T/reports-m6.test.ts, T/sales.test.ts, T/payables.test.ts | All 9 present. |
| D12 | Recurring templates in v1; prepaid/fixed-asset schedules later | BT | recurring_templates E/productivity-schema.ts:62, recurring_runs:90; server.ts:620; T/m7.test.ts:131-249 | Templates cover journal_entry, invoice and bill. Prepaid and fixed-asset schedules not built (matches the plan). |
| D13 | Users and roles (owner, bookkeeper, view-only); desktop auto-signs in as owner; every entry stamped with user | BT | E/service.ts:96-100 role perms; users table E/db.ts:79 (role 'owner','bookkeeper','viewer'); auto_sign_in_user_id; journal_entries.created_by/posted_by/device_id; T/m3.test.ts:93,124,268 | Auto sign-in is optional and is OFF in the first-run wizard (service.ts:246 comment). The plan says desktop auto-signs in as owner. |
| D14 | Attachments on invoices, bills, JEs; travel with file | BT | E/productivity-schema.ts:36 (BLOB in the company file; parents: journal_entry, invoice, credit_memo, payment, bill, vendor_credit, bill_payment, customer, vendor); T/m7.test.ts:42-113 | Goes beyond the plan (more parent kinds). |
| D15 | CSV import (setup data), PDF and Excel/CSV report export, open-format export, backup/restore | P | CSV import: server.ts:634-646, dataio.ts, T/m7.test.ts:319-419; CSV export dataio.ts:298-302 (UTF-8 BOM "for Excel"), server.ts:633; open export dataio.ts exportFull:307; backup/restore workspace.ts:455 restore, server.ts:764-785; T/m3.test.ts:386, T/m7.test.ts:452, T/auto-backup.test.ts | Report PDF export NOT FOUND (only invoice PDF at server.ts:695, E/pdf.ts; no print CSS or window.print in ui/src). No real .xlsx writer (grep xlsx/excel: only the CSV BOM comment and UI text). |
| D16 | TypeScript everywhere; Node engine, React UI, Electron; SQLite | BT | Root package.json (react, better-sqlite3-multiple-ciphers, zod); packages/desktop | |
| D17 | Engine is source of truth; UI never computes totals; engine re-validates | BT | service.ts:50 validate(); entry preview computed in the engine (service.ts previewEntry; ui/src/App.tsx:669 shows preview.totalDebit); T/ledger.test.ts:40,123 | UI-never-computes-totals not audited line by line. |
| D18 | DB constraints and triggers as second defence | BT | E/db.ts (about 40 triggers), sales-schema.ts, payables-schema.ts; health check 'safeguards' service.ts:1792; T/safeguards.test.ts, T/ledger.test.ts:78 | |
| D19 | SQLite desktop and SQL Server cloud; same test suite on both | NB | Only SQLite (db.ts:2 comment "SQL Server ... comes later"); grep sql server/mssql/dialect: 1 comment hit | Plan says later (cloud). |
| D20 | Two-way sync with cloud referee, not in v1 | NB | grep sync in E/: none (only hub/spoke LAN code, see note) | Matches "not v1". Hub/spoke in E/hub.ts, E/spoke.ts is a LAN multi-computer feature, not sync. |
| D21 | Sync-ready: UUIDs, change log, per-device number blocks | P | UUID ids: randomUUID in service.ts:384,510,518,739, sales.ts:113; change_log with device_id db.ts:132, tamper-evident hash chain security-schema.ts:10, service.ts:175-199 | Per-device number blocks NOT FOUND (numbering is MAX(number)+1, sales.ts:71). Seed user id is the literal 'user-owner' (service.ts:62). |
| D22 | Optional SQLCipher encryption per file | BT | E/db.ts:470,501,516 (PRAGMA cipher='sqlcipher'); T/encryption.test.ts, T/m3.test.ts:35,423,459 | |
| D23 | One standard starter chart, editable | BT | service.ts StarterTemplate (init.template); T/m3.test.ts:318,336 | An "empty" template also exists. |
| D24 | User picks fiscal-year start month | BT | company_settings.fiscal_year_start_month E/db.ts:88; ui/src/App.tsx:1295; T/m1.test.ts:67, T/m2.test.ts:215 | |
| D25 | App makes invoice PDF; user sends; email/pay links later | B | E/pdf.ts renderInvoicePdf; server.ts:695; ui/src/Sales.tsx:676 | Tests cover the route (T/sales-http.test.ts) but I did not see a PDF content assertion. Email sending of invoices not built (matches the plan). Mail intake exists but is a different feature (receiving). |
| D26 | Auto-update with auto backup before DB change, rollback; signed installers | P | Updater desktop/src/main.ts:285-305 (electron-updater, user prompted); backup before migration E/db.ts:606-620, T/m3.test.ts:58; electron-builder.yml (mac dmg/zip, win nsis, linux AppImage/deb) | No rollback of an update or of the database found (only the "file too new" refusal, db.ts:28). The update check only turns on when BOOKS_UPDATE_URL is set (pack.mjs:2). Installers are unsigned: electron-builder.yml:36 identity null, signing optional via the shipper's own cert. |
| D27 | Licensing undecided; permissive libs only | B | package.json deps | Process rule. Not enforced by a test or tool (no license check script found in scripts/). |
| D28 | English only; user-selectable date/number formats; UI text in language files | P | date_format/number_format in company_settings E/db.ts:90-91; T/date-format.test.ts, ui/src/dates.tsx | "All UI text in language files" is CONTRADICTED. Strings are hard-coded in the .tsx files, and no i18n/locale resources were found (grep i18n, translations, lang/: no hits). |
| D29 | Records with history archived only; unused deleted | BT | accounts_no_delete_with_history db.ts:205, accounts_archive_needs_zero:304, customers_no_delete_with_documents sales-schema.ts:456, vendors_no_delete_with_documents payables-schema.ts:393; T/m1.test.ts:113,140, T/sales-safeguards.test.ts, T/payables-safeguards.test.ts | |
| D30 | Auto, locked, gap-free numbering with optional prefix; voided stay listed; vendor's own number kept as reference | BT | Gap-free triggers db.ts:157, sales-schema.ts, payables-schema.ts:91,479,582; prefixes (invoice_prefix etc.) sales-schema.ts; vendor_ref + unique index payables-schema.ts:124; health checks doc_numbers sales.ts:916, purchase_numbers payables.ts:752; T/ledger.test.ts, T/sales.test.ts, T/payables.test.ts | Numbers are assigned at posting, not at draft creation. Journal entries have no prefix. Number sequence uses MAX+1, not a number_sequences table. |
| D31 | Partial/split payments, credit memos, overpayments, deposits, bad-debt write-off | BT | applications table sales-schema.ts:282 (kind payment/credit_memo/deposit); write_offs:320; sales.ts deposit handling:634,707,715; payables mirror (bill_applications, vendor_credits, vendor_refunds); T/sales.test.ts, T/payables.test.ts, T/sales-safeguards.test.ts | Also refunds, which the plan did not list. |
| D32 | Xero-style simplicity, fast keyboard entry, swappable layouts | P | ui/src/grid.ts, Combobox.tsx, FitCard.tsx, App.tsx | Keyboard entry exists (subjective). Swappable layouts NOT FOUND: the logic/presentation split in plan section 3 is not implemented (see Section 3). |
| D33 | Standard tests, invariant checks, random testing, user-facing "check my books" | BT | T/fuzz-lib.ts, T/random.test.ts, T/ledger.test.ts:153, T/m1.test.ts:182, T/m2.test.ts:259; health check service.ts:1700-1822, GET /api/books/check server.ts:567, UI ui/src/Health.tsx and App.tsx:370 | |
| D34 | After v1: bank, then cloud/sync, then fixed assets/inventory, then payroll | P | Bank built: E/bank.ts, bank-schema.ts, T/bank*.test.ts. No fixed assets, inventory, payroll or cloud. | Plan stale: bank import and reconciliation are already built. |
| D35 | Up to 6 decimals; places in company settings; exact scaled integers; no floats | BT | amount_decimals/unit_decimals CHECK 0-6 db.ts:89-90; shared/src/money.ts (bigint, toCanonical:30); journal_lines INTEGER; T/ledger.test.ts:133,153 (0-6 places), shared/test/money.test.ts | |
| D36 | Tax rounding per line or per document; setting; new docs only | BT | tax_rounding on company_settings and on each doc (sales-schema.ts:204,239, frozen in :512); sales.ts:245 computeDocument(..., st.taxRounding); T/sales.test.ts, T/reports-m6.test.ts | Per-document snapshot gives "new documents only". |
| D37 | UI from M0, grows each milestone | B | ui/src/App.tsx and about 50 screens | Process claim. The UI exists for every engine feature. |
| D38 | Brandable: name, logo, colors as settings | P | product_name, accent_color in company_settings; ui/src/App.tsx:238-239 (sets --accent, document.title), App.tsx:1300-1303; desktop build name from BOOKS_PRODUCT_NAME (build.mjs:14, pack.mjs:13); T/product-name.test.ts | Logo setting NOT FOUND (grep logo: no setting or column). Branding is not read from "one branding configuration" but from company settings plus build env vars. |
| D39 | Target WCAG AA | P | ui/src/Accessibility.tsx (labels, aria-invalid, keyboard rows, live announcements); about 371 aria/role attributes across ui/src; prefers-color-scheme dark styles.css:9 | No contrast check, WCAG audit or accessibility test found (grep wcag/contrast: 0 hits). It is an aim, not verified. |

## Section 3: Architecture

| Plan ref | Claim (short) | Status | Evidence | Notes/discrepancy |
|---|---|---|---|---|
| S3 diagram | React UI, logic layer (view models, forms) with no styling, swappable presentation | C | ui/src/*.tsx are single components mixing logic, markup and styling (App.tsx about 1600 lines) | No separate logic layer or view-model package found. |
| S3 diagram | HTTP/JSON API, same contract locally and in cloud | P | E/server.ts (HTTPS on 127.0.0.1 only, line 1 comment; TLS via E/tls.ts) | Local API exists. Cloud not built. Hub mode lets other computers on the LAN connect (E/hub.ts). |
| S3 diagram | Engine does validation, rules, reports, auth/roles/audit, change log | BT | E/service.ts, reports.ts; tests as in D17 and D13 | |
| S3 diagram | DB access layer via query builder (e.g. Kysely); SQLite/SQLCipher and SQL Server | C | Raw better-sqlite3-multiple-ciphers prepared SQL strings throughout (db.ts:5). grep kysely: 0 hits | No query builder or abstraction layer. SQL Server not built. Plan says "e.g.", so it is a soft claim. |
| S3 diagram | Constraints and triggers written once per dialect | P | SQLite triggers only (db.ts, *-schema.ts) | One dialect. |
| S3 rule 1 | UI never touches the DB; only API | BT | ui/src/api.ts uses fetch only; no sqlite import in ui/ | |
| S3 rule 2 | One shared schema (Zod) used by both layers; engine runs independently | C | shared/src/schemas.ts (zod); engine imports it (service.ts:39,50) | The engine uses the shared schemas. The UI imports nothing from shared/ (grep "shared/src" in ui/src: 0 hits), so "used by both layers" is not true. Front-end validation, where it exists, is separate code. |
| S3 rule 3 | Money exact; internal unit 1e-6; decimals setting 0-6 default 2; posted amounts at full precision | BT | db.ts:89-90; shared/src/money.ts; T/ledger.test.ts:133 | |
| S3 rule 3a | Preference change applies to new transactions only, needs owner permission, logged | BT | service.ts:299 requirePerm('settings.manage') (owner only); :360 warning; blocked while open amounts are finer (:331-335); T/ledger.test.ts:133, T/sales.test.ts | The change-log entry for the setting was not separately confirmed. |
| S3 rule 3b | BigInt or decimal library; API sends amounts as strings | BT | bigint in shared/src/money.ts; MONEY()/CAST(... AS TEXT) in sales.ts:62-63,661; toCanonical returns string | |
| S3 rule 3c | Rounding only in engine; remainder allocation so parts add up | BT | shared/src/money.ts allocate:106; computeDocument; T/money.test.ts, T/sales.test.ts, T/payables.test.ts | |
| S3 rule 3d | Assumption: second setting for unit prices and quantities (0-6) | BT | unit_decimals db.ts:90; T/sales.test.ts, T/fuzz-lib.ts | Plan marks it "to confirm". It is built. |
| S3 rule 4 | All IDs UUIDs; change log with user, device, time | P | randomUUID for entries and lines (service.ts:384,510), documents (sales.ts:113); change_log has user_id, device_id, at (db.ts:132) | Not all ids are UUIDs: the seed owner is 'user-owner' (service.ts:62), the device default is 'device-local', change_log.id is AUTOINCREMENT, and entry/document `number` is an integer. |
| S3 rule 5 | Design tokens in one place; themes and dark mode | P | ui/src/styles.css:9 (CSS variables, prefers-color-scheme dark), accent set at runtime App.tsx:238 | Dark mode follows the OS only. Tokens live in the CSS (no separate tokens file). |
| S3 rule 6 | Permissive licenses only | B | package.json deps (react, zod, pdfkit, better-sqlite3-multiple-ciphers, etc.) | I did not run a license audit. |
| S3 rule 7 | Branding from one config read at runtime; installer names and icons from same config at build | P | Runtime: settings.productName in the UI. Build: BOOKS_PRODUCT_NAME env (build.mjs:14, pack.mjs:13) | Two separate sources (company_settings versus env vars), not one config. |
| S3 rule 8 | UI built from the start; verifies engine features | B | ui/src | Process claim. |

## Section 4: Data model outline

| Plan ref | Claim (short) | Status | Evidence | Notes/discrepancy |
|---|---|---|---|---|
| S4 all | Every entity has UUID, created/updated by, device ID, timestamps | P | journal_entries has created_by, device_id, created_at (db.ts:106-118); most tables have created_by and created_at | No "updated by / updated at" columns. Device id only on entries and the change log. Row-level change history is in change_log. |
| S4 company_settings | name, currency, FY month, formats, decimals (amounts, units), tax rounding, numbering prefixes, branding | P | db.ts:83-96 plus *-schema.ts ALTERs (prefixes sales-schema.ts) | "Tax defaults" NOT FOUND as a setting (only default_terms_days). Branding is product_name and accent_color. No logo. |
| S4 users/roles/permissions | owner, bookkeeper, view-only; auto-signed-in owner | P | users table db.ts:79 with role CHECK; permissions are an in-code map service.ts:96-100 | No roles or permissions tables. The viewer role is named 'viewer'. Auto-sign-in is optional (D13). |
| S4 accounts | code, name, type, normal balance, parent, archived | P | db.ts:97-104 | parent NOT FOUND (no parent column or hierarchy; grep parent in db.ts: 0). Extra column cash_flow (reports-schema.ts). |
| S4 periods | start, end, status, closed by/when | C | db.ts:184 periods(key 'YYYY-MM', status, closed_at, closed_by, reopened_*) | Periods are calendar months keyed by 'YYYY-MM', with no start/end columns. A fiscal_years table (db.ts:219) was added. |
| S4 journal_entries | number, date, period, status (posted or voided), source (manual, invoice, bill, payment, recurring, year-end close), reversal_of, memo | C | db.ts:106; source values sales-schema.ts:12-13 ('manual','reversal','year_end_close','void', invoice, payment, credit_memo, deposit_application, refund, write_off, bill, ...) | status is 'draft'/'posted' only. There is no 'voided'; voiding posts a source='void' reversal entry. No period column (derived from date). Source 'recurring' does not exist (recurring creates ordinary drafts). Extra source values. |
| S4 journal_lines | entry, account, debit, credit, memo, optional customer/vendor | P | db.ts:120-130 | Optional customer/vendor on a line NOT FOUND (customer_id/vendor_id are not on journal_lines). Subledger links go through documents. |
| S4 customers, vendors | contact, terms, archived | BT | sales-schema.ts:169, payables-schema.ts:155; T/sales.test.ts, T/payables.test.ts | |
| S4 tax_rates | name, rate, payable account | BT | sales-schema.ts:183 (rate_ppm, account_id) | |
| S4 invoices/lines | customer, dates, terms, tax, status, posted entry | BT | sales-schema.ts:194,215 (issue_date, due_date, status, entry_id) | "terms" is stored as a due_date; terms_days is on the customer. |
| S4 bills/lines | vendor, vendor ref, dates, terms, tax, status, posted entry | BT | payables-schema.ts:170,188 (vendor_ref) | |
| S4 payments | direction (received/paid), date, method, amount, bank account | C | payments (sales-schema.ts:264) and bill_payments (payables-schema.ts:228) are two tables | No single table with a direction column. |
| S4 payment_applications | payment to document, amount | C | applications (sales-schema.ts:282, kind payment/credit_memo/deposit) and bill_applications (payables-schema.ts:246) | Different names. One table also covers credit memo and deposit applications. |
| S4 credit_memos | customer or vendor side, applied or refunded | C | credit_memos (sales-schema.ts:229), vendor_credits (payables-schema.ts:199), refunds, vendor_refunds | Separate tables per side. |
| S4 deposits | money received before an invoice, held as a liability | C | No deposits table. A deposit is the unapplied balance of a payment, held in company_settings.deposits_account_id (sales.ts:634); applying posts a 'deposit_application' entry (sales.ts:715) | Concept built, no `deposits` entity. Health check deposits_ledger sales.ts:908. |
| S4 recurring_templates | template, schedule, next run, end | BT | productivity-schema.ts:62 (frequency, next_date, end_date, payload JSON) | Plus recurring_runs. |
| S4 attachments | linked record, filename, hash, stored with file | BT | productivity-schema.ts:36 (sha256, BLOB data) | |
| S4 number_sequences | per type; per-device blocks reserved | NB | grep number_sequences, sequence, block across E/: 0 table hits | Numbers come from MAX(number)+1 at posting (sales.ts:71, payables.ts:71), enforced by triggers. No sequence table, no per-device blocks. |
| S4 change_log | record, field, old and new value, user, device, time | C | db.ts:132: id, at, user_id, device_id, table_name, record_id, action, detail (JSON); hash added security-schema.ts:10 | No field/old/new columns. Changes are an action plus a JSON detail. Also append-only and hash-chained (stronger than planned). |

## Section 5: Accounting invariants

| Plan ref | Claim (short) | Status | Evidence | Notes/discrepancy |
|---|---|---|---|---|
| S5 intro | Enforced in engine, partly DB triggers, run after every test, exposed as "check my books" | P | Engine and triggers: yes. Health check GET /api/books/check server.ts:567 and ui/src/Health.tsx | "Run after every automated test" is only true for the fuzz and many tests (T/fuzz-lib.ts, T/ledger.test.ts:153, T/m1.test.ts:182), not a global hook. |
| S5.1 | Debits = credits per entry | BT | Post rule db.ts:152-166; health 'entries_balanced' service.ts:1704; T/ledger.test.ts:61 | |
| S5.2 | Posted entries never updated or deleted | BT | db.ts:143-147,167-176; T/ledger.test.ts:71,78, T/safeguards.test.ts:44 | |
| S5.3 | Nothing posted into a closed period | BT | db.ts:194; engine service.ts:624; health 'closed_periods' :1736; T/m1.test.ts:38 | |
| S5.4 | Assets = liabilities + equity on every balance sheet | BT | health 'accounting_equation' service.ts:1714; T/m2.test.ts:44 | |
| S5.5 | TB matches ledger; AR/AP subledgers match control accounts | BT | 'trial_balance' service.ts:1708; 'ar_ledger' sales.ts:906, 'ap_ledger' payables.ts:742; T/sales.test.ts, T/payables.test.ts, T/m2.test.ts:44 | |
| S5.6 | Document numbers sequential, gap-free per type | BT | Triggers (see D30); 'numbering' service.ts:1720, 'doc_numbers' sales.ts:916, 'purchase_numbers' payables.ts:752 | |
| S5.7 | Applications never exceed payment or document balance | BT | applications_insert_rules sales-schema.ts:617, bill_applications_insert_rules payables-schema.ts:525; health 'balances_sane' sales.ts:962, 'purchase_balances_sane' payables.ts:798; T/sales.test.ts, T/sales-safeguards.test.ts, T/payables-safeguards.test.ts | |
| S5.8 | Cash flow reconciles to change in cash | BT | reports.ts:110 agrees; health 'cash_flow_ties' reports.ts:370; T/reports-m6.test.ts, T/accounts-cashflow.test.ts | |
| S5.9 | After year-end close, P&L accounts are zero and retained earnings absorbs result | BT | closeFiscalYear service.ts:1634; health 'year_end' :1779; T/m2.test.ts:101,159,235 | |
| S5.10 | Archived records still appear in historical reports | BT | Report queries include archived (service.ts:1377 selects a.archived); T/m1.test.ts:140-147 ("archived accounts still show in reports") | Tested for accounts. For customers/vendors only aging was not specifically checked. |
| S5.11 | Amounts whole internal units, respect precision at posting; allocated parts sum exactly | P | Integer columns. For documents: STEP() triggers sales-schema.ts:99,435 and parseAmount/journalEntryInput(places) service.ts:466. allocate money.ts:106; T/ledger.test.ts:153, T/money.test.ts | No DB trigger on journal_lines for precision (only a magnitude cap, db.ts:297-301). Precision of manual entries is enforced in the engine only. |

## Section 6: v1 scope

| Plan ref | Claim (short) | Status | Evidence | Notes/discrepancy |
|---|---|---|---|---|
| S6 | Company file creation, settings, optional encryption, starter chart | BT | workspace.ts, T/m3.test.ts:318,355,423,459 | |
| S6 | Users/roles with audit stamping | BT | T/m3.test.ts:93,124 | |
| S6 | Chart of accounts management with archive | BT | T/m1.test.ts:113 | |
| S6 | Journal entries: manual, reversing, reverse and re-enter, recurring | BT | T/m1.test.ts:81,92, T/m7.test.ts:206 | |
| S6 | Customers and vendors | BT | sales.ts, payables.ts | |
| S6 | Invoices (PDF), bills, payments, credit memos, overpayments, deposits, bad-debt write-off | BT | See D25 and D31 | |
| S6 | Simple sales tax | BT | See D9 | |
| S6 | Period locking and automatic year-end close | BT | See D7 | |
| S6 | Reports (the full set) and cash-basis toggle | P | See D11 and D8 | Cash basis for the income statement only; "not GAAP" label missing. |
| S6 | Attachments | BT | See D14 | |
| S6 | CSV import; report export (PDF, Excel/CSV); open-format export; backup and restore | P | See D15 | Report PDF and real Excel export missing. |
| S6 | "Check my books" | BT | See D33 | |
| S6 | Installers for Mac, Windows, Linux; auto-update with pre-migration backup | P | See D26 | Installers configured (mac dmg/zip, win nsis, linux AppImage/deb) but not signed. The update check is opt-in via BOOKS_UPDATE_URL. |
| S6 | Not in v1: bank import/reconciliation | C | E/bank.ts, bank-schema.ts, bank-pdf/detect/suggest, T/bank*.test.ts, ui/src/Bank.tsx | Built already, although the plan lists it as "later". Plan stale. |
| S6 | Not in v1: cloud, sync, multi-currency, fixed assets/prepaid, inventory, payroll, online payments, extra languages, multi-customer hosting | NB | None found (grep fixed.asset, payroll, inventory in E/: 0 relevant hits) | Matches the plan. |
| S6 | Not in v1: email sending | NB | E/mail*.ts is inbound mailbox capture and draft handling | No invoice email sending found. Mail intake and client (ui/src/MailClient.tsx) are extra features, beyond the plan. |

## Section 7: Roadmap

| Plan ref | Claim (short) | Status | Evidence | Notes/discrepancy |
|---|---|---|---|---|
| S7 Phase 1 | v1 desktop = everything in section 6 | P | See Section 6 | Gaps: report PDF/Excel, "not GAAP" label, signing, logo. |
| S7 Phase 2 | Bank import (CSV and OFX), matching rules, reconciliation reports | P | CSV and PDF statement import (bank.ts, bank-read.ts, bank-pdf), matching and suggestions (bank-suggest.ts), statement-total checks (bank-schema.ts, health 'bank_totals'); T/bank.test.ts, T/bank-detect.test.ts, T/bank-suggest.test.ts | Already built. OFX NOT FOUND (grep -i ofx in E/ and ui/src: no import code). "Rules"/reconciliation-report parity not audited. |
| S7 Phase 3 | Cloud and sync: SQL Server, API auth, mobile-ready API, two-way sync, email invoices, payment links | NB | See D19, D20, D25 | Not started. |
| S7 Phase 4 | Fixed assets and inventory | NB | No code found | |
| S7 Phase 5 | Payroll | NB | No code found (tax-return and tax-docs are US personal tax-return features, not payroll) | |
| S7 Later | Multi-currency, languages, multi-customer hosting, extra layouts | NB | No code found | |
