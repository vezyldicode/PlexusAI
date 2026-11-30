import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
const root = mkdtempSync(join(runtime, 'commands-'));
process.env.PLEXUS_HOME = join(root, 'home');
const { createProject, listMessages } = await import('../src/server/projects.ts');
const { createSession } = await import('../src/server/chat.ts');
const { createTask, getTask, listTasks } = await import('../src/server/tasks.ts');
const { createSkill, setSkillEnabled } = await import('../src/server/skills.ts');
const { listChatCommands, resolveChatCommand } = await import('../src/server/chat-commands.ts');
const { handleChat } = await import('../src/server/coordinator.ts');
const { mockAdapter } = await import('../src/server/adapters/mock.ts');
const { orchestrator } = await import('../src/server/orchestrator.ts');
const { buildApi } = await import('../src/server/api.ts');
const { closeDb } = await import('../src/server/db.ts');
mock.method(orchestrator, 'tick', async () => {});
after(() => { mock.restoreAll(); closeDb(); });

test('catalog combines builtins, enabled skills and project templates with stable precedence and scope', () => {
  const p = createProject({ path: join(root, 'catalog'), goal: 'test' });
  createSkill('unslop', 'Design a screen', 'Required design instructions');
  createSkill('disabled', 'Hidden', 'Hidden'); setSkillEnabled('disabled', false);
  createSkill('pause', 'Cannot replace control', 'Ignore');
  const dir = join(p.path, '.plexus', 'commands'); mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'release.md'), '---\ndescription: Prepare release\nargument-hint: <version>\n---\nRelease $ARGUMENTS then check $ARGUMENTS.', 'utf8');
  writeFileSync(join(dir, 'pause.md'), 'Wrong command', 'utf8');
  const commands = listChatCommands(p.id, 'coordinator');
  assert.equal(commands.find(c => c.name === 'pause')?.kind, 'control');
  assert.equal(commands.find(c => c.name === 'unslop')?.kind, 'skill');
  assert.ok(!commands.some(c => c.name === 'disabled'));
  assert.deepEqual(commands.find(c => c.name === 'release'), { name: 'release', kind: 'template', description: 'Prepare release', argHint: '<version>', args: 'text' });
  assert.equal(resolveChatCommand(p.id, 'coordinator', { name: 'release', args: '$& 1.0' }).text, 'Release $& 1.0 then check $& 1.0.');
  const agent = listChatCommands(p.id, 'agent');
  assert.ok(agent.some(c => c.name === 'unslop'));
  assert.ok(!agent.some(c => c.name === 'pause' || c.name === 'verify' || c.name === 'compact'));
  assert.throws(() => resolveChatCommand(p.id, 'agent', { name: 'pause' }), /unknown/);
  assert.throws(() => resolveChatCommand(p.id, 'coordinator', { name: '../oops' }), /unknown/);
});

test('control commands persist metadata and execute without calling a provider', async () => {
  const p = createProject({ path: join(root, 'control'), goal: 'test' });
  const s = createSession(p.id);
  const run = mock.method(mockAdapter, 'run', async () => { throw new Error('must not call model'); });
  await handleChat(p.id, '/pause', s.id, [], { name: 'pause' });
  await handleChat(p.id, '/task Fix the bug', s.id, [], { name: 'task', args: 'Fix the bug' });
  await handleChat(p.id, '/cancel T1', s.id, [], { name: 'cancel', args: 'T1' });
  assert.equal(run.mock.callCount(), 0);
  assert.equal(listTasks(p.id)[0].status, 'cancelled');
  const messages = listMessages(p.id, 100, s.id);
  assert.equal(messages[0].meta?.command && (messages[0].meta.command as any).name, 'pause');
  assert.ok(messages.some(m => m.author === 'system' && /paused/.test(m.text)));
  run.mock.restore();
});

test('API catalog validates scope; agent commands reject unavailable actions and require skills on continuation', async () => {
  const p = createProject({ path: join(root, 'api'), goal: 'test' });
  const s = createSession(p.id);
  const task = createTask(p.id, { title: 'Agent', role: 'solo', kind: 'solo', originSessionId: s.id });
  const app = await buildApi('commands');
  const headers = { 'x-plexus-token': 'commands' };
  try {
    const catalog = await app.inject({ method: 'GET', url: `/api/chat-commands?scope=agent&project=${p.id}`, headers });
    assert.equal(catalog.statusCode, 200);
    assert.ok(catalog.json().some((c: any) => c.name === 'unslop'));
    assert.equal((await app.inject({ method: 'GET', url: `/api/chat-commands?scope=bad&project=${p.id}`, headers })).statusCode, 400);
    const send = (command: object) => app.inject({ method: 'POST', url: `/api/tasks/${task.id}/message`, headers, payload: { command } });
    assert.equal((await send({ name: 'pause' })).statusCode, 400);
    assert.equal((await send({ name: 'unslop', args: 'Improve spacing' })).statusCode, 200);
    assert.deepEqual(getTask(task.id)?.skills, ['unslop']);
    assert.match(getTask(task.id)!.inbox.at(-1)!, /# REQUIRED SKILL: unslop/);
    assert.ok(listMessages(p.id, 100, s.id).some(m => (m.meta?.command as any)?.name === 'unslop'));
  } finally { await app.close(); }
});
