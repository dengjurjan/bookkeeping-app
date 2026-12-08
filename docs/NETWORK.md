# Using the books from more than one computer

Bookkeeping normally keeps a company on one computer and nobody else touches it. If the people who do the books sit at different computers, **one computer can act as the server** and the others **connect to it**. The books stay in one file, on the server. The other computers keep nothing.

This is off until the owner turns it on. Nothing listens on the network otherwise.

## Setting it up

**At the server** (the computer that holds the books):

1. Sign in as the owner. Every person must have a password first, and automatic sign-in is switched off (the program asks and does this for you).
2. Open **Administration → Connected computers** and turn the server on. This signs everyone out once.
3. Choose **Make a code**. A code like `K7QM2-XP4WD` appears, with the server's **fingerprint** and a countdown. The code works **once** and for **10 minutes**.

**At each other computer:**

1. Install the same program. On first start choose **Connect to another computer**.
2. The servers found on the network are listed. Pick yours (or type its address, like `192.168.1.20`). Check that the **start of the fingerprint** shown matches the one on the server's screen.
3. Type the code. The computer is now joined.
4. Each person signs in with **their own user name and password**, as usual. What they can do depends on their role (owner, bookkeeper, viewer).

To take a computer away, remove it in **Connected computers**. It is cut off at once, including any screen it has open.

### Good to know

- Only one computer holds the books. If the server is asleep or closed, the others say "the server is not available" and keep trying. Nothing is lost, because nothing was ever saved only on a connected computer.
- Anything about files and folders on the server's disk (creating a company, restoring a backup, choosing a folder) can only be done **at the server**.
- Up to **25** computers can be joined.
- **Windows** may ask once whether to allow the program through the firewall, and **macOS** (15 and later) may ask once for the *Local Network* permission. Allow both, or auto-find will not work. Typing the address always works.
- Auto-find is not available on guest Wi-Fi or networks that isolate devices from each other. Type the address instead.

## Working at the same time

- **Changes appear by themselves.** When anyone saves something, every other open screen updates within a moment. If the live connection is lost, the screen falls back to asking every few seconds.
- **Who has a record open.** A small cloud under the title of the open record says *Opened by Bea*, or *Bea is working…* with moving dots while Bea is typing in it. This is advice only; nobody is blocked.
- **Nobody's save is lost or overwritten silently.** If two people change the same customer, vendor, invoice, bill, credit, journal entry or the company settings, the second save is refused with a message saying who changed it and when. What was typed is kept, and **Load their version** brings theirs in.
- **Things that affect everyone ask first.** Closing or reopening a period or fiscal year, switching company, restoring a backup and changing the file password warn when other people are using the books.

Known limit: edits to the chart of accounts and tax rates are last save wins.

## Security

Everything between computers is encrypted. There is no setting that allows anything else.

| What | How |
| --- | --- |
| Encryption | TLS 1.2 or later only. A plain connection to the server's port gets no reply. |
| Which server | The server makes its own certificate (5 years). A computer remembers its fingerprint when it joins and talks to nothing else. It never falls back, and nothing (code, password, anything) is sent before the certificate has been checked. |
| The join code | Never sent. The computer sends a proof that it knows the code, tied to the server's certificate, and **the server proves it knows the code back before the computer keeps anything**. Someone who only announces a false server on the network cannot get through that, so cannot collect passwords. |
| Guessing | A code allows five wrong tries and is then burned. Wrong tries lock the place they came from for longer each time. Other computers are not affected. |
| Who is acting | A joined computer is not a person, and a sign-in belongs to the computer it was made on: shown from any other computer (or at the server's own window) it is ended on the spot and the attempt is recorded. Removing a computer signs out everyone who was signed in on it. Each person still signs in with a password, and every change is stamped in the audit trail. Wrong passwords from the network are counted per computer and per name, and can never lock the owner out at the server's own window. |
| Devices | The server keeps only a fingerprint of each computer's credential. Removing a computer deletes it: its very next request is refused and its open screens are closed. |
| Secrets at rest | The join code is only in memory. Credentials are kept under the operating system's protection (the keychain on a Mac, the user's protected store on Windows). They are never written to the company file or to a log. |
| Auto-find | Announces only the computer's name, port and certificate fingerprint. Never the company name. Anyone can announce anything, so it only fills in the boxes: the code and the proofs decide. |
| Files and paths | A connected computer never sees a folder or path on the server's disk, and cannot create, open, restore or delete company files. |
| Limits | Idle or half-finished connections are dropped after 5 seconds, one address may hold only 16 connections, request sizes and times are capped, and each person may have 6 live screens open. |
| One writer | The company file has a lock, so a second program cannot open the same file, on this computer or over a shared drive. A program whose lock was taken over while it slept stops writing. |

### If something looks wrong

- **"This is not the server that was expected" / "different certificate".** Either the server was reset or something is pretending to be it. Check with the owner. If the server was reset, join again with a new code.
- **"This server did not prove that it knows the code".** The address or fingerprint belongs to something other than the server that showed the code. Nothing was kept. Check the address and fingerprint at the server itself.
- **A computer was lost or stolen.** Remove it in **Connected computers**. If you are unsure, choose **Make a new certificate**: every computer is removed and must join again.
- **The certificate is running out.** The server's screen warns from 90 days before. Make a new certificate there (every computer joins again).
- **The server will not start and says the certificate "cannot be opened".** The keychain is locked or unavailable. Unlock it and try again. The program never replaces the certificate by itself, because every joined computer would stop trusting the server.

### Not yet covered

- Two computers in real use and Windows have been tested only in automated tests and on one Mac, not yet in daily use.
