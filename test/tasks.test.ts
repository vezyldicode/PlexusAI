import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
process.env.PLEXUS_HOME = mkdtempSync(join(runtime, 'tasks-'));
const { createTask, getTask, updateTask } = await import('../src/server/tasks.ts');
const { createRequest } = await import('../src/server/requests.ts');
const { closeDb, getDb } = await import('../src/server/db.ts');
after(closeDb);
const work = { title: 'Task', role: 'implementer', kind: 'build' } as const;

test('tasks inherit request from parent before lane, including grandchildren and null-parent fallback', () => {
  const a = createRequest('p', { title: 'A' }), b = createRequest('p', { title: 'B' });
  const parent = createTask('p', { ...work, requestId: a.id });
  const lane = createTask('p', { ...work, requestId: b.id });
  const child = createTask('p', { ...work, parentId: parent.id, laneFrom: lane });
  assert.equal(child.requestId, a.id);
  assert.deepEqual(child.follows, [], 'reusing a conversation does not imply follows');
  assert.equal(createTask('p', { ...work, parentId: child.id }).requestId, a.id);
  assert.equal(createTask('p', { ...work, laneFrom: lane }).requestId, b.id);
  const unassigned = createTask('p', work);
  assert.equal(unassigned.requestId, null);
  assert.deepEqual(unassigned.follows, []);
  assert.equal(createTask('p', { ...work, parentId: unassigned.id, laneFrom: lane }).requestId, b.id);
});

test('explicit request and follows override defaults; follows survives unavailable CLI reuse', () => {
  const a = createRequest('overrides', { title: 'A' }), b = createRequest('overrides', { title: 'B' });
  const lane = createTask('overrides', { ...work, requestId: a.id, worktree: 'busy-worktree' });
  const next = createTask('overrides', { ...work, laneFrom: lane, requestId: b.id, follows: ['earlier-task', 'other', 'earlier-task'] });
  assert.equal(next.requestId, b.id);
  assert.deepEqual(next.follows, ['earlier-task', 'other']);
  assert.equal(next.laneFrom, null, 'an active agent cannot be reused');
  const cleared = createTask('overrides', { ...work, parentId: lane.id, laneFrom: lane, requestId: null, follows: [] });
  assert.equal(cleared.requestId, null);
  assert.deepEqual(cleared.follows, []);
  updateTask(next.id, { requestId: null, follows: [lane.id] });
  assert.equal(getTask(next.id)!.requestId, null);
  assert.deepEqual(getTask(next.id)!.follows, [lane.id]);
});

test('follows reads legacy single ids and JSON lists', () => {
  const t = createTask('legacy-follows', work);
  getDb().prepare('UPDATE tasks SET follows = ? WHERE id = ?').run('legacy-follows-T0', t.id);
  assert.deepEqual(getTask(t.id)!.follows, ['legacy-follows-T0']);
  getDb().prepare('UPDATE tasks SET follows = ? WHERE id = ?').run('["a","b"]', t.id);
  assert.deepEqual(getTask(t.id)!.follows, ['a', 'b']);
  getDb().prepare('UPDATE tasks SET follows = NULL WHERE id = ?').run(t.id);
  assert.deepEqual(getTask(t.id)!.follows, []);
});

test('required skills persist and propagate through child and continued tasks', () => {
  const parent = createTask('skills', { ...work, skills: ['unslop', 'unslop'] });
  const lane = createTask('skills', { ...work, skills: ['review-style'] });
  const child = createTask('skills', { ...work, parentId: parent.id, laneFrom: lane, skills: ['fix-style'] });
  assert.deepEqual(getTask(child.id)!.skills, ['unslop', 'review-style', 'fix-style']);
  assert.deepEqual(createTask('skills', { ...work, parentId: child.id }).skills, child.skills);
  updateTask(child.id, { skills: ['unslop'] });
  assert.deepEqual(getTask(child.id)!.skills, ['unslop']);
  assert.deepEqual(createTask('skills', work).skills, []);
});
