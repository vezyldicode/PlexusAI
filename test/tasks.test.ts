import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
process.env.PLEXUS_HOME = mkdtempSync(join(runtime, 'tasks-'));
const { createTask, getTask, updateTask } = await import('../src/server/tasks.ts');
const { createRequest } = await import('../src/server/requests.ts');
const { closeDb } = await import('../src/server/db.ts');
after(closeDb);
const work = { title: 'Task', role: 'implementer', kind: 'build' } as const;

test('tasks inherit request from parent before lane, including grandchildren and null-parent fallback', () => {
  const a = createRequest('p', { title: 'A' }), b = createRequest('p', { title: 'B' });
  const parent = createTask('p', { ...work, requestId: a.id });
  const lane = createTask('p', { ...work, requestId: b.id });
  const child = createTask('p', { ...work, parentId: parent.id, laneFrom: lane });
  assert.equal(child.requestId, a.id);
  assert.equal(child.follows, lane.id);
  assert.equal(createTask('p', { ...work, parentId: child.id }).requestId, a.id);
  assert.equal(createTask('p', { ...work, laneFrom: lane }).requestId, b.id);
  const unassigned = createTask('p', work);
  assert.equal(unassigned.requestId, null);
  assert.equal(unassigned.follows, null);
  assert.equal(createTask('p', { ...work, parentId: unassigned.id, laneFrom: lane }).requestId, b.id);
});

test('explicit request and follows override defaults; follows survives unavailable CLI reuse', () => {
  const a = createRequest('overrides', { title: 'A' }), b = createRequest('overrides', { title: 'B' });
  const lane = createTask('overrides', { ...work, requestId: a.id, worktree: 'busy-worktree' });
  const next = createTask('overrides', { ...work, laneFrom: lane, requestId: b.id, follows: 'earlier-task' });
  assert.equal(next.requestId, b.id);
  assert.equal(next.follows, 'earlier-task');
  assert.equal(next.laneFrom, null, 'an active agent cannot be reused');
  const cleared = createTask('overrides', { ...work, parentId: lane.id, laneFrom: lane, requestId: null, follows: null });
  assert.equal(cleared.requestId, null);
  assert.equal(cleared.follows, null);
  const continuation = createTask('overrides', { ...work, laneFrom: lane });
  assert.equal(continuation.follows, lane.id);
  updateTask(next.id, { requestId: null, follows: lane.id });
  assert.equal(getTask(next.id)!.requestId, null);
  assert.equal(getTask(next.id)!.follows, lane.id);
});
