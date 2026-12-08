// The program was renamed from Books to Bookkeeping. A company that still carries the old default product name takes the new one when it
// is upgraded, a product name someone chose is left alone, and a new company starts with the new name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { MIGRATIONS, openDb } from '../src/db.ts';
import { createWorkspace } from '../src/workspace.ts';
import { removeDir } from './remove-dir.ts';

/** A company file as it was before the rename (every migration but the last), with the given product name. */
function oldFile(dir: string, name: string, product: string): string {
  const path = join(dir, `${name}.books`);
  const raw = new Database(path);
  const before = MIGRATIONS.findIndex((m) => m.includes("product_name = 'Bookkeeping'")); // every migration up to the rename
  for (let i = 0; i < before; i++) raw.exec(MIGRATIONS[i]);
  raw.exec(`PRAGMA user_version = ${before}`);
  raw.exec(`INSERT INTO company_settings(id, name, currency, fiscal_year_start_month, amount_decimals, unit_decimals, tax_rounding, date_format, number_format, product_name, accent_color, updated_at) VALUES (1, 'Old Co', 'USD', 1, 2, 2, 'line', 'YYYY-MM-DD', 'us', '${product}', '#2563eb', 'x')`);
  raw.close();
  return path;
}
const productOf = (path: string) => { const db = openDb(path); try { return (db.prepare('SELECT product_name AS p FROM company_settings WHERE id = 1').get() as { p: string }).p; } finally { db.close(); } };

test('an upgraded company with the old default product name takes the new one; a chosen name is kept', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-rename-'));
  t.after(() => removeDir(dir));
  assert.equal(productOf(oldFile(dir, 'default', 'Books')), 'Bookkeeping');
  assert.equal(productOf(oldFile(dir, 'chosen', 'Acme Ledger')), 'Acme Ledger');
  assert.equal(productOf(oldFile(dir, 'lower', 'books')), 'books', 'only the exact old default is replaced');
});

test('a new company starts with the new product name', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'books-rename-'));
  const ws = createWorkspace({ dataDir: dir });
  t.after(() => { ws.close(); removeDir(dir); });
  ws.create({ name: 'Fresh Co' });
  assert.equal(ws.service!.getSettings().productName, 'Bookkeeping');
});
