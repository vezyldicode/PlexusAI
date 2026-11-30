// Unsent chat text per conversation, and which new chats go away when left.
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { discardOnLeave, draftKey, readDraft, saveDraft } from '../ui/src/drafts.ts';

const memory = () => {
  const m = new Map<string, string>();
  return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) };
};

test('drafts are kept per conversation and cleared when blank', () => {
  const store = memory();
  saveDraft('s1', 'half a thought', store);
  saveDraft('task:p-T5', 'for the agent', store);
  assert.equal(readDraft('s1', store), 'half a thought');
  assert.equal(readDraft('task:p-T5', store), 'for the agent');
  assert.equal(readDraft('s2', store), '');
  saveDraft('s1', '  ', store); // sending clears the box, and with it the draft
  assert.equal(store.m.has(draftKey('s1')), false);
  assert.equal(readDraft(null, store), '');
});

test('a new chat left without a message is discarded unless it holds a draft', () => {
  const store = memory();
  const created = new Set(['new']);
  assert.equal(discardOnLeave('new', created, store), true);
  saveDraft('new', 'not sent yet', store);
  assert.equal(discardOnLeave('new', created, store), false);
  assert.equal(discardOnLeave('old', created, store), false, 'chats from before this window are never discarded');
  assert.equal(discardOnLeave(null, created, store), false);
});
