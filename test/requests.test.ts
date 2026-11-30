import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
const root = mkdtempSync(join(runtime, 'requests-'));
process.env.PLEXUS_HOME = join(root, 'home');
const { createRequest, listRequests, getRequest, findRequest, updateRequest, closeRequest, reopenRequest } = await import('../src/server/requests.ts');
const { createTask, getTask } = await import('../src/server/tasks.ts');
const { createSession, getSession } = await import('../src/server/chat.ts');
const { createProject, deleteProject } = await import('../src/server/projects.ts');
const { recentEvents } = await import('../src/server/events.ts');
const { closeDb } = await import('../src/server/db.ts');
const { buildApi } = await import('../src/server/api.ts');
after(closeDb);

test('requests number per project, resolve short refs, rename and close/reopen with events', () => {
  const a = createRequest('model', { title: 'One' });
  const b = createRequest('model', { title: 'Two' });
  const c = createRequest('model', { title: 'Three' });
  const other = createRequest('other', { title: 'Other' });
  assert.equal(a.id, 'model-R1');
  assert.equal(other.seq, 1);
  assert.deepEqual(listRequests('model'), [a, b, c]);
  assert.deepEqual(findRequest('model', 'R3'), c);
  assert.deepEqual(findRequest('model', 'r3'), c);
  assert.deepEqual(findRequest('model', c.id), c);
  assert.equal(findRequest('model', other.id), null);
  assert.equal(findRequest('model', 'R99'), null);
  assert.equal(getRequest('missing'), null);
  assert.equal(a.status, 'open');
  assert.equal(a.closedAt, null);
  assert.equal(updateRequest(a.id, { title: 'Renamed' }).title, 'Renamed');
  const closed = closeRequest(a.id);
  assert.equal(closed.status, 'closed');
  assert.ok(closed.closedAt);
  assert.ok(closed.updatedAt >= a.updatedAt);
  assert.equal(closeRequest(a.id).closedAt, closed.closedAt);
  assert.equal(updateRequest(a.id, { title: 'Still closed' }).closedAt, closed.closedAt);
  const reopened = reopenRequest(a.id);
  assert.equal(reopened.status, 'open');
  assert.equal(reopened.closedAt, null);
  assert.equal(reopened.createdAt, a.createdAt);
  assert.throws(() => closeRequest('missing'), /no such request/);
  assert.throws(() => reopenRequest('missing'), /no such request/);
  assert.throws(() => updateRequest('missing', { title: 'No' }), /no such request/);
  const events = recentEvents('model');
  assert.equal(events.filter(e => e.type === 'request.created').length, 3);
  assert.ok(events.some(e => e.type === 'request.updated' && (e.data as any).status === 'closed'));
  assert.equal((events.at(-1)!.data as any).status, 'open');
});

test('request APIs list, rename, close/reopen and validate task/chat associations', async () => {
  const folder = join(root, 'project');
  mkdirSync(folder);
  const p = createProject({ path: folder, name: 'Request API', goal: '' });
  const r = createRequest(p.id, { title: 'API request' });
  const destination = createRequest(p.id, { title: 'Destination' });
  const foreign = createRequest('foreign', { title: 'Foreign request' });
  const t = createTask(p.id, { title: 'Work', role: 'implementer', kind: 'build' });
  const s = createSession(p.id, 'Chat');
  const app = await buildApi('request-token');
  const headers = { 'x-plexus-token': 'request-token' };
  const patch = (url: string, payload: object) => app.inject({ method: 'PATCH', url, headers, payload });
  try {
    assert.equal((await app.inject({ method: 'GET', url: `/api/projects/${p.id}/requests` })).statusCode, 401);
    const listed = await app.inject({ method: 'GET', url: `/api/projects/${p.id}/requests`, headers });
    assert.equal(listed.statusCode, 200);
    assert.deepEqual(listed.json(), [r, destination]);
    assert.equal((await app.inject({ method: 'GET', url: '/api/projects/missing/requests', headers })).statusCode, 400);
    const closed = await patch(`/api/requests/${r.id}`, { title: 'Renamed API', status: 'closed' });
    assert.equal(closed.statusCode, 200, closed.body);
    assert.equal(closed.json().title, 'Renamed API');
    assert.equal(closed.json().status, 'closed');
    assert.ok(closed.json().closedAt);
    const reopened = await patch(`/api/requests/${r.id}`, { status: 'open' });
    assert.equal(reopened.statusCode, 200);
    assert.equal(reopened.json().closedAt, null);
    for (const payload of [{ status: 'bad', title: 'Must not change' }, { title: null }, { status: null }]) {
      assert.equal((await patch(`/api/requests/${r.id}`, payload)).statusCode, 400);
    }
    assert.equal(getRequest(r.id)!.title, 'Renamed API');
    assert.equal((await patch('/api/requests/missing', { title: 'No' })).statusCode, 400);

    for (const url of [`/api/tasks/${t.id}`, `/api/chat-sessions/${s.id}`]) {
      const associated = await patch(url, { requestId: r.id });
      assert.equal(associated.statusCode, 200, associated.body);
      assert.equal(associated.json().requestId, r.id);
      assert.equal((await patch(url, { title: 'Keep association' })).json().requestId, r.id);
      for (const requestId of [foreign.id, 'missing', 'R1', '', 3, false, {}]) {
        assert.equal((await patch(url, { requestId, title: 'Must not change' })).statusCode, 400);
      }
      assert.equal((await patch(url, {})).json().title, 'Keep association');
      assert.equal((await patch(url, {})).json().requestId, r.id);
      const cleared = await patch(url, { requestId: null });
      assert.equal(cleared.statusCode, 200);
      assert.equal(cleared.json().requestId, null);
    }
    assert.equal((await patch(`/api/tasks/${t.id}`, { requestId: r.id })).json().requestId, r.id);
    assert.equal((await patch(`/api/tasks/${t.id}`, { requestId: destination.id })).json().requestId, destination.id);
    assert.equal((await patch(`/api/tasks/${t.id}`, { requestId: foreign.id })).statusCode, 400);
    assert.equal(getTask(t.id)!.requestId, destination.id);
    await patch(`/api/tasks/${t.id}`, { requestId: null });
    assert.equal(getTask(t.id)!.requestId, null);
    assert.equal(getSession(s.id)!.requestId, null);
    assert.equal((await patch('/api/tasks/missing', { requestId: r.id })).statusCode, 400);
    assert.equal((await patch('/api/chat-sessions/missing', { requestId: r.id })).statusCode, 400);
    deleteProject(p.id);
    assert.deepEqual(listRequests(p.id), []);
    assert.ok(getRequest(foreign.id), 'deletion only removes this project requests');
  } finally {
    await app.close();
  }
});
