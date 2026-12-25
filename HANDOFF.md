# Handoff: Bookkeeping app (written 2026-12-20)

Read this first, then `PLAN.md` and `docs/PLAN-ADDENDUM.md`. No passwords, keys or personal data are in this file.

## What this is
A GAAP-minded accrual bookkeeping desktop app. TypeScript monorepo, packages `engine`, `ui`, `shared`, `mail`, `desktop`. Private GitHub repo `dengjurjan/bookkeeping-app`, branch `mail-intake-phase-1`. The sibling Python app "taxapp" is being rewritten into it. Platform scope: the server runs on macOS only (a Mac mini); the one client is Windows. The app is English only (no language files, owner decision 2026-12-19).

## Where things stand
- Everything is committed and pushed. Last commit `39888db` (version 0.0.2). `git status` is clean.
- Latest plan rows: MI-99 to MI-116 (see PLAN.md). Test counts at the last full run: 1329 shared, mail and engine tests, 126 UI tests, typecheck clean.
- Migrations: 56. Health checks in "Check my books": 49.
- Signed and Apple-notarized Mac build: version 0.0.2, `packages/desktop/release/Bookkeeping-0.0.2-arm64.dmg`. Not launched by the assistant, only verified with Apple's tools (`spctl`, `stapler`).

## How the work was run
The assistant acted as conductor: it dispatched one agent at a time for each item, verified the result itself (typecheck plus the full test suite), then moved on. Agents never commit or push. The owner says "Commit and push", then commit, push, and confirm `gh run list --branch mail-intake-phase-1` is EMPTY (nothing may trigger on GitHub; never queue runs or releases; never publish a draft release; test workflows are disabled and the owner starts them).

## Owner rules that apply to all work
- No guessing, no assuming. At a fork in the road, stop and ask, one question at a time.
- The tax return must conform to IRS, Treasury and other legal rules. Never show an unverified or partial figure as correct; block it with a plain message instead.
- Every rule is enforced at every layer: database trigger or constraint, engine, UI mirror, tests. Quality over speed.
- No real or personal documents or values in any repo. Synthetic fixtures only. The commit hook runs a secret scanner; mark deliberate fake test values with `secret-scan:allow`.
- Never type real passwords, tokens or keys into anything. UI tests use the test phrase `ui test phrase of words 52`.
- Modal template: slim header, footer band, outlined Cancel on the left, action on the right.
- "What is left to do" means: check the latest plan and answer with a short table (item | status | done, partial or not done). No long summaries.
- Stop only processes you started. Do not delete `~/Bookkeeping/Data` (real company files). Do not run `npx tsx` (use `node file.ts`).
- macOS is case-insensitive. A past agent overwrote `Sales.tsx` by writing a similarly named file. Read before writing; never overwrite an existing file.

## Development setup
```bash
export PATH=$PWD/.tools/node/bin:$PATH   # the project's own Node; .tools is not in git, install Node 26 there or use your own
npm install
npm run typecheck
node --test packages/engine/test/<file>.test.ts           # one engine test file
timeout -s KILL 500 node packages/ui/test/run.mjs [file]  # UI tests (filter is a file name part)
npm test                                                  # engine then UI, about 10 minutes
```
- The UI suite does not start if the engine step fails, so run engine and UI separately when in doubt.
- Known flaky tests under load (each passes alone): engine `ai-suggest` "the search runs as a job…", UI "first run: a weak or mismatched Administrator password…", UI `create-files` journal test, UI `taxreturn-stage5` "review: values are grouped…" (about 10 s timeout), and an occasional `new-overlay` start-up failure.
- Frozen migrations: each migration's sha256 goes in `FROZEN_MIGRATION_CHECKSUMS` in `packages/engine/test/safeguards.test.ts`. `ai-setting.test.ts` uses the offset `MIGRATIONS.length - 36`. `random.test.ts` counts the health checks (49). `sql-hardening.test.ts` lists reviewed SQL interpolations.
- Amounts are integer micro-units. Refusals use `throw refuse(...)`. Real company files for the owner live in `~/Bookkeeping/Data`.

## Building, signing and notarizing the Mac app
1. Set the version in the root `package.json` (the build reads it).
2. Quit the running Bookkeeping app first.
3. Build and sign (the signing identity is the Developer ID Application certificate in the login Keychain; use its name WITHOUT the "Developer ID Application:" prefix):
```bash
export CSC_NAME="<Your Name> (<Team ID>)"
node packages/desktop/build.mjs && node packages/desktop/pack.mjs mac
```
4. Sign the disk image, notarize, staple, verify:
```bash
cd packages/desktop/release
codesign --force --timestamp -s "Developer ID Application: <Your Name> (<Team ID>)" Bookkeeping-<version>-arm64.dmg
xcrun notarytool submit Bookkeeping-<version>-arm64.dmg --keychain-profile books-notary --wait
xcrun stapler staple Bookkeeping-<version>-arm64.dmg
spctl -a -t open --context context:primary-signature -vv Bookkeeping-<version>-arm64.dmg
```
- The notary login is stored in the Keychain as the profile `books-notary` (made with `xcrun notarytool store-credentials`, using an Apple ID app-specific password that only the owner enters).
- The app inside the disk image has no stapled ticket of its own (online Gatekeeper check). The `.zip` is signed but not notarized; notarize it when automatic updates are set up.
- Automatic updates need the build made with `BOOKS_UPDATE_URL` (an https folder holding the zip, dmg, blockmaps and `latest-mac.yml`). The owner hosts it on their own network; the address, share folder and signing names are in the untracked `.env.release`. Release: `source ./env.sh && source ./.env.release && npm run desktop:release`, then (with the share connected) `npm run desktop:publish`, which copies `latest-mac.yml` last. `APPLE_KEYCHAIN_PROFILE` makes the builder notarize and staple the app, so the zip is covered too. A real update was proven on 2026-12-24 (1.0.2 to 1.0.3). Builds 1.0.0 and 1.0.1 cannot update themselves and need a manual install. Manual update today: replace the app in Applications with the new disk image's copy.
- Windows client: `node packages/desktop/pack.mjs win`. Never built or run, and unsigned.
- To move signing to another Mac, the OWNER exports the Developer ID certificate with its key from Keychain Access (.p12, own password), imports it on the new Mac, and re-runs `store-credentials`. Do not handle that file or password.
- Security advisories (KP-11): the shipped app has none. 12 advisories remain in build-time tools (`tar`, `glob`, `minimatch` inside electron-builder 26.18) because their fixes are major versions that electron-builder does not support yet. Revisit when electron-builder updates.

## Deferred by the owner (not to be built now)
- Other release items (KP-10): app icon, Intel and Windows builds, update path, same-file double opening, menu, folder name.
- Sales tax on written-off invoices (KP-4).
- Email drafts for bills (recipient, text and attachment are undefined).

## Decisions waiting on the owner (ask one at a time)
Tax rules:
- Recoverable input tax; 1099 vendor reporting; cash-basis cash flow statement and sales tax summary (both refuse today).
- No-tax states: every state blocks until the owner sets it aside with a reason, or names an official source for the no-income-tax states.
- 1099-INT box 3 (savings-bond and Treasury interest) on line 2b: blocked today because the rule could not be verified.
- Keep source documents inside the return file so the review screen can show page images (reverses an earlier choice not to keep them)?
- Remove a duplicate 1099 (alone and inside a broker statement) automatically, or leave it to the person?
- Tax year report basis label.

Mail and imports:
- Move Postmark's pure logic from the outside `PostmarkCross` folder into `packages/mail`?
- Document-type detector wording: "bill" means an account charge, "invoice" means a document that calls itself one.
- What "scanning" means for KP-9: (a) read an attached file, (b) read in the New dialog, (c) camera or scanner, (d) search inside files.
- Full-export import (needs a complete signed machine-readable export format, or accept replay and raw-copy risk).
- Import suggestions (MI-116): lock high-confidence suggestions from similar-row changes? Should rows follow a newly added account (they do now)?
- Should an opening balance be filled from the previous statement's closing for card and CSV files that print none (only OFX does today)?

Other:
- KP-2: may documents moved by a clearing keep their original dates?
- KP-1b last gap: needs a keyed tamper-evident ledger to stop a documentless posted entry added by raw SQL.
- Darker input borders (`--line-ui`) accepted? A database trigger for the brand colour contrast rule?
- Remove the old `.engine-secret-*` files in the project folder?
- Confirm that "bank account" means an active asset account whose cash-flow class is "cash".
- Where to host the update folder; whether to set up a TrueNAS backup copy of exports and backups (never keep live company files on a network share: encrypted SQLite on SMB can corrupt).

## Not verified, needs a person
Beta with the owner's real books; real Microsoft sign-in (Phase G); real screen readers (VoiceOver, NVDA); real browser focus trapping and reflow at 320 px or 200% zoom; check printing on paper; a real Microsoft mailbox; the packaged app on the Mac mini and the Windows client; launch at login with a notarized build; automatic updates; branch protection, the `release` environment and other GitHub settings (C3, C6).

## Things learned the hard way
- The statement PDF reader reads American Express card statements in two layouts (MI-114), told apart by structure. A card statement's closing date, not its line dates, ends its period. Printed signs decide direction: a plain amount is a charge, `-$x` or `x CR` is a payment or credit.
- The opening balance of a card statement is what was owed at the previous statement date, so it is not zero even when the card is paid in full every month (autopay runs after the closing date).
- Posted entries cannot be edited. A correction is a reversal plus a new entry. There is no bulk "move to another account" tool yet; it was proposed and not built.
- `New` now opens creation forms over the current page (MI-115) for every entry except Bank statement import, which is a full-page wizard.
- The built-in browser can sign in to developer.apple.com, but the owner signs in themselves.

## Where the assistant's notes live
`~/.claude/projects/-Users-dmitriengjurjan-Claude/memory/` (index in `MEMORY.md`): owner preferences, decisions, the conductor run log and the signing recipe. Copy this folder to the same path on a new computer to carry it over.
