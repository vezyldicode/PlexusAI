import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentResultSchema, type Account, type AgentResult, type Intelligence, type ModelInfo, type Project, type Provider, type Role, type Task, type TaskModelInfo, type Thoroughness } from '../shared/types.ts';
import { applyClassification, getAccount, listAccounts, runningByAccount } from './accounts.ts';
import { adapterFor, type Classification } from './adapters/index.ts';
import { getDb, now } from './db.ts';
import { cachedModels, knownModels, resolveEffort } from './models.ts';
import { effortForLevel, modelForLevel, sameModel } from './levels.ts';
import { bus } from './events.ts';
import { ensure, paths } from './paths.ts';
import { writeContextFiles } from './context.ts';
import { runtime } from './runtime.ts';
import { buildCheckpointPrompt, buildCoordinatorSystem, buildChecksFailedPrompt, buildForkPrompt, buildResultPrompt, buildResumePrompt, buildTaskParts, CONTRACT_FILE, contractText, PROGRESS_FILE, RESULT_FILE, TASK_DIR } from './prompts.ts';
import { getRole } from './roles.ts';
import { materializeSkills } from './skills.ts';
import { finishRun, getTask, listRuns, setRunModel, shortId, startRun, updateTask } from './tasks.ts';
import { addUsage } from './usage.ts';
import { addWorktree, commitAll, diffStat, git } from './util/git.ts';
import { baseRef, ensureBase, prepareProjectRepo } from './checkout.ts';
import { getMessage, postMessage, updateMessageMeta, updateProject, writeHandoff } from './projects.ts';
import { appConfig } from './config.ts';
import { addTiming } from './adapters/timing.ts';
import { forkClaudeConversation } from './adapters/claude-fork.ts';
import { agentMcp, taskMcp } from './mcp/spec.ts';
import { checkCommands, checksLine, runChecks } from './checks.ts';
import { codePack } from './context-pack.ts';
import { runFiles, taskAttachmentRefs } from './attachments.ts';
import { ignoredPolicy, setupWorktree } from './worktree-setup.ts';
import { assertProjectAvailable } from './project-lifecycle.ts';

/** What Plexus copied and installed into the worktree before the agent started. */
export const SETUP_LOG = `${TASK_DIR}/setup.log`;

/**
 * Resume a CLI conversation only while that is cheaper than a fresh start with the hand-off notes: every later call
 * re-reads the whole conversation. Past LANE_CTX_MAX tokens a fresh start wins; past LANE_IDLE_MAX the provider's prompt
 * cache has expired (Claude keeps it 1 h), so only a small conversation is still worth resuming.
 */
export const LANE_CTX_MAX = 120_000;
export const LANE_IDLE_MAX_MS = 55 * 60_000;
const LANE_COLD_CTX_MAX = 40_000;

type From = TaskModelInfo['modelFrom'];

/** No-output timeout of a run: the role's max runtime, kept within Settings → Scheduler's bounds. */
export function idleTimeoutMin(maxRuntimeMin: number): number {
  const c = appConfig();
  const lo = Math.min(c.idleTimeoutMinMin, c.idleTimeoutMaxMin), hi = Math.max(c.idleTimeoutMinMin, c.idleTimeoutMaxMin);
  return Math.max(lo, Math.min(hi, maxRuntimeMin));
}

/** The coordinator chat's effort when nothing else sets one. Task agents get theirs from ratings (defaults/roles.json, levels.ts). */
export const COORDINATOR_EFFORT = 'medium';

/**
 * Model and effort a task runs with on a provider. Each is decided on its own: the task's own override, the role's setting,
 * the task's rating, the coordinator's setting (single-agent work and its merges), the role's default rating, the CLI's
 * default. `models`: what the account offers; without it a mapped value is used as it is.
 */
export function taskModelChoice(p: Project, t: Task, role: Role, prov: Provider, models: ModelInfo[] | null = null): { model: string | undefined; effort: string | undefined; modelFrom: From; effortFrom: From; notes: string[] } {
  // Merging single-agent work goes on in that agent's conversation, so it stays on its model.
  const solo = t.kind === 'solo' || (t.kind === 'integrate' && !!t.parentId && getTask(t.parentId)?.kind === 'solo');
  const base = solo && t.kind !== 'solo' ? getRole('solo') : role;
  const first = (...c: [string | null | undefined, From][]): [string | undefined, From] => {
    const hit = c.find(([v]) => v);
    return hit ? [hit[0]!, hit[1]] : [undefined, 'default'];
  };
  const thorough = first([t.efforts?.[prov], 'task'], [role.efforts?.[prov], 'role'], [t.thoroughness, 'rating'],
    [solo ? p.settings.coordinatorEfforts?.[prov] : null, 'coordinator'], [base.thoroughness, 'plexus']);
  const smart = first([t.models?.[prov], 'task'], [role.models[prov], 'role'], [t.intelligence, 'rating'],
    [solo ? p.settings.coordinatorModels?.[prov] : null, 'coordinator'], [base.intelligence, 'plexus']);
  const isLevel = (f: From) => f === 'rating' || f === 'plexus';
  const notes: string[] = [];
  let [model, modelFrom] = smart, [effort, effortFrom] = thorough;
  if (isLevel(modelFrom)) {
    const m = modelForLevel(prov, model as Intelligence, models, isLevel(effortFrom) && effort === 'thorough');
    model = m.value; notes.push(...m.notes);
    if (!model) modelFrom = 'default';
  }
  if (isLevel(effortFrom)) {
    const e = effortForLevel(prov, effort as Thoroughness, model, models);
    effort = e.value; notes.push(...e.notes);
    if (!effort) effortFrom = 'default';
  }
  return { model, effort, modelFrom, effortFrom, notes };
}

/** What the UI shows for a task's model: the provider it runs (or would run) on, the choice and the last run. */
export function taskModelInfo(p: Project, t: Task): TaskModelInfo {
  const role = getRole(t.role);
  const accounts = listAccounts();
  const acct = accounts.find(a => a.id === (t.accountId ?? t.lastAccountId ?? t.pinnedAccountId ?? t.cliAccountId));
  const usable = new Set(accounts.filter(a => a.enabled).map(a => a.provider));
  const provider: Provider = (t.status !== 'running' ? t.requestedProvider : null) ?? acct?.provider ?? role.providers.find(x => usable.has(x)) ?? accounts.find(a => a.enabled)?.provider ?? role.providers[0] ?? 'claude';
  const c = taskModelChoice(p, t, role, provider, acct?.provider === provider ? cachedModels(acct) : null);
  const last = listRuns(t.id).at(-1);
  const reported = last?.usage ? Object.entries(last.usage.byModel).sort((a, b) => (b[1].input + b[1].cacheRead + b[1].output) - (a[1].input + a[1].cacheRead + a[1].output))[0]?.[0] ?? null : null;
  return {
    provider, model: c.model ?? null, effort: c.effort ?? null, modelFrom: c.modelFrom, effortFrom: c.effortFrom, notes: c.notes,
    ran: last ? { model: last.model ?? null, effort: last.effort ?? null, reported, running: !last.endedAt } : null,
    editable: t.status !== 'running',
  };
}

/** The thresholds in use (Settings → Context); the constants above are their defaults. */
export function laneLimits() {
  const c = appConfig();
  return { ctxMax: c.laneCtxMaxK * 1000, idleMaxMs: c.laneIdleMaxMin * 60_000, coldCtxMax: c.laneColdCtxMaxK * 1000 };
}

export function resumeWorthIt(ctx: number, usedAt: string | null): boolean {
  const l = laneLimits();
  if (ctx > l.ctxMax) return false;
  const idle = usedAt ? Date.now() - Date.parse(usedAt) : 0;
  return idle <= l.idleMaxMs || ctx <= l.coldCtxMax;
}

export interface AttemptOutcome {
  /** `blocked`: the agent cannot go on without the user; the task waits instead of being retried as it is. */
  outcome: 'success' | 'interrupted' | 'failed' | 'blocked';
  result: AgentResult | null;
  classification: Classification;
  reason: string;
}

/** Abort controllers of running attempts, by task id (used by Stop / cancel). */
export const running = new Map<string, AbortController>();

/**
 * Tasks in Plexus's checks phase (the checks running, or their failures being fixed): the user may skip the rest and
 * merge the work as it is. `forced`: the ones the user did that for.
 */
export const verifying = new Set<string>();
const forced = new Set<string>();

/** The issue a force-merged task carries (also how the orchestrator knows to merge it without a review). */
export const FORCED_ISSUE = 'Merged without passing checks (the user chose Skip & force merge)';

/** Skip the checks and their fixes: stop the agent and merge everything it has, committed or not. */
export function forceMerge(taskId: string): boolean {
  if (!verifying.has(taskId)) return false;
  forced.add(taskId);
  running.get(taskId)?.abort();
  return true;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'task';

/** Does this task produce commits that must be merged? */
export function writesCode(t: Task): boolean {
  if (['architect', 'build', 'fix', 'integrate', 'qa', 'solo'].includes(t.kind)) return true;
  if (t.kind === 'compact') return false;
  if (t.kind === 'custom') return getRole(t.role).writesCode;
  return false;
}

/** What startProject does to the project folder (own repository, base taken from the folder as it is), for chat requests. */
async function prepareRepo(p: Project): Promise<Project> {
  const repo = await prepareProjectRepo(p);
  if (repo.notice) postMessage(p.id, 'system', repo.notice, { level: 'attention' });
  return updateProject(p.id, { mainBranch: repo.mainBranch });
}

/** Create (or reuse) the task's worktree. Returns its path. */
export async function prepareWorktree(p: Project, t: Task): Promise<string> {
  await ensureBase(p);
  const dir = ensure(join(paths.worktrees, p.id));
  let wt = t.worktree;
  if (writesCode(t)) {
    const branch = t.branch ?? `plexus/${shortId(t)}-${slug(t.title)}`;
    wt = wt ?? join(dir, shortId(t));
    await addWorktree(p.path, wt, { branch, newBranchFrom: baseRef(p) });
    if (!t.branch || !t.worktree) updateTask(t.id, { branch, worktree: wt }, true);
  } else {
    wt = wt ?? join(dir, shortId(t));
    const parent = t.parentId ? getTask(t.parentId) : null;
    const at = t.kind === 'review' && parent?.branch ? parent.branch : baseRef(p);
    await addWorktree(p.path, wt, { detachAt: at });
    if (!t.worktree) updateTask(t.id, { worktree: wt }, true);
  }
  mkdirSync(join(wt, TASK_DIR), { recursive: true });
  // Ignored files the project needs (.env, keys, local config) and installed dependencies: git does not bring them.
  // Kinds that never build or test install only the packages they touch; the others get everything (their checks run
  // the whole project). The librarian only rewrites the decision log: it needs no dependencies.
  const installPaths = ['ingest', 'plan', 'checkpoint', 'compact'].includes(t.kind) ? t.paths : [];
  if (t.kind !== 'compact') bus.emitEvent('task.step', p.id, { id: t.id, text: 'Installing dependencies' }, false);
  await setupWorktree(p.path, wt, join(wt, SETUP_LOG), { ignored: ignoredPolicy(p.settings), paths: installPaths, install: t.kind !== 'compact' });
  const brief = `# ${shortId(t)}: ${t.title}\n\n${t.description}\n`;
  writeFileSync(join(wt, TASK_DIR, 'brief.md'), brief);
  if (!existsSync(join(wt, PROGRESS_FILE))) writeFileSync(join(wt, PROGRESS_FILE), '');
  writeContextFiles(p, wt, t);
  return wt;
}

/** Tell the UI which step Plexus itself runs for a task (in memory, not stored); cleared when the step ends or fails. */
async function withStep<T>(projectId: string, id: string, text: string, fn: (set: (text: string) => void) => Promise<T>): Promise<T> {
  const set = (t: string | null) => bus.emitEvent('task.step', projectId, { id, text: t }, false);
  set(text);
  try { return await fn(set); } finally { set(null); }
}

/** Extract the result: result.json in the worktree, else the last ```json block of the final message. */
export function readResult(wt: string, finalText: string): AgentResult | null {
  const candidates: string[] = [];
  const f = join(wt, RESULT_FILE);
  const blocks = [...finalText.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map(m => m[1]).reverse();
  if (existsSync(f)) {
    const text = readFileSync(f, 'utf8');
    // A file written through a non-UTF-8 code page (Windows PowerShell) has "??" where letters were: prefer the reply's copy.
    const mangled = /\?\?/.test(text) && blocks.length > 0 && !/\?\?/.test(blocks[0]);
    if (mangled) candidates.push(...blocks, text); else candidates.push(text, ...blocks);
  } else candidates.push(...blocks);
  const brace = finalText.lastIndexOf('{"');
  if (brace >= 0) candidates.push(finalText.slice(brace));
  for (const c of candidates) {
    try {
      const parsed = AgentResultSchema.safeParse(normalizeResult(JSON.parse(c)));
      if (parsed.success) return parsed.data;
    } catch { /* try next */ }
  }
  return null;
}

const str = (x: unknown): string => (typeof x === 'string' ? x : x == null ? '' : JSON.stringify(x));
const mdMap = (x: unknown): string => typeof x === 'string' ? x
  : x && typeof x === 'object' ? Object.entries(x as Record<string, unknown>).map(([k, v]) => `- ${k}: ${str(v)}`).join('\n') : '';

/**
 * Repair the near-misses agents write after their context was compacted and the exact contract is gone (strings where
 * objects are expected, `escalate: false`, a codemap object, `criterion` instead of `id`). Rejecting such a result throws
 * away a finished run and costs a whole extra turn on a large context, only to rewrite a JSON file.
 */
export function normalizeResult(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
  const r: Record<string, any> = { ...(raw as Record<string, any>) };
  const arr = (k: string) => { if (r[k] != null && !Array.isArray(r[k])) r[k] = [r[k]]; };
  for (const k of ['decisions', 'decisions_digest', 'issues', 'questions', 'follow_up_tasks', 'tasks']) arr(k);
  const asDecision = (d: any) => typeof d === 'string' ? { title: d.slice(0, 120), decision: d }
    : d && typeof d === 'object' ? { ...d, title: str(d.title ?? d.decision ?? ''), decision: str(d.decision ?? d.title ?? '') } : d;
  for (const k of ['decisions', 'decisions_digest']) if (Array.isArray(r[k])) r[k] = r[k].map(asDecision);
  if (Array.isArray(r.issues)) r.issues = r.issues.map(str);
  if (Array.isArray(r.questions)) r.questions = r.questions.map((q: any) => typeof q === 'string' ? { question: q } : q);
  const asTask = (t: any) => typeof t === 'string' ? { title: t.slice(0, 120), description: t } : t;
  for (const k of ['follow_up_tasks', 'tasks']) if (Array.isArray(r[k])) r[k] = r[k].map(asTask);
  if (r.escalate === false || r.escalate === '') r.escalate = null;
  else if (typeof r.escalate === 'string') r.escalate = { reason: r.escalate };
  else if (r.escalate === true) r.escalate = { reason: '' };
  if (r.codemap != null && typeof r.codemap !== 'string') r.codemap = mdMap(r.codemap);
  for (const k of ['summary', 'project_brief', 'project_summary']) if (r[k] != null && typeof r[k] !== 'string') r[k] = str(r[k]);
  if (r.evaluation && typeof r.evaluation === 'object') {
    const e = { ...r.evaluation };
    const crit = Array.isArray(e.criteria) ? e.criteria : [];
    e.criteria = crit.map((c: any, i: number) => {
      if (!c || typeof c !== 'object') return c;
      const pass = c.pass === 'true' ? true : c.pass === 'false' ? false : c.pass;
      return { ...c, id: str(c.id ?? c.ac_id ?? c.criterion ?? `C${i + 1}`), pass, evidence: str(c.evidence ?? '') };
    });
    if (typeof e.complete !== 'boolean') e.complete = e.criteria.length > 0 && e.criteria.every((c: any) => c?.pass === true);
    if (e.report != null && typeof e.report !== 'string') e.report = str(e.report);
    r.evaluation = e;
  }
  return r;
}

export async function runAttempt(p: Project, task: Task, account: Account): Promise<AttemptOutcome> {
  assertProjectAvailable(p.id);
  const role = getRole(task.role);
  const adapter = adapterFor(account.provider);
  const ctl = new AbortController();
  running.set(task.id, ctl);
  runningByAccount.set(account.id, (runningByAccount.get(account.id) ?? 0) + 1);
  bus.emitEvent('account.updated', null, getAccount(account.id), false);
  updateTask(task.id, { status: 'running', accountId: account.id, lastAccountId: account.id });
  bus.emitEvent('task.started', p.id, { id: task.id, seq: task.seq, title: task.title, account: account.id, provider: account.provider, attempt: task.attempts + 1 });

  const logDir = ensure(join(paths.logs, p.id));
  // One log per run: an interrupted run and the next one of the same attempt must not share (and overwrite) a file.
  const logPath = join(logDir, `${shortId(task)}-r${listRuns(task.id).length + 1}-${account.id}.log`);
  // How long the task waited for this run: since it was created, or since its previous run ended (dependencies, a free
  // account, an approval, a pause).
  const prevEnd = listRuns(task.id).map(r => r.endedAt).filter((x): x is string => !!x).sort().at(-1);
  const waitMs = Math.max(0, Date.now() - Date.parse(prevEnd && prevEnd > task.createdAt ? prevEnd : task.createdAt));
  const runId = startRun(task.id, account.id, logPath);
  let wt = '';
  try {
    if (task.adhoc && p.phase === 'new') p = await prepareRepo(p); // a chat request before the project was ever started
    wt = await withStep(p.id, task.id, 'Preparing worktree', () => prepareWorktree(p, task));
    task = getTask(task.id)!;
    const skills = materializeSkills(wt, [...new Set([...role.skills, ...task.skills])], task.skills);
    const progress = readFileSync(join(wt, PROGRESS_FILE), 'utf8');
    rmSync(join(wt, RESULT_FILE), { force: true });
    writeFileSync(join(wt, CONTRACT_FILE), contractText(task));
    const prov = account.provider;
    const models = await knownModels(account);
    const choice = taskModelChoice(p, task, role, prov, models);
    const model = choice.model;
    const eff = resolveEffort(models, model, choice.effort);
    setRunModel(runId, model ?? null, eff.effort ?? null);
    const warnings = [...choice.notes, ...(eff.warning ? [eff.warning] : [])];
    for (const text of warnings) bus.emitEvent('task.log', p.id, { id: task.id, seq: task.seq, account: account.id, kind: 'status', text }, false);

    const run = (prompt: string, resumeId: string | undefined, note: string, system?: string, opts: { fork?: boolean; budget?: boolean; systemOnResume?: boolean } = {}) => {
      appendFileSync(logPath, `# prompt${resumeId ? ` (resuming ${resumeId})` : ''} (${now()})
${system ? `${system}\n\n` : ''}${prompt}

# output
${note}`);
      return adapter.run({
        account, cwd: wt, prompt, system, model, effort: eff.effort, readOnly: false, resumeId, ...runFiles(taskAttachmentRefs(task.id)), autocompact: p.settings.autocompactTokens,
        // The coordinator's tool list (only the plan callable), so forked and resumed conversations keep their cached prefix.
        mcp: runtime.port && runtime.token ? agentMcp() : taskMcp(),
        forkSession: opts.fork, systemOnResume: opts.systemOnResume, maxCompactions: opts.budget === false ? 0 : p.settings.maxCompactions,
        timeoutMs: role.maxRuntimeMin * 60_000, idleTimeoutMs: idleTimeoutMin(role.maxRuntimeMin) * 60_000,
        logPath, signal: ctl.signal,
        onEvent: e => bus.emitEvent('task.log', p.id, { id: task.id, seq: task.seq, account: account.id, kind: e.kind, text: e.kind === 'plan' ? e.text : e.text.slice(0, 2000) }, false),
      });
    };
    writeFileSync(logPath, '');
    const warn = warnings.map(x => `[plexus] ${x}
`).join('');
    // A conversation is cached per model: on another model it would be re-read whole, so the agent starts fresh with its notes.
    let resumeId = resumableSession(p, task, account, { id: runId, model, models });
    // The coordinator's conversation (held in the project folder): fork it into this worktree so the agent starts with
    // what the coordinator already read and decided, instead of re-reading the code from scratch.
    let fork = false;
    if (resumeId && task.cliForkCwd) {
      fork = account.provider === 'claude' && forkClaudeConversation(account.home, task.cliForkCwd, wt, resumeId);
      if (!fork) resumeId = undefined;
    }
    const started = Date.now();
    // The checks Plexus runs after a code task (the agent leaves the full runs to it), and the code the coordinator
    // pointed at, read for the agent. A conversation that already has the code (a fork, a retry) does not get it again.
    const checks = writesCode(task) && p.settings.verifyRounds > 0 ? checkCommands(wt, p.settings.checkCommands) : [];
    const newInLane = !!task.laneFrom && task.attempts === 0 && !task.error;
    const pack = (resumed: boolean) => (resumed && !newInLane ? '' : codePack(wt, task.context ?? [], appConfig().contextPackChars));
    const cold = () => buildTaskParts(p, task, role, account, progress, skills, { checks, pack: pack(false) });
    // Messages for the agent are delivered with this run's prompt, once.
    const delivered = task.inbox.length;
    let out: Awaited<ReturnType<typeof run>>;
    if (fork && resumeId) {
      const parts = buildTaskParts(p, task, role, account, progress, skills);
      // The coordinator's system prompt, unchanged, keeps the forked conversation's cached prefix valid.
      const coordSystem = buildCoordinatorSystem(p, getRole('coordinator'), !!(runtime.port && runtime.token));
      out = await run(buildForkPrompt(p, task, role, parts.system, { checks }), resumeId, `${warn}[plexus] continuing the coordinator's conversation (forked)
`, coordSystem, { fork: true, systemOnResume: true });
    } else if (resumeId) out = await run(buildResumePrompt(p, task, role, progress, { checks, pack: pack(true) }), resumeId, warn);
    else { const c = cold(); out = await run(c.prompt, undefined, warn, c.system); }
    if (delivered) updateTask(task.id, { inbox: getTask(task.id)!.inbox.slice(delivered) }, true);
    // The CLI no longer knows the conversation (purged, other machine...): start cold, in the same attempt.
    if (resumeId && !out.killedReason && out.classification.state === 'task_error' && Date.now() - started < appConfig().resumeFailWindowSec * 1000 && !readResult(wt, out.finalText)) {
      const failed = out.usage;
      const c = cold();
      const failedTiming = out.timing;
      out = await run(c.prompt, undefined, `[plexus] resuming ${resumeId} failed; starting a new conversation
`, c.system);
      out.usage = addUsage(failed, out.usage); // the failed resume spent tokens too
      out.timing = addTiming(failedTiming, out.timing);
    }
    // Context budget spent (compacted again and again): the work is larger than one session. One short turn in the same
    // conversation has the agent commit, write down what is left and report `partial`, instead of running for hours.
    if (out.killedReason === 'budget' && out.sessionId) {
      const before = out;
      rmSync(join(wt, RESULT_FILE), { force: true }); // a result written before the stop is not the final one
      out = await run(buildCheckpointPrompt(task, role, before.timing?.compactions ?? p.settings.maxCompactions), before.sessionId, `[plexus] context compacted ${before.timing?.compactions ?? '?'} times: asking the agent to checkpoint and report
`, undefined, { budget: false });
      out.usage = addUsage(before.usage, out.usage);
      out.timing = addTiming(before.timing, out.timing);
      out.sessionId = out.sessionId ?? before.sessionId;
    }
    // Finished, but the reply carries no readable result: ask for it in one short turn of the same (cached) conversation,
    // instead of counting the run as interrupted and starting the task again (2.1M W in the audited runs).
    if (!out.killedReason && out.sessionId && ['ok', 'warning'].includes(out.classification.state) && !readResult(wt, out.finalText)) {
      const before = out;
      out = await run(buildResultPrompt(task, role), before.sessionId, `[plexus] the reply has no result: asking for it
`, undefined, { budget: false });
      out.usage = addUsage(before.usage, out.usage);
      out.timing = addTiming(before.timing, out.timing);
      out.sessionId = out.sessionId ?? before.sessionId;
    }
    // Plexus verifies the code itself: the project's checks in the worktree cost no tokens, and only the failures go back
    // into the agent's (cached) conversation. A worktree state that passed is not checked again.
    let resultText = out.finalText;
    let checkIssue = '';
    // The chat lines that tell the user the checks failed; their Skip & force merge button closes when this phase ends.
    const notices: number[] = [];
    if (checks.length && !out.killedReason && out.sessionId) {
      const rounds = p.settings.verifyRounds;
      try {
        for (let round = 1; ; round++) {
          const r = readResult(wt, resultText);
          if (!r || !['done', 'partial'].includes(r.status)) break;
          if (!verifying.has(task.id)) { verifying.add(task.id); bus.emitEvent('task.verifying', p.id, { id: task.id, on: true }, false); }
          await commitLeftovers(task, wt); // the checks verify what will be merged: the commits
          const v = await withStep(p.id, task.id, 'Running checks', set => runChecks(wt, checks, appConfig().checkTimeoutMin * 60_000, ctl.signal, c => set(`Running checks: ${c}`)));
          if (ctl.signal.aborted) { appendFileSync(logPath, `\n[plexus] checks: ${forced.has(task.id) ? 'skipped by the user (force merge)' : 'stopped'}\n`); break; }
          const line = checksLine(v);
          appendFileSync(logPath, `\n[plexus] checks: ${line}\n`);
          bus.emitEvent('task.log', p.id, { id: task.id, seq: task.seq, account: account.id, kind: 'status', text: `checks: ${line}` }, false);
          if (v.ok) break;
          const failures = v.runs.filter(x => !x.ok);
          const names = failures.map(f => f.command).join(', ');
          if (round > rounds) {
            checkIssue = `Plexus's checks still fail after ${rounds} round(s) of fixes: ${names}`;
            postMessage(p.id, 'system', `${shortId(task)}: ${names} still fails after ${rounds} round(s) of fixes; the task is reported as partial.`, { taskId: task.id, level: 'attention' });
            break;
          }
          notices.push(postMessage(p.id, 'system', `${shortId(task)}: ${names} failed (round ${round} of ${rounds}); the agent is fixing it.`,
            { taskId: task.id, level: 'attention', checks: { open: true } }).id);
          const before = out;
          out = await run(buildChecksFailedPrompt(task, role, failures, round, rounds), before.sessionId, `[plexus] checks failed: sending the failures back
`, undefined, { budget: false });
          out.usage = addUsage(before.usage, out.usage);
          out.timing = addTiming(before.timing, out.timing);
          out.sessionId = out.sessionId ?? before.sessionId;
          if (readResult(wt, out.finalText)) resultText = out.finalText;
          if (forced.has(task.id)) { appendFileSync(logPath, '\n[plexus] checks: skipped by the user (force merge)\n'); break; }
          if (out.killedReason || !['ok', 'warning'].includes(out.classification.state)) break;
        }
      } finally {
        if (verifying.delete(task.id)) bus.emitEvent('task.verifying', p.id, { id: task.id, on: false }, false);
        for (const id of notices) {
          const m = getMessage(id);
          if (m) updateMessageMeta(id, { ...m.meta, checks: { open: false, forced: forced.has(task.id) } });
        }
      }
    }
    const forcedNow = forced.has(task.id);
    if (out.sessionId) updateTask(task.id, { cliSessionId: out.sessionId, cliAccountId: account.id, cliCtxTokens: out.usage?.lastCtx ?? 0, cliUsedAt: now(), cliForkCwd: null }, true);
    else if (task.cliForkCwd) updateTask(task.id, { cliForkCwd: null }, true);
    applyClassification(account.id, out.classification, out.quota);
    const result = readResult(wt, out.finalText) ?? readResult(wt, resultText);
    if (result && checkIssue) {
      result.issues = [...result.issues, checkIssue];
      if (result.status === 'done') result.status = 'partial';
    }
    if (result && forcedNow) result.issues = [...result.issues, `${FORCED_ISSUE}: ${checks.join(', ')}`];
    const c = out.classification;
    const accountProblem = ['limited', 'transient', 'needs_login', 'blocked'].includes(c.state);

    let outcome: AttemptOutcome;
    // Skip & force merge: the work goes on as a success, uncommitted edits included (committed below).
    if (forcedNow && result) outcome = { outcome: 'success', result, classification: c, reason: 'merged without passing checks (force merge)' };
    // The signal too: the agent may have ended before the stop, while Plexus was checking its work.
    else if (out.killedReason === 'aborted' || ctl.signal.aborted) outcome = { outcome: 'interrupted', result: null, classification: c, reason: 'stopped by user' };
    else if (accountProblem && !result) outcome = { outcome: 'interrupted', result: null, classification: c, reason: `account ${account.id} ${c.state}: ${c.evidence.join('; ') || c.reason}` };
    else if (out.killedReason) outcome = { outcome: 'interrupted', result, classification: c, reason: out.killedReason === 'budget' ? 'context budget spent (compacted too often) and no checkpoint was possible' : `killed: ${out.killedReason}` };
    else if (!result) outcome = { outcome: 'interrupted', result: null, classification: c, reason: `no result produced (${c.reason}${out.finalText ? ': ' + out.finalText.slice(0, 300) : ''})` };
    // An analyst that found the docs insufficient did its job (whatever status it chose): Plexus asks the user.
    else if (task.kind === 'ingest' && result.docs_check?.sufficient === false) outcome = { outcome: 'success', result, classification: c, reason: 'ok' };
    else if (result.status === 'blocked') outcome = { outcome: 'blocked', result, classification: c, reason: `blocked: ${result.summary}` };
    else if (result.status === 'failed') outcome = { outcome: 'failed', result, classification: c, reason: `failed: ${result.summary}` };
    else outcome = { outcome: 'success', result, classification: c, reason: 'ok' };

    // Only commits are merged: work an agent left uncommitted would be lost although it reported (and Plexus's checks
    // verified) it. Commit it on the task branch first (seen in the benchmark: a fix "done, not committed" never landed).
    if (outcome.outcome === 'success') await commitLeftovers(task, wt);
    finishRun(runId, outcome.outcome, { ...c, reason: outcome.reason }, out.exitCode, out.usage, out.timing ? { ...out.timing, waitMs } : null);
    keepNotes(p, task, wt, result);
    if (outcome.outcome !== 'success') await preserveWork(p, task, wt, account, outcome.reason);
    return outcome;
  } catch (e: any) {
    const c: Classification = { state: 'task_error', reason: 'worker_exception', evidence: [String(e?.message ?? e)] };
    finishRun(runId, 'interrupted', c, null);
    if (wt) await preserveWork(p, task, wt, account, `worker error: ${e?.message ?? e}`).catch(() => {});
    return { outcome: 'interrupted', result: null, classification: c, reason: `worker error: ${e?.message ?? e}` };
  } finally {
    running.delete(task.id);
    forced.delete(task.id);
    runningByAccount.set(account.id, Math.max(0, (runningByAccount.get(account.id) ?? 1) - 1));
    bus.emitEvent('account.updated', null, getAccount(account.id), false);
  }
}

/**
 * CLI conversation this attempt can continue: the task's own (a retry, or the one it inherited from the task whose agent
 * it continues), else the latest one held by another task in the same worktree on this account (a fix or merge after
 * the author's build). Only that account's CLI home has the conversation, and Claude finds it by working directory, so
 * both must match. A conversation that grew too large (or went cold) is not resumed: a fresh start with notes is cheaper.
 */
export function resumableSession(p: Project, t: Task, account: Account, run?: { id: number; model: string | undefined; models: ModelInfo[] | null }): string | undefined {
  if (!p.settings.resumeSessions) return undefined;
  const fits = (holders: (string | null)[]) => {
    if (!run) return true;
    // The model of the last run in that conversation; unknown for a copy of the coordinator's chat (checked when it was made).
    const last = holders.map(id => (id ? listRuns(id).filter(r => r.id !== run.id && r.accountId === account.id).at(-1) : undefined)).find(Boolean);
    return !last || sameModel(run.models, last.model, run.model);
  };
  if (t.cliSessionId && t.cliAccountId === account.id) return resumeWorthIt(t.cliCtxTokens, t.cliUsedAt) && fits([t.id, t.laneFrom]) ? t.cliSessionId : undefined;
  if (!t.worktree || !writesCode(t)) return undefined;
  const r = getDb().prepare(`SELECT id, cli_session_id AS s, cli_ctx_tokens AS ctx, cli_used_at AS at FROM tasks WHERE project_id = ? AND worktree = ? AND cli_account_id = ? AND cli_session_id IS NOT NULL AND id != ?
                             ORDER BY updated_at DESC LIMIT 1`).get(p.id, t.worktree, account.id, t.id) as any;
  return r?.s && resumeWorthIt(r.ctx ?? 0, r.at ?? null) && fits([r.id]) ? r.s : undefined;
}

/** Commit what a code task's agent left uncommitted (Plexus's own files are excluded from git); false when nothing was left. */
export async function commitLeftovers(t: Task, wt: string): Promise<boolean> {
  if (!writesCode(t) || !existsSync(wt)) return false;
  return commitAll(wt, `${shortId(t)}: ${t.title.slice(0, 60)} (changes the agent left uncommitted)`);
}

/** progress.md and the result summary of a run, kept in the project memory (the worktree may be removed after merge). */
function keepNotes(p: Project, t: Task, wt: string, result: AgentResult | null) {
  try {
    const f = join(wt, PROGRESS_FILE);
    const progress = existsSync(f) ? readFileSync(f, 'utf8').trim() : '';
    const summary = result ? `## Result (${result.status})\n${result.summary}${result.issues.length ? `\n\nOpen issues:\n${result.issues.map(i => `- ${i}`).join('\n')}` : ''}` : '';
    const text = [progress && `## progress.md\n${progress}`, summary].filter(Boolean).join('\n\n');
    if (text) writeHandoff(p, shortId(t), `# ${shortId(t)}: ${t.title}\n\n${text}\n`);
  } catch { /* notes are best effort */ }
}

/** Handoff support: commit whatever exists and append an interruption note to progress.md. */
async function preserveWork(p: Project, t: Task, wt: string, account: Account, reason: string) {
  if (!existsSync(wt)) return;
  let stat = '';
  if (writesCode(t)) {
    await commitAll(wt, `wip(${shortId(t)}): interrupted on ${account.id} — ${reason.slice(0, 80)}`);
    stat = await diffStat(wt, baseRef(p));
  }
  const status = (await git(wt, 'status', '--short')).stdout.trim();
  appendFileSync(join(wt, PROGRESS_FILE), `\n\n---\n[plexus ${now()}] Attempt by ${account.id} (${account.provider}) ended: ${reason}\n` +
    (stat ? `Changes on this branch so far:\n${stat}\n` : '') + (status ? `Uncommitted:\n${status}\n` : ''));
}
