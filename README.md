![Bookkeeping](docs/media/banner.png)

# Bookkeeping: accrual bookkeeping for small businesses, on your own computer

A GAAP-minded, double-entry bookkeeping program for small business owners and bookkeepers. It runs as a desktop app on **macOS and Windows**, needs **no server and no internet**, and keeps each company in **one portable file** you can back up, move or email.

![Dashboard](docs/screenshots/dashboard.png)

## What it is

Bookkeeping does the bookkeeping mechanics that good accounting depends on, and enforces them in more than one place so they hold even when something goes wrong:

- **Double-entry and accrual basis.** Every transaction is a balanced journal entry. Income and expenses are recorded when they are earned or incurred, not when cash moves.
- **Posted entries never change.** A mistake is fixed by a reversal, so the history is always complete.
- **Period cutoffs and year-end close**, so a closed month stays closed.
- **A tamper-evident audit trail.** Every change records who made it and when, and the records are chained so a removed or altered one is detected.
- **The financial statements**: balance sheet, income statement, cash flow, owner's equity, trial balance, general ledger, receivables and payables aging, and a sales tax summary. Each has a cash-basis view.

It does not claim to make you "GAAP compliant". It enforces the mechanics GAAP relies on and leaves the judgment to you and your accountant.

## Features

**Sales**
- Customers, invoices with PDF output, credit memos, payments, overpayments and deposits, refunds, bad-debt write-off, and simple sales tax.
- A posted invoice is locked. You void it and issue a new one.

![Invoices](docs/screenshots/invoices.png)

**Purchases**
- Vendors, bills, bill payments, vendor credits and prepayments.
- Drop a bill (PDF or image) onto the screen and the text is read for you, on this computer.

**Accounting**
- Chart of accounts with a starter set, archive instead of delete, manual and reversing journal entries, recurring templates, and period locking.
- **Bank statements**: drop a CSV or PDF statement in. Each line is matched to what is already in your books, and the lines that need a decision are put in front of you. Statements are checked to add up before they are accepted.

**Reports**

![Balance sheet](docs/screenshots/balance-sheet.png)

**Safe by design**
- **Check my books**: a built-in health check re-proves, every time you open the books and whenever you ask, that the books add up and the protections are in place.
- Optional **password encryption** of the company file (SQLCipher format), including every backup made from it.
- **Backups and restore.** A backup is made automatically every day, and again when the program closes, and kept in tiers (the last days, weeks, quarters and years) so recent history is dense and old history is thin; the owner chooses how many, and can add a second place such as another drive. Only automatic backups are ever removed, and only after a new one has passed its check. A safety copy is also made before closing a period or year and before a restore. Every backup is verified after it is written. A restore always makes a new company file and never overwrites the open one.
- **Users and roles** (owner, bookkeeper, viewer), enforced in the engine on every action, with sign-in, lockout after repeated wrong passwords and an audit stamp on every change.

![Check my books](docs/screenshots/health.png)

![Automatic backups](docs/screenshots/backups.png)

**More than one computer (optional, off by default)**
- One computer can act as the **server** and hold the books; others **connect** to it, with a one-time code the owner makes. Each person still signs in with their own password and role. Everything between computers is encrypted, and a computer only ever trusts the one server it joined.
- Changes show up on every open screen within a moment, a small cloud under a record's title says who else has it open or is working in it, and a save that would overwrite someone else's change is refused rather than lost.
- See [docs/NETWORK.md](docs/NETWORK.md) for setting it up, how it behaves and how it is secured.

**Your files, where you want them**
- Each company gets its own folder: `~/Bookkeeping/Data/<Company name>` by default (for example `C:\Users\you\Bookkeeping\Data\Acme Ltd` on Windows). Company files kept in the earlier `~/Books/Data` are still found. Choose another folder when you create the company.
- Switch company from the company name at the top of every screen.

![New company](docs/screenshots/new-company.png)

**Optional AI suggestions, off by default**
- Suggest accounts for bank lines the plain rules could not place. One service is in use at a time: nothing (the default), Apple Intelligence (on a Mac, on this computer), or your own Anthropic or OpenAI key.
- For an outside service, only the bank line's description, whether money came in or went out, and your account names are sent: never amounts, dates, balances, your company's name, bills or statements. You agree explicitly first, set a ceiling on lines per search, and can switch each service off. Keys stay on your computer under the operating system's protection, not in the company file.
- Every answer is only a suggestion. Each one is checked, and nothing is posted for you.

**Getting data in and out**
- CSV import for customers, vendors and opening balances, CSV export, attachments on documents, invoice PDFs, and a full export in open formats so your books are never locked in.

## Install

### Download

Installers for **macOS** (`.dmg`) and **Windows** (`.exe`) are built by the *Release* workflow and attached to a draft on the repository's **Releases** page, where they are published by the owner. If no release is listed there yet, build the app yourself (below).

These builds are **not signed**, so the operating system will warn you the first time:

- **macOS:** open the `.dmg`, drag the app to *Applications*, then **right-click the app and choose Open** (once). If macOS says the app is damaged, run `xattr -dr com.apple.quarantine /Applications/Bookkeeping.app` in Terminal.
- **Windows:** if SmartScreen appears, choose **More info**, then **Run anyway**.

### Build it yourself

You need [Node.js](https://nodejs.org) 26 and git.

```bash
git clone https://github.com/dengjurjan/bookkeeping-app.git
cd bookkeeping-app
npm ci
npm run desktop:pack     # builds an app you can run from packages/desktop/release/
```

On a Mac, `npm run desktop:dist` makes the `.dmg`. The Windows installer is built on a Windows machine (or by the Release workflow) with `node packages/desktop/build.mjs && node packages/desktop/pack.mjs win`.

### Try it with sample data

```bash
npm run seed             # makes a sample company, "Northwind Trading Co", with a year of activity
```

It is created in the project's `data/` folder. Open it from **Administration → Company**.

## Releasing

`main` is where work is stored; releases are cut from the `prod` branch.

1. Make or update `prod` from `main`: `git switch prod && git merge main` (the first time: `git switch -c prod main && git push -u origin prod`).
2. Tag it and push the tag: `git tag v0.1.0 && git push origin v0.1.0`. The *Release* workflow refuses a tag that is not on `prod`.
3. It checks the code, builds the Mac and Windows installers and makes a **draft** release. Open the draft on the Releases page, test the files, then publish it yourself.
4. When the draft has been made, the workflow merges `prod` into `main`, so `main` always contains everything that shipped.

## Run it from source (development)

Node.js can live in the project folder (`.tools/node`), so nothing has to be installed system-wide.

Everything the engine says is encrypted (TLS), in development too, so the page and the engine need a development certificate. Make and trust it once (it asks you to confirm, adds only that one certificate for your user, and covers `localhost` only):

```bash
source ./env.sh          # puts the project-local Node on your PATH (skip if you installed Node yourself)
npm run dev:trust        # once: makes .dev-certs/ and trusts it. Undo with: npm run dev:untrust
npm run engine           # engine API on https://127.0.0.1:4000
npm run ui               # UI on https://localhost:5173 (second terminal)
npm test                 # unit, trigger and random-sequence tests
npm run typecheck
```

On Linux there is no single way to trust a certificate: the script tells you which file to add to your browser's trusted certificates. The packaged app needs none of this: it makes its own certificate in memory every time it starts, and its window trusts only that one.

To run a second, separate engine (for example to experiment): `node packages/engine/src/server.ts --port 4001 --dir /some/other/folder`.

## How it is built

- `packages/shared`: exact money math (6 decimals, BigInt) and the validation rules both sides use.
- `packages/engine`: the API and all accounting logic, plus SQLite triggers as a second line of defense. It also holds the optional server side (a second, network-facing listener) and the client side (`hub-client.ts`, `spoke.ts`).
- `packages/ui`: the React screens.
- `packages/desktop`: the Electron shell and installers.

Rules that hold everywhere:

- The UI never computes accounting results and never touches the database.
- The engine re-validates every input and never trusts the UI.
- Every rule is enforced in the database and the engine, mirrored by the screen, checked by the health check and covered by tests.

See [PLAN.md](PLAN.md) for the product plan, decisions and build status, [SECURITY-AUDIT.md](SECURITY-AUDIT.md) for the security review, and [docs/HUB-AND-SPOKE-PLAN.md](docs/HUB-AND-SPOKE-PLAN.md) for how the multi-computer side was designed and built.

## Keeping secrets out of the code

Three layers stop keys, passwords, tokens and credential files from being committed:

1. **Ignore rules** in `.gitignore` for `.env*`, certificates, keys and company files.
2. **A commit hook** that runs `scripts/check-secrets.ts` on what is staged. Turn it on once per clone: `git config core.hooksPath .githooks`
3. **CI** runs the same check on every file whenever the *Test* workflow is started by hand (`.github/workflows/test.yml`), and before every release.

Secrets are read from the environment (for example signing certificates through `CSC_LINK`), never written into files. A deliberate fake, such as an example value in documentation, carries the marker `secret-scan:allow` on its line. Test folders may hold fake passwords but are still checked for real key shapes.
