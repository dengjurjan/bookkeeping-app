# Mail intake, Phase 1: contract and groundwork

Status: design, with the owner's decisions of 2026-12-13 recorded in section 8. Nothing here is built. It follows `PLAN.md` section 15 (decisions MI-1 to MI-44) and `docs/MAIL-INTAKE-HANDOFF.md`, and it is written in the order the plan asks: failure scenarios first, then the records that stop them, then the rights, then the repository layout.

Phase 1 ends when: this document is agreed, the rights in 15.3 are settled, the records exist as a migration with their database rules and tests (no mail is read yet), and the monorepo holds the shared mail package with Postmark's pure logic moved in and its tests green. Phase 2 (capture and filing) starts from there.

## 1. What the code base already tells us

These are facts from reading the code, and two of them change the plan.

1. **Only one company is open at a time, today.** `workspace.ts` holds one open company file, with one engine and one file lock. The owner has decided (Q1) that the hub keeps *several* companies open so mail is captured for all of them all the time. Section 9 says what that changes; it is a prerequisite for Phase 2, not part of the mail records.
2. **Roles are a fixed list** (`owner`, `bookkeeper`, `viewer`) in a database `CHECK` and in `ROLE_PERMS` in `service.ts`. MI-33 asks for a *connector right on top of any role*, so it is a separate flag on the user, not a fourth role.
3. **Migrations are frozen by checksum** (`safeguards.test.ts`). Version 22 is the last. This work adds version 23 (the mail records). A file made by it cannot be opened by an older program, which is the existing behaviour, and the migration backup is made first.
4. **Attachments need a parent record** (`attachments.parent_kind` / `parent_id`, with a trigger that the parent exists). A captured document has no bill or expense yet, so captures need their own document store, and the file is attached to the draft later when a person confirms it.
5. **Secrets are redacted by key name** in the dev log (`SECRET_KEYS` in `server.ts`). Mail adds `access_token`, `refresh_token`, `device_code`, `user_code` and `client_secret`; the existing pattern already catches `token` and `secret`, and a test must prove each new name is caught.
6. **Visibility cannot be enforced by SQLite itself.** There is no row-level security. The database can enforce *what states a capture may move through and who may move it* (triggers), and the engine enforces *who may read what*. The plan's own risk list says visibility is the likeliest leak, so reads get route-by-route tests as the other rights have.

## 2. Failure scenarios (written first)

Each row is something that will happen. The last columns say where it is stopped (DB = database rule, ENG = engine, UI = screen mirror, HC = health check) and the test that proves it. Test names are placeholders for Phase 2 and 3 unless marked **P1** (proved in Phase 1).

### A. Who can see and do what

| # | Scenario | Rule | Layers | Test |
|---|----------|------|--------|------|
| A1 | A bookkeeper asks for the mailbox list, a message, or a held item. | Refused with 403 (permission is checked before existence, as elsewhere, so nothing leaks). | ENG, UI | **P1** `mail-rights.test` route-by-route as each role |
| A2 | Connector B asks for connector A's mailbox or held items. | Refused. Only the mailbox's own connector and the owner may. | ENG | **P1** |
| A3 | A viewer is given the connector right. | Allowed: they can connect and review their own mailbox, and still cannot touch the ledger. | ENG | **P1** |
| A4 | The owner reads another person's mailbox. | Every such read is written to the audit trail, and the read is refused if the audit write fails. | ENG, DB | **P1** |
| A5 | A person loses the connector right, is deactivated or is deleted while holding a mailbox. | The owner becomes its connector at once and capture continues (Q5). Held items go to the owner and the 7-day timer restarts (MI-37). A mailbox is never left with no one able to review it. The access level and file are unchanged, so no new approval is needed. | DB, ENG, HC | **P1** (state rule) |
| A6 | A role is changed so the person no longer has the right to see captured documents, or a viewer asks for them. | Released captures are for bookkeepers and the owner only (Q3). Visibility follows the role at read time, never cached; a viewer is refused every capture route. | ENG | **P1** route-by-route |
| A7 | Someone opens the company file directly in a database tool. | Encryption (MI-16) is the protection; the file never holds a token (A8). Database rules still stop an invalid state being written. | DB | **P1** direct-SQL tests |
| A8 | A backup, export or restore carries mail access. | Tokens live only in the hub's keychain, keyed by mailbox id. A test plants a token and scans every backup, export, safety copy and dev-log line for it. | ENG | **P1** |
| A9 | The keychain is unavailable on the hub. | Connecting is refused with a plain message. It never falls back to writing a token in a file. | ENG | P2 |
| A10 | A client computer (Windows) asks for anything that would carry a token or a device code. | No route returns one. The sign-in code is shown on the hub's own screen or the connector's, never sent through a client. | ENG, UI | P2 |
| A11 | The hub keeps a company's file password in the Mac keychain so it can reopen the file unattended (Q1b). | The password is stored only through the operating system's protected store, never in a file, a backup, the log or an API answer. It is stored only for a company that has an approved mailbox, and it is deleted when the last mailbox is disconnected, when the password is changed (and replaced), or when the owner turns unattended reopening off. A test plants one and scans every output. | ENG | P2 |
| A12 | Someone who can sign in to the hub Mac's user account reads the keychain. | This is the cost of the Q1b choice: for such a company the file's password protects it from a stolen copy of the file, not from a person already signed in to the hub. The connect screen and the file's encryption page say so in words. | UI | P2 |

### B. Connecting, approving, disconnecting

| # | Scenario | Rule | Layers | Test |
|---|----------|------|--------|------|
| B1 | A connector requests a feed and nothing has been approved yet. | Nothing is captured. A capture cannot be inserted unless its mailbox is approved. | DB, ENG | **P1** |
| B2 | A connector approves their own request. | Only an owner may approve. (An owner who connected the mailbox may, MI-38, but the hold still applies.) | DB, ENG | **P1** |
| B3 | The access level (read only or full) or the target file is changed. | The mailbox returns to "waiting for approval", capture stops at once, and Microsoft's consent is asked again. | DB, ENG | **P1** |
| B4 | A company file has no password encryption. | A mailbox cannot be approved for it, and an already approved one stops capturing and shows why (MI-16). | ENG, HC | P2 |
| B5 | A mailbox is disconnected. | Token deleted, capture stops. Captured documents and posted entries stay. Held items go to the owner (MI-5). | DB, ENG | P2 |
| B6 | The company file is restored from a backup, or the hub is replaced. | Mappings and approvals come back, tokens do not. Every mailbox shows "reconnect" and nothing captures until its connector signs in again (MI-6). | ENG, HC | P2 |
| B8 | The hub has several companies open and one of them fails to open (wrong or changed password, missing file, a lock held elsewhere). | That company is shown as "not watching" with the reason; the others keep going. One bad company never stops another's capture. | ENG, UI | P2 |
| B9 | Someone opens, backs up, restores, deletes or renames a company that is being watched. | A watched company can be opened by a person without ending the watch; deleting or restoring one first ends its watch and says so; a rename keeps the watch. | ENG | P2 |
| B7 | The person revokes access in their Microsoft account. | The next check notices, the mailbox shows "needs reconnect", capture pauses, the "last checked" line says so. No silent stop. | ENG, UI, HC | P2 |

### C. Capture

| # | Scenario | Rule | Layers | Test |
|---|----------|------|--------|------|
| C1 | The same message is seen twice (delta replay, restart, resync). | One capture per mailbox, message and attachment content. Replays are harmless. | DB | **P1** unique index |
| C2 | The program stops halfway through a batch. | The delta position is saved in the same transaction as the captures it covers, so a restart repeats work and never skips it. | DB, ENG | P2 |
| C3 | Microsoft says the delta position is no longer valid. | Resync from the start of the current fiscal year (MI-12); duplicates are absorbed by C1. | ENG | P2 |
| C4 | Microsoft throttles (429). | The wait it asks for is honoured. The monitor never retries faster. | ENG | P2 |
| C5 | An attachment is over 10 MB, is Word, Excel or ZIP, or its name says `.pdf` but its bytes say otherwise. | The type is decided by the file's own bytes, never its name or declared type. Unsupported or oversize files are kept as a *flag* with the message reference and no file (MI-9, MI-40). | DB, ENG | **P1** type and size rules |
| C6 | An attachment has a hostile name (`../../x`, control characters, 5000 characters). | The name is stored cleaned and limited, as for attachments, and never used as a path. | DB, ENG | **P1** |
| C7 | The invoice is only a link. | Captured as a flag ("online, download and drop it in"). A test server proves **no** request is ever made to a link in a message (MI-10). | ENG | P2 |
| C8 | The invoice is in another currency. | Captured and flagged for manual handling (MI-11). | DB, ENG | **P1** flag kind |
| C9 | The same file arrives again from another message. | Linked to the existing document, not stored twice (MI-14). | DB | **P1** |
| C10 | Same vendor, invoice number and amount, different file. | Flagged as a *possible duplicate* for a person. | ENG | P3 |
| C11 | The email body is the document (an emailed receipt). | The body is stored as plain text only, never as HTML, never rendered as HTML (MI-15, MI-30). | DB, ENG, UI | **P1** |
| C12 | A password-protected PDF. | Flagged "cannot be read", kept as the file. | ENG | P2 |
| C13 | Two mailboxes are connected for the same person and the same message reaches both. | Each mailbox captures it; the duplicate rule (C9) links the identical file, and the capture still records which mailbox saw it. | DB | **P1** |

### D. The hold

| # | Scenario | Rule | Layers | Test |
|---|----------|------|--------|------|
| D1 | A new capture. | Visible only to the connector and the owner until confirmed (MI-23). | DB (state), ENG (reads) | **P1** state, P2 reads |
| D2 | Seven days pass with no review. | It is released to the bookkeepers once, by the program, at the 7-day mark counted from when it was held. | DB, ENG | **P1** |
| D3 | The computer's clock jumps forward or back. | A release is only decided from the stored hold time and the program's clock check, and one that would release early because of a jump is held back and recorded (the same idea as the backups' clock guard). | ENG | P2 |
| D4 | A released capture is pushed back to held, or a rejected one is released. | Not possible. States only move forward (held, released or rejected; flags are resolved, never un-resolved). | DB | **P1** |
| D5 | The connector says "not financial". | Rejected, never shown to bookkeepers, and (if the mailbox is full) the email goes back to the folder it came from, which is stored for every move (MI-19). | DB, ENG | **P1** state, P2 move |
| D6 | The connector confirms a whole sender in one action. | It applies only to the items listed at that moment, never to ones that arrive later or to another mailbox (MI-36). | ENG | P2 |
| D7 | A sender is trusted. | Skips the hold only. The fraud checks (MI-29) still apply, and a trusted sender can be changed back. | DB, ENG | **P1** |
| D8 | A sender is marked "never capture". | Not captured, the mail is left alone, and a count (not the content) is kept so the connector can see it happened. | DB, ENG | **P1** |
| D9 | The hold timer has run and the connector has left (MI-37). | The owner reviews as the connector would; the 7 days restart from the hand-over. | DB, ENG | **P1** |

### E. Filing mail in the mailbox

| # | Scenario | Rule | Layers | Test |
|---|----------|------|--------|------|
| E1 | A bug tries to move mail in a read-only mailbox. | Refused three times over: the database refuses a filing record for a read-only mailbox, the engine refuses before calling Microsoft, and Microsoft refuses because the permission was never requested (MI-2, MI-17). | DB, ENG | **P1** DB; P2 the other two |
| E2 | The Books folders were deleted or renamed. | Recreated if missing; if a move fails, the capture is not affected and the failure is shown as a pending or failed filing (MI-18). | ENG, UI | P2 |
| E3 | The person moved the email themselves. | Books does not move it back. The next sync sees the new place and leaves it. | ENG | P2 |
| E4 | Undo ("not financial") but the original folder is gone. | The message goes to the Inbox and is flagged. The original folder is stored for every move so this can be told apart. | DB, ENG | **P1** (stored) |
| E5 | The backfill meets mail already filed in other folders. | Captured but left where it is (MI-21). | ENG | P2 |
| E6 | Read, flag or category state. | Never touched: only the move call is allowed. The Graph proxy keeps an allowlist and a test fails if anything but a move is possible (MI-20). | ENG | P2 |

### F. Safety of the whole

| # | Scenario | Rule | Layers | Test |
|---|----------|------|--------|------|
| F1 | A new route is added without a permission check. | The existing route sweep (`security.test.ts`) runs every route as every role; the mail routes are added to it. | ENG | **P1** |
| F2 | A state is reached that should be impossible. | Health checks `mail_*` re-prove the rules every time the books are opened (section 5). | HC | **P1** |
| F3 | An older program opens a file made by this one. | Refused untouched, the existing newer-file rule. | DB | existing |
| F4 | Two computers poll one mailbox. | One company has one open engine and one file lock, so one hub polls it. Tokens are in one keychain. A restored copy has no token (B6). | ENG | P2 |
| F5 | A hostile email tries to steer the AI. | Phase 3. The rule is fixed now: model output is data against a fixed schema, no tools, every figure verbatim in the source (MI-30). | ENG | P3 |
| F6 | Outside AI is used without agreement. | The same database rule as today's `ai_consents`: an outside service cannot be used for mail without a recorded agreement from the owner and, per sender or document, from the connector (MI-28). | DB | P3 |

## 3. The records

One migration (version 23). Names are proposals. Every table has its rules as database `CHECK`s and triggers first, with the engine and screen mirroring them (decision 12).

**`users.connector`** `INTEGER NOT NULL DEFAULT 0 CHECK(connector IN (0,1))`. The connector right (MI-33). Can be set only by an owner (engine; the audit trail records it).

**`mailboxes`** one row per connected mailbox. The token is *not* here.
- `id`, `provider` (`microsoft`), `address` (the mailbox's email address), `display_name`,
- `connector_id` (the user who connected it), `access` (`read_only` | `full`),
- `status` (`waiting_approval` | `approved` | `paused` | `needs_reconnect` | `disconnected`),
- `approved_by`, `approved_at`, `approved_access`, `approved_fiscal_start` (the level and date approved, so a change is detected),
- `delta_token` (Microsoft's position; opaque text, never shown), `last_checked_at`, `last_error` (a short code, no message text),
- `created_at`, `disconnected_at`.
- Rules: `approved` needs `approved_by` an owner and `approved_access = access`; changing `access` or `connector_id` while approved is refused unless the status goes back to `waiting_approval` in the same statement; one mailbox address appears once among the not-disconnected rows; a disconnected mailbox cannot become approved again (connect it afresh).

**`mail_senders`** trust per mailbox. `mailbox_id`, `address` (lower-cased), `domain`, `rule` (`trusted` | `never`), `set_by`, `set_at`. Unique on mailbox and address.

**`mail_messages`** the reference to the message (MI-15). `id`, `mailbox_id`, `provider_message_id` (the immutable id), `sender_address`, `sender_name`, `received_at`, `subject` (limited to 300 characters, control characters refused; shown to bookkeepers with the sender and date, Q4), `original_folder` (the folder id and name it was in), `body_text` (only when the body is itself the document; limited), `captured_at`. Unique on mailbox and provider message id. Never edited after insert.

**`mail_captures`** one row per captured thing (a document, or a flag).
- `id`, `message_id`, `kind` (`invoice` | `receipt` | `statement` | `unknown`), `flag` (`none` | `link_only` | `foreign_currency` | `unsupported_attachment` | `oversize` | `unreadable` | `possible_duplicate` | `body_document`),
- `state` (`held` | `released` | `rejected`), `held_at`, `release_at` (held_at plus 7 days; restarted on hand-over), `released_at`, `released_by` (a user, or `auto`), `reviewed_by`, `rejected_at`,
- `flag_resolved_at`, `flag_resolved_by`,
- `document_id` (nullable: a flag without a file has none), `linked_to` (the capture whose identical file this one repeats).
- Rules: states only move forward (held to released or rejected); `released_by = 'auto'` is allowed only when `release_at` has passed; a capture cannot be inserted unless its mailbox is `approved`; a `link_only` or `unsupported_attachment` flag may have no document; any other capture must have one; a capture is never deleted (posted entries need their source documents, MI-40).

**`mail_documents`** the stored file. `id`, `filename` (cleaned, 1 to 200 characters), `content_type` (one of PDF, JPEG, PNG, HEIC, CSV), `size` (at most 10 MB, equal to the data length), `sha256`, `data`, `created_at`. Unique on `sha256` (so an identical file is stored once, C9). The type is checked against the file's own first bytes, as profile pictures already are. Never edited; deleted never. When a person confirms a draft bill or expense from a document, the file is copied to `attachments` for that record in the same transaction.

**`mail_filings`** every move, so each can be undone. `id`, `capture_id`, `mailbox_id`, `from_folder`, `to_folder`, `state` (`pending` | `done` | `failed` | `undone`), `attempts`, `last_error_code`, `at`, `undone_at`. A row cannot be inserted for a `read_only` mailbox (E1). Failures never change the capture (C2/E2).

**`mail_feed_events`** is not a new table: approval, change, pause, hand-over and owner reads are written to the **existing audit trail** (`change_log` and security events) with new action names, so they sit in the one chain that `Check my books` already verifies.

**`mail_ai_agreements`** (reserved for Phase 3, not created now): per sender or document agreements, shaped like `ai_consents`.

What is *not* in the company file: the access and refresh tokens, the device code and the client's secrets. They live in the hub's keychain, keyed by mailbox id, through the existing secret store, and the keychain being unavailable stops connecting (A9).

## 4. Rights (the draft in 15.3, made exact)

The proposal below turns each row of 15.3 into a check the engine makes. "Connector of the mailbox" means `mailboxes.connector_id`; "has the right" means `users.connector = 1`.

| Action | Allowed for | How it is checked |
|--------|-------------|-------------------|
| Connect a mailbox and request a feed | A user with the connector right | New permission `mail.connect`, held by anyone with `connector = 1`, whatever their role |
| See the list of mailboxes | The owner (all); a connector (their own) | Filtered by `connector_id` in the engine, never by the screen |
| Read, organize and file mail | The mailbox's connector and the owner | `mail.read` is the connector's own mailbox or owner; "organize" is the same right on a `full` mailbox (MI-34); the owner's reads of others' mail are audited |
| Approve or change a feed, disconnect any mailbox | The owner | `settings.manage` plus `owner` role |
| Review held captures, trust or block a sender | The mailbox's connector and the owner | As for read |
| See released captured documents, with the sender, date and subject of the message they came from | Bookkeepers and the owner | New permission `mail.documents`, held by `bookkeeper` and `owner` only, not `viewer` (Q3, Q4). The message body is never included unless the body is itself the document. |
| Confirm an entry made from a document | Bookkeeper, owner | `entries.write` (unchanged) |
| Enable outside AI for mail | The owner | `settings.manage` |
| Approve a sender or document for outside AI | The mailbox's connector | As for read |
| Give or remove the connector right | The owner | `users.manage` |

## 5. Health checks (`Check my books`)

New checks, each proving a rule even if every other layer failed:
- every capture has a message and, unless it is a flag without a file, a document whose bytes match its `sha256` and `size`;
- no capture exists for a mailbox that was never approved, and no approved mailbox has an inactive connector or no owner approval;
- no `released` capture has `released_by = 'auto'` before its `release_at`; no `held` capture has a `release_at` in the past by more than the check interval (the monitor is behind: shown as a warning, not an error);
- no filing exists for a read-only mailbox, and every `done` filing has a `from_folder`;
- every approved mailbox in an unencrypted file is shown as a problem;
- no `mail_messages` row has a body when its capture is not a `body_document`.

## 6. Repository layout (monorepo)

Books already uses npm workspaces with `packages/*`. Survey of `PostmarkCross` (about 3.9k lines of TypeScript, 1.4k of Rust, 16 test files) shows the mail logic is mostly pure and can move as is, with these changes:

| Piece | Where it goes | Work |
|-------|---------------|------|
| `types`, `classify`, `cleanupRules`, `cleanupJob`, `organization`, `adjustment`, `applyAdjustments`, `prepareReview`, `arrange`, `tree`, `inboxMemory`, and the memory half of `journal` | New `packages/mail` (`@books/mail`), plain TypeScript | Explicit `.ts` import extensions (Node's type stripping needs them); replace the one constructor parameter property in `types.ts`; no React, no CSS, no `window`, no Tauri imports |
| `graph.ts` (Graph over Tauri), `chatgpt.ts`, `journal.ts` (Tauri half), `useMailbox.ts` (`inTauri`) | Stay in the Postmark app as adapters | Take the transport as an injected function, so the shared package never imports Tauri |
| Microsoft sign-in, Graph proxy, keychain, Codex client, cleanup journal (Rust) | Postmark keeps its Rust. Books gets TypeScript adapters on the hub (device code sign-in, Graph proxy with the same URL allowlist and 429 handling, keychain through the existing secret store) | Phase 2; the interface `MailboxService` already exists in Postmark |
| Screens (`src/ui`, `App.tsx`) | Postmark app, later a Books screen in Phase 4 | None now |
| Postmark's 16 vitest files | The pure ones (about 9 files, roughly 140 tests) are ported to `node:test` and live with `packages/mail`; the jsdom and hook tests stay with the Postmark app under vitest | Port mocks to injection |

Proposed folders: `packages/mail` (shared), `packages/postmark` (the Tauri app, its own React 18 and Vite 5, kept apart from Books' React 19 so neither app's dependencies move), and the rest as today. The Postmark app is not a git repository today; it is copied in with its history starting fresh (the Swift original is not copied). Its `.env` holds a public client id and is committed by design, but is read first and scrubbed by the secret scanner like everything else.

Risk: moving Postmark's own tests across will only count as proof once the ported ones pass with the same numbers (187 vitest tests, 25 Rust tests today). The Rust tests do not move.

## 7. Order of work

1. Owner review of this document (the decisions in section 8 are already settled).
2. **Phase 1, records:** add the migration (23), the rules, the engine checks for the rights, the health checks and the tests marked **P1**. No mail is read.
3. **Phase 1, repository:** create `packages/mail`; move the pure logic; port its tests; confirm the counts. Bring the Postmark app in as `packages/postmark` and confirm its own tests and a debug build still pass.
4. **Phase 1.5, the multi-company workspace** (section 9), before Phase 2 captures anything.
5. Update `PLAN.md` section 15 and the handoff with what was built.

## 8. Decisions (settled with the owner, 2026-12-13)

| # | Question | Decision | What it changes |
|---|----------|----------|-----------------|
| Q1 | One company is open at a time; how do mailboxes feeding other companies get captured? | **The hub keeps several companies open**, so every feeding company captures all the time. | The workspace must hold more than one open company (section 9). |
| Q1b | How does the hub reopen password-encrypted companies after a restart? | **File passwords are stored in the hub Mac's keychain** so reopening is unattended. | New failure scenarios A11 and A12. The password is held only for companies with an approved mailbox. |
| Q2 | Where do a mailbox's records live? | **In the company file it was connected from.** | Approval, holds and captures travel with the file and its backups; only the token and the file password are in the keychain. |
| Q3 | May viewers see released captures? | **No.** Bookkeepers and the owner only. | Permission `mail.documents` is not held by `viewer`. |
| Q4 | What does a bookkeeper see of the message? | **Sender, date and subject.** | The subject is stored with the message reference and returned with a released capture. It is still never shown to viewers, and the body only when it is the document. |
| Q5 | A connector loses the right or is deactivated? | **The owner takes over at once and capture keeps running.** | Scenario A5. The timer restarts for held items; a new approval is needed only if the level or file changes. |

## 9. Several companies open at once (the prerequisite)

Q1 means the workspace changes before Phase 2 can capture anything. It is described here so it is planned, not built.

- The workspace holds a set of open companies, each with its own engine and its own file lock. One of them is the **active** company: the one the window and the connected computers see, as today. The others are **watching**: open only for mail (and for their own automatic backups), with no window and no client traffic.
- A person who opens a company that is already watching takes over its existing engine; it is never opened twice, so the file lock is never fought over.
- Which companies are watching is a list the hub keeps outside the company files (a company is watched when it has an approved mailbox). It is only a pointer, as the existing list of companies kept in other folders is, and it holds no company data.
- A watching company that needs a file password uses the one in the keychain (Q1b); if it is missing or no longer works, that company shows "not watching" and nothing else is affected (B8).
- Interactions to design carefully: hub serving (clients still see only the active company at first; choosing which company a client works in is a separate change), automatic backups for every open company, the quit-time backup for each, the lock-lost rule closing only that company, and the "migration backup" when a program update changes a file's version.
- It is large enough to be its own step before the mail records go live: **Phase 1.5, the multi-company workspace**, with the same rules (every rule in more than one layer, tests first).
