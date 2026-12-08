# Hub and spoke: plan

Status: decisions made, nothing built. This document uses "hub" and "spoke" for the model; the screens say "server" and "client".

## The idea

One computer is the **hub**. It runs the engine exactly as today, holds the company file, and is also a normal terminal (its own window works as before). Other computers on the same network are **spokes**: they find the hub, sign in, and use the same screens, talking to the hub's engine instead of their own.

The architecture does not change. The UI still never computes or touches the database; the engine still re-validates everything; the rules stay in the database and engine. We are only letting more than one client reach the same back-end.

## What exists today (what this builds on)

- The engine is an HTTP API that listens on `127.0.0.1` only (`server.ts`, `main.ts`). It refuses any request whose `Host` is not localhost (`checkOrigin`).
- The desktop app starts the engine inside itself and serves the built screens from it on a private port.
- Every request must carry a **per-launch secret** (`x-books-secret`), added below the page by the Electron shell, so the page's own scripts never see it.
- People sign in with a password and get a **Bearer session token** (12 hours, lockout after repeated failures). Roles: viewer, bookkeeper, owner, enforced in the engine.
- **Automatic sign-in** is on by default on the desktop: the owner is signed in without a password. Fine for one person on one machine; dangerous the moment other machines can connect.
- One company is open at a time per engine. Backups, tamper checkpoints and AI keys live in the program folder, outside the company file.

## Proposed design

### 1. Two modes of the same app

| Mode | What runs | What the window talks to |
|---|---|---|
| **Standalone** (today) | engine + screens on this computer | its own engine on 127.0.0.1 |
| **Hub** | the same, plus the engine also answers on the local network | its own engine on 127.0.0.1 (unchanged) |
| **Spoke** | no engine, no company file | the hub's engine over the network |

The hub's own window keeps using the loopback address and the per-launch secret, so it behaves as today. Network clients use a separate, stricter way in (below).

### 2. Two listeners, not one

Keep the loopback listener exactly as it is. Add a second listener, only while hub mode is on, bound to the network address. This keeps today's guarantees for the hub's own window and gives the network side its own rules:

- Different authentication (below). No automatic sign-in, ever.
- Different Host and Origin rules (the hub's name or address, not localhost).
- Its own request limits and logging.
- Turning hub mode off closes that listener and ends every remote session.

### 3. Finding the hub

Options, simplest first:

1. **Typed address** (`192.168.1.20:4000` or a name). Always works. Needed as the fallback in any case.
2. **mDNS / Bonjour announcement** (`_books._tcp`). A spoke lists hubs on its network and the person picks one. Works on Mac and Windows 10+ with no setup; can be blocked by guest Wi-Fi or router isolation.
3. **A short pairing code** shown on the hub, typed on the spoke, which carries the address and proves the person is physically at or in touch with the hub.

Proposal: announce over mDNS, show the code on the hub, always allow typing the address. Announce only the hub's name and port, never the company name.

### 4. Who may connect (the part to get right)

The per-launch secret cannot be the network credential: it is created for the hub's own window. Proposal:

- The hub owner turns on hub mode and gets a **join code** (changeable at any time).
- A spoke joins with the code once and is given a **device credential** the hub remembers (a long random key, stored by the spoke under the operating system's protection, the way AI keys are).
- The hub's owner sees a list of connected devices (name, last seen) and can **remove any device**, which ends its access at once.
- On top of the device, the person still **signs in as a user** with password and role, exactly as today. The device credential says "this computer may talk to the hub"; the user sign-in says who is acting. Every change keeps its audit stamp.
- Hub mode **requires** automatic sign-in to be off everywhere, the hub's own window included (decision 7), and every user to have a password. The switch refuses to turn on otherwise, and turning it on switches automatic sign-in off.

### 5. Encryption on the wire (a rule, not an option)

**Everything that crosses the network is encrypted, always.** There is no plain-HTTP mode, no "trusted network" switch and no setting that weakens it. A VPN does not replace it: traffic is protected end to end between client and server even inside a VPN.

How:

- The server makes **its own certificate** the first time server mode is turned on (a new key pair kept in the program folder under the operating system's protection, like the AI keys). No outside authority, nothing to buy.
- The **network listener speaks TLS only** (TLS 1.2 minimum, 1.3 preferred, modern cipher suites only). It never answers a plain HTTP request on that port: such a connection is dropped without a reply, and there is no redirect that could be intercepted.
- **The client pins the server's certificate fingerprint when it joins** (like SSH's first connection). The join code is shown on the server and carries the fingerprint, so the person is not trusting whoever answers first on the network. After joining, the client talks only to a server presenting that exact certificate.
- **The client never falls back.** It refuses an address that answers without TLS, refuses a different certificate, and refuses an expired one. A changed fingerprint is shown as a warning that something is wrong (or the server was reset), and the client must join again with a new code. Nothing is sent to the server before the certificate has been checked, including the join code and passwords.
- **Certificate lifetime: 5 years** (decided). The fingerprint changes only when the owner chooses "make a new certificate" at the server, which disconnects every client. The server's own screen shows the expiry date and warns well before it (for example 90 days); a new certificate is made the same way, and every client must join again.
- **Passwords and tokens only ever travel inside TLS.** Device credentials and session tokens are never put in a URL, and are never written to a log.
- **Auto-find (mDNS) announces only the server's name, port and certificate fingerprint,** never the company name and never anything secret. A client checks the fingerprint against what it was given at joining.
- **The loopback listener is encrypted too** (decided, see the next section).

#### Loopback is encrypted too (decided)

The engine never speaks plain HTTP anywhere, including between the app's own window and its own engine on the same computer. This is a change to the app as it is today, not only to the network side, so it is built and tested first (stage 0).

- **A certificate made fresh at every start, kept in memory only,** for the loopback listener. No private key is written to disk for it. The Electron shell makes it, hands it to the engine in-process, and **pins that exact certificate**: the window accepts no other certificate from the engine's address (a certificate check that ignores everything but the fingerprint), so another program that grabs the port cannot impersonate the engine.
- The window loads its screens from `https://127.0.0.1:<port>`. The `Host` and `Origin` checks, the content security policy, the per-launch secret and the saved-port behavior all move from `http` to `https` with the same rules. `sameOrigin` currently assumes plain `http` and must change.
- **Two certificates, two jobs.** The loopback one is throwaway and per launch. The server's network certificate is the 5-year one, made once and kept under the operating system's protection. The same listener code serves both; only the certificate and the address differ.
- **Development and tests (built in stage 0).** The standalone engine (`npm run engine`) also serves TLS only, with a persistent development certificate made once by `npm run dev:trust` (a per-launch certificate cannot work there, because the development proxy must keep trusting it across the engine's restarts). The same certificate serves the development page. All 14 test files that started a server over plain `http` now use one shared helper (`packages/engine/test/secure.ts`) that starts the engine with a certificate made for the test run and gives tests a client that trusts only that one. The engine itself also refuses any request that did not arrive over TLS, whatever server was made around it, so a plain server can never be wired up by mistake.
- **The development page itself** (the browser to the Vite page on localhost) is https too (decided), with a development certificate each developer trusts once.
- **No fallback and no setting.** There is no environment variable, flag or hidden switch that turns plain HTTP back on.

New dependency (decided): Node can serve TLS but cannot make an x509 certificate by itself, so one small, well-known library makes them. It is reviewed before it is added (see Before building) and pinned to an exact version.

### 6. One company file, one connection

"Only one machine can be connected to the same company file" is enforced where the file is opened:

- The hub takes an **exclusive lock** on the company file (an OS-level lock file beside it, with the machine name and time). A second engine, or the same file opened from a shared drive on another computer, is refused with a clear message saying who has it.
- The lock is released on close and recovers from a crash (a stale lock is detected by the process no longer existing, or by an age rule if the file is on a network drive).
- Decided: the rule is one engine per file, not one client. Many spokes may use the hub at the same time, each signed in as their own user.

### 7. What the spoke app is

The same installer, with a mode switch at first start ("This computer holds the books" or "Connect to another computer"). A spoke has no company folder, no backups, no key store for the books; it only knows the hub's address, its certificate fingerprint and its device credential. Screens that act on files on the hub's disk (create company, restore a backup, choose a folder, import) work only on the hub (decision 4).

### 8. Things that must behave differently with several clients

- **Sessions** are already per user token; two people can be signed in. Sign-out and lockout work as today.
- **Concurrent writes.** SQLite in WAL mode serializes writers inside the one engine, and the engine already validates everything, so two clients cannot corrupt the books. Screens may show stale data: they need a refresh or change notification (poll, or server-sent events).
- **Drafts and edits.** Two people editing the same draft: last save wins today. Probably needs a version check ("this was changed by Bea a moment ago") on draft edits.
- **Period close, restore, encryption changes, company switch** affect everyone: they need an owner, a warning to connected clients, and a clean disconnect.
- **Hub goes to sleep or quits.** Spokes show "the hub is not available" and keep nothing locally. Nothing is lost because nothing was ever saved only on a spoke.
- **Files** (attachments, invoice PDFs, exports, bank statements) stream through the hub; the spoke saves them where the person chooses.

### 9. Where the code changes

- `engine/server.ts`: a second `createApp` configuration for the network listener (host rules, device-credential check, no auto sign-in), a devices table in the company file or the program folder, join-code and device endpoints (owner only).
- `engine/workspace.ts`: the exclusive file lock.
- `desktop/main.ts`: hub on/off, spoke mode, discovery, certificate handling, where the window loads its screens from.
- `ui`: first-run choice, hub settings (join code, device list, remove), spoke connection screen, "hub unavailable" state, stale-data handling.
- `shared`: schemas for the new endpoints.
- Tests at every layer: the lock, device credentials and revocation, no network access without a valid device and user, auto sign-in refused in hub mode, certificate pinning, a spoke cut off the moment it is removed, a plain HTTP request to the network port never answered, a changed or expired certificate refused by the client, nothing sent before the certificate is checked.

### 10. Security checklist for the review

- Nothing listens on the network unless the owner has turned hub mode on, and it is off by default after an update.
- The hub's loopback behavior is unchanged.
- A device that was removed cannot reconnect without a new join code.
- A wrong join code is rate limited and logged.
- Failed device and user sign-ins are in the audit trail.
- The join code and device credentials are never written to the company file in a readable form, never logged.
- The company file's own password (SQLCipher) still applies; the hub must be unlocked on the hub itself.
- Backups and tamper checkpoints stay on the hub. A spoke can ask for a backup to be made, not hold one.
- A remote spoke cannot browse the hub's disk. It only ever sends names and ids, never paths.

## Decisions

| # | Question | Decision |
|---|---|---|
| 1 | What "only one machine connected to the same file" means | **One engine per company file.** Any number of clients may use that one engine. |
| 2 | How many people at once | **2 to 5.** Screens refresh when someone else changes something; a check when two people edit the same draft; warnings before period close, restore and similar. |
| 3 | Which networks | **Local network and VPN.** Over a VPN a client types the server's address. Nothing is exposed to the internet. |
| 4 | What a client can do about companies and files | **Server-only for now.** Create company, restore, switch company, import and folder choice happen at the server. A client works inside the open company. |
| 5 | Finding the server | **Auto-find plus typed address.** The server announces its name and port only (never the company name); a client can always type an address. |
| 6 | Protecting the traffic | **Always encrypted, no exceptions.** The server's own certificate, pinned by the client when it joins; the network listener speaks TLS only; no plain-HTTP option and no downgrade. |
| 7 | Automatic sign-in | **Off everywhere in server mode,** including at the server. Server mode will not turn on until every user has a password. |
| 8 | Words on the screens | **Server / Client.** ("Hub" and "spoke" name the model in this document only.) |
| 9 | Is the server always the same computer | **Always the same.** Moving the books is a backup and restore. |
| 10 | Mixed operating systems | **Yes.** Mac and Windows in any mix; tests run against both. |
| 11 | Who manages it | **An owner, at the server.** Turning on server mode, the join code and removing computers cannot be done from a client. |
| 12 | Version mismatch | **The server refuses a client on a version it cannot serve,** and tells it to update. |
| 13 | Certificate lifetime | **5 years** for the server's network certificate; renewed only by the owner at the server, which makes every client join again. |
| 14 | Loopback | **Encrypted too.** The app's own window to its own engine uses TLS with a throwaway per-launch certificate, pinned by the window. No plain HTTP anywhere. |
| 15 | How certificates are made | **One small vetted library** (pure JavaScript, same on Mac and Windows), reviewed before it is added and locked to an exact version. |
| 16 | Development page | **https too.** The browser to the development page also uses TLS, with a locally trusted development certificate made once per developer. No plain-HTTP exception anywhere. |
| 17 | Server goes away | **Pause and reconnect.** A banner says the server is not available; what is on screen stays, read-only; the client reconnects by itself and asks for sign-in again if the session ended. Nothing is saved on the client. |
| 18 | Join code | **One use, 10 minutes,** whichever comes first. A new code for each computer. |
| 19 | Limits on a connected computer | **None beyond roles.** A device is allowed or removed; what a person can do is their user role, the same from any computer. |
| 20 | Two people edit one draft | **The second save is refused,** naming who changed it and when, and the person reloads and re-applies. Nobody's work is silently overwritten. |
| 21 | Automatic backups | **Self-cleaning, tiered retention** (see the Automatic backups section): by default 7 daily, 4 weekly, 4 quarterly, 7 annual, **changeable by the owner**. Runs on every computer that holds books, standalone or server. |
| 22 | Backup periods | **The company's fiscal year.** Quarters and years follow the fiscal year; weeks run Monday to Sunday. |
| 23 | Backup location | **Beside the company, plus an optional second folder** (another drive or a network share) that gets each backup too, cleaned the same way. |
| 24 | Backup timing | **The first start of each day, and at quit.** A day missed (computer off) is caught up at the next start. |
| 25 | Safety copies (before a period close, a restore or an upgrade) | **Temporary, and separate from the tiers.** They never count toward daily, weekly, quarterly or annual and never replace or delete those. After the action, "Check my books" runs by itself. Once it passes AND the next day's backup has passed its integrity check, the safety copy is removed and the normal process continues. If either fails, the copy is kept and the owner is warned. |
| 26 | Several backups in one day | **Newest per day only, within the daily tier.** Because safety copies are separate and temporary (decision 25), a pre-close copy is never replaced by that evening's backup, so a close made by mistake can be undone to exactly how the books were before it, until the copy is removed. |
| 27 | Who can change the backup strategy | **The owner** (at the server, or at the standalone computer): the number kept in each tier and the second destination. |
| 28 | Where backups are shown | **The same screen and list as today.** Automatic and safety backups appear in the existing backup list, marked *automatic* or *safety*; the strategy settings sit on that same screen. |
| 29 | Removing a safety copy by hand | **A one-click Remove, owner only, with a confirmation** that says what it is, when it was made, that it cannot be undone, and warns when its checks have not passed. Recorded in the audit trail. |
| 30 | Backup tier limits | **14 daily, 26 weekly, 12 quarterly, 15 annual** at most; at least 1 daily. |
| 31 | Trusting the development certificate | **One script** (`npm run dev:trust`) makes the development certificate and adds it to the system's trust store after the developer confirms. The README says to run it once. |
| 32 | A client whose session ended while the server was away | **The sign-in box appears over the paused screen.** After signing in the person returns to the same screen; anything unsaved is not kept and a message says so. |
| 33 | Certificate library | **node-forge,** pinned to an exact version. Used only to generate certificates, never to verify signatures. Checked first against the review list below. |

## Before building (checks, not questions)

- **node-forge review before it is added** (decision 33): confirm the version, that it has no dependencies and no install scripts, that the license we take is BSD-3, pin the exact version, and check the generated certificate in a test (key size, 5-year validity, fingerprint, TLS 1.2+ handshake). Only generation is used.
- **The dev trust script** (decision 31) asks before changing the system's trust store and can undo it (`npm run dev:untrust`).
- The upper limits (decision 30) are enforced in the database, the engine and the screen, and tested at each.

Nothing in the plan is open any more. Anything new that comes up during the build is raised then.

## Automatic backups

Today backups are manual, kept in one folder, and never cleaned. This replaces that for automatic backups, and works on every computer that holds books (a client never makes or stores backups).

**Retention** (a file is kept if any rule wants it; with the default numbers, at most 22 tier files, plus any safety copies still waiting to be verified):

| Tier | Keeps |
|---|---|
| Daily | the newest backup of each of the last 7 days |
| Weekly | the newest backup of each of the last 4 weeks (Monday to Sunday) |
| Quarterly | the newest backup of each of the last 4 fiscal quarters |
| Annual | the newest backup of each of the last 7 fiscal years |

**When:** the first time the app is running each day, and again at quit. A day with no backup (the computer was off) is caught up at the next start.

**Safety copies are separate and temporary:** a backup is also made just before a period close, a restore and a version upgrade. They are kept in their own group, never part of the daily, weekly, quarterly or annual tiers. They are removed like this:
1. The action finishes, and "Check my books" runs by itself straight after.
2. The next day's automatic backup is made and passes its integrity check.
3. If the health check passed (step 1) **and** that backup passed (step 2), the safety copy is deleted and the normal process continues.
4. If either failed, the copy is **kept**, the owner is warned on the backup screen and in "Check my books", and it stays until the owner removes it or a later check passes. It is never removed because of age or space.

**Removing one by hand (decided):** a safety copy that stays because its checks failed shows a "Remove" button on the backup screen, owner only. It asks for confirmation first, saying what the copy is, when it was made and that it cannot be undone, and warning when the checks that kept it have not passed. The removal is written to the audit trail (who, when, which copy, and the state of its checks).

There is no count of safety copies to set. Because they are temporary, the daily tier can keep strictly the newest backup of each day without losing a pre-close copy.

**Where:** a backups folder inside the company's own folder, plus an optional second destination set by the owner (a folder on another drive or a network share). Each backup is copied to both, and each is cleaned by the same rules. If the second destination is unreachable, the first still happens and the owner is warned. Encrypted companies are backed up still encrypted.

**Self-cleaning rules (the safeguards):**
- Only backups the scheduler made are ever deleted. Manual backups, imported backups and the safety copy made before a company is deleted are never touched. The scheduler keeps its own small index of what it made and does not guess from file names.
- Cleaning runs only after the new backup has passed its integrity check. If a backup fails, nothing is deleted that day, the failure shows in "Check my books", and the owner is told.
- The newest backup is never deleted, and cleaning never leaves fewer than one verified backup.
- A backup is deleted only when no tier wants it, never because of free space.
- Every backup made and every one deleted is written to the audit trail, which is itself tamper-evident.
- Fiscal year, quarter and week boundaries come from the company's settings and the clock. If the clock jumps backwards, nothing is deleted until it has been corrected.

**Disk space:** the owner's backup screen shows the company file size, the total used and an estimate of the most it will use (file size times 22). If the disk is nearly full, a backup is skipped with a warning rather than filling the disk.

**Restore** keeps working as it does now: a backup is restored as a new company file and never overwrites the open one.

**Health check:** "Check my books" gains a line for automatic backups: when the last one ran, that it passed, and that the second destination is reachable.

**Changing the strategy (owner only):** on the same backup screen the owner can change how many to keep in each tier (daily, weekly, quarterly, annual), and the second destination. Rules:
- **Limits:** at least 1 daily, and at most 14 daily, 26 weekly, 12 quarterly and 15 annual (decision 30), so a typing error cannot mean "keep nothing" or fill the disk. Automatic backup cannot be switched off.
- **Lowering a number never deletes straight away.** The screen shows what would be removed and asks to confirm; the removal happens only after the next backup has passed its integrity check, using the same safeguards as ordinary cleaning.
- **Raising a number** takes effect from now; backups already cleaned cannot come back.
- Every change (who, when, old and new numbers) is written to the audit trail.
- The disk-space estimate on the screen follows the numbers chosen.

**On the screen:** the existing backup list now shows every backup, marked *automatic*, *safety* or *manual* (and *imported*), with the same download and restore actions. The strategy settings sit above the list on the same screen. A client does not see this screen.

Tests at every layer: the retention function (a date table covering week, quarter and year boundaries, fiscal years that do not start in January, leap days, a clock jump, the first week of use), never deleting what it did not make, never deleting after a failed check, the second destination being down, catch-up after missed days, and the audit records.

## Suggested stages

0. **TLS on the loopback listener, for the app as it is today.** Per-launch certificate, pinned by the window, `https` Host and Origin rules, the engine and the development proxy, and the shared test helper that moves every test off plain http. No hub features yet. This changes how every existing screen is reached, so it ships and is proven on its own first.
1. **File lock and the second listener**, behind a switch that is off, with no UI. Tests that nothing changes when it is off.
   *Built.* `lock.ts` (the lock beside each company file; stale locks recovered by process check on this computer and by heartbeat on a shared drive; a file open elsewhere cannot be deleted) and `network.ts` (the second listener: off unless `hub.json` in the program folder says exactly `"enabled": true`; TLS only; 5-year certificate kept in the secret store; Host must name this computer; **refuses every request** with `hub_not_ready` until stage 2 adds devices). There is deliberately no screen and no API to turn it on yet.
2. **Device join and revocation** (join code, device credential, device list), the network sign-in rules, auto sign-in refused in hub mode.
   *Built.* `hub.ts` (devices kept as hashes in `devices.json` in the program folder; one pending join code, in memory, one use, 10 minutes, burned by 5 wrong tries, joining locked after 5 wrong codes in a row from one address for longer each time (changed in stage 7: per address, see below); 25 devices at most; `x-books-protocol` version check) and the network channel of `createApp` (device credential on every request, no automatic user, Host must name this computer, files/devices/auto sign-in/developer log refused with `server_only`). Owner routes `GET /api/devices`, `POST /api/devices/join-code`, `DELETE /api/devices/:id` exist on the loopback side only. Hub mode (`workspace.setHubMode`) refuses while any user has no password, turns automatic sign-in off, and refuses to open an unfit company. Events go to the audit trail (`join_code_made`, `device_joined`, `device_join_failed`, `device_refused` at most once a minute, `device_removed`). Still no screen: the switch is `hub.json`, and the owner's calls are API only until stage 4+. Known limit: a user's session token is not tied to the device it was made on; removing the device cuts the computer off, and the token is useless without a device credential.
3. **TLS with pinning.** (Moved first in practice: the network listener is never switched on in any form before this exists, so stage 1's second listener is built TLS-only from the start.)
   *Built.* The listener side was done in stages 0 and 1; stage 3 adds the client side and certificate management. `hub-client.ts`: a client pinned to a fingerprint that connects and checks the certificate **before writing a byte** (code, credential, password and token never reach a wrong server), never falls back, returns redirects without following them, tells apart `not_tls`, `tls_version`, `certificate_changed`, `certificate_expired`, `certificate_not_yet_valid`, `unreachable`, `timeout`, and finds a server whose name or address changed (only the certificate matters). Server: certificate info (expiry, days left, a warning from 90 days) in `GET /api/devices`; `POST /api/hub/certificate/renew` (owner, loopback only) makes a new 5-year certificate in force at once, cuts every connection and removes every device; a certificate and key that do not match stop the listener.
4. **Spoke mode in the app**: first-run choice, connect screen, hub-unavailable state.
   *Built.* A computer that holds no books runs a thin local server (`spoke.ts`): it serves the same screens and passes every `/api/` request to the server over the pinned link of `hub-client.ts`, adding the device credential (kept in the secret store, never given to the page). It answers `/api/app/*` itself: mode, connect (address + code + fingerprint), status, forget. The desktop shell (`main.ts`) chooses the handler by mode: a new installation is asked ("This computer holds the books" / "Connect to another computer"); an install that already has books is standalone without being asked. Screens: first-run choice, connect form, "server not available" (banner over the screen that stays; the program keeps trying), "this computer was removed", "the server looks different", and the sign-in box over the screen when a session ended while the server was away (decision 32). Nothing is stored on a client: no company folder is made.
5. **Discovery** (mDNS) and the pairing code.

   *Built.* `discovery.ts` (library `multicast-dns` 7.2.5, exact version, no install scripts; it brings `dns-packet`, `thunky`, `@leichtgewicht/ip-codec`): a server on announces only its computer's name, port and certificate fingerprint as `_books._tcp.local` (never the company name); a client lists what answers, keeping only entries with a valid fingerprint, a port from 1024 up and a local-network address, at most 25. **What is announced is never trusted**: it only fills in the address and fingerprint boxes, and the code decides. The join code is no longer sent at all: the client sends a proof (HMAC of a fresh nonce and its name, keyed by scrypt of the code and the server's certificate fingerprint), so a server that is not the real one learns nothing it can replay, and the proof is useless against any other certificate. Owner screen **Connected computers** (Administration): server on/off (`PUT /api/hub/enabled`, remembered in `hub.json`; changing it signs everyone out, the owner too, and is audited as `server_on` / `server_off`), the fingerprint, certificate end and warning, make/cancel a code (large type, fingerprint, countdown), the list with Remove, new certificate. Client: the connect screen lists servers found (`GET /api/app/spoke/discover`, one search at a time, answers reused for 3 seconds) with the typed address kept as the fallback. Checked with two real Electron instances on one Mac (found by real multicast, joined with the code). Not yet tried: two computers, Windows (firewall and the Local Network permission on macOS 15 and later may ask once).
6. **Several people at once**: refresh or live updates, draft edit conflict check, warnings before period close, restore and similar.

   *Built.* **Live updates** (the open choice in section 8; first by polling, then pushed in stage 6b below): the change feed `GET /api/changes` (the newest line of the audit trail and who wrote it) moves every list and record loaded through `useGet`, plus the account list and settings, reads itself again, quietly; nothing is polled while the window is hidden, and a window brought back to the front looks at once. **No one's typing is replaced**: the customer and vendor forms adopt a refreshed record only while the person has typed nothing unsaved. **Edit conflict check**: customers, vendors, invoices, credit memos, bills, vendor credits, journal entries and the company settings go out with `rev` (the number of the newest audit line for that record) and an edit that comes back with `baseRev` is refused with `changed_elsewhere` (409) if the record was written after that; nothing is written, the screen says who changed it and how long ago, keeps what was typed, and offers "Load their version". The check and the write run in one go. An edit that sends no `baseRev` still works as before. **Who is here**: `GET /api/presence` lists the other people whose screens asked for anything in the last 90 seconds (in memory only, shared by the server's own window and the network side). Closing or reopening a period or fiscal year, switching company, restoring and changing the file password ask first when others are here ("Bea is using the books right now. …"); working alone nothing is added. Known limits: account and tax-rate edits are still last save wins (they have no single-record read to carry a revision); a draft posted by someone else while it is open on another screen turns into the posted view without a message; the audit-trail version counts every line, so a person's own save also makes their own screen read again within a few seconds. Checked with a real server and a real client app: a change made on the server appeared on the client's open record by itself, a save over it was refused and kept the typing, "Load their version" brought theirs in, and the server's owner was warned that Bea was using the books before closing a period.
   *Built (stage 6b, live push).* The server now **pushes** instead of being asked. `GET /api/events` is a long-lived server-sent-events stream (plain HTTPS, same sign-in and device checks as every other request, on the window's side and the network side; the spoke relays it through the pinned link). Events: `hello` (version, who is viewing what), `change` (new version and who), `viewers`, and a comment ping every 20 s. The stream is re-checked on every change and every 10 s (sign-in, device, same company) and ends at once on sign-out, removed device, password change or server off; at most 6 streams per person and 48 in all. The window reads it with `fetch` (a token cannot ride on `EventSource`) and **falls back to the 4-second poll whenever it is not connected**, reconnecting with a 1 to 15 s backoff. **Advisory warning, not a lock**: `PUT /api/presence/viewing` announces the one record a window has open (kinds and id shape checked, 45 s expiry, re-announced every 15 s, 300 in all, 20 per person); everyone else with that record open sees a small speech cloud centred on the bottom border of the slideout header: "Opened by Bea", and "Bea is working…" (the dots rising and falling) while Bea is typing in it. "Working" is announced by the window (`editing: true`, at most every 3 seconds, only for typing inside a slideout or dialog), counts for 8 seconds after the last keystroke, and a window repeating where it is does not extend it. Nothing is blocked, because the revision check above is what protects the data and a hard lock would strand records when a computer sleeps or drops off. Checked with a real server and a real client app: a customer made on the server was on the client's screen 17 ms after the save returned; both sides showed "Opened by …" while both had Acme open, typing on one side turned the other side's cloud into "bea is working…" and back to "Opened by" 8 seconds later. `security.test.ts` skips the stream in its every-route sweep (it never ends by design; `live.test.ts` covers it) and treats `PUT /api/presence/viewing` as harmless for a viewer (it changes no books).
   (Automatic backups can be built before any of this, on a standalone computer: they do not depend on the network side. Proposal: after stage 0.)
7. **Hardening and a security review of the whole network side**, then documentation and README.

   *Built (stage 7, hardening and review).* An independent read-only review of the whole network side against the checklist in section 10 found nine things; all are fixed, each with tests. **(1, high) The client did not check that the server knew the code**: a program announced on the network with its own certificate, picked from the list of servers found, could answer "joined", be remembered, and then receive the person's password at the next sign-in. The server now proves it knows the code back (`serverProof`, bound to the request, the name, the credential and the certificate) and the client keeps nothing without it (`server_unproven`). **(2) Wrong passwords from the network** are counted per joined computer and per name (five per name per computer, then longer waits; 30 a minute per computer; 25 per name across all computers, which stops that name on the network only) and never move a person's stored lock, so no joined computer can lock the owner out at the server's own window. **(3) Joining** is limited per network address, only a wrong code counts as a guess, and junk requests are rate limited without locking anyone else out. **(4)** A TLS handshake that does not finish in 5 seconds is dropped and one address may hold only 16 connections (so idle sockets cannot fill the listener). **(5)** `GET /api/company` on the network side no longer returns the folder on the server's disk. **(6)** Taking over a dead lock is done one program at a time (a second small file is the turn, and the lock is judged again inside it), and a program whose lock was taken over while it slept closes the company instead of writing. **(7)** A server certificate the keychain cannot open is never replaced by a new one. **(8)** The developer log keeps neither the join code nor a credential. **(9)** Failed sign-ins with a name that does not exist, and join requests refused for the limit or a bad form, are recorded (at most once a minute, never with the name typed). Checklist items verified as met: off by default and only the owner's switch turns it on; loopback unchanged; a removed device cannot return without a new code; wrong codes limited and logged; failed sign-ins in the audit trail; codes and credentials never stored readably; file password still applies; backups and checkpoints stay on the server; no paths cross the network. Documentation: `docs/NETWORK.md` and a README section. The one limit the review left, that a sign-in was not tied to the device it was made on, was closed in stage 7b: sessions carry the device they were made on (new migration, `sessions.device_id`; none for the server's own window), a token shown anywhere else is ended on the spot and recorded as `session_wrong_place`, the live stream follows the same rule, and removing a device or making a new certificate ends the sign-ins made on it. Sessions that exist when the program is updated are good at the server's own window only, so people on other computers sign in once more. Still open: two real computers and Windows are untested.

   *Built (stage 8, automatic backups).* On the computer that holds the books only. `backup-plan.ts` is the retention rule as a pure function (newest of each of the last 7 days, 4 weeks Monday to Sunday, 4 fiscal quarters, 7 fiscal years; the newest backup of all is always kept; a clock behind the files stops all removal; tested across three time zones, year ends, a July fiscal year and a leap day). `auto-backup.ts` keeps a small index per company (`<company>.auto.json` beside the backups) of what it made, so **only files it made are ever deleted**: manual, imported and delete-time copies are never touched, and a file that merely looks like one of ours is not. A backup is made the first time the program is open each day (20 seconds after start, then an hourly check), and again at quit; it is checked after it is written, and removal happens only after that check passed (a failed one is discarded, shown, and deletes nothing that day); a nearly full disk skips the backup with a warning. An optional second destination (a folder chosen in the chooser, or typed in a browser) gets each backup (size and check verified) and is cleaned by the same plan; if it is unreachable the first still happens and the owner is told. **Safety copies** are made before a period close, a fiscal-year close and a restore (if one cannot be made and checked, the action is not done; one for a refused action is dropped at once; the right to do the action is checked first, so a refused person costs nothing); after the action the books are checked by themselves, and the copy goes only when that check passed AND a later day's automatic backup passed its check, otherwise it stays until the owner removes it (confirmation, audited with the state of its checks). The migration backup beside the file at an upgrade is unchanged. The owner chooses how many to keep per tier within limits (daily 1 to 14, weekly 0 to 26, quarterly 0 to 12, yearly 0 to 15, checked and never clamped); lowering a number shows what would go, asks, and removes nothing until the next backup passes; every change is audited with old and new values. Routes `GET/PUT /api/company/backup-settings`, `POST .../preview`, `DELETE /api/company/backups/safety/:file` (owner only, server only); the backup list marks each file automatic, safety copy, manual, imported or before-delete; "Check my books" has a line for automatic backups (last one made and checked, second place reachable, safety copies kept for a failed check, last one older than two days). Audit actions: `backup_auto`, `backup_auto_removed`, `backup_auto_failed`, `backup_auto_skipped`, `backup_second_failed`, `safety_copy_made`, `safety_copy_removed`, `safety_copy_kept`, `safety_copy_removed_by_hand`, `backup_settings_changed`.

Each stage ends with tests at every layer (database, engine, screens) and a security pass, the same standard as the rest of the app.
