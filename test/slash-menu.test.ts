import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ChatCommand } from '../ui/src/api.ts';
import { argumentSuggestions, matches, nextSelection, slashQuery, splitCommand } from '../ui/src/components/slash-menu-logic.ts';

const commands: ChatCommand[] = [
  { name: 'compact', kind: 'context', description: 'Summarize context', argHint: '[focus]' },
  { name: 'unslop', kind: 'skill', description: 'Improve interface', argHint: '<instructions>' },
  { name: 'context', kind: 'context', description: 'Show usage', argHint: '' },
];

test('filter name and description, group by kind, and prefer recent within a group', () => {
  assert.deepEqual(matches(commands, 'interface', []).map(x => x.name), ['unslop']);
  assert.deepEqual(matches(commands, 'uslp', []).map(x => x.name), ['unslop']);
  assert.deepEqual(matches(commands, 'context', ['context']).map(x => x.name), ['context', 'compact']);
  assert.deepEqual(matches(commands, 'context', ['compact', 'context']).map(x => x.name), ['compact', 'context']);
  assert.deepEqual(matches(commands, '', []).map(x => x.kind), ['context', 'context', 'skill']);
});

test('wrap keyboard selection in both directions', () => {
  assert.equal(nextSelection(2, 3, 1), 0);
  assert.equal(nextSelection(0, 3, -1), 2);
});

test('show only while caret is in first slash word and separate chip args', () => {
  assert.equal(slashQuery('/unslop', 3), 'unslop');
  assert.equal(slashQuery('/unslop fix this', 10), null);
  assert.equal(slashQuery('hello /unslop', 2), null);
  assert.equal(splitCommand('/uns fix this'), 'fix this');
  assert.equal(splitCommand('/compact'), '');
});

test('argument suggestions close after selection or Escape so Enter can send', () => {
  const ids = [{ id: 'T5', label: 'Fix chat', kind: 'task' as const }, { id: 'R2', label: 'Chat Request', kind: 'request' as const }];
  assert.deepEqual(argumentSuggestions(ids, 'task', 't', false).map(x => x.id), ['T5']);
  assert.deepEqual(argumentSuggestions(ids, 'task', 'T5'), []);
  assert.deepEqual(argumentSuggestions(ids, 'task', 'T5 '), []);
  assert.deepEqual(argumentSuggestions(ids, 'task', 't', true), []);
  assert.deepEqual(argumentSuggestions(ids, 'request', 'r').map(x => x.id), ['R2']);
});
