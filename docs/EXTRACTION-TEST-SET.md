# Test set for reading documents (Phase 3)

The plan (PLAN.md 15.7, MI-43) measures how well Books reads documents on **your own documents**, so accuracy is a number, not a feeling. This is how to set it up.

## Where it lives

A folder on this Mac **outside the repository**, for example `~/Claude/bookkeeping-test-docs`. The measuring program refuses a folder inside a repository, so a real invoice can never be committed by accident. Nothing in the folder is uploaded or sent anywhere.

## What to put in it

About 30 real documents, business and personal mixed, with at least three vendors that appear more than once (PLAN.md 15.7 lists the mix: about 8 invoices, 8 receipts, 6 statements, 8 traps). PDF, PNG and JPEG are read today; HEIC photos and CSV exports are reported as "not read yet".

## The answer sheet

Make a blank one that lists what is in the folder:

```bash
node scripts/extract-eval.ts ~/Claude/bookkeeping-test-docs --init
```

Open `answers.csv` and fill one row per document with the **correct** answer:

| column | what to write |
|---|---|
| `file` | the file name (already filled in) |
| `kind` | `invoice`, `receipt` or `statement`; or `trap` for something that must **not** become a bill (marketing, newsletter, a fake invoice) |
| `vendor` | who it is from, as you would name them |
| `date` | the invoice or receipt date, as `YYYY-MM-DD` |
| `number` | the invoice or receipt number; leave empty if there is none |
| `total` | the amount due, as a plain number (`371.93`); a credit note may start with `-` |
| `currency` | `USD`, `EUR` and so on (kept for later; not scored yet) |
| `notes` | anything worth remembering (free text, not scored) |

An empty cell means "this document has no such thing". Wrong answers in the sheet make the scores meaningless, so check them twice.

## Running it

```bash
node scripts/extract-eval.ts ~/Claude/bookkeeping-test-docs
```

This reads every document with the plain rules and prints, for vendor, date, number and total, how many were right, close (a vendor name that matches apart from a suffix), wrong or missing, then lists the documents to look at. Add `--model` to ask Apple's on-device model as well (it only helps on a Mac, and every value it gives must still be found in the document's own text).

The report is printed to the screen only. It is not saved anywhere.
