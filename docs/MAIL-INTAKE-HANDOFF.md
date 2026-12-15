# Handoff: mail intake for Books (written when planning was complete; phases 1 to 6 are built since, see PLAN.md MI-51 to MI-72)

Written 2026-12-13 at the end of a planning conversation. Read this first, then `PLAN.md` section 15, which is the source of truth for every decision (MI-1 to MI-44). This file does not repeat them; it says where things stand and how to start.

## What this is

Books (this repo) is an accrual, double-entry small-business bookkeeping app: Electron, React, a Node engine, SQLite, one company per file, with an optional hub-and-spoke network mode (Mac hub, Windows clients).

The goal is to add a **mail client that finds financial email and feeds the books**, by folding in **Postmark**, a separate native-feeling Outlook/Microsoft 365 client that was already ported to Tauri 2. Postmark also stays alive as a standalone lightweight app. Both live in one monorepo and share a TypeScript mail package.

Nothing for this feature is written. No code, no schema, no tests. The only edits are `PLAN.md` section 15 and this file.

## The product in six lines

1. The hub is an always-on Mac. It holds every mail token, polls each mailbox every 15 minutes (delta sync), and runs extraction. Windows clients (possibly over the owner's own site-to-site VPN) never hold a token.
2. A person with the connector right connects a mailbox by Microsoft device-code sign-in and requests a feed into one company file. The owner approves. Nothing is captured before approval.
3. Each mailbox is "read only" or "full". Only "full" mailboxes are filed (Inbox/Invoices, Receipts, Statements, Needs attention). Read-only mailboxes are never changed.
4. New captures are held for the connector (bulk review by sender); after 7 days they release to the file's bookkeepers. Captured documents are visible by Books role; the mail itself only to the connector and the owner.
5. Extraction is on-device first; outside AI (ChatGPT via Codex, or the user's own key) is a fallback the owner enables and the connector approves per sender or document. Every figure must appear verbatim in the source text. A person always confirms; nothing auto-posts.
6. Microsoft only at launch, behind a provider interface.

## Recommended first step: Phase 1, contract and groundwork

Per `PLAN.md` 15.4. Concretely:

- Write the failure scenarios first (PLAN section 12: every rule in the database, the engine, the screen mirror, the health check and tests).
- Design the records: mailbox, mailbox access list, feed approval, capture, hold, sender trust, filing log (with the original folder for undo), audit entries for owner reads.
- Settle the draft rights table in 15.3 with the owner.
- Restructure into a monorepo and create the shared mail package. Bring in Postmark (see below).

Phase 2 (the first release) is capture and filing, with no extraction and no full mail client. Do not skip ahead to extraction.

## The Postmark side

- **Location:** `/Users/dmitriengjurjan/Claude/PostmarkCross`. Tauri 2 (Rust core, React/TypeScript/Vite webview). Original Swift source: `/Users/dmitriengjurjan/Documents/Codex/2026-12-12/m/work/Postmark/Sources/Postmark/`.
- **State:** the port is complete. `npx tsc --noEmit` is clean, `npx vitest run` passes 187 tests in 14 files, `cargo test` passes 25 tests, and a debug build (`npx tauri build --debug --bundles app`) produced a running app.
- **Not a git repository**, and nothing is on GitHub. The owner approved a private repo; `gh` is not installed and no credentials exist, so it was never created. With a monorepo decision made, this may be moot.
- **Toolchain** (installed for the owner, not on the shell PATH): `export PATH=$HOME/.local/node/bin:$HOME/.cargo/bin:$PATH`. Node 22.24.0, Rust via rustup.
- **Config:** the Entra client ID is in `.env` as `VITE_POSTMARK_CLIENT_ID` (a public client ID, committed by design). The connect screen hides the client-ID prompt when it is set.
- **Rust parts that become TypeScript adapters:** Microsoft sign-in (PKCE, loopback redirect), the Graph proxy (URL allowlist, 429 retry, immutable IDs, delta), the keychain token store, the Codex App Server client, and the cleanup journal. Everything else (classifiers, cleanup engine, review logic, organization prompts and validation, screens) is already TypeScript and should move into the shared package.
- **Things that bit before:**
  - `preview_start` reads a `launch.json` that belongs to the owner's other projects; do not edit it. Start Vite from the shell and open the URL.
  - Cleanup review: only an Unsubscribe-only run skips review. AI cleanup is always a proposal (an earlier agent got this wrong, and `requiresReview` was corrected to match the Swift code).
  - HTML5 drag and drop needs `dragDropEnabled: false` in the Tauri window config on Windows.

## Verified, and not

| Item | Status |
|---|---|
| Postmark tests, build and run on macOS | Verified |
| Microsoft app registration is multi-tenant and supports personal accounts | Stated by the owner, not inspected |
| Public client flows allowed (needed for device-code sign-in) | Not checked |
| Books' join flow can connect to a hub by typed address (needed over a VPN, since local discovery does not cross a routed tunnel) | Not checked |
| Real Microsoft sign-in with the configured client ID | Never done |
| Real Codex / ChatGPT use, and Windows credential-store settings | Only a fake server was tested |
| Hub keychain protection for tokens | Not checked |
| Extraction accuracy on real documents | Untested |
| Windows builds, signing, installer; any iOS build | Not done |

## What the owner has to supply

A set of about 30 real documents for testing extraction, kept on the Mac outside any repository, with an answer sheet. The list of document types is in `PLAN.md` 15.7. Anything copied into the repository must be scrubbed of names and account numbers first.

## Working agreements

- **Claude writes the code** (MI-44). Codex is not used for building; it remains only as the optional outside-AI sign-in in the product.
- **Trust at every layer, quality over speed.** Every rule goes in the database, the engine, the screen mirror and the tests; imagined failures will happen, so address them ahead of time.
- **Never enter or store a password, token or key** in the repo. Secrets come from the environment, and the repo already has a secret scanner (`scripts/check-secrets.ts`) and a commit hook (`git config core.hooksPath .githooks`).
- **Dialogs** use the owner's template: slim header, footer band, outlined Cancel on the left, the action on the right.
- **Ask before outward-facing actions** such as pushing to GitHub or publishing a release.

## Parked

iOS mail app with an offline queue and Home Wi-Fi hand-off (keep the mail core in plain TypeScript so it stays possible), Gmail and IMAP, one mailbox feeding several company files, linking standalone Postmark to a hub, foreign-currency conversion, notifications outside the app, and following links on approved vendor domains.
