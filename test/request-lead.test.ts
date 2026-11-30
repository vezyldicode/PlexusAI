import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
const root = mkdtempSync(join(runtime, 'lead-'));
process.env.PLEXUS_HOME = join(root, 'home');
const { createProject, listMessages } = await import('../src/server/projects.ts');
const { createRequest, setCharter } = await import('../src/server/requests.ts');
const { createTask, getTask, listTasks, updateTask } = await import('../src/server/tasks.ts');
const { planRequest, finishLead, leadState, leadHolds, refreshLeads } = await import('../src/server/request-lead.ts');
const { AgentResultSchema } = await import('../src/shared/types.ts');
const { closeDb } = await import('../src/server/db.ts');
const { requestSection } = await import('../src/server/context.ts');
const { buildResumePrompt, contractText } = await import('../src/server/prompts.ts');
const { seedRoles, getRole } = await import('../src/server/roles.ts');
seedRoles();
after(closeDb);
let seq = 0;
function fixture() {
  const p = createProject({ path: join(root, `p${++seq}`), goal: 'Deliver' });
  const r = createRequest(p.id, { title: 'Delivery' });
  setCharter(r.id, { objective: 'Deliver', doneWhen: ['A', 'B'] }, 'user');
  return { p, r, lead: planRequest(p.id, r.id) };
}
const item = (key: string, extra = {}) => ({ key, title: key, description: key, paths: [key], ac_ids: ['D1'], ...extra });
const parsed = (lead: object) => AgentResultSchema.parse({ lead });

test('lead adjustments reject foreign Requests, unknown ids and started tasks, while messaging running work', () => {
  const { p, r, lead } = fixture();
  finishLead(p, lead, AgentResultSchema.parse({ tasks: [item('a'), item('b', { depends_on: ['a'], follows: ['a'] })] }));
  const [a, b] = listTasks(p.id).filter(t => t.role !== 'lead');
  assert.deepEqual(b.deps, [a.id]); assert.deepEqual(b.follows, [a.id]);
  assert.ok([a, b].every(t => t.adhoc && t.requestId === r.id));
  const other = createRequest(p.id, { title: 'Other' });
  const foreign = createTask(p.id, { title: 'Foreign', role: 'solo', kind: 'solo', requestId: other.id });
  const started = createTask(p.id, { title: 'Retried', role: 'solo', kind: 'solo', requestId: r.id });
  updateTask(started.id, { lastAccountId: 'worker' });
  updateTask(a.id, { status: 'running' });
  const refs = [foreign.id, 'T999', a.id, started.id];
  finishLead(p, { ...lead, kind: 'checkpoint' }, parsed({ decision: 'adjust', reason: 'Align',
    update_tasks: [...refs.map(id => ({ id, description: 'bad' })), { id: b.id, description: 'updated' }],
    cancel_tasks: refs, messages: [{ id: a.id, text: 'Keep D1' }, { id: foreign.id, text: 'bad' }],
    add_tasks: [item('c', { depends_on: [`T${b.seq}`], follows: [b.id] })],
  }));
  assert.equal(getTask(b.id)?.description, 'updated');
  assert.equal(getTask(started.id)?.description, '');
  assert.equal(getTask(foreign.id)?.status, 'pending');
  assert.deepEqual(getTask(a.id)?.inbox, ['Keep D1']);
  const c = listTasks(p.id).at(-1)!;
  assert.deepEqual(c.deps, [b.id]);
  assert.equal(c.requestId, r.id);
  const line = listMessages(p.id).at(-1)!.text;
  assert.match(line, /adjusted/); assert.match(line, /rejected T999/);
  assert.match(line, /outside this Request/);
  finishLead(p, { ...lead, kind: 'checkpoint' }, parsed({ decision: 'adjust', reason: 'Cancel pending', cancel_tasks: [b.id] }));
  assert.equal(getTask(b.id)?.status, 'cancelled');
});

test('invalid additions create no rows and hold the Request; continue ignores adjustment fields', () => {
  for (const tasks of [[item('a', { depends_on: ['T999'] })], [item('a', { depends_on: ['b'] }), item('b', { depends_on: ['a'] })], [item('a', { role: 'lead' })]]) {
    const { p, r, lead } = fixture();
    finishLead(p, lead, AgentResultSchema.parse({ tasks }));
    assert.equal(listTasks(p.id).length, 1);
    assert.ok(leadState(r.id)?.held);
  }
  const { p, lead } = fixture();
  finishLead(p, lead, AgentResultSchema.parse({ tasks: [item('a')] }));
  const a = listTasks(p.id).at(-1)!;
  finishLead(p, { ...lead, kind: 'checkpoint' }, parsed({ decision: 'continue', reason: 'Good', cancel_tasks: [a.id] }));
  assert.equal(getTask(a.id)?.status, 'pending');
});

test('checkpoint batches concurrent finishes and refreshes full Request context on resume', async () => {
  const { p, r, lead } = fixture();
  updateTask(lead.id, { worktree: join(root, 'lane'), cliSessionId: 'mock-session', cliAccountId: 'worker' });
  finishLead(p, getTask(lead.id)!, AgentResultSchema.parse({ tasks: [item('a'), item('b'), item('c')] }));
  const [a, b, c] = listTasks(p.id).filter(t => t.role !== 'lead');
  updateTask(a.id, { status: 'done', result: AgentResultSchema.parse({ summary: 'A merged' }) });
  assert.equal(leadHolds(b, listTasks(p.id)), true);
  await refreshLeads(p);
  const first = listTasks(p.id).at(-1)!;
  assert.deepEqual([first.kind, first.laneFrom, first.cliSessionId], ['checkpoint', lead.id, 'mock-session']);
  updateTask(b.id, { status: 'done' });
  await refreshLeads(p);
  assert.equal(listTasks(p.id).at(-1)!.id, first.id);
  finishLead(p, first, parsed({ decision: 'continue', reason: 'On target' }));
  await refreshLeads(p);
  const second = listTasks(p.id).at(-1)!;
  assert.deepEqual(second.follows, [b.id]);
  assert.equal(second.laneFrom, first.id);
  assert.match(requestSection(second), /Summary: A merged/);
  assert.match(buildResumePrompt(p, second, getRole('lead'), ''), /D1\. A/);
  assert.match(contractText(second), /update_tasks/);
  finishLead(p, second, parsed({ decision: 'continue', reason: 'On target' }));
  updateTask(c.id, { status: 'done' });
  await refreshLeads(p);
  assert.equal(listTasks(p.id).at(-1)!.id, second.id);
  assert.equal(leadHolds(c, listTasks(p.id)), false);
  assert.equal(leadState(r.id)?.seen.length, 3);
});

test('escalations survive reopening the database and cannot make an undelivered Request ready', async () => {
  const { p, r, lead } = fixture();
  finishLead(p, lead, parsed({ decision: 'escalate', reason: 'Director chooses the scope' }));
  closeDb();
  assert.equal(leadState(r.id)?.held, 'Director chooses the scope');
  const work = createTask(p.id, { title: 'Waiting', role: 'solo', kind: 'solo', requestId: r.id, adhoc: true });
  assert.equal(leadHolds(work, listTasks(p.id)), true);
  const { refreshRequests, verifyRequest } = await import('../src/server/request-acceptance.ts');
  const { getRequest } = await import('../src/server/requests.ts');
  refreshRequests(p.id, listTasks(p.id));
  assert.equal(getRequest(r.id)?.stage, 'open');
  assert.throws(() => verifyRequest(r.id), /unfinished/);
});
