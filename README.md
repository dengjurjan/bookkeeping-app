# Bookkeeping app (M0 walking skeleton)

See [PLAN.md](PLAN.md) for the product plan and decisions.

## Run it

Node.js lives in the project folder (`.tools/node`), so nothing is installed system-wide.

```bash
source ./env.sh          # puts the project-local Node on your PATH
npm run engine           # engine API on http://127.0.0.1:4000 (company files live in the data/ folder)
npm run ui               # UI on http://localhost:5173 (second terminal, run source ./env.sh there too)
npm test                 # unit, trigger and random-sequence tests
npm run typecheck
```

## What is here

- `packages/shared`: exact money math (6 decimals, BigInt) and the validation rules both sides use.
- `packages/engine`: the API and all accounting logic, plus SQLite triggers as a second line of defense.
- `packages/ui`: React UI with a live developer panel showing every engine call.

## Rules to keep

- The UI never computes accounting results and never touches the database.
- The engine re-validates every input and never trusts the UI.
- Posted entries are immutable. Corrections are reversals.

## Users and company files

- The desktop app signs in automatically as the owner. Turn that off under Users to require logins.
- Company files (`*.books`) and their backups live in `data/`. Create, open, back up, restore and encrypt them from the Company screen.
- To run a second, separate engine (for example to experiment): `node packages/engine/src/server.ts --port 4001 --dir /some/other/folder`.

## Keeping secrets out of the code

Three layers stop keys, passwords, tokens and credential files from being committed:

1. **Ignore rules** in `.gitignore` for `.env*`, certificates, keys and company files.
2. **A commit hook** that runs `scripts/check-secrets.ts` on what is staged. Turn it on once per clone: `git config core.hooksPath .githooks`
3. **CI** runs the same check on every file on every push (`.github/workflows/test.yml`).

Secrets are read from the environment (for example signing certificates through `CSC_LINK`), never written into files. A deliberate fake, such as an example value in documentation, carries the marker `secret-scan:allow` on its line. Test folders may hold fake passwords but are still checked for real key shapes.
