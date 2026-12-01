import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CoordinatorAction } from '../shared/types.ts';
import { listSkills, parseFrontmatter } from './skills.ts';
import { mustProject, postMessage } from './projects.ts';
import { applyActions, compactChat, clearChat, chatContext, statusDigest } from './coordinator.ts';
import { orchestrator } from './orchestrator.ts';
import { findTask } from './tasks.ts';

export type ChatCommandInput = { name: string; args?: string };
export type ChatCommand = { name: string; kind: 'ui' | 'control' | 'context' | 'skill' | 'template'; description: string; argHint: string; args?: 'task' | 'request' | 'text' };
type Entry = ChatCommand & { body?: string; agent?: boolean };
const builtins: Entry[] = [
  ...['new', 'model', 'attach', 'help'].map(name => ({ name, kind: 'ui' as const, description: `${name[0].toUpperCase()}${name.slice(1)}`, argHint: '', agent: true })),
  ...['pause', 'resume', 'stop'].map(name => ({ name, kind: 'control' as const, description: `${name} project`, argHint: '' })),
  { name: 'task', kind: 'control', description: 'Create a task', argHint: '<instructions>', args: 'text' },
  { name: 'cancel', kind: 'control', description: 'Cancel a task', argHint: '<task>', args: 'task', agent: true },
  ...['verify', 'accept'].map(name => ({ name, kind: 'control' as const, description: `${name} Request`, argHint: '<request>', args: 'request' as const })),
  { name: 'compact', kind: 'context', description: 'Summarize chat and start a fresh provider session', argHint: '[focus]', args: 'text' },
  { name: 'clear', kind: 'context', description: 'Start a fresh chat context', argHint: '' },
  { name: 'context', kind: 'context', description: 'Show context usage', argHint: '', agent: true },
  // Answered by Plexus from its own state, without a model call (a status question costs the coordinator a whole turn).
  { name: 'status', kind: 'context', description: 'Show tasks, accounts and recent events (no model call)', argHint: '' },
  ...['plan', 'review', 'fix'].map(name => ({ name, kind: 'template' as const, description: `${name} the requested work`, argHint: '<instructions>', args: 'text' as const, body: `${name[0].toUpperCase()}${name.slice(1)} the following work:\n\n$ARGUMENTS`, agent: true })),
];

function entries(projectId: string): Entry[] {
  const project = mustProject(projectId);
  const out = [...builtins];
  const add = (e: Entry) => { if (!out.some(x => x.name === e.name)) out.push(e); };
  for (const s of listSkills().filter(s => s.enabled)) add({ name: s.name, kind: 'skill', description: s.description, argHint: '<instructions>', args: 'text', agent: true });
  const dir = join(project.path, '.plexus', 'commands');
  if (existsSync(dir)) for (const file of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!file.isFile() || !/^[a-z0-9][a-z0-9-]*\.md$/.test(file.name)) continue;
    const md = readFileSync(join(dir, file.name), 'utf8');
    const fm = parseFrontmatter(md);
    add({ name: file.name.slice(0, -3), kind: 'template', description: fm.description ?? '', argHint: fm['argument-hint'] ?? '', args: 'text', body: md.replace(/^---\r?\n[\s\S]*?\r?\n---\s*/, ''), agent: true });
  }
  return out;
}

export function listChatCommands(projectId: string, scope: 'coordinator' | 'agent'): ChatCommand[] {
  return entries(projectId).filter(x => scope !== 'agent' || x.agent).map(({ body, agent, ...e }) => e);
}

export function resolveChatCommand(projectId: string, scope: 'coordinator' | 'agent', input: ChatCommandInput) {
  if (!input || typeof input.name !== 'string' || (input.args !== undefined && typeof input.args !== 'string')) throw new Error('invalid chat command');
  const e = entries(projectId).find(e => e.name === input.name && (scope !== 'agent' || e.agent));
  if (!e) throw new Error(`unknown ${scope} command /${input.name}`);
  const args = input.args?.trim() ?? '';
  if ((e.name === 'task' || e.kind === 'skill') && !args) throw new Error(`/${e.name} requires instructions`);
  return { command: { name: e.name, args }, kind: e.kind, text: e.kind === 'template' ? e.body!.replaceAll('$ARGUMENTS', () => args) : args, skills: e.kind === 'skill' ? [e.name] : [] };
}
export type ResolvedChatCommand = ReturnType<typeof resolveChatCommand>;

export async function dispatchChatCommand(projectId: string, sessionId: string, resolved: ResolvedChatCommand, taskId?: string): Promise<boolean> {
  const { command: { name, args }, kind } = resolved;
  if (kind === 'template' || kind === 'skill') return false;
  let result: string;
  if (kind === 'ui') result = `/${name} is handled by the chat interface.`;
  else if (name === 'compact') { await compactChat(projectId, sessionId, args); return true; }
  else if (name === 'clear') { clearChat(projectId, sessionId); return true; }
  else if (name === 'context') {
    const ctx = chatContext(projectId, sessionId);
    result = taskId ? `Agent context: ${findTask(projectId, taskId)!.cliCtxTokens ?? 0} tokens.` : `Chat context: ${ctx.lastCtx} / ${ctx.maxTokens} tokens.`;
  }
  else if (name === 'status') {
    const p = mustProject(projectId);
    const d = statusDigest(projectId, null, sessionId);
    result = [`${p.name} · ${p.status} · phase ${p.phase} · ${d.counts}`, d.requests && `Requests\n${d.requests}`,
      `Tasks\n${d.tasks}`, `Accounts\n${d.accounts}`, `Recent events\n${d.events}`].filter(Boolean).join('\n\n');
  }
  else {
    let action: CoordinatorAction;
    if (name === 'cancel') {
      const task = findTask(projectId, args || taskId || '');
      if (!task || task.projectId !== projectId) throw new Error(`unknown task ${args}`);
      orchestrator.cancelTask(task.id);
      result = `Cancelled T${task.seq}.`;
    } else {
      if (['pause', 'resume', 'stop'].includes(name)) action = { type: name } as CoordinatorAction;
      else if (name === 'task') action = { type: 'add_task', title: args.split('\n')[0].slice(0, 120), description: args, role: 'implementer', depends_on: [] };
      else if (name === 'verify' || name === 'accept') {
        if (!args) throw new Error(`/${name} requires a Request`);
        action = { type: name === 'verify' ? 'verify_request' : 'accept_request', request: args };
      } else throw new Error(`unsupported command /${name}`);
      result = applyActions(projectId, [action], 'user', sessionId).join('\n');
    }
  }
  postMessage(projectId, 'system', result, { command: resolved.command, ...(taskId ? { taskId } : {}) }, sessionId);
  return true;
}
