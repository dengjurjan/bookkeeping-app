import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultDataDir } from '../src/data-dir.ts';

const none = () => false;
test('the default folder is <home>/<product>/Data on Mac, Windows and Linux', () => {
  assert.equal(defaultDataDir({ home: '/Users/ana', documents: '/Users/ana/Documents', product: 'Books', hasCompanyFiles: none, platform: 'darwin' }), '/Users/ana/Books/Data');
  assert.equal(defaultDataDir({ home: 'C:\\Users\\ana', documents: 'C:\\Users\\ana\\Documents', product: 'Books', hasCompanyFiles: none, platform: 'win32' }), 'C:\\Users\\ana\\Books\\Data');
  assert.equal(defaultDataDir({ home: '/home/ana', documents: '/home/ana/Documents', product: 'Acme Books', hasCompanyFiles: none, platform: 'linux' }), '/home/ana/Acme Books/Data');
});

test('company files already in Documents/<product> keep being used until the new place has any', () => {
  const old = (d: string) => d.endsWith('Documents/Books');
  assert.equal(defaultDataDir({ home: '/Users/ana', documents: '/Users/ana/Documents', product: 'Books', hasCompanyFiles: old, platform: 'darwin' }), '/Users/ana/Documents/Books');
  const both = () => true;
  assert.equal(defaultDataDir({ home: '/Users/ana', documents: '/Users/ana/Documents', product: 'Books', hasCompanyFiles: both, platform: 'darwin' }), '/Users/ana/Books/Data');
  const winOld = (d: string) => d === 'C:\\Users\\ana\\Documents\\Books';
  assert.equal(defaultDataDir({ home: 'C:\\Users\\ana', documents: 'C:\\Users\\ana\\Documents', product: 'Books', hasCompanyFiles: winOld, platform: 'win32' }), 'C:\\Users\\ana\\Documents\\Books');
});
