// Types shared by daemon, CLI and UI.
import { z } from 'zod';
import { INTELLIGENCE, THOROUGHNESS, type Intelligence, type Thoroughness } from './config.ts';

export type { Intelligence, Thoroughness };
export type Provider = 'claude' | 'codex' | 'mock';

/** Account availability as decided by the classifier / quota service. */
export type AccountState =
  | 'unknown'      // not probed yet / cooldown elapsed
  | 'ok'
  | 'warning'      // near limit: avoid starting large tasks
  | 'limited'      // quota exhausted, cooldown until cooldown_until
  | 'transient'    // API hiccup, short cooldown
  | 'needs_login'
  | 'blocked'      // account on hold / billing / plan does not include the tool
  | 'disabled';

export interface QuotaWindow {
  usedPercent: number | null;
  resetsAt: string | null;
  windowMins?: number | null;
  status?: string | null;
}

export interface QuotaSnapshot {
  primary: QuotaWindow | null;   // 5h window
  secondary: QuotaWindow | null; // weekly window
  plan?: string | null;
  source: 'cli-event' | 'app-server' | 'usage-api' | 'probe' | 'estimate';
  at: string;
}

export interface Account {
  id: string;
  provider: Provider;
  label: string;
  home: string;
  enabled: boolean;
  priority: number;
  maxConcurrency: number;
  state: AccountState;
  stateReason: string | null;
  cooldownUntil: string | null;
  quota: QuotaSnapshot | null;
  createdAt: string;
  running?: number;
}

/** A model a provider CLI offers on one account, read from the CLI itself (Claude `initialize`, Codex `model/list`). */
export interface ModelInfo {
  /** Value passed to --model / -m (an alias such as `opus` or a full id). */
  id: string;
  /** Full model id an alias resolves to, when the CLI reports it. */
  resolved?: string | null;
  label: string;
  description?: string;
  /** Supported reasoning efforts; empty = the model takes no effort setting. */
  efforts: string[];
  defaultEffort?: string | null;
  isDefault?: boolean;
  hidden?: boolean;
}

/** Models per provider, merged over the enabled accounts (GET /api/models). */
export interface ModelCatalogEntry extends ModelInfo { accounts: string[] }
export type ModelCatalog = Partial<Record<Provider, ModelCatalogEntry[]>>;

export type ProjectStatus = 'idle' | 'running' | 'paused' | 'stopped' | 'completed';

export interface ProjectSettings {
  maxParallel: number;
  maxTasks: number;
  maxEvalRounds: number;
  maxReviewCycles: number;
  maxAttempts: number;
  reviewEnabled: boolean;
  quotaStrategy: 'spread' | 'drain' | 'priority';
  /** How long a review/evaluation waits for an account other than the author before using the author's account. */
  independentReviewWaitMin: number;
  /** Account the coordinator chat runs on; null picks one automatically. */
  coordinatorAccountId: string | null;
  /** Coordinator chat model per provider; empty falls back to the coordinator role's models. */
  coordinatorModels: Partial<Record<Provider, string>>;
  /** Coordinator chat effort per provider; empty falls back to the coordinator role's efforts. */
  coordinatorEfforts: Partial<Record<Provider, string>>;
  /** When decisions.md grows past this many characters, a librarian task compacts it (0 = never). */
  decisionsCompactAt: number;
  /**
   * How a project is built. `single`: after the analyst, one agent (the coordinator's model) builds and verifies everything.
   * `team`: architect (who also plans) → parallel implementers → evaluation. `auto`: the analyst picks one from the docs.
   */
  pipeline: 'auto' | 'single' | 'team';
  /** `auto`: review only large changes (≥ reviewMinLines changed lines) or ones the author flagged; fixes are not re-reviewed. */
  reviewPolicy: 'auto' | 'always' | 'never';
  reviewMinLines: number;
  /** Run a separate QA task before evaluation (the evaluator verifies anyway). */
  qaPhase: boolean;
  /** Continue the author's CLI conversation (same account, same worktree) for fixes and retries instead of starting cold. */
  resumeSessions: boolean;
  /** Compact an agent's conversation once its context passes this many tokens (Claude ≥ 100000; 0 = the CLI's default). */
  autocompactTokens: number;
  /**
   * Context budget of one run: after this many automatic compactions the work is larger than one session, so Plexus stops
   * the agent and has it commit, report what is left (status partial) and hand the rest on (0 = no limit). Claude only.
   */
  maxCompactions: number;
  /**
   * After a code task, Plexus runs the project's checks itself (no tokens) and sends only the failures back into the
   * agent's conversation, at most this many times (0 = Plexus runs no checks; agents verify alone as before).
   */
  verifyRounds: number;
  /** The checks Plexus runs, separated by `;` or new lines; empty = found from the project (npm typecheck/test scripts, pytest). */
  checkCommands: string;
  /**
   * The project's git-ignored files (.env, keys, local config) in agent worktrees. `all`: every one is copied in (not
   * dependencies or build output); `listed`: only those matching ignoredFilesPaths; `none`: agents never see them.
   * What is copied in (and new files an agent declares) goes back to the folder when its work is accepted.
   */
  ignoredFiles: 'all' | 'listed' | 'none';
  /** Patterns for `listed`, comma-separated, gitignore-like (`.env`, `config/*.local.json`, `secrets/`). */
  ignoredFilesPaths: string;
}

export const DEFAULT_PROJECT_SETTINGS: ProjectSettings = {
  maxParallel: 3,
  maxTasks: 80,
  maxEvalRounds: 4,
  maxReviewCycles: 2,
  maxAttempts: 4,
  reviewEnabled: true,
  quotaStrategy: 'spread',
  independentReviewWaitMin: 3,
  coordinatorAccountId: null,
  coordinatorModels: {},
  coordinatorEfforts: {},
  decisionsCompactAt: 6000,
  pipeline: 'auto',
  reviewPolicy: 'auto',
  reviewMinLines: 300,
  qaPhase: false,
  resumeSessions: true,
  autocompactTokens: 150_000,
  maxCompactions: 2,
  verifyRounds: 2,
  checkCommands: '',
  ignoredFiles: 'all',
  ignoredFilesPaths: '',
};

export interface Project {
  id: string;
  name: string;
  path: string;
  archived: boolean;
  /** Set by the project list when `path` is gone (moved, renamed, deleted): the sidebar marks it. */
  folderMissing?: boolean;
  goal: string;
  status: ProjectStatus;
  phase: string;
  mainBranch: string;
  settings: ProjectSettings;
  evalRounds: number;
  createdAt: string;
}

export type TaskKind = 'ingest' | 'architect' | 'plan' | 'checkpoint' | 'build' | 'fix' | 'review' | 'integrate' | 'qa' | 'evaluate' | 'compact' | 'solo' | 'custom'
  /** Work the coordinator did itself (edited the project folder or merged its worktree): recorded as a finished task. */
  | 'coordinator';
/** `blocked`: the agent said it cannot go on without the user (an answer, a decision, a change of input); never retried by itself. */
export type TaskStatus = 'pending' | 'running' | 'interrupted' | 'in_review' | 'done' | 'failed' | 'cancelled' | 'blocked';

export interface Request {
  id: string;
  projectId: string;
  seq: number;
  title: string;
  status: 'open' | 'closed';
  stage: RequestStage;
  /** Charter: the end result this Request must reach, instructions for its agents, and verifiable done-when criteria. */
  objective: string;
  brief: string;
  doneWhen: string[];
  /** Who wrote the charter last: the user (the coordinator then leaves it alone) or the coordinator; null = none yet. */
  charterBy: 'user' | 'coordinator' | null;
  /** When the charter last changed (a resumed agent gets it again only after that). */
  charterAt: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
}

export type RequestCharter = { objective?: string; brief?: string; doneWhen?: string[] };
export type RequestStage = 'open' | 'ready' | 'verifying' | 'awaiting' | 'accepted' | 'rework' | null;
export type ReviewVerdict = 'accepted' | 'rejected' | 'closed_unverified';
export type RequestReviewCriterion = NonNullable<AgentResult['evaluation']>['criteria'][number] & { text: string };
export interface RequestReview {
  id: number;
  requestId: string;
  round: number;
  taskId: string;
  criteria: RequestReviewCriterion[];
  report: string;
  verdict: ReviewVerdict | null;
  feedback: string | null;
  createdAt: string;
  decidedAt: string | null;
}

export interface Task {
  id: string;
  projectId: string;
  seq: number;
  title: string;
  description: string;
  role: string;
  kind: TaskKind;
  status: TaskStatus;
  deps: string[];
  parentId: string | null;
  requestId: string | null;
  /** Earlier tasks whose results this work builds on (set by the coordinator or inferred from files at merge). */
  follows: string[];
  branch: string | null;
  worktree: string | null;
  priority: number;
  attempts: number;
  accountId: string | null;      // currently running on
  lastAccountId: string | null;
  authorAccountId: string | null; // who wrote the code (for reviewer independence)
  reviewCycles: number;
  acceptance: string[];
  /** Acceptance criterion ids (AC1, ...) this task serves; only those are put in its prompt. */
  acIds: string[];
  result: AgentResult | null;
  error: string | null;
  /** Model override per provider for this task only; falls back to the role's models. */
  models: Partial<Record<Provider, string>>;
  /** Effort override per provider for this task only; falls back to the role's efforts. */
  efforts: Partial<Record<Provider, string>>;
  /** How much understanding the task needs (picks the model, Settings → Models); null = the role's default. */
  intelligence: Intelligence | null;
  /** How careful the work must be (picks the effort); null = the role's default. */
  thoroughness: Thoroughness | null;
  /** Why it was rated so, in one sentence. */
  ratingReason: string | null;
  /** Run only on this provider, because the user asked for it: the task waits rather than run on another one. */
  requestedProvider: Provider | null;
  /** Files or directories this task expects to change (from the planner); used to keep parallel writers apart. */
  paths: string[];
  /** Skills explicitly required by the user; inherited by child and continued tasks. */
  skills: string[];
  /** Code the coordinator pointed at (`path` or `path:start-end`): Plexus reads it into the agent's first prompt. */
  context: string[];
  /** Chat session that created this task (children inherit it); its notices go to that session. */
  originSessionId: string | null;
  /** Requested from the chat outside the project pipeline: runs even when the project is idle/completed, triggers no phase change. */
  adhoc: boolean;
  /** Provider CLI conversation of the last attempt and the account it lives on (resumed for fixes and retries). */
  cliSessionId: string | null;
  cliAccountId: string | null;
  /** Context size (tokens) of the last model call of that conversation, and when it ended: decides whether resuming it is cheaper than a fresh start. */
  cliCtxTokens: number;
  cliUsedAt: string | null;
  /** Set when `cliSessionId` is a conversation held in another working directory (the coordinator's chat): the first run
   *  forks it into this task's worktree instead of resuming it, so the agent starts with what the coordinator learned. */
  cliForkCwd: string | null;
  /** Run only on this account while it can run; when it cannot (quota, login), another account takes over. */
  pinnedAccountId: string | null;
  /** The task whose agent this one continues (same worktree path and CLI conversation): a "lane" of one agent. */
  laneFrom: string | null;
  /** Messages for the agent (from the coordinator or the user), delivered at the start of its next run. */
  inbox: string[];
  createdAt: string;
  updatedAt: string;
}

/** Tokens of one model. `input` excludes cache reads and writes; `output` includes `reasoning`. */
export interface ModelTokens {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  /** API list-price equivalent the CLI reports (Claude only); not what a subscription is charged. */
  costUsd: number | null;
}

/** Tokens spent by one CLI invocation, a run, a task or a project. `total` = input + cacheRead + cacheWrite + output. */
export interface TokenUsage extends ModelTokens {
  total: number;
  byModel: Record<string, ModelTokens>;
  /** The run ended without the CLI's final report (killed, crashed): a lower bound. */
  partial?: boolean;
  /** Model calls of the invocation and their context sizes (input + cache read + cache write of a call), when the stream shows them. */
  calls?: number;
  firstCtx?: number;
  maxCtx?: number;
  lastCtx?: number;
}

/** Token totals of a project (GET /api/projects/:id). */
export interface ProjectUsage {
  total: TokenUsage | null;
  tasks: Record<string, TokenUsage>;
  byRole: Record<string, TokenUsage>;
  coordinator: TokenUsage | null;
}

export interface Run {
  id: number;
  taskId: string;
  accountId: string;
  startedAt: string;
  endedAt: string | null;
  outcome: string | null;
  classification: unknown;
  logPath: string;
  exitCode: number | null;
  usage: TokenUsage | null;
  /** Model and effort the run was started with (null: the CLI default). */
  model?: string | null;
  effort?: string | null;
  /** Where the run's time went (null for runs recorded before this was measured). */
  timing?: RunTiming | null;
}

/**
 * Where the wall time of a run went, measured from the CLI's stream. `model` is what is left after startup, tools and
 * compaction: the model reading and writing (thinking included). `wait` is the time the task waited for this run
 * (dependencies, a free account, the user's approval) after it was created or its previous run ended.
 */
export interface RunTiming {
  totalMs: number;
  startupMs: number;
  modelMs: number;
  toolMs: number;
  compactMs: number;
  waitMs: number;
  toolCalls: number;
  compactions: number;
  /** Model calls (Claude: assistant messages; Codex: not reported). */
  calls?: number;
}

/**
 * The model and effort a task runs with on a provider, and where each comes from: the task's own override, the role's
 * setting, the task's rating, the coordinator's settings (single-agent tasks), the role's default rating, or the CLI default.
 */
export interface TaskModelInfo {
  provider: Provider;
  model: string | null;
  effort: string | null;
  /** `rating`: the task's own rating; `plexus`: the role's default rating; `default`: whatever the CLI uses. */
  modelFrom: 'task' | 'role' | 'rating' | 'coordinator' | 'plexus' | 'default';
  effortFrom: 'task' | 'role' | 'rating' | 'coordinator' | 'plexus' | 'default';
  /** Where the mapping had to deviate (a model this account does not offer, an effort the model does not support). */
  notes: string[];
  /** The last run: what it was started with, and the model id the CLI reported (the one that did most of the work). */
  ran: { model: string | null; effort: string | null; reported: string | null; running: boolean } | null;
  /** The choice can still change something: the task is not running (it applies from its next run, or to a continuation). */
  editable: boolean;
}

/** One step of an agent's checklist (reported with the plexus_plan tool or the CLI's own todo tool). */
export interface PlanItem { text: string; status: 'pending' | 'in_progress' | 'completed' }

/** One thing the coordinator did while answering: words it wrote along the way, or a tool call. */
export interface ChatStep { kind: 'text' | 'tool'; text: string }

/**
 * What the coordinator did while answering one message: its tool calls (oldest first), its last checklist, and (newer
 * replies) its steps in order, the words it wrote between tool calls included.
 */
export interface ChatActivity { tools: string[]; plan: PlanItem[] | null; steps?: ChatStep[] }

/** Stored with a completion notice so the chat keeps the agent's answer even if the task changes later. */
export interface TaskReportSnapshot {
  task: string;
  title: string;
  status: AgentResult['status'];
  summary: string;
  issues: string[];
  followUps: string[];
}

export interface ChatMessage {
  id: number;
  projectId: string;
  sessionId: string;
  author: 'user' | 'coordinator' | 'system' | 'agent';
  text: string;
  meta: Record<string, unknown> | null;
  createdAt: string;
}

/** A coordinator conversation. `unread` counts system/agent messages the user has not seen yet. */
export interface ChatSession {
  id: string;
  projectId: string;
  requestId: string | null;
  title: string;
  archived: boolean;
  unread: number;
  /** Provider CLI conversation to resume (claude --resume / codex exec resume), bound to one account. */
  cliSessionId: string | null;
  cliAccountId: string | null;
  /** Last message id the CLI conversation already knows about. */
  cliSyncedMessageId: number;
  /** The coordinator's account, model and effort for this session (null = not chosen yet; model/effort null = CLI default). */
  coordAccountId: string | null;
  coordModel: string | null;
  coordEffort: string | null;
  /** The stored account was picked automatically (true) or chosen in this session's picker (false). */
  coordAuto: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface PlexusEvent {
  id: number;
  projectId: string | null;
  type: string;
  data: unknown;
  createdAt: string;
}

export interface Role {
  name: string;
  description: string;
  /** Preferred providers, best first (soft preference: other providers are used when these are unavailable). */
  providers: Provider[];
  /** Model per provider (e.g. { claude: 'opus' }); omitted = CLI default. */
  models: Partial<Record<Provider, string>>;
  /** Reasoning effort per provider (e.g. { claude: 'high' }); omitted = CLI default. */
  efforts: Partial<Record<Provider, string>>;
  /** Default ratings of the role's tasks (picks model and effort, Settings → Models); null = the CLI default. */
  intelligence: Intelligence | null;
  thoroughness: Thoroughness | null;
  skills: string[];
  writesCode: boolean;
  maxRuntimeMin: number;
  /** Only run on the providers listed in `providers`; never fall back to others. */
  onlyListed: boolean;
  /** Most tasks of this role running at once in a project; 0 = no limit beyond the project's maxParallel. */
  maxParallel: number;
  instructions: string;
}

export interface Skill {
  name: string;
  description: string;
  enabled: boolean;
  source: string;
  path: string;
  createdAt: string;
}

// ---------------- Agent result contract ----------------

/** Ratings on a task an agent creates (defaults/model-policy.md). A wrong value never rejects the whole result. */
const ratingFields = {
  intelligence: z.enum(INTELLIGENCE).optional().catch(undefined),
  thoroughness: z.enum(THOROUGHNESS).optional().catch(undefined),
  rating_reason: z.string().optional().catch(undefined),
};

export const FollowUpTaskSchema = z.object({
  key: z.string().optional(),
  title: z.string(),
  description: z.string().default(''),
  role: z.string().default('implementer'),
  depends_on: z.array(z.string()).default([]),
  follows: z.array(z.string()).optional(),
  acceptance: z.array(z.string()).default([]),
  paths: z.array(z.string()).default([]),
  ac_ids: z.array(z.string()).default([]),
  priority: z.number().optional(),
  ...ratingFields,
});
export type FollowUpTask = z.infer<typeof FollowUpTaskSchema>;

export const DecisionSchema = z.object({
  title: z.string(), decision: z.string(), rationale: z.string().default(''),
  /** What the decision is about, so a task's prompt carries only the decisions relevant to it. */
  paths: z.array(z.string()).default([]),
  ac_ids: z.array(z.string()).default([]),
});
export type Decision = z.infer<typeof DecisionSchema>;

export const AgentResultSchema = z.object({
  status: z.enum(['done', 'partial', 'blocked', 'failed']).default('done'),
  summary: z.string().default(''),
  decisions: z.array(DecisionSchema).default([]),
  issues: z.array(z.string()).default([]),
  questions: z.array(z.object({ question: z.string(), default_answer: z.string().default('') })).default([]),
  follow_up_tasks: z.array(FollowUpTaskSchema).default([]),
  // analyst
  project_brief: z.string().optional(),
  project_summary: z.string().optional(),
  acceptance_criteria: z.array(z.object({ id: z.string(), criterion: z.string(), verify: z.string().default('') })).optional(),
  // analyst: is the documentation enough to start, and how should the project be built
  docs_check: z.object({ sufficient: z.boolean(), questions: z.array(z.string()).default([]) }).optional(),
  execution: z.object({ mode: z.enum(['single', 'team']), reason: z.string().default('') }).optional(),
  // solo: the work needs several agents after all
  escalate: z.object({ reason: z.string().default('') }).nullable().optional(),
  // librarian: the compacted list that replaces the decisions it was given
  decisions_digest: z.array(DecisionSchema).optional(),
  // analyst / solo / architect: a short map of the code (modules, responsibilities, entry points, how to test) for later agents
  codemap: z.string().optional(),
  // planner
  tasks: z.array(FollowUpTaskSchema).optional(),
  lead: z.object({
    decision: z.enum(['continue', 'adjust', 'escalate']),
    update_tasks: z.array(z.object({ id: z.string(), description: z.string().optional(), ...ratingFields })).optional(),
    cancel_tasks: z.array(z.string()).optional(),
    add_tasks: z.array(FollowUpTaskSchema).optional(),
    messages: z.array(z.object({ id: z.string(), text: z.string() })).optional(),
    reason: z.string(),
  }).optional(),
  // reviewer
  review: z.object({ verdict: z.enum(['approve', 'changes_requested']), comments: z.array(z.string()).default([]) }).optional(),
  // evaluator
  evaluation: z.object({
    complete: z.boolean(),
    // pass "blocked": cannot be checked here (missing environment, needs a person or a decision); never becomes a gap to fix.
    criteria: z.array(z.object({
      id: z.string(), pass: z.union([z.boolean(), z.literal('blocked')]), evidence: z.string().default(''),
      needs: z.enum(['environment', 'human', 'decision']).optional(),
    })).default([]),
    report: z.string().optional(),
  }).optional(),
}).passthrough();
export type AgentResult = z.infer<typeof AgentResultSchema>;

// ---------------- Coordinator contract ----------------

/** A Request charter as the coordinator writes it (done_when: 2-5 verifiable criteria). */
const CharterSchema = z.object({ objective: z.string(), brief: z.string().optional(), done_when: z.array(z.string()).optional() });
/**
 * `request`: "R3", "new" or "none" (standalone); omitted = the Request of the followed work, else the chat's default,
 * else a new one when it follows standalone work, else none. `charter` and `request_title` apply only to a new Request
 * (or `charter` to one without a charter yet).
 */
const requestWorkFields = { request: z.string().optional(), follows: z.union([z.string(), z.array(z.string())]).optional(), charter: CharterSchema.optional(), request_title: z.string().optional() };

export const CoordinatorActionSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('resume') }),
  z.object({ type: z.literal('stop') }),
  z.object({ type: z.literal('plan_request'), request: z.string() }),
  z.object({ type: z.literal('resume_request'), request: z.string() }),
  z.object({ type: z.literal('add_task'), ...requestWorkFields, ...ratingFields, provider: z.string().optional(), title: z.string(), description: z.string().default(''), role: z.string().default('implementer'), depends_on: z.array(z.string()).default([]), priority: z.number().optional(), context: z.array(z.string()).optional(), images: z.array(z.string()).optional(), attachments: z.array(z.string()).optional(), skills: z.array(z.string()).optional() }),
  // `fresh`: start a new agent even when the last single agent could continue (its conversation is small and recent).
  z.object({ type: z.literal('solo_task'), ...requestWorkFields, ...ratingFields, provider: z.string().optional(), title: z.string(), description: z.string().default(''), account: z.string().optional(), fresh: z.boolean().optional(), /** Older form of intelligence "standard". */ size: z.enum(['small', 'large']).optional(), context: z.array(z.string()).optional(), images: z.array(z.string()).optional(), attachments: z.array(z.string()).optional(), skills: z.array(z.string()).optional() }),
  z.object({ type: z.literal('set_request_charter'), request: z.string(), ...CharterSchema.shape, force: z.boolean().optional() }),
  z.object({ type: z.literal('close_request'), request: z.string() }),
  z.object({ type: z.literal('verify_request'), request: z.string() }),
  z.object({ type: z.literal('accept_request'), request: z.string() }),
  z.object({ type: z.literal('reject_request'), request: z.string(), feedback: z.string().refine(s => !!s.trim(), 'feedback is required') }),
  z.object({ type: z.literal('reopen_request'), request: z.string() }),
  z.object({ type: z.literal('move_task'), task_id: z.string(), request: z.string() }),
  z.object({ type: z.literal('set_session_request'), request: z.string() }),
  z.object({ type: z.literal('cancel_task'), task_id: z.string() }),
  z.object({ type: z.literal('retry_task'), task_id: z.string() }),
  z.object({ type: z.literal('reprioritize'), task_id: z.string(), priority: z.number() }),
  z.object({ type: z.literal('update_task'), task_id: z.string(), description: z.string().optional(), ...ratingFields }),
  z.object({ type: z.literal('record_decision'), title: z.string(), decision: z.string(), rationale: z.string().default('') }),
  // `for`: who must follow it: "coordinator", "agents" (every agent) or role names; omitted = everyone.
  // `paths`: only agents whose task touches these paths (globs) get it. The same text again replaces the earlier line.
  z.object({ type: z.literal('add_directive'), text: z.string(), for: z.array(z.string()).optional(), paths: z.array(z.string()).optional() }),
  z.object({ type: z.literal('set_goal'), goal: z.string() }),
  z.object({ type: z.literal('replan'), reason: z.string() }),
  // Run a task on one account (another takes over while it cannot run). "auto" clears the pin.
  z.object({ type: z.literal('assign_account'), task_id: z.string(), account: z.string() }),
  // Run a task only on one provider, because the user asked for it. "auto" lets Plexus choose again.
  z.object({ type: z.literal('assign_provider'), task_id: z.string(), provider: z.string() }),
  // Remove directives whose text contains `match` (case-insensitive).
  z.object({ type: z.literal('remove_directive'), match: z.string() }),
  // Give more work to the agent that did `task_id`, in its own conversation and worktree (no fresh context).
  z.object({ type: z.literal('continue_task'), ...requestWorkFields, ...ratingFields, provider: z.string().optional(), task_id: z.string(), title: z.string().default(''), instructions: z.string(), context: z.array(z.string()).optional(), images: z.array(z.string()).optional(), attachments: z.array(z.string()).optional(), skills: z.array(z.string()).optional() }),
  // A message for the agent of `task_id`: delivered at the start of its next run (a running task gets it when its turn ends).
  z.object({ type: z.literal('send_message'), task_id: z.string(), text: z.string(), images: z.array(z.string()).optional(), attachments: z.array(z.string()).optional() }),
]);
export type CoordinatorAction = z.infer<typeof CoordinatorActionSchema>;

export const CoordinatorOutputSchema = z.object({
  reply: z.string(),
  actions: z.array(CoordinatorActionSchema).default([]),
  proposal: z.object({ summary: z.string(), actions: z.array(CoordinatorActionSchema) }).nullable().optional(),
});
export type CoordinatorOutput = z.infer<typeof CoordinatorOutputSchema>;

/** Why a task that is not running yet waits (in memory, from the last scheduling pass). `until` is when it may change (an ISO time). */
export interface WaitReason { code: string; text: string; until?: string }
