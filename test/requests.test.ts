import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { resolve, join } from 'node:path';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
const root = mkdtempSync(join(runtime, 'requests-'));
process.env.PLEXUS_HOME = join(root, 'home');
const { createRequest, listRequests, getRequest, findRequest, updateRequest, closeRequest, reopenRequest, setCharter,
  setStage, addReview, decideReview, listReviews, markDone } = await import('../src/server/requests.ts');
const { createTask, getTask } = await import('../src/server/tasks.ts');
const { createSession, getSession } = await import('../src/server/chat.ts');
const { createProject, deleteProject } = await import('../src/server/projects.ts');
const { recentEvents } = await import('../src/server/events.ts');
const { closeDb } = await import('../src/server/db.ts');
const { buildApi } = await import('../src/server/api.ts');
after(closeDb);

test('verdicts apply to the latest round and reopening preserves the review history', () => {
  const { id } = createRequest('rounds', { title: 'Review rounds' });
  assert.equal(getRequest(id)?.stage, 'open');
  setStage(id, 'ready');
  assert.throws(() => decideReview(id, 'accepted'), /not awaiting/);
  const criteria = [{ id: 'D1', text: 'Build succeeds', pass: true, evidence: 'build exited 0' }];
  setStage(id, 'verifying');
  const first = addReview(id, 'rounds-T2', criteria, 'First report');
  assert.equal(first.round, 1);
  setStage(id, 'awaiting');
  assert.throws(() => decideReview(id, 'rejected', '  '), /feedback/);
  const feedback = '  Change the output.\nThen rerun.  ';
  assert.equal(decideReview(id, 'rejected', feedback).stage, 'rework');
  assert.equal(listReviews(id)[0].feedback, feedback);
  addReview(id, 'rounds-T4', criteria, 'Second report');
  setStage(id, 'awaiting');
  const accepted = decideReview(id, 'accepted');
  assert.deepEqual([accepted.status, accepted.stage], ['closed', 'accepted']);
  assert.ok(accepted.closedAt);
  assert.equal(reopenRequest(id).stage, 'open');
  addReview(id, 'rounds-T6', criteria, 'Third report');
  setStage(id, 'awaiting');
  assert.equal(closeRequest(id).status, 'closed');
  const history = listReviews(id);
  assert.deepEqual(history.map(r => [r.round, r.verdict]), [[1, 'rejected'], [2, 'accepted'], [3, 'closed_unverified']]);
  assert.deepEqual(history[0].criteria, criteria);
  assert.ok(history.every(r => r.decidedAt));
});

test('marking a Request done accepts it without verification and records the decision', () => {
  const fresh = createRequest('done', { title: 'Done without verify' });
  const done = markDone(fresh.id);
  assert.deepEqual([done.status, done.stage], ['closed', 'accepted']);
  assert.ok(done.closedAt);
  assert.deepEqual(listReviews(fresh.id).map(r => [r.round, r.verdict, r.criteria.length]), [[1, 'accepted', 0]]);
  assert.throws(() => markDone(fresh.id), /not open/);
  assert.throws(() => markDone('missing'), /no such request/);

  // A round awaiting the user's verdict takes it, instead of adding another.
  const { id } = createRequest('done', { title: 'Done while awaiting' });
  setStage(id, 'verifying');
  addReview(id, 'done-T9', [{ id: 'D1', text: 'Builds', pass: false, evidence: 'failed' }], 'Report');
  setStage(id, 'awaiting');
  assert.equal(markDone(id).stage, 'accepted');
  const history = listReviews(id);
  assert.deepEqual(history.map(r => [r.round, r.verdict]), [[1, 'accepted']]);
  assert.ok(history[0].decidedAt);
  // Reopened, it can be marked done again: a new round records it.
  reopenRequest(id);
  markDone(id);
  assert.deepEqual(listReviews(id).map(r => [r.round, r.verdict]), [[1, 'accepted'], [2, 'accepted']]);
});

test('a Request charter round-trips, keeps fields not given and records its author', () => {
  const r = createRequest('charter', { title: 'Charter' });
  assert.deepEqual([r.objective, r.brief, r.doneWhen, r.charterBy, r.charterAt], ['', '', [], null, null]);
  const set = setCharter(r.id, { objective: ' Fast prompts ', brief: 'Measure first', doneWhen: ['tokens -20%', ''] }, 'coordinator');
  assert.equal(set.objective, 'Fast prompts');
  assert.deepEqual(set.doneWhen, ['tokens -20%']);
  assert.equal(set.charterBy, 'coordinator');
  assert.ok(set.charterAt);
  assert.deepEqual(getRequest(r.id), set);
  const edited = setCharter(r.id, { brief: 'Measure, then cut' }, 'user');
  assert.equal(edited.objective, 'Fast prompts');
  assert.equal(edited.brief, 'Measure, then cut');
  assert.equal(edited.charterBy, 'user');
  assert.deepEqual(updateRequest(r.id, { title: 'Renamed' }).charterBy, 'user');
});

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

    // The director edits the charter: it becomes theirs.
    const chartered = await patch(`/api/requests/${r.id}`, { objective: 'Ship auto-click', brief: 'Keep it small', doneWhen: ['works', ' '] });
    assert.equal(chartered.statusCode, 200, chartered.body);
    assert.equal(chartered.json().objective, 'Ship auto-click');
    assert.deepEqual(chartered.json().doneWhen, ['works']);
    assert.equal(chartered.json().charterBy, 'user');
    for (const payload of [{ objective: 3 }, { brief: null }, { doneWhen: 'works' }, { doneWhen: [1] }]) {
      assert.equal((await patch(`/api/requests/${r.id}`, payload)).statusCode, 400);
    }
    assert.equal(getRequest(r.id)!.objective, 'Ship auto-click');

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

    // "Create Request" on standalone chat work: it moves there with its sub-tasks; pipeline or grouped work cannot.
    const post = (url: string, payload: object = {}) => app.inject({ method: 'POST', url, headers, payload });
    const chatWork = createTask(p.id, { title: 'Chat fix', role: 'solo', kind: 'solo', adhoc: true });
    const sub = createTask(p.id, { title: 'Review', role: 'reviewer', kind: 'review', adhoc: true, parentId: chatWork.id });
    const made = await post(`/api/tasks/${chatWork.id}/request`);
    assert.equal(made.statusCode, 200, made.body);
    assert.equal(made.json().title, 'Chat fix');
    assert.deepEqual([getTask(chatWork.id)!.requestId, getTask(sub.id)!.requestId], [made.json().id, made.json().id]);
    assert.equal((await post(`/api/tasks/${chatWork.id}/request`)).statusCode, 400);
    assert.equal((await post(`/api/tasks/${t.id}/request`)).statusCode, 400);
    assert.equal((await post('/api/tasks/missing/request')).statusCode, 400);
    addReview(r.id, t.id, [], 'Saved round');
    deleteProject(p.id);
    assert.deepEqual(listRequests(p.id), []);
    assert.deepEqual(listReviews(r.id), []);
    assert.ok(getRequest(foreign.id), 'deletion only removes this project requests');
  } finally {
    await app.close();
  }
});
