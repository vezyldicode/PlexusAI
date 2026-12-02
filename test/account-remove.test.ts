// Removing an account deletes its row, its home under the accounts folder, cached models and every reference to it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testHome } from './helpers.ts';

const root = testHome('plexus-acct-rm');
const { addAccount, getAccount, removeAccount, runningByAccount } = await import('../src/server/accounts.ts');
const { getSetting, setSetting } = await import('../src/server/db.ts');

test('removeAccount clears the account completely', () => {
  const a = addAccount({ provider: 'mock', id: 'rm-a' });
  writeFileSync(join(a.home, 'credentials.json'), '{}');
  setSetting('models:rm-a', { at: 1, models: [] });
  removeAccount('rm-a');
  assert.equal(getAccount('rm-a'), null);
  assert.equal(existsSync(a.home), false);
  assert.equal(getSetting('models:rm-a', 'gone'), 'gone');
});

test('removeAccount keeps a home outside the accounts folder and refuses a running account', () => {
  const outside = join(root, 'my-home');
  mkdirSync(outside, { recursive: true });
  addAccount({ provider: 'mock', id: 'rm-b', home: outside });
  removeAccount('rm-b');
  assert.equal(existsSync(outside), true);

  addAccount({ provider: 'mock', id: 'rm-c' });
  runningByAccount.set('rm-c', 1);
  assert.throws(() => removeAccount('rm-c'), /running/);
  runningByAccount.delete('rm-c');
  removeAccount('rm-c');
  assert.equal(getAccount('rm-c'), null);
});
