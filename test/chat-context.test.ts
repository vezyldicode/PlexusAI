import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { RunSpec } from '../src/server/adapters/types.ts';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
const root = mkdtempSync(join(runtime, 'chat-context-'));
process.env.PLEXUS_HOME = join(root, 'home');
const { chatHistory, chatContext, compactChat, clearChat, handleChat, applyActions, resolveProposal } = await import('../src/server/coordinator.ts');
const { createProject, postMessage, listMessages } = await import('../src/server/projects.ts');
const { createSession, setCliSession, setSessionCoordinator, mustSession } = await import('../src/server/chat.ts');
const { addAccount, applyClassification } = await import('../src/server/accounts.ts');
const { mockAdapter } = await import('../src/server/adapters/mock.ts');
const { closeDb } = await import('../src/server/db.ts');
const { seedRoles } = await import('../src/server/roles.ts');
const { updateConfig } = await import('../src/server/config.ts');
const { buildCoordinatorPrompt } = await import('../src/server/prompts.ts');
const { createSkill } = await import('../src/server/skills.ts');
const { listTasks } = await import('../src/server/tasks.ts');
const { orchestrator } = await import('../src/server/orchestrator.ts');
seedRoles();
const account = addAccount({ provider: 'mock', id: 'context-mock' });
let n = 0;
const chat = () => {
  applyClassification(account.id, { state: 'ok', reason: 'test reset', evidence: [] }, null);
  const project = createProject({ path: join(root, `p${++n}`), goal: 'Retain the entire conversation' });
  const session = createSession(project.id);
  setSessionCoordinator(session.id, { accountId: account.id, model: 'mock-large', effort: 'medium' });
  return { p: project, s: session };
};
const success = (text: string, sessionId = 'summary-cli') => ({
  exitCode: 0, finalText: text, classification: { state: 'ok' as const, reason: 'test', evidence: [] },
  quota: null, killedReason: null, usage: null, sessionId,
});
after(() => { mock.restoreAll(); closeDb(); });

test('compact summarizes on the same account/model, persists a summary, and replaces the CLI session', async () => {
  const { p, s } = chat();
  const first = postMessage(p.id, 'user', 'Keep the authentication decisions', null, s.id);
  postMessage(p.id, 'coordinator', 'Use server sessions', { cli: true, tokens: { lastCtx: 123000 } }, s.id);
  postMessage(p.id, 'system', 'Important new event', null, s.id);
  setCliSession(s.id, { sessionId: 'original-cli', accountId: account.id, syncedMessageId: first.id });
  const calls: RunSpec[] = [];
  const stub = mock.method(mockAdapter, 'run', async (spec: RunSpec) => { calls.push(spec); return success('Authentication: use server sessions. Keep the new event.'); });
  try {
    const summary = await compactChat(p.id, s.id, 'authentication');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].resumeId, 'original-cli');
    assert.equal(calls[0].account.id, account.id);
    assert.equal(calls[0].model, 'mock-large');
    assert.match(calls[0].prompt, /Focus: authentication/);
    assert.match(calls[0].prompt, /Important new event/);
    assert.equal(summary.meta?.kind, 'summary');
    assert.equal(summary.meta?.tokensBefore, 123000);
    assert.ok(Number(summary.meta?.tokensAfter) > 0);
    assert.equal(mustSession(s.id).cliSessionId, null);
    assert.deepEqual(chatHistory(p.id, s.id).map(m => m.id), [summary.id]);
    const follow = postMessage(p.id, 'user', 'Continue', null, s.id);
    assert.deepEqual(chatHistory(p.id, s.id).map(m => m.id), [summary.id, follow.id]);
  } finally { stub.mock.restore(); }
});

test('clear retains visible history but excludes it from later prompts and context reporting', () => {
  const { p, s } = chat();
  postMessage(p.id, 'user', 'Old sensitive context', null, s.id);
  postMessage(p.id, 'coordinator', 'Old answer', { tokens: { lastCtx: 100000 } }, s.id);
  setCliSession(s.id, { sessionId: 'old-cli', accountId: account.id, syncedMessageId: 0 });
  clearChat(p.id, s.id);
  assert.equal(mustSession(s.id).cliSessionId, null);
  assert.deepEqual(chatHistory(p.id, s.id), []);
  assert.equal(chatContext(p.id, s.id).lastCtx, 0);
  assert.equal(listMessages(p.id, 100, s.id).length, 3);
  const next = postMessage(p.id, 'user', 'A new beginning', null, s.id);
  assert.deepEqual(chatHistory(p.id, s.id).map(m => m.id), [next.id]);
});

test('automatic compaction starts a fresh CLI with the summary and preserves all later messages', async () => {
  const { p, s } = chat();
  updateConfig({ chatCtxMaxK: 10, chatHistoryMessages: 2 });
  const first = postMessage(p.id, 'user', 'Old request', null, s.id);
  postMessage(p.id, 'coordinator', 'Old answer', { cli: true, tokens: { lastCtx: 11000 } }, s.id);
  setCliSession(s.id, { sessionId: 'large-cli', accountId: account.id, syncedMessageId: first.id });
  const calls: RunSpec[] = [];
  const stub = mock.method(mockAdapter, 'run', async (spec: RunSpec) => {
    calls.push(spec);
    return calls.length === 1 ? success('Durable summary with exact prior decisions') : success('{"reply":"Continued","actions":[]}', 'fresh-cli');
  });
  try {
    await handleChat(p.id, 'Next request', s.id);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].resumeId, 'large-cli');
    assert.equal(calls[1].resumeId, undefined);
    assert.match(calls[1].prompt, /Durable summary with exact prior decisions/);
    assert.match(calls[1].prompt, /Next request/);
    assert.doesNotMatch(calls[1].prompt, /Old answer/);
    assert.equal(mustSession(s.id).cliSessionId, 'fresh-cli');
    for (let i = 0; i < 5; i++) postMessage(p.id, 'user', `Later message ${i}`, null, s.id);
    const prompt = buildCoordinatorPrompt(p, { tasks: '', accounts: '', events: '', counts: '{}' }, chatHistory(p.id, s.id), 'Current');
    assert.match(prompt, /Durable summary with exact prior decisions/);
    assert.match(prompt, /Later message 0/);
    assert.match(prompt, /Later message 4/);
  } finally { stub.mock.restore(); updateConfig({ chatCtxMaxK: null, chatHistoryMessages: null }); }
});

test('a failed summary keeps the old conversation and history intact', async () => {
  const { p, s } = chat();
  postMessage(p.id, 'user', 'Keep me', null, s.id);
  setCliSession(s.id, { sessionId: 'preserved-cli', accountId: account.id, syncedMessageId: 0 });
  const stub = mock.method(mockAdapter, 'run', async () => ({ ...success(''), classification: { state: 'transient' as const, reason: 'temporary outage', evidence: [] } }));
  try {
    await assert.rejects(compactChat(p.id, s.id), /temporary outage/);
    assert.equal(mustSession(s.id).cliSessionId, 'preserved-cli');
    assert.equal(chatHistory(p.id, s.id)[0].text, 'Keep me');
    assert.equal(listMessages(p.id, 100, s.id).some(m => m.meta?.kind === 'summary'), false);
  } finally { stub.mock.restore(); }
});

test('a required skill reaches the coordinator prompt, MCP actions, final actions and approved proposals', async () => {
  const { p, s } = chat();
  createSkill('context-skill', 'Required test skill', 'MANDATORY SKILL BODY: preserve the design direction.');
  const tick = mock.method(orchestrator, 'tick', async () => {});
  const stub = mock.method(mockAdapter, 'run', async (spec: RunSpec) => {
    assert.match(spec.prompt, /# REQUIRED SKILL: context-skill/);
    assert.match(spec.prompt, /MANDATORY SKILL BODY/);
    applyActions(p.id, [{ type: 'solo_task', title: 'From MCP', description: '' }], 'coordinator', s.id);
    return success(JSON.stringify({ reply: 'Done', actions: [{ type: 'add_task', title: 'From reply', description: '', role: 'implementer', depends_on: [] }],
      proposal: { summary: 'Follow up', actions: [{ type: 'solo_task', title: 'From proposal', description: '' }] } }));
  });
  try {
    await handleChat(p.id, '/context-skill Polish this', s.id, [], { name: 'context-skill', args: 'Polish this' });
    assert.deepEqual(listTasks(p.id).map(t => t.skills), [['context-skill'], ['context-skill']]);
    const reply = listMessages(p.id, 100, s.id).filter(m => m.author === 'coordinator').at(-1)!;
    resolveProposal(reply.id, true);
    assert.deepEqual(listTasks(p.id).at(-1)!.skills, ['context-skill']);
    const user = listMessages(p.id, 100, s.id).find(m => m.author === 'user')!;
    assert.deepEqual(user.meta?.command, { name: 'context-skill', args: 'Polish this' });
  } finally { stub.mock.restore(); tick.mock.restore(); }
});

test('expanded template instructions survive cold history replay', async () => {
  const { p, s } = chat();
  const calls: RunSpec[] = [];
  const stub = mock.method(mockAdapter, 'run', async (spec: RunSpec) => {
    calls.push(spec);
    return success('{"reply":"Done","actions":[]}');
  });
  try {
    await handleChat(p.id, '', s.id, [], { name: 'fix', args: 'Preserve the expanded requirements' });
    setCliSession(s.id, null);
    await handleChat(p.id, 'Continue', s.id);
    assert.match(calls[0].prompt, /Fix the following work:\n\nPreserve the expanded requirements/);
    assert.match(calls[1].prompt, /Fix the following work:\n\nPreserve the expanded requirements/);
    assert.equal(listMessages(p.id, 100, s.id).find(m => m.author === 'user')?.text, '/fix Preserve the expanded requirements');
  } finally { stub.mock.restore(); }
});
