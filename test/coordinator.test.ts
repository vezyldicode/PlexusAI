import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
const root = mkdtempSync(join(runtime, 'coordinator-'));
process.env.PLEXUS_HOME = join(root, 'home');
const { applyActions, statusDigest, recordCoordinatorWork, parseCoordinatorOutput } = await import('../src/server/coordinator.ts');
const { createProject } = await import('../src/server/projects.ts');
const { createTask, getTask, listTasks, setStatus, updateTask } = await import('../src/server/tasks.ts');
const { createSession, getSession, updateSession } = await import('../src/server/chat.ts');
const { createRequest, getRequest, listRequests, closeRequest, setCharter, setStage, addReview, listReviews } = await import('../src/server/requests.ts');
const { orchestrator } = await import('../src/server/orchestrator.ts');
const { refreshRequests } = await import('../src/server/request-acceptance.ts');
const { closeDb } = await import('../src/server/db.ts');
const { CoordinatorActionSchema } = await import('../src/shared/types.ts');
const { buildCoordinatorPrompt, buildCoordinatorTurnPrompt, buildCoordinatorSystem } = await import('../src/server/prompts.ts');
const { getRole, seedRoles } = await import('../src/server/roles.ts');
const { buildApi } = await import('../src/server/api.ts');
seedRoles();
mock.method(orchestrator, 'tick', async () => {});
after(() => { mock.restoreAll(); closeDb(); });
let seq = 0;
const project = () => createProject({ path: join(root, `p${++seq}`), goal: 'Requests' });
const work = { title: 'Work', role: 'solo', kind: 'solo' } as const;
const apply = (projectId: string, action: object, sessionId?: string) => {
  const results = applyActions(projectId, [CoordinatorActionSchema.parse(action)], 'coordinator', sessionId);
  assert.ok(!results.some(r => r.startsWith('failed:')), results.join('\n'));
  return listTasks(projectId).at(-1)!;
};

test('plan_request creates an adhoc lead and STATUS shows its escalation; resume_request releases it', async () => {
  const p = project(), s = createSession(p.id), r = createRequest(p.id, { title: 'Two tasks' });
  const missing = applyActions(p.id, [{ type: 'plan_request', request: r.id }]);
  assert.match(missing[0], /failed:.*chartered/);
  setCharter(r.id, { objective: 'Deliver two parts', doneWhen: ['First', 'Second'] }, 'user');
  const lead = apply(p.id, { type: 'plan_request', request: 'R1' }, s.id);
  assert.deepEqual([lead.role, lead.kind, lead.adhoc, lead.requestId, lead.originSessionId], ['lead', 'plan', true, r.id, s.id]);
  assert.match(statusDigest(p.id).requests!, new RegExp(`· lead T${lead.seq}`));
  assert.match(applyActions(p.id, [{ type: 'plan_request', request: 'R1' }])[0], /already has a lead/);
  const { finishLead, leadState } = await import('../src/server/request-lead.ts');
  const { AgentResultSchema } = await import('../src/shared/types.ts');
  finishLead(p, lead, AgentResultSchema.parse({ lead: { decision: 'escalate', reason: 'Choose scope' } }));
  assert.match(statusDigest(p.id).requests!, /escalated: Choose scope/);
  applyActions(p.id, [{ type: 'send_message', task_id: `T${lead.seq}`, text: 'Keep the charter' }]);
  assert.equal(leadState(r.id)?.held, null);
  finishLead(p, lead, AgentResultSchema.parse({ lead: { decision: 'escalate', reason: 'Choose again' } }));
  applyActions(p.id, [{ type: 'resume_request', request: 'R1' }]);
  assert.equal(leadState(r.id)?.held, null);
  finishLead(p, lead, AgentResultSchema.parse({ lead: { decision: 'escalate', reason: 'Retry lead' } }));
  orchestrator.retryTask(lead.id);
  assert.equal(leadState(r.id)?.held, null);
  assert.equal(getTask(lead.id)?.status, 'pending');
  assert.equal((await import('../src/server/projects.ts')).mustProject(p.id).phase, p.phase);
  assert.equal(getRole('lead').writesCode, false);
  assert.match(buildCoordinatorSystem(p, getRole('coordinator')), /plan_request/);
});

test('chat work creates and reuses defaults; new and R3 switch defaults and reopen closed requests', () => {
  const p = project(), s = createSession(p.id, 'Chat A'), other = createSession(p.id, 'Chat B');
  const first = apply(p.id, { type: 'solo_task', title: 'First request' }, s.id);
  assert.equal(getRequest(first.requestId!)!.title, 'First request');
  assert.equal(getSession(s.id)!.requestId, first.requestId);
  const second = apply(p.id, { type: 'add_task', title: 'More work' }, s.id);
  assert.equal(second.requestId, first.requestId);
  const fresh = apply(p.id, { type: 'solo_task', title: 'Different work', request: 'new' }, s.id);
  assert.notEqual(fresh.requestId, first.requestId);
  assert.equal(getSession(s.id)!.requestId, fresh.requestId);
  const third = createRequest(p.id, { title: 'Third request' });
  closeRequest(third.id);
  const selected = apply(p.id, { type: 'add_task', title: 'Join R3', request: 'R3' }, other.id);
  assert.equal(selected.requestId, third.id);
  assert.equal(getSession(other.id)!.requestId, third.id);
  assert.equal(getRequest(third.id)!.status, 'open');
  assert.equal(getRequest(third.id)!.closedAt, null);
  closeRequest(third.id);
  assert.equal(apply(p.id, { type: 'solo_task', title: 'Continue default' }, other.id).requestId, third.id);
  assert.equal(getRequest(third.id)!.status, 'open');
  assert.equal(listRequests(p.id).length, 3);
});

test('chat work picks its Request: explicit, then follows, then session default, then the session latest task, else new', () => {
  const p = project(), s = createSession(p.id), other = createSession(p.id);
  const r1 = createRequest(p.id, { title: 'R1 work' }), r2 = createRequest(p.id, { title: 'R2 work' });
  const base = createTask(p.id, { ...work, requestId: r1.id });
  updateSession(s.id, { requestId: r2.id });
  // follows into R1 while the default is R2 → R1 (and R1 becomes the default)
  const fix = apply(p.id, { type: 'solo_task', title: 'Fix R1', follows: `T${base.seq}` }, s.id);
  assert.equal(fix.requestId, r1.id);
  assert.equal(getSession(s.id)!.requestId, r1.id);
  // follows a task without a Request falls through to the default
  const loose = createTask(p.id, work);
  updateSession(s.id, { requestId: r2.id });
  assert.equal(apply(p.id, { type: 'add_task', title: 'Loose', follows: `T${loose.seq}` }, s.id).requestId, r2.id);
  // no follows → the session default
  assert.equal(apply(p.id, { type: 'solo_task', title: 'Default' }, s.id).requestId, r2.id);
  // no default → the Request of this session's latest task (closed ones reopen)
  createTask(p.id, { ...work, requestId: r2.id, originSessionId: other.id });
  createTask(p.id, { ...work, requestId: r1.id, originSessionId: s.id });
  updateSession(s.id, { requestId: null });
  closeRequest(r1.id);
  assert.equal(apply(p.id, { type: 'solo_task', title: 'Latest' }, s.id).requestId, r1.id);
  assert.equal(getRequest(r1.id)!.status, 'open');
  assert.equal(getSession(s.id)!.requestId, r1.id);
  // "new" always creates one, even with follows and a default
  const fresh = apply(p.id, { type: 'solo_task', title: 'Other purpose', request: 'new', follows: `T${base.seq}` }, s.id);
  assert.ok(![r1.id, r2.id].includes(fresh.requestId!));
  // nothing to go by → a new Request
  const blank = createSession(p.id);
  const first = apply(p.id, { type: 'add_task', title: 'Blank chat' }, blank.id);
  assert.equal(getRequest(first.requestId!)!.title, 'Blank chat');
  assert.equal(listRequests(p.id).length, 4);
});

test('new Requests preserve user-language task titles and never rename an existing Request', () => {
  const p = project(), s = createSession(p.id, 'Sửa giao diện');
  for (const type of ['solo_task', 'add_task']) {
    const title = type === 'solo_task' ? 'Sửa lỗi hiển thị' : 'Anfragen übersichtlich anzeigen';
    const first = apply(p.id, { type, title, request: 'new' }, s.id);
    assert.equal(getRequest(first.requestId!)!.title, title);
    apply(p.id, { type, title: 'Follow-up in another language' }, s.id);
    assert.equal(getRequest(first.requestId!)!.title, title);
  }
});

test('follows resolves project tasks, with no implicit request for actions without a session', () => {
  const p = project(), q = project(), s = createSession(p.id);
  const prev = createTask(p.id, work), foreign = createTask(q.id, work);
  for (const type of ['solo_task', 'add_task']) {
    const t = apply(p.id, { type, title: type, follows: `T${prev.seq}` });
    assert.deepEqual(t.follows, [prev.id]);
    assert.equal(t.requestId, null);
  }
  const other = createTask(p.id, work);
  assert.deepEqual(apply(p.id, { type: 'solo_task', title: 'Several', follows: [`T${prev.seq}`, `T${other.seq}`] }).follows, [prev.id, other.id]);
  const explicit = apply(p.id, { type: 'solo_task', title: 'Explicit request', request: 'new' });
  assert.ok(explicit.requestId);
  assert.equal(apply(p.id, { type: 'add_task', title: 'Explicit selection', request: 'R1' }).requestId, explicit.requestId);
  const count = listTasks(p.id).length;
  for (const follows of [foreign.id, 'T999', '']) {
    const result = applyActions(p.id, [CoordinatorActionSchema.parse({ type: 'solo_task', title: 'Invalid', follows })], 'coordinator', s.id);
    assert.match(result[0], /failed:.*unknown task/);
  }
  assert.equal(listTasks(p.id).length, count);
  assert.equal(getSession(s.id)!.requestId, null);
});

test('continue_task keeps the original request across chats, ignores request and defaults follows to the original', () => {
  const p = project(), s = createSession(p.id), r = createRequest(p.id, { title: 'Original' });
  const other = createRequest(p.id, { title: 'Other' });
  updateSession(s.id, { requestId: other.id });
  const prev = createTask(p.id, { ...work, requestId: r.id });
  setStatus(prev.id, 'done');
  closeRequest(r.id);
  const t = apply(p.id, { type: 'continue_task', task_id: `T${prev.seq}`, instructions: 'Fix it', request: 'new' }, s.id);
  assert.equal(t.requestId, r.id);
  assert.deepEqual(t.follows, [prev.id]);
  assert.equal(getSession(s.id)!.requestId, r.id);
  assert.equal(getRequest(r.id)!.status, 'open');
  assert.equal(listRequests(p.id).length, 2);
  const custom = apply(p.id, { type: 'continue_task', task_id: prev.id, instructions: 'More', request: 'R999', follows: `T${t.seq}` }, s.id);
  assert.equal(custom.requestId, r.id);
  assert.deepEqual(custom.follows, [t.id]);
  const activeCount = listTasks(p.id).length;
  apply(p.id, { type: 'continue_task', task_id: t.id, instructions: 'While queued', request: 'new' }, s.id);
  assert.equal(listTasks(p.id).length, activeCount);
  assert.deepEqual(getTask(t.id)!.inbox, ['While queued']);
  const legacy = createTask(p.id, work);
  setStatus(legacy.id, 'done');
  const old = orchestrator.continueTask(legacy.id, 'Legacy continuation', '', s.id);
  assert.equal(old.requestId, null);
  assert.deepEqual(old.follows, [legacy.id]);
  // A task without a Request leaves the session's default as it is.
  assert.equal(getSession(s.id)!.requestId, r.id);
});

test('solo_task reusing the last solo conversation does not imply follows', () => {
  const p = project(), s = createSession(p.id);
  const prev = apply(p.id, { type: 'solo_task', title: 'First' }, s.id);
  updateTask(prev.id, { worktree: join(root, 'wt-solo'), cliSessionId: 'cli-1', cliCtxTokens: 1000, cliUsedAt: new Date().toISOString() });
  setStatus(prev.id, 'done');
  const next = apply(p.id, { type: 'solo_task', title: 'Unrelated' }, s.id);
  assert.equal(next.laneFrom, prev.id);
  assert.deepEqual(next.follows, []);
  setStatus(next.id, 'done');
  const linked = apply(p.id, { type: 'solo_task', title: 'Fix first', follows: `T${prev.seq}` }, s.id);
  assert.deepEqual(linked.follows, [prev.id]);
});

test('request management moves only the named task and selects, clears or creates session defaults', () => {
  const p = project(), s = createSession(p.id, 'Session title');
  const a = createRequest(p.id, { title: 'A' }), b = createRequest(p.id, { title: 'B' });
  const t = createTask(p.id, { ...work, requestId: a.id });
  const child = createTask(p.id, { ...work, parentId: t.id });
  apply(p.id, { type: 'move_task', task_id: `T${t.seq}`, request: 'R2' }, s.id);
  assert.equal(getTask(t.id)!.requestId, b.id);
  assert.equal(getTask(child.id)!.requestId, a.id);
  assert.equal(getSession(s.id)!.requestId, null);
  apply(p.id, { type: 'close_request', request: 'R2' });
  assert.ok(getRequest(b.id)!.closedAt);
  apply(p.id, { type: 'reopen_request', request: 'R2' });
  assert.equal(getRequest(b.id)!.closedAt, null);
  closeRequest(b.id);
  apply(p.id, { type: 'set_session_request', request: 'R2' }, s.id);
  assert.equal(getSession(s.id)!.requestId, b.id);
  assert.equal(getRequest(b.id)!.status, 'open');
  apply(p.id, { type: 'set_session_request', request: 'none' }, s.id);
  assert.equal(getSession(s.id)!.requestId, null);
  apply(p.id, { type: 'set_session_request', request: 'new' }, s.id);
  const selected = getSession(s.id)!.requestId!;
  assert.equal(getRequest(selected)!.title, 'Session title');
  assert.equal(listRequests(p.id).length, 3);
});

test('cross-project request/task/session references fail without changing associations', () => {
  const p = project(), q = project(), s = createSession(p.id), foreignSession = createSession(q.id);
  const r = createRequest(q.id, { title: 'Foreign' });
  const t = createTask(p.id, work), foreign = createTask(q.id, work);
  const actions = [
    { type: 'solo_task', title: 'Invalid', request: r.id },
    { type: 'close_request', request: r.id },
    { type: 'reopen_request', request: r.id },
    { type: 'move_task', task_id: t.id, request: r.id },
    { type: 'move_task', task_id: foreign.id, request: r.id },
    { type: 'set_session_request', request: r.id },
    { type: 'continue_task', task_id: foreign.id, instructions: 'Invalid' },
    { type: 'continue_task', task_id: t.id, instructions: 'Invalid', follows: foreign.id },
  ];
  for (const action of actions) {
    assert.match(applyActions(p.id, [CoordinatorActionSchema.parse(action)], 'coordinator', s.id)[0], /^failed:/);
  }
  assert.match(applyActions(p.id, [CoordinatorActionSchema.parse({ type: 'solo_task', title: 'Wrong session' })], 'coordinator', foreignSession.id)[0], /another project/);
  assert.match(applyActions(p.id, [{ type: 'set_session_request', request: 'new' }])[0], /session is required/);
  assert.equal(getTask(t.id)!.requestId, null);
  assert.equal(getSession(s.id)!.requestId, null);
  assert.equal(getRequest(r.id)!.status, 'open');
  assert.equal(listRequests(p.id).length, 0);
});

test('coordinator edits join a session default without creating requests for unassigned work', () => {
  const p = project(), s = createSession(p.id);
  assert.equal(recordCoordinatorWork(p.id, 'main', 'Edit', ['a.ts'], s.id)!.requestId, null);
  assert.equal(recordCoordinatorWork(p.id, 'main', 'No changes', [], s.id), null);
  assert.equal(listRequests(p.id).length, 0);
  const r = createRequest(p.id, { title: 'Request' });
  updateSession(s.id, { requestId: r.id });
  closeRequest(r.id);
  assert.equal(recordCoordinatorWork(p.id, 'workspace', 'Edit', ['a.ts'], s.id)!.requestId, r.id);
  assert.equal(getRequest(r.id)!.status, 'open');
  assert.equal(recordCoordinatorWork(p.id, 'main', 'Without chat', ['b.ts'])!.requestId, null);
});

test('STATUS includes only open requests, related sessions and the current default in full/resumed/API digests', async () => {
  const p = project(), s = createSession(p.id, 'Chat A'), other = createSession(p.id, 'Chat B');
  const initial = buildCoordinatorPrompt(p, statusDigest(p.id), [], 'Hello');
  assert.doesNotMatch(initial, /## Requests/);
  const a = createRequest(p.id, { title: 'Open work' }), b = createRequest(p.id, { title: 'Closed work' });
  updateSession(s.id, { requestId: a.id });
  const first = createTask(p.id, { ...work, requestId: a.id, originSessionId: s.id });
  const second = createTask(p.id, { ...work, requestId: a.id, originSessionId: other.id });
  closeRequest(b.id);
  const digest = statusDigest(p.id, '9999', s.id);
  assert.ok(digest.requests!.startsWith(`R1 "Open work" (default) · no charter · T${first.seq},T${second.seq} · sessions: `));
  assert.deepEqual(digest.requests!.split('sessions: ')[1].split(', ').sort(), ['Chat A', 'Chat B']);
  assert.doesNotMatch(statusDigest(p.id, null, other.id).requests!, /default/);
  for (const prompt of [buildCoordinatorPrompt(p, digest, [], 'Hi'), buildCoordinatorTurnPrompt(p, digest, [], 'More')]) {
    assert.match(prompt, /## Requests\nR1/);
    assert.doesNotMatch(prompt, /R2 "Closed work"/);
  }
  const app = await buildApi('token');
  try {
    const response = await app.inject({ method: 'GET', url: `/api/projects/${p.id}/status-digest?session=${s.id}`, headers: { 'x-plexus-token': 'token' } });
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(response.json().text.includes(`## Requests\n${digest.requests}`));
    closeRequest(a.id);
    assert.doesNotMatch(buildCoordinatorTurnPrompt(p, statusDigest(p.id, null, s.id), [], 'Done'), /## Requests/);
    const empty = await app.inject({ method: 'GET', url: `/api/projects/${p.id}/status-digest`, headers: { 'x-plexus-token': 'token' } });
    assert.doesNotMatch(empty.json().text, /## Requests/);
  } finally { await app.close(); }
});

test('coordinator output parses request actions and teaches request selection and follows', () => {
  const parsed = parseCoordinatorOutput(JSON.stringify({ reply: 'Done', actions: [
    { type: 'solo_task', title: 'Fix', request: 'R3', follows: 'T15' },
    { type: 'continue_task', task_id: 'T15', instructions: 'More', request: 'new', follows: 'T14' },
    { type: 'close_request', request: 'R3' }, { type: 'reopen_request', request: 'R3' },
    { type: 'move_task', task_id: 'T15', request: 'R2' }, { type: 'set_session_request', request: 'none' },
  ] }));
  assert.equal(parsed!.actions.length, 6);
  assert.equal((parsed!.actions[0] as any).request, 'R3');
  assert.equal((parsed!.actions[0] as any).follows, 'T15');
  const system = buildCoordinatorSystem(project(), getRole('coordinator'), true);
  assert.match(system, /#R3 means request "R3"/);
  assert.match(system, /another session, ask the user before creating a task/);
  assert.match(system, /"follows":\["T15"\]/);
  for (const tools of [true, false]) {
    const prompt = buildCoordinatorSystem(project(), getRole('coordinator'), tools);
    assert.match(prompt, /Name new Requests in the language the user writes in, not English by default/);
    assert.match(prompt, /Do not rename existing Requests/);
    assert.match(prompt, /"type":"solo_task","title":"short title in the user's language"/);
    assert.match(prompt, /"type":"add_task","title":"short title in the user's language"/);
  }
});

test('Request verdicts through chat and HTTP share the same rounds and feedback', async () => {
  const p = project(), s = createSession(p.id, 'Director');
  const app = await buildApi('acceptance-token');
  const headers = { 'x-plexus-token': 'acceptance-token' };
  const feedback = '  Mục D1 còn lỗi.\nGiữ nguyên định dạng.  ';
  try {
    for (const via of ['chat', 'api'] as const) {
      const r = createRequest(p.id, { title: via });
      const ref = `R${r.seq}`, url = `/api/requests/${r.id}`;
      const patch = (payload: object) => app.inject({ method: 'PATCH', url, headers, payload });
      setCharter(r.id, { objective: 'Run successfully' }, 'user');
      const first = createTask(p.id, { ...work, requestId: r.id, originSessionId: s.id, adhoc: true });
      setStatus(first.id, 'done');
      setStage(r.id, 'ready');
      if (via === 'chat') apply(p.id, { type: 'verify_request', request: ref }, s.id);
      else assert.equal((await app.inject({ method: 'POST', url: url + '/verify', headers })).statusCode, 200);
      const evaluator = listTasks(p.id).at(-1)!;
      assert.deepEqual([evaluator.kind, evaluator.requestId, getRequest(r.id)!.stage], ['evaluate', r.id, 'verifying']);
      setStatus(evaluator.id, 'done');
      const criteria = [{ id: 'D1', text: 'Run successfully', pass: false, evidence: 'Exit code 1' }];
      addReview(r.id, evaluator.id, criteria, 'Exit code 1');
      setStage(r.id, 'awaiting');
      for (const invalid of [{ stage: 'verifying' }, { verdict: 'rejected', feedback: '  ' }, { stage: 'accepted', verdict: 'rejected' }]) {
        assert.equal((await patch(invalid)).statusCode, 400);
        assert.equal(listReviews(r.id)[0].verdict, null);
      }
      if (via === 'chat') apply(p.id, { type: 'reject_request', request: ref, feedback }, s.id);
      else assert.equal((await patch({ verdict: 'rejected', feedback })).json().stage, 'rework');
      const fix = listTasks(p.id).at(-1)!;
      assert.equal(fix.kind, 'solo');
      assert.ok(fix.description.includes(feedback));
      assert.equal(listReviews(r.id)[0].feedback, feedback);
      setStatus(fix.id, via === 'chat' ? 'failed' : 'done');
      refreshRequests(p.id, listTasks(p.id));
      const recheck = listTasks(p.id).at(-1)!;
      assert.equal(recheck.kind, 'evaluate');
      setStatus(recheck.id, 'done');
      addReview(r.id, recheck.id, [{ ...criteria[0], pass: true, evidence: 'Exit code 0' }], 'Exit code 0');
      setStage(r.id, 'awaiting');
      assert.match(statusDigest(p.id, null, s.id).requests!, /· awaiting acceptance \(round 2\)/);
      if (via === 'chat') apply(p.id, { type: 'accept_request', request: ref }, s.id);
      else assert.equal((await patch({ stage: 'accepted' })).json().stage, 'accepted');
      assert.equal(getRequest(r.id)!.status, 'closed');
      const history = await app.inject({ method: 'GET', url: url + '/reviews', headers });
      assert.deepEqual(history.json().map((row: any) => row.verdict), ['rejected', 'accepted']);
    }
  } finally { await app.close(); }
});

test('Request charters: set with new work and by set_request_charter; a user charter is kept unless forced', () => {
  const p = project(), s = createSession(p.id, 'Chat');
  const t = apply(p.id, { type: 'solo_task', title: 'Click loop', request: 'new', charter: { objective: 'Integrated auto-click', brief: 'Reuse the hotkeys', done_when: ['clicks at 10 Hz', ' '] } }, s.id);
  const r = getRequest(t.requestId!)!;
  assert.equal(r.objective, 'Integrated auto-click');
  assert.deepEqual(r.doneWhen, ['clicks at 10 Hz']);
  assert.equal(r.charterBy, 'coordinator');
  apply(p.id, { type: 'add_task', title: 'Hotkeys', request: `R${r.seq}`, charter: { objective: 'Something else' } }, s.id);
  assert.equal(getRequest(r.id)!.objective, 'Integrated auto-click', 'joining work does not replace a charter');
  assert.match(statusDigest(p.id, null, s.id).requests!, /objective: Integrated auto-click/);

  const set = (action: object, by = 'coordinator') => applyActions(p.id, [CoordinatorActionSchema.parse({ type: 'set_request_charter', request: `R${r.seq}`, ...action })], by as any, s.id)[0];
  assert.match(set({ objective: 'Auto-click shipped' }), /charter of R\d+ set/);
  assert.equal(getRequest(r.id)!.brief, 'Reuse the hotkeys', 'fields not given are kept');
  setCharter(r.id, { objective: 'Director objective' }, 'user');
  assert.match(statusDigest(p.id, null, s.id).requests!, /objective \(by user\): Director objective/);
  assert.match(set({ objective: 'Coordinator rewrite' }), /kept: the user wrote it/);
  assert.equal(getRequest(r.id)!.objective, 'Director objective');
  assert.match(set({ objective: 'Asked to change', force: true }), /set/);
  assert.equal(getRequest(r.id)!.charterBy, 'coordinator');
  set({ objective: 'Approved' }, 'user');
  assert.equal(getRequest(r.id)!.charterBy, 'user', 'an action the user approved writes a user charter');

  apply(p.id, { type: 'solo_task', title: 'Bare', request: 'new' }, s.id);
  assert.match(statusDigest(p.id, null, s.id).requests!, /no charter/);
  assert.match(buildCoordinatorSystem(p, getRole('coordinator'), true), /set_request_charter/);
});
