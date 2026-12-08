import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultDataDir, userDataDir } from '../src/data-dir.ts';

const none = () => false;
const mac = (product: string, has: (d: string) => boolean) => defaultDataDir({ home: '/Users/ana', documents: '/Users/ana/Documents', product, hasCompanyFiles: has, platform: 'darwin' });
const win = (product: string, has: (d: string) => boolean) => defaultDataDir({ home: 'C:\\Users\\ana', documents: 'C:\\Users\\ana\\Documents', product, hasCompanyFiles: has, platform: 'win32' });

test('the default folder is <home>/<product>/Data on Mac, Windows and Linux', () => {
  assert.equal(mac('Bookkeeping', none), '/Users/ana/Bookkeeping/Data');
  assert.equal(win('Bookkeeping', none), 'C:\\Users\\ana\\Bookkeeping\\Data');
  assert.equal(defaultDataDir({ home: '/home/ana', documents: '/home/ana/Documents', product: 'Acme Books', hasCompanyFiles: none, platform: 'linux' }), '/home/ana/Acme Books/Data');
});

test('company files in a place the program used earlier keep being used until the new place has any', () => {
  // the program was called Books before: ~/Books/Data was its default folder, Documents/Books the one before that
  assert.equal(mac('Bookkeeping', (d) => d === '/Users/ana/Books/Data'), '/Users/ana/Books/Data');
  assert.equal(mac('Bookkeeping', (d) => d === '/Users/ana/Documents/Books'), '/Users/ana/Documents/Books');
  assert.equal(win('Bookkeeping', (d) => d === 'C:\\Users\\ana\\Books\\Data'), 'C:\\Users\\ana\\Books\\Data');
  assert.equal(win('Bookkeeping', (d) => d === 'C:\\Users\\ana\\Documents\\Books'), 'C:\\Users\\ana\\Documents\\Books');
  assert.equal(mac('Bookkeeping', (d) => d === '/Users/ana/Books/Data' || d === '/Users/ana/Documents/Books'), '/Users/ana/Books/Data', 'the newer earlier place wins');
  assert.equal(mac('Bookkeeping', () => true), '/Users/ana/Bookkeeping/Data', 'once the new place has files it is used');
  assert.equal(mac('Books', (d) => d === '/Users/ana/Documents/Books'), '/Users/ana/Documents/Books', 'a build still called Books looks where it always did');
  assert.equal(mac('Books', none), '/Users/ana/Books/Data');
});

test('the app keeps using the settings folder it already has, under the earlier name, until there is one under the new name', () => {
  const at = (...have: string[]) => userDataDir({ appData: '/Users/ana/Library/Application Support', product: 'Bookkeeping', exists: (d) => have.includes(d), platform: 'darwin' });
  const base = '/Users/ana/Library/Application Support';
  assert.equal(at(), `${base}/Bookkeeping`, 'a new install');
  assert.equal(at(`${base}/Books`), `${base}/Books`, 'an install from before the rename keeps its settings, company list and keys');
  assert.equal(at(`${base}/Books`, `${base}/Bookkeeping`), `${base}/Bookkeeping`, 'once there is one under the new name it is used');
  assert.equal(userDataDir({ appData: 'C:\\Users\\ana\\AppData\\Roaming', product: 'Bookkeeping', exists: (d) => d === 'C:\\Users\\ana\\AppData\\Roaming\\Books', platform: 'win32' }), 'C:\\Users\\ana\\AppData\\Roaming\\Books');
});
