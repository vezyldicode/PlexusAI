import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Account, ChatMessage, Project, Role, Task } from '../shared/types.ts';
import { appRoot, paths } from './paths.ts';
import { laneNotes, profileFor, PROFILES, projectContext, requestSection } from './context.ts';
import { getRequest } from './requests.ts';
import { readDecisions, readMemory } from './projects.ts';
import { directivesChangedAt, directivesFor, readerOf } from './directives.ts';
import { getTask, isUserFollowUp, shortId } from './tasks.ts';
import { autoCommit, baseRef } from './checkout.ts';
import { requiredSkillPrompt } from './skills.ts';
import { modelPolicy } from './levels.ts';

export const TASK_DIR = '.plexus-task';
export const RESULT_FILE = `${TASK_DIR}/result.json`;
export const PROGRESS_FILE = `${TASK_DIR}/progress.md`;
/** The output contract, also kept as a file: a compacted conversation loses the exact schema of the first prompt. */
export const CONTRACT_FILE = `${TASK_DIR}/contract.md`;

const base = () => readFileSync(join(appRoot, 'defaults', 'base.md'), 'utf8');
const head = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '\n…(truncated)' : s);

const COMMON_FIELDS = `  "status": "done" | "partial" | "blocked" | "failed",
  "summary": "what you did, in 2-6 sentences",
  "decisions": [{ "title": "...", "decision": "...", "rationale": "...", "paths": ["files it concerns"], "ac_ids": ["AC3"] }],
  "issues": ["problems found that are not fixed"],
  "questions": [{ "question": "...", "default_answer": "the assumption you used" }],
  "follow_up_tasks": [{ "title": "...", "description": "...", "role": "implementer", "acceptance": ["..."], "paths": ["files or directories it will change"], "ac_ids": ["AC3"] }]`;

const PLAN_TASKS = `  "tasks": [{ "key": "auth-api", "title": "...", "description": "...", "role": "implementer", "depends_on": ["db-schema"], "follows": [], "acceptance": ["..."], "paths": ["src/auth/", "test/auth.test.ts"], "ac_ids": ["AC3", "AC7"], "intelligence": "standard", "thoroughness": "normal", "rating_reason": "..." }]
  (ac_ids: the acceptance criteria each task serves; the task's agent sees only those criteria)`;
const EVALUATION = `  "evaluation": { "complete": false, "criteria": [{ "id": "AC1", "pass": true, "evidence": "..." }], "report": "markdown" }
  (pass: true | false | "blocked". "blocked" = cannot be checked here: a dependency or tool that may not be installed, a
   GUI/hardware/account a person must use, or a decision only the user can make; add "needs": "environment" | "human" |
   "decision". Blocked criteria are never retried by agents; the user is asked. Use false only for what code can fix.)`;
const CODEMAP = `  "codemap": "markdown, at most ~60 lines: modules and what they do, entry points, where tests live and how to run them; omit when the code map you were given is still right"`;

const KIND_FIELDS: Partial<Record<Task['kind'], string>> = {
  ingest: `  "docs_check": { "sufficient": true, "questions": ["what to ask the user when the docs are not enough (then omit everything below)"] },
  "execution": { "mode": "single" | "team", "reason": "one sentence" },
  "project_brief": "markdown",
  "project_summary": "the brief in at most ~1200 characters: purpose, main features, stack constraints (most agents only read this)",
  "acceptance_criteria": [{ "id": "AC1", "criterion": "...", "verify": "how to check" }],
${CODEMAP}`,
  plan: PLAN_TASKS,
  checkpoint: `  "lead": { "decision": "continue" | "adjust" | "escalate", "update_tasks": [{"id":"T50","description":"...","intelligence":"advanced","thoroughness":"normal","rating_reason":"..."}], "cancel_tasks": ["T51"], "add_tasks": [{"key":"next","title":"...","description":"...","role":"implementer","depends_on":[],"follows":[],"acceptance":[],"paths":[],"ac_ids":["D1"],"intelligence":"standard","thoroughness":"normal","rating_reason":"..."}], "messages": [{"id":"T52","text":"..."}], "reason": "..." }`,
  architect: `${PLAN_TASKS},\n${CODEMAP}`,
  compact: `  "decisions_digest": [{ "title": "...", "decision": "...", "rationale": "...", "paths": ["..."], "ac_ids": ["..."] }]`,
  review: `  "review": { "verdict": "approve" | "changes_requested", "comments": ["file:line — what to change"] }`,
  evaluate: EVALUATION,
  solo: `${EVALUATION},
${CODEMAP},
  "escalate": null | { "reason": "why the rest needs a team (only when the work splits into large independent parts)" }`,
};

function outputContract(t: Pick<Task, 'kind' | 'requestId'>): string {
  const extra = t.kind === 'evaluate' && t.requestId ? EVALUATION.replace('"AC1"', '"D1"') :
    t.kind === 'plan' && t.requestId ? `${PLAN_TASKS}\nUse D1..Dn for ac_ids. Escalate instead of planning unsafe work with:\n${KIND_FIELDS.checkpoint}` : KIND_FIELDS[t.kind];
  // The result travels in the final reply only: writing it to a file as well cost a whole model call on the full context
  // per task, and the JSON twice in output tokens (docs/11-token-and-time-waste-audit.md). RESULT_FILE is still read
  // when an agent writes it.
  return `# OUTPUT CONTRACT
When finished, end your final reply with this JSON object in a \`\`\`json block (no file needed; Plexus reads your reply):
{
${COMMON_FIELDS}${extra ? ',\n' + extra : ''}
}
Omit empty arrays if you like. Keep these exact field names and types. A copy of this contract is in
\`${CONTRACT_FILE}\`: if your context was compacted, read that file again before you finish.`;
}

/** Text of the contract file written into the worktree (see CONTRACT_FILE). */
export const contractText = (t: Task): string => `${outputContract(t)}\n${DECISION_SCOPE}\n`;

function taskSection(p: Project, t: Task): string {
  const parts = [`# TASK ${shortId(t)}: ${t.title}`, `- kind: ${t.kind}\n- role: ${t.role}\n- main branch: ${baseRef(p)}${t.branch ? `\n- your branch: ${t.branch}` : ''}`];
  if (t.description) parts.push(`## Description\n${t.description}`);
  if (t.acceptance.length) parts.push(`## Done when\n${t.acceptance.map(a => `- ${a}`).join('\n')}`);
  const parent = t.parentId ? getTask(t.parentId) : null;
  if (t.kind === 'plan') {
    const notes = readMemory(p, 'planning-notes.md').trim();
    if (notes) parts.push(`## Suggestions from earlier agents (consider them; you decide the final plan)
${head(notes, 6_000)}`);
  }
  if (t.kind === 'review' && parent) {
    parts.push(`## Change under review\nTask ${shortId(parent)}: ${parent.title}\n${parent.description}\n\nAuthor's summary: ${parent.result?.summary ?? '(none)'}\nreview_cycle: ${t.reviewCycles}`);
  }
  if (t.kind === 'fix' && parent) {
    const comments = parent.kind === 'review' ? parent.result?.review?.comments ?? [] : [];
    parts.push(`## Review comments to address\n${comments.map(c => `- ${c}`).join('\n') || '(see description)'}`);
  }
  return parts.join('\n\n');
}

/** Messages for the agent from the coordinator or the user (delivered once, at the start of the run). */
function inboxSection(t: Task): string {
  return t.inbox.length ? `## Messages for you from the coordinator / user (follow them; they override earlier instructions)\n${t.inbox.map(m => `- ${m}`).join('\n')}` : '';
}

function continuationSection(t: Task, account: Account, progress: string): string {
  if (t.attempts === 0 && !progress.trim()) return '';
  return `# CONTINUATION
This task was started before (attempt ${t.attempts + 1}). Previous attempts may have been interrupted (quota, crash, timeout)
or failed: ${t.error ?? 'no error recorded'}.
Before doing anything: read \`${PROGRESS_FILE}\`, \`git log --oneline -20\` and \`git status\` to see what is already done,
then continue from there. Do not redo finished work. You are now running as account ${account.id}.

## Current ${PROGRESS_FILE}
${head(progress, 6_000) || '(empty)'}`;
}

/** What Plexus prepared for a run besides the task: code it read for the agent, and the checks it runs afterwards. */
export interface TaskExtras { pack?: string; checks?: string[] }

/** The code the coordinator pointed at, read by Plexus (no tool calls, and no chat carried along). */
function packSection(x: TaskExtras): string {
  return x.pack ? `# CODE CONTEXT (read for you by Plexus from your branch; line numbers are not part of the files)
The coordinator found that this work concerns the code below. Do not read these lines again; read more only where needed.

${x.pack}` : '';
}

/** The checks Plexus runs when the agent finishes: it runs them in full, so the agent does not. */
function checksSection(x: TaskExtras): string {
  return x.checks?.length ? `## Checks Plexus runs after you finish
When you end your turn, Plexus runs these itself and sends you any failure to fix in this conversation:
${x.checks.map(c => `- \`${c}\``).join('\n')}
So do not run them in full yourself: run only the tests for what you changed (one test file, a filter), then finish.` : '';
}

const DECISION_SCOPE = `In \`decisions\`, give \`paths\` and/or \`ac_ids\` when a decision only concerns some files or criteria: agents see the full text of a decision only when it concerns their task.`;

const metaBlock = (role: Role, t: Task) => `<!-- plexus-meta\nrole: ${role.name}\nkind: ${t.kind}\ntask_id: ${shortId(t)}\nresult_file: ${RESULT_FILE}\n-->`;

/**
 * A task prompt in two parts. `system` (rules and role) is the same for every task of a role, so it goes into the CLI's
 * system prompt where it is cached across tasks (Claude: --append-system-prompt-file); providers without that get it
 * at the head of the prompt. `prompt`: project context, then the task-specific parts, the meta block last.
 */
export function buildTaskParts(p: Project, t: Task, role: Role, account: Account, progress: string, skills: string[], extras: TaskExtras = {}): { system: string; prompt: string } {
  const ctx = projectContext(p, profileFor(t), t);
  const scope = t.kind === 'evaluate' && t.requestId
    ? '\nFor this Request, grade only its numbered D criteria. Use the project goal and recorded decisions to check alignment. Describe conflicts, how to try the result, and limitations in the report.'
    : '';
  const rating = RATES_TASKS.has(t.kind) ? `\n\n${modelPolicy()}` : '';
  const system = `# RULES\n${base()}\n\n# YOUR ROLE: ${role.name}\n${role.instructions}${scope}${rating}`;
  const optionalSkills = skills.filter(name => !t.skills?.includes(name));
  const prompt = [
    ctx.shared,
    requestSection(t),
    optionalSkills.length ? `# SKILLS\nThese skills are installed in this repository; when one is relevant, read its \`.claude/skills/<name>/SKILL.md\` (or \`.agents/skills/<name>/SKILL.md\`) and follow it: ${optionalSkills.join(', ')}` : '',
    requiredSkillPrompt(t.skills ?? []),
    ctx.task ? `# PROJECT CONTEXT FOR THIS TASK\n${ctx.task}` : '',
    laneNotes(p, t),
    packSection(extras),
    taskSection(p, t),
    checksSection(extras),
    inboxSection(t),
    continuationSection(t, account, progress),
    `${outputContract(t)}\n${DECISION_SCOPE}`,
    metaBlock(role, t),
  ].filter(Boolean).join('\n\n');
  return { system, prompt };
}

/** The kinds whose result creates planned tasks: they rate them. */
const RATES_TASKS = new Set<Task['kind']>(['plan', 'architect', 'checkpoint']);

/** The whole prompt as one text (system part first), for providers that take a single prompt and for tests. */
export function buildTaskPrompt(p: Project, t: Task, role: Role, account: Account, progress: string, skills: string[]): string {
  const { system, prompt } = buildTaskParts(p, t, role, account, progress, skills);
  return `${system}\n\n${prompt}`;
}

/** Decisions recorded after `since` (ISO time), the ones a resumed agent has not seen yet. */
/**
 * Directives in a resumed conversation: they are already in it, so they are sent again only when directives.md changed
 * since its last call, or when a new task continues the conversation (its role, and so its directives, may differ).
 */
function resumeDirectives(p: Project, t: Task): string {
  const changed = directivesChangedAt(p);
  const newTask = !!t.laneFrom && t.attempts === 0 && !t.error;
  if (!newTask && (!changed || (t.cliUsedAt && changed <= t.cliUsedAt))) return '';
  const mine = directivesFor(p, readerOf(t));
  if (!mine && !changed) return '';
  return `## Directives from the user (must be followed; this list replaces any earlier one)\n${mine || '(none for you now: earlier directives no longer apply)'}`;
}

/**
 * The Request section in a resumed conversation: sent again only when its charter changed since the conversation's last
 * call, or when a new task continues a conversation that worked for another Request (or for none).
 */
export function resumeRequest(t: Task): string {
  const r = t.requestId ? getRequest(t.requestId) : null;
  if (!r) return '';
  const prev = t.laneFrom && t.attempts === 0 && !t.error ? getTask(t.laneFrom) : null;
  const otherRequest = !!prev && prev.requestId !== t.requestId;
  const changed = !!r.charterAt && (!t.cliUsedAt || r.charterAt > t.cliUsedAt);
  if (!otherRequest && !changed) return '';
  return `${requestSection(t)}${changed && !otherRequest ? '\n\n(The charter of this Request changed: it replaces the one you saw before.)' : ''}`;
}

function newDecisions(p: Project, since: string | null): string {
  if (!since) return '';
  const fresh = readDecisions(p).filter(d => d.at && d.at > since);
  if (!fresh.length) return '';
  return `## Decisions recorded since your last step\n${head(fresh.map(d => `- ${d.title}: ${d.decision}`).join('\n'), 2_000)}`;
}

/**
 * Prompt for a run that continues the CLI conversation of an earlier attempt or task in the same worktree (same account):
 * rules, role and project context are already in that conversation, so only the new task, what changed in the project
 * memory, messages and the output contract are sent. This is what makes a fix after review, a retry, a gap round or a
 * follow-up given to the same agent cheap.
 */
export function buildResumePrompt(p: Project, t: Task, role: Role, progress: string, extras: TaskExtras = {}): string {
  const directives = resumeDirectives(p, t);
  const again = t.attempts > 0 || !!t.error;
  const how = again
    ? `The previous attempt ended early (${t.error ?? 'interrupted'}): check \`git status\` and \`${PROGRESS_FILE}\`, then continue without redoing finished work.`
    : t.laneFrom
      ? 'This is new work in the same worktree (re-created from the main branch, which now contains your earlier merged work). Do only what this step asks.'
      : 'Do only what this step asks.';
  // A message the user typed to a finished agent may be a question ("why so slow?"), not more work.
  const fromUser = isUserFollowUp(t)
    ? `\nThe user wrote the step below directly to you. If it is a question or a remark (about your work, its speed, a result)
rather than a request for more work, answer it in \`summary\` with status "done" and change nothing; do not pick up
unfinished earlier work unless the message asks for it.`
    : '';
  return [
    `# NEXT STEP IN THIS CONVERSATION\nYou are continuing in the same worktree and conversation as before, now as the ${role.name}. The rules, project\ncontext and your earlier work above still apply. ${how}${fromUser}`,
    t.kind === 'ingest' ? `## Goal (may have changed)\n${readMemory(p, 'goal.md') || p.goal || '(see documentation)'}` : '',
    directives,
    requiredSkillPrompt(t.skills ?? []),
    t.role === 'lead' ? requestSection(t) : resumeRequest(t),
    newDecisions(p, t.cliUsedAt),
    packSection(extras),
    taskSection(p, t),
    checksSection(extras),
    inboxSection(t),
    again && progress.trim() ? `## Current ${PROGRESS_FILE}\n${head(progress, 3_000)}` : '',
    `${outputContract(t)}\n${DECISION_SCOPE}`,
    metaBlock(role, t),
  ].filter(Boolean).join('\n\n');
}

/**
 * First prompt of a task that forks the coordinator's conversation: the coordinator already read the code and discussed
 * the request with the user, so the agent starts with that knowledge. Its rules and role were not in that conversation
 * (the coordinator has its own), so they come here, with the task and the output contract; the project context does not.
 */
export function buildForkPrompt(p: Project, t: Task, role: Role, system: string, extras: TaskExtras = {}): string {
  // The coordinator's directives are in the conversation above; an agent follows only its own (they replace those).
  const directives = directivesFor(p, readerOf(t));
  return [
    `# YOU ARE NOW THE AGENT DOING THE WORK
The conversation above was the coordinator's chat with the user. You continue it as a separate agent: you are no longer
the coordinator (its instructions in your system prompt no longer apply), your only plexus tool is plexus_plan (your
checklist), and your reply is not shown in the chat. You work in a new git worktree (the
current directory, branch ${t.branch ?? '(see TASK)'}, created from ${baseRef(p)}); the project folder you saw above is
not yours to edit. Use what you already learned above (files, causes, decisions) instead of searching again.`,
    system,
    requiredSkillPrompt(t.skills ?? []),
    `## Directives from the user for you (must be followed; they replace any directives in the conversation above)\n${directives || '(none)'}`,
    requestSection(t),
    packSection(extras),
    taskSection(p, t),
    checksSection(extras),
    inboxSection(t),
    `${outputContract(t)}\n${DECISION_SCOPE}`,
    metaBlock(role, t),
  ].filter(Boolean).join('\n\n');
}

/**
 * The turn Plexus sends when a run ended without a readable result: one short reply in the same conversation (its
 * context is cached), instead of a new attempt that would redo or re-check the work.
 */
export function buildResultPrompt(t: Task, role: Role): string {
  return `# RESULT MISSING
Your last reply did not end with the result JSON of the OUTPUT CONTRACT. Do no more work: reply now with only that JSON
object in a \`\`\`json block, describing the work you just did (read \`${CONTRACT_FILE}\` if you need the fields).

${metaBlock(role, t)}`;
}

/** The turn Plexus sends when its own checks fail after the agent finished: only the failures, in the same conversation. */
export function buildChecksFailedPrompt(t: Task, role: Role, failures: { command: string; summary: string }[], round: number, rounds: number): string {
  return `# CHECKS FAILED (round ${round} of ${rounds})
Plexus ran the project's checks on your work and these failed:

${failures.map(f => `## \`${f.command}\`\n\`\`\`\n${f.summary}\n\`\`\``).join('\n\n')}

Fix the cause (or, if a failure is not caused by your change and cannot be fixed within this task, say so in \`issues\`),
commit, and end your reply with the result JSON of the OUTPUT CONTRACT again. Plexus runs the checks again afterwards.

${metaBlock(role, t)}`;
}

/** The turn Plexus sends after stopping a run whose context was compacted too often: checkpoint, report, stop. */
export function buildCheckpointPrompt(t: Task, role: Role, compactions: number): string {
  const rest = t.kind === 'solo' ? ', or `escalate` when the rest splits into independent parts' : '';
  return `# STOP: CONTEXT BUDGET SPENT
Plexus stopped you: your context was compacted ${compactions} times in this run, so this work is larger than one session.
Do not start anything new. Now, in a few steps:
1. Make sure what you have is committed (finish or revert a half-done edit so the branch builds; run only the quick tests
   that cover what you changed).
2. Update \`${PROGRESS_FILE}\`: what is done, what is left, where you stopped.
3. End your reply with the result JSON of the OUTPUT CONTRACT (\`${CONTRACT_FILE}\`) with status "partial" (or "done" if
   it is in fact done): what you did, and the remaining work as \`follow_up_tasks\` (each a coherent slice with its
   files)${rest}.

${metaBlock(role, t)}`;
}

export interface StatusDigest { tasks: string; accounts: string; events: string; counts: string; requests?: string }

/** Ends every coordinator turn: the role says it once, but the long English prompt and tool output outweighed it there. */
const REPLY_LANGUAGE = `Write "reply" and the proposal summary in the language the user writes in: that of the USER MESSAGE above, or of their earlier messages when it is only a command or pasted text.`;

const COORDINATOR_META = `<!-- plexus-meta\nrole: coordinator\nkind: coordinator\ntask_id: chat\nresult_file: none\n-->`;
const statusSection = (p: Project, status: StatusDigest, title = 'STATUS') =>
  `# ${title}\nProject status: ${p.status} · phase: ${p.phase}\nTask counts: ${status.counts}${status.requests ? `\n\n## Requests\n${status.requests}` : ''}\n\n## Tasks\n${status.tasks}\n\n## Accounts\n${status.accounts}\n\n## Recent events\n${status.events}`;
const fmtMsg = (m: ChatMessage) => `[${m.author}] ${typeof m.meta?.expandedText === 'string' ? m.meta.expandedText : m.text}`;

/** Where things are and how the coordinator acts: with the plexus tools when the CLI loaded them, else with JSON actions. */
function coordinatorGuide(p: Project, tools: boolean): string {
  const where = `- Project folder (main checkout, branch ${p.mainBranch}): ${p.path}${autoCommit() ? '' : `
- Plexus never commits on the user's branches: finished work is merged on Plexus's internal base (${baseRef(p)}) and
  written into the project folder as uncommitted changes, which the user reviews and commits. In the project folder never
  run git commit, merge, rebase, reset, checkout, stash or push, unless the user asks you to in this chat.`}
- A commit you make keeps git's configured author (Plexus): add no Co-Authored-By or "Generated with" lines to its message.
- Task logs (prompt + agent stream, one file per run): ${join(paths.logs, p.id)}
- Task worktrees: ${join(paths.worktrees, p.id)} · project memory: ${join(p.path, '.plexus', 'memory')} (hand-off notes in handoff/)`;
  const how = tools
    ? `- Tools: read and edit files, run commands (git, tests), and plexus_status · plexus_task(id) · plexus_task_log(id, tail, grep) ·
  plexus_action(action) (any action under OUTPUT) · plexus_main_begin / plexus_main_commit(message: what you changed, follows?) ·
  plexus_workspace / plexus_workspace_merge(message, follows?) · plexus_plan(items): a checklist the user watches, for a request of
  several steps; send the whole list each time a step starts or finishes.
- Doing it yourself: plexus_main_begin first (it holds merges back so you never edit the main checkout while a task
  merges), edit, then plexus_main_commit. For a larger edit, plexus_workspace gives you your own worktree; finish with
  plexus_workspace_merge. Never edit files that a running task lists in its paths.
- Hand over the code you looked at: "context" on solo_task / add_task / continue_task lists files and line ranges
  ("src/a.ts:40-120"); Plexus reads them into the agent's prompt, so it neither explores again nor carries this chat.
  Without "context", a solo_task on your own Claude account continues a copy of this conversation while it is small, when
  its rating leads to your model; on another model it starts fresh, so give it "context".
- A question about an agent's work (what it did, why it is slow, a result) is answered by you from plexus_task and
  plexus_task_log; continue_task is for more work, never for a question.`
    : `- The plexus tools are not available in this run: act through the JSON actions under OUTPUT. You may still read files and logs.`;
  return `# HOW YOU WORK
${where}
${how}
- "Use Claude for this" (or Codex) means "provider" on the task action, or assign_provider for a task that exists: that task
  runs only there and waits when it cannot. Only when the user asks; never choose a provider yourself. It holds for that
  task (and its fixes and merges), not for later work.
- "Give X to account Y" means assign_account (or \`account\` on solo_task): which account runs a task is Plexus's job. Never
  put account or provider names in directives or task descriptions (agents read them as limits on their work); remove a
  wrong directive with remove_directive.
- Standing instructions: when the user says how things must be done from now on ("from now on", "always", "never",
  "every time", or corrects how you or the agents work), save it with add_directive in the same turn; a request for one
  piece of work is not a directive. Set "for": "coordinator" for how you yourself work with the user (e.g. propose a
  plan before changing code, ask before starting tasks, reply in some language): agents work alone and cannot ask, so
  such a rule must not reach them. "agents" or role names for how the work is done; "paths" when it only concerns some
  files. Omit "for" only when it really is for everyone. If it contradicts an existing directive, remove that one first.
  Say in your reply what you saved and for whom. Follow the directives that apply to you (tagged coordinator or untagged).`;
}

/**
 * The static part of the coordinator's instructions (role, how it works, output format). Sent as the CLI's system prompt
 * where it has one (the same text every turn, so it is cached), else at the head of the first prompt.
 */
export function buildCoordinatorSystem(p: Project, role: Role, tools = false): string {
  return [`# YOUR ROLE: coordinator\n${role.instructions.trimEnd()}`, coordinatorGuide(p, tools), modelPolicy(), coordinatorOutput(tools)].join('\n\n');
}

/**
 * A turn of a resumed CLI conversation: the project context and earlier chat are already in it, so send only what
 * changed since the last reply (status delta, new chat notices) and the new message.
 */
export function buildCoordinatorTurnPrompt(p: Project, status: StatusDigest, news: ChatMessage[], userText: string, tools = false): string {
  return [
    COORDINATOR_META,
    statusSection(p, status, 'STATUS (changes since your last reply)'),
    news.length ? `# NEW SINCE YOUR LAST REPLY\n${news.map(fmtMsg).join('\n')}` : '',
    `USER MESSAGE:\n${userText}\n---`,
    tools ? `Use the plexus tools only where the answer needs them; answer with the OUTPUT JSON as before. ${REPLY_LANGUAGE}` : `Answer with the OUTPUT JSON as before. ${REPLY_LANGUAGE}`,
  ].filter(Boolean).join('\n\n');
}

/** The first turn of a coordinator conversation: the variable part (context, status, chat); the rest is in the system prompt. */
export function buildCoordinatorPrompt(p: Project, status: StatusDigest, history: ChatMessage[], userText: string): string {
  const hist = history.map(fmtMsg).join('\n');
  const ctx = projectContext(p, PROFILES.coordinator, null);
  return [
    COORDINATOR_META,
    ctx.shared,
    ctx.task,
    statusSection(p, status),
    `# CHAT HISTORY\n${hist || '(empty)'}`,
    `USER MESSAGE:\n${userText}\n---`,
    `Answer with the JSON described under OUTPUT in your instructions. ${REPLY_LANGUAGE}`,
  ].filter(Boolean).join('\n\n');
}

/** The reply format and the actions, one per line (with the plexus tools any of them also goes through plexus_action). */
function coordinatorOutput(tools: boolean): string {
  return `# OUTPUT
When work depends on a file the user attached (a screenshot or design to match, a log, a spec, a data file...; see CHAT ATTACHMENTS), include its id in the task action's optional "attachments" array: the agent gets the file. Omit it only if the file merely selected an option and everything needed is fully written in the description. If unsure, include it.
## Requests
A Request groups work under a charter its agents read and is accepted as a whole. Decide it from what the user asked:
- A simple change the user fully specified, settled in one pass (one task or your own edit): no Request. Omit "request" (or "request":"none" in a chat that has a default); it stays under From chat.
- Work with real weight (several steps or tasks, a specific end goal to hold, agents to coordinate, or acceptance of the whole result): "request":"new" with a "charter" (a charter alone also creates one). Use plan_request when a lead should plan two or more tasks.
- A follow-up on earlier work (a fix because a task failed or came out wrong, or the user changing or extending what they just asked, e.g. "do not remove the button, move it" or "adjust the layout for it"): list the earlier tasks in "follows". Work with a Request joins it. Standalone work moves at once into a new Request together with the follow-up: give "request_title" and a "charter" for the user's goal as it stands now (the move, not the removal), not the first task's title. continue_task on standalone work groups the same way. A task's own review and fix cycle is not a follow-up.
- Unrelated work never joins a Request because it is in the same chat. Only a default the user picked (marked (default)) is joined by work without "follows"; unrelated simple work there uses "none".
- Your own edits follow the same rule: pass "follows" to plexus_main_commit / plexus_workspace_merge when the edit fixes or changes earlier tasks.
{"type":"plan_request","request":"R3"} → plan a chartered Request with a lead.
{"type":"resume_request","request":"R3"} → release a lead escalation after the user has answered; send_message to the lead also releases the hold and queues the answer.
Name new Requests in the language the user writes in, not English by default. A new Request takes "request_title", else the task title: write titles in the user's language, preserving technical names. Do not rename existing Requests when the language changes. set_session_request with "new" inherits the chat title, so keep that title in the user's language too.
solo_task/add_task/continue_task accept optional "request":"R3"|"new"|"none", "follows":["T15"] (earlier tasks whose results this work changes; list them when you know them, Plexus also links them from the files at merge), "request_title" and "charter". If work matches an open request from another session, ask the user before creating a task. A user message naming #R3 means request "R3". set_session_request makes a Request this chat's default (only when the user asks) and reopens it; continue_task always keeps the original task's request, ignoring "request".
solo_task/add_task/continue_task accept "intelligence", "thoroughness" and "rating_reason" (RATING TASKS): rate the work you create. They also accept "provider":"claude"|"codex", only when the user asked for it.
Every Request has a charter that each of its agents reads: "objective" (the end result the Request must reach), optional "brief" (instructions: scope, constraints, how it fits the project) and "done_when" (2-5 verifiable criteria). With "request":"new" (or when work creates a Request), add "charter":{"objective":"...","brief":"...","done_when":["..."]} to solo_task/add_task: write it from the user's words, in the user's language, aligned with the project goal, adding no scope of your own. A Request listed with "no charter" gets one with set_request_charter when the user's intent is clear. A charter marked "(by user)" was written by the user: never change it unless the user asks (then set "force": true). A Request made by grouping a follow-up needs a charter for the combined goal: send it with the follow-up, or set it right after with set_request_charter.
End with ONLY one JSON object (no prose after it):
{ "reply": "your answer to the user", "actions": [ ... ], "proposal": null | { "summary": "what will change and why", "actions": [ ... ] } }
"actions" are applied after your reply${tools ? '; do not repeat what you already did with the plexus tools' : ''}. Action types:
{"type":"pause"}
{"type":"stop"}
{"type":"resume"} → continues every unfinished pipeline task: only when the user wants the project itself to continue (with unfinished tasks, as a proposal); never to get a request done, which the other actions do while the project is paused, stopped or idle.
{"type":"solo_task","title":"short title in the user's language","description":"what to change, where (files, functions, the cause you found), and 2-5 checks that say it is done","account":"optional account id"} → ONE agent (own worktree, tests, self-review, merge) for work that still needs investigation or design; runs even when the project is idle, paused or finished. Checks are commands the repo already runs (build, typecheck, tests), never screenshots, demo data, a running server, new test infrastructure, data models or endpoints the request does not need. Work larger than one session: a first slice, and name the rest. Optional "context": ["src/a.ts:40-120", "src/b.ts"] (the code you read that it needs, at most 10, ranges rather than whole files).
{"type":"continue_task","task_id":"T5","instructions":"what to do next"} → more work for the agent that did T5, in its conversation and worktree.
{"type":"send_message","task_id":"T5","text":"..."} → delivered to that agent at the start of its next run.
{"type":"add_task","title":"short title in the user's language","description":"...","role":"implementer","depends_on":["T3"],"priority":50} → a team-pipeline task; role "implementer" (the default) for a clear, well-scoped change: it does exactly the described task, so name the files, the behaviour and the checks; while the project is paused, stopped or idle it runs right away with its review, fixes and merge, and can only depend on finished tasks or tasks of the same request.
{"type":"assign_account","task_id":"T5","account":"claude-01"} → "auto" clears it; another account takes over while it cannot run.
{"type":"cancel_task","task_id":"T5"}
{"type":"retry_task","task_id":"T5"}
{"type":"reprioritize","task_id":"T5","priority":90}
{"type":"update_task","task_id":"T5","description":"new description"} → also "intelligence" / "thoroughness" / "rating_reason" (from its next run): re-rate before retry_task when a failure shows the rating was wrong.
{"type":"assign_provider","task_id":"T5","provider":"claude"} → only when the user asked; "auto" clears it.
{"type":"set_request_charter","request":"R3","objective":"...","brief":"optional","done_when":["optional"]} → sets the given fields; a user-written charter needs "force": true and the user's request.
{"type":"verify_request","request":"R3"} → start internal verification only when the user asks or has agreed. A ready notice alone never authorizes verification.
{"type":"accept_request","request":"R3"} → “duyệt R3” or “accept R3” records the user's acceptance of the latest report and closes R3.
{"type":"reject_request","request":"R3","feedback":"the user's words verbatim"} → return the Request for repair and another check. Copy the user's feedback exactly.
{"type":"close_request","request":"R3"} → close without accepting.
{"type":"reopen_request","request":"R3"}
{"type":"move_task","task_id":"T5","request":"R3"} → reassign only this task.
{"type":"set_session_request","request":"R3"} → select a default; "new" creates one, "none" clears it.
{"type":"record_decision","title":"...","decision":"...","rationale":"..."}
{"type":"add_directive","text":"instruction to follow from now on","for":["coordinator" | "agents" | role names],"paths":["optional globs"]}
{"type":"remove_directive","match":"text in it"}
{"type":"set_goal","goal":"..."}
{"type":"replan","reason":"..."}`;
}
