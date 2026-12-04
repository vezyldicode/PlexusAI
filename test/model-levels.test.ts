// Task ratings (intelligence → model, thoroughness → effort), their mapping per provider, and a provider the user asked for.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { testHome } from './helpers.ts';

const root = testHome('plexus-levels');
const { AgentResultSchema, CoordinatorActionSchema, DEFAULT_PROJECT_SETTINGS } = await import('../src/shared/types.ts');
const { updateConfig, appConfig } = await import('../src/server/config.ts');
const { getDb, now } = await import('../src/server/db.ts');
const { effortForLevel, modelForLevel, modelPolicy, sameModel } = await import('../src/server/levels.ts');
const { rememberModels } = await import('../src/server/models.ts');
const { carriedChoice, defaultRoles, getRole, seedRoles } = await import('../src/server/roles.ts');
const { paths } = await import('../src/server/paths.ts');
const { createProject, mustProject } = await import('../src/server/projects.ts');
const { createTask, getTask, listTasks, setRunModel, startRun, updateTask } = await import('../src/server/tasks.ts');
const { resumableSession, taskModelChoice } = await import('../src/server/worker.ts');
const { pickAccount, waitsForQuotaReset } = await import('../src/server/orchestrator.ts');
const { applyActions } = await import('../src/server/coordinator.ts');
const { getAccount } = await import('../src/server/accounts.ts');
const { createPlannedTasks, finishLead, planRequest } = await import('../src/server/request-lead.ts');
const { createRequest, setCharter } = await import('../src/server/requests.ts');
const { buildCoordinatorSystem, buildTaskParts } = await import('../src/server/prompts.ts');
seedRoles();

const ALL = ['low', 'medium', 'high', 'xhigh', 'max'];
const m = (id: string, efforts = ALL, extra: any = {}) => ({ id, label: id, efforts, ...extra });
const CLAUDE = [m('opus', ALL, { resolved: 'claude-opus-5-5', isDefault: true }), m('sonnet'), m('haiku')];

let n = 0;
const project = () => {
  const dir = join(root, `proj${++n}`);
  mkdirSync(dir, { recursive: true });
  return createProject({ name: `P${n}`, path: dir, goal: 'x' } as any);
};
const addAccount = (id: string, provider: string) => getDb().prepare(
  `INSERT INTO accounts (id, provider, label, home, enabled, priority, max_concurrency, state, created_at) VALUES (?, ?, ?, ?, 1, 10, 1, 'ok', ?)`)
  .run(id, provider, id, join(root, id), now());
addAccount('c1', 'claude'); addAccount('x1', 'codex');
const act = (p: any, a: any) => applyActions(p.id, [CoordinatorActionSchema.parse(a)]).join(' | ');
const last = (p: any) => listTasks(p.id).at(-1)!;

test('the two ratings are independent: one picks the model, the other the effort, on every provider', () => {
  const p = project();
  const t = createTask(p.id, { title: 'x', role: 'implementer', kind: 'build', choice: { intelligence: 'basic', thoroughness: 'thorough' } });
  const role = getRole('implementer');
  const c = taskModelChoice(p, t, role, 'claude');
  assert.deepEqual([c.model, c.effort, c.modelFrom, c.effortFrom], ['haiku', 'high', 'rating', 'rating']);
  const x = taskModelChoice(p, t, role, 'codex');
  assert.deepEqual([x.model, x.effort], ['gpt-6.2-sol', 'high']);
  updateTask(t.id, { intelligence: 'advanced', thoroughness: 'quick' });
  const a = taskModelChoice(p, getTask(t.id)!, role, 'codex');
  assert.deepEqual([a.model, a.effort], ['gpt-6.2-astra', 'low']);
  // One axis rated: the other follows the role.
  updateTask(t.id, { intelligence: null, thoroughness: 'thorough' });
  const half = taskModelChoice(p, getTask(t.id)!, role, 'claude');
  assert.deepEqual([half.model, half.effort, half.modelFrom, half.effortFrom], ['sonnet', 'high', 'plexus', 'rating']);
});

test('priority: task override, role setting, rating, coordinator setting (solo only), role default, CLI default', () => {
  const p = project();
  const withCoord = { ...p, settings: { ...p.settings, coordinatorModels: { claude: 'fable' } } };
  const solo = createTask(p.id, { title: 'x', role: 'solo', kind: 'solo' });
  const role = getRole('solo');
  assert.deepEqual([taskModelChoice(withCoord, solo, role, 'claude').model, taskModelChoice(withCoord, solo, role, 'claude').modelFrom], ['fable', 'coordinator']);
  assert.equal(taskModelChoice(p, solo, role, 'claude').model, 'opus');
  updateTask(solo.id, { intelligence: 'standard' });
  const rated = () => getTask(solo.id)!;
  assert.equal(taskModelChoice(withCoord, rated(), role, 'claude').model, 'sonnet');
  assert.equal(taskModelChoice(withCoord, rated(), { ...role, models: { claude: 'haiku' } }, 'claude').modelFrom, 'role');
  updateTask(solo.id, { models: { claude: 'opus' } });
  assert.equal(taskModelChoice(withCoord, rated(), { ...role, models: { claude: 'haiku' } }, 'claude').modelFrom, 'task');
  const build = createTask(p.id, { title: 'x', role: 'implementer', kind: 'build' });
  assert.equal(taskModelChoice(withCoord, build, getRole('implementer'), 'claude').model, 'sonnet', 'the coordinator setting is for single agents');
  assert.equal(taskModelChoice(p, build, getRole('implementer'), 'mock').modelFrom, 'default', 'no mapping for mock');
  // Merging single-agent work stays on that agent's model.
  const merge = createTask(p.id, { title: 'm', role: 'integrator', kind: 'integrate', parentId: createTask(p.id, { title: 'y', role: 'solo', kind: 'solo' }).id });
  assert.equal(taskModelChoice(withCoord, merge, getRole('integrator'), 'claude').model, 'fable');
  assert.equal(taskModelChoice(p, merge, getRole('integrator'), 'claude').model, 'opus');
});

test('mapping: a model the account lacks, an unsupported effort, a model without efforts, an empty setting', () => {
  // Nearest level, the higher one first; a full id counts as its alias.
  assert.equal(modelForLevel('claude', 'basic', [m('opus'), m('sonnet')]).value, 'sonnet');
  assert.equal(modelForLevel('claude', 'standard', [m('opus'), m('haiku')]).value, 'opus');
  assert.equal(modelForLevel('claude', 'advanced', [m('sonnet'), m('haiku')]).value, 'sonnet');
  assert.match(modelForLevel('claude', 'advanced', [m('sonnet')]).notes[0], /"opus" \(advanced\) is not offered/);
  assert.deepEqual(modelForLevel('claude', 'standard', [m('other')]).value, undefined);
  assert.deepEqual(modelForLevel('claude', 'standard', null), { value: 'sonnet', notes: [] });
  // Thorough work on a model without an effort setting climbs; other work stays.
  const noEffort = [m('opus'), m('sonnet'), m('haiku', [])];
  assert.equal(modelForLevel('claude', 'basic', noEffort, true).value, 'sonnet');
  assert.equal(modelForLevel('claude', 'basic', noEffort, false).value, 'haiku');
  assert.equal(effortForLevel('claude', 'quick', 'haiku', noEffort).value, undefined);
  // Nearest supported effort, the higher of two equals.
  assert.equal(effortForLevel('claude', 'normal', 'z', [m('z', ['low', 'high'])]).value, 'high');
  assert.equal(effortForLevel('claude', 'thorough', 'z', [m('z', ['low', 'medium'])]).value, 'medium');
  assert.equal(sameModel(CLAUDE as any, 'opus', 'claude-opus-5-5'), true);
  assert.equal(sameModel(CLAUDE as any, null, 'opus'), true, 'the CLI default');
  assert.equal(sameModel(CLAUDE as any, 'sonnet', 'opus'), false);
  // Settings → Models: takes effect at once; empty leaves it to the CLI.
  updateConfig({ claudeModelStandard: 'sonnet-next', codexModelAdvanced: '', codexEffortThorough: 'xhigh' });
  assert.equal(modelForLevel('claude', 'standard', null).value, 'sonnet-next');
  assert.equal(modelForLevel('codex', 'advanced', [m('gpt-6.2-astra')]).value, undefined);
  assert.equal(effortForLevel('codex', 'thorough', undefined, null).value, 'xhigh');
  updateConfig({ claudeModelStandard: null, codexModelAdvanced: null, codexEffortThorough: null });
  assert.equal(appConfig().codexModelAdvanced, 'gpt-6.2-astra');
});

test('role files from before ratings: seeded values make way, the user\'s own stay, and nothing is rewritten twice', () => {
  const f = join(paths.roles, 'solo.json'), coord = readFileSync(join(paths.roles, 'coordinator.json'), 'utf8');
  const old = { ...JSON.parse(readFileSync(f, 'utf8')), models: { claude: 'opus', codex: 'my-model' }, efforts: { claude: 'high' } };
  delete old.intelligence; delete old.thoroughness;
  writeFileSync(f, JSON.stringify(old));
  seedRoles();
  let r = getRole('solo');
  assert.deepEqual([r.models, r.efforts, r.intelligence, r.thoroughness], [{ codex: 'my-model' }, { claude: 'high' }, 'advanced', 'normal']);
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), models: { claude: 'opus' } }));
  seedRoles();
  assert.deepEqual(getRole('solo').models, { claude: 'opus' }, 'chosen after the upgrade: kept');
  writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, 'utf8')), models: {}, efforts: {} }));
  assert.equal(readFileSync(join(paths.roles, 'coordinator.json'), 'utf8'), coord, 'the coordinator keeps its own settings');
  for (const d of defaultRoles()) if (d.name !== 'coordinator') assert.ok(d.intelligence && d.thoroughness, d.name);
});

test('plans and lead decisions carry ratings; a wrong value never rejects the result', () => {
  const p = project();
  const plan = createTask(p.id, { title: 'Plan', role: 'planner', kind: 'plan' });
  const r = AgentResultSchema.parse({ tasks: [
    { title: 'A', intelligence: 'advanced', thoroughness: 'quick', rating_reason: 'trade-off' },
    { title: 'B', intelligence: 'genius', thoroughness: 7 }, { title: 'C' }] });
  const [a, b, c] = createPlannedTasks(p, plan, r.tasks!).map(t => getTask(t.id)!);
  assert.deepEqual([a.intelligence, a.thoroughness, a.ratingReason], ['advanced', 'quick', 'trade-off']);
  assert.deepEqual([b.intelligence, b.thoroughness, c.intelligence], [null, null, null]);

  const q = createRequest(p.id, { title: 'R' });
  setCharter(q.id, { objective: 'o', doneWhen: ['d'] }, 'user');
  const lead = planRequest(p.id, q.id);
  const work = createTask(p.id, { title: 'W', description: 'keep', role: 'implementer', kind: 'build', requestId: q.id });
  updateTask(lead.id, { status: 'done' });
  const check = createTask(p.id, { title: 'Check', role: 'lead', kind: 'checkpoint', requestId: q.id });
  finishLead(p, check, AgentResultSchema.parse({ lead: { decision: 'adjust', reason: 'harder', update_tasks: [{ id: `T${work.seq}`, intelligence: 'advanced' }] } }));
  assert.deepEqual([getTask(work.id)!.intelligence, getTask(work.id)!.description], ['advanced', 'keep']);
});

test('the rating guide reaches the agents that create tasks, and names no model or provider', () => {
  const p = project(), acc = getAccount('c1')!;
  const system = (kind: any, role: string) => buildTaskParts(p, createTask(p.id, { title: 'x', role, kind }), getRole(role), acc, '', []).system;
  for (const [kind, role] of [['plan', 'planner'], ['architect', 'architect'], ['checkpoint', 'lead']] as const) assert.match(system(kind, role), /# RATING TASKS/);
  assert.doesNotMatch(system('build', 'implementer'), /# RATING TASKS/);
  assert.match(buildCoordinatorSystem(p, getRole('coordinator')), /# RATING TASKS[\s\S]*assign_provider/);
  assert.doesNotMatch(modelPolicy(), /opus|sonnet|haiku|gpt|claude|codex/i);
});

test('coordinator: ratings and provider on its actions, re-rating, and clear errors', () => {
  const p = project();
  act(p, { type: 'add_task', title: 'A', intelligence: 'basic', thoroughness: 'thorough', rating_reason: 'sweep', provider: 'Claude' });
  assert.deepEqual([last(p).intelligence, last(p).thoroughness, last(p).ratingReason, last(p).requestedProvider], ['basic', 'thorough', 'sweep', 'claude']);
  act(p, { type: 'solo_task', title: 'S', size: 'small' });
  assert.deepEqual([last(p).intelligence, last(p).models], ['standard', {}]);
  const t = last(p), count = listTasks(p.id).length;
  assert.match(act(p, { type: 'assign_provider', task_id: t.id, provider: 'codex' }), /runs only on codex/);
  assert.equal(getTask(t.id)!.requestedProvider, 'codex');
  assert.match(act(p, { type: 'assign_account', task_id: t.id, account: 'c1' }), /c1 is a claude account, but codex was requested/);
  assert.equal(getTask(t.id)!.pinnedAccountId, null);
  act(p, { type: 'assign_provider', task_id: t.id, provider: 'auto' });
  assert.equal(getTask(t.id)!.requestedProvider, null);
  act(p, { type: 'update_task', task_id: t.id, thoroughness: 'thorough' });
  assert.deepEqual([getTask(t.id)!.thoroughness, getTask(t.id)!.intelligence], ['thorough', 'standard']);
  assert.match(act(p, { type: 'solo_task', title: 'X', provider: 'gemini', request: 'new' }), /unknown provider/);
  assert.match(act(p, { type: 'solo_task', title: 'X', provider: 'mock' }), /no enabled mock account/);
  assert.match(act(p, { type: 'solo_task', title: 'X', provider: 'codex', account: 'c1' }), /c1 is a claude account/);
  assert.equal(listTasks(p.id).length, count, 'nothing was created');
});

test('a requested provider is binding: before the role\'s preference and onlyListed, and it waits instead of moving', () => {
  const acct = (id: string, provider: string, extra: any = {}) => ({ id, provider, label: id, home: '', enabled: true, priority: 10, maxConcurrency: 1, state: 'ok', cooldownUntil: null, quota: null, running: 0, ...extra });
  const p = { ...project(), settings: { ...DEFAULT_PROJECT_SETTINGS } };
  const t = createTask(p.id, { title: 'x', role: 'implementer', kind: 'build', choice: { requestedProvider: 'claude' } });
  assert.equal(pickAccount(p, t, [acct('x1', 'codex'), acct('c1', 'claude')] as any)?.id, 'c1');
  const out = { state: 'limited', cooldownUntil: new Date(Date.now() + 60_000).toISOString() };
  assert.equal(pickAccount(p, t, [acct('x1', 'codex'), acct('c1', 'claude', out)] as any), null);
  assert.equal(pickAccount(p, { ...t, requestedProvider: null }, [acct('x1', 'codex'), acct('c1', 'claude', out)] as any)?.id, 'x1');
  assert.equal(pickAccount(p, { ...t, requestedProvider: 'codex', pinnedAccountId: 'c1' }, [acct('x1', 'codex'), acct('c1', 'claude')] as any)?.id, 'x1');
  // Its conversation on another provider does not hold it back.
  const held = { ...t, status: 'interrupted', cliSessionId: 's', cliAccountId: 'x1', cliCtxTokens: 10, cliUsedAt: now() } as any;
  assert.equal(waitsForQuotaReset(held, [acct('x1', 'codex', out)] as any), false);
  assert.equal(waitsForQuotaReset({ ...held, requestedProvider: 'codex' }, [acct('x1', 'codex', out)] as any), true);
});

test('fixes and continuations carry the choice; a conversation is resumed only on its own model', () => {
  const p = project();
  const build = createTask(p.id, { title: 'b', role: 'implementer', kind: 'build', choice: { thoroughness: 'thorough', requestedProvider: 'claude' } });
  assert.deepEqual([carriedChoice(build).intelligence, carriedChoice(build).thoroughness, carriedChoice(build).requestedProvider], ['standard', 'thorough', 'claude']);
  const solo = createTask(p.id, { title: 's', role: 'solo', kind: 'solo' });
  assert.equal(carriedChoice(solo).intelligence, null, 'unrated single-agent work keeps following the coordinator');

  rememberModels('c1', CLAUDE as any);
  updateTask(build.id, { cliSessionId: 'sess', cliAccountId: 'c1', cliCtxTokens: 1000, cliUsedAt: now() });
  setRunModel(startRun(build.id, 'c1', 'x.log'), 'sonnet', 'medium');
  const run = startRun(build.id, 'c1', 'x.log'), t = getTask(build.id)!, a = getAccount('c1')!;
  assert.equal(resumableSession(mustProject(p.id), t, a, { id: run, model: 'sonnet', models: CLAUDE as any }), 'sess');
  assert.equal(resumableSession(mustProject(p.id), t, a, { id: run, model: 'opus', models: CLAUDE as any }), undefined);
});
