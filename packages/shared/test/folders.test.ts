import { test } from 'node:test';
import assert from 'node:assert/strict';
import { companyFolderName } from '../src/folders.ts';

test('a company name becomes a readable folder name that every operating system accepts', () => {
  assert.equal(companyFolderName('Acme Ltd'), 'Acme Ltd');
  assert.equal(companyFolderName('Café Müller & Söhne'), 'Café Müller & Söhne');
  assert.equal(companyFolderName('a/b\\c:d*e?f"g<h>i|j'), 'a b c d e f g h i j');
  assert.equal(companyFolderName('  .hidden. '), 'hidden');
  assert.equal(companyFolderName(''), 'Company');
  assert.equal(companyFolderName('...'), 'Company');
  assert.equal(companyFolderName('x'.repeat(200)).length, 80);
  assert.equal(companyFolderName('nul'), 'nul company');
  assert.equal(companyFolderName('COM1.txt'), 'COM1.txt company');
  assert.equal(companyFolderName('Backups'), 'Backups');
  assert.equal(companyFolderName('Backups', true), 'Backups company');
  assert.equal(companyFolderName('tab\there\nnewline'), 'tab here newline');
});
