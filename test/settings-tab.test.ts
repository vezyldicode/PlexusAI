import { test } from 'node:test';
import assert from 'node:assert/strict';
import { settingsTabMemory } from '../ui/src/settings-tab.ts';

const mem = () => settingsTabMemory<string>(has => (has ? 'project' : 'accounts'));

test('first open picks Pipeline with a project, Accounts without', () => {
  assert.equal(mem().open(undefined, true), 'project');
  assert.equal(mem().open(undefined, false), 'accounts');
});

test('a plain open returns to the last tab selected', () => {
  const m = mem();
  m.open(undefined, true);
  m.select('models');
  assert.equal(m.open(undefined, true), 'models');
});

test('a tab opened explicitly (quota dock) becomes the last tab', () => {
  const m = mem();
  m.open(undefined, true);
  m.select('models');
  assert.equal(m.open('accounts', true), 'accounts');
  assert.equal(m.open(undefined, true), 'accounts');
});
