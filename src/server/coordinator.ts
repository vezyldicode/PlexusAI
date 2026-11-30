import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AgentResultSchema, CoordinatorOutputSchema, type ChatActivity, type Request, type ChatSession, type CoordinatorAction, type CoordinatorOutput, type Project, type Task } from '../shared/types.ts';
import { applyClassification, getAccount, listAccounts, runningByAccount } from './accounts.ts';
import { adapterFor } from './adapters/index.ts';
import type { McpServerSpec } from './adapters/types.ts';
import { parsePlan } from './adapters/plan.ts';
import { plexusMcp } from './mcp/spec.ts';
import { addUsage } from './usage.ts';
import { autoTitle, defaultSession, listSessions, mustSession, setCliSession, setSessionCoordinator, updateSession } from './chat.ts';
import { closeRequest, createRequest, findRequest, hasCharter, latestReviewRound, listRequests, reopenRequest, setCharter, updateRequest } from './requests.ts';
import { adoptIntoRequest, requestForFollowUp, type RequestChoice } from './request-grouping.ts';
import { latestLead, leadState, planRequest, resumeLead } from './request-lead.ts';
import { now } from './db.ts';
import { effortForRun } from './models.ts';
import { bus, recentEvents } from './events.ts';
import { appRoot, ensure, paths } from './paths.ts';
import {
  appendMemory, folderProblem, getMessage, listMessages, listProjects, messagesAfter, mustProject, postMessage, recordDecision, removeDirectives, updateMessageMeta, updateProject,
} from './projects.ts';
import { buildCoordinatorPrompt, buildCoordinatorSystem, buildCoordinatorTurnPrompt, type StatusDigest } from './prompts.ts';
import { getRole } from './roles.ts';
import { runtime } from './runtime.ts';
import { countByStatus, createTask, findTask, getTask, listTasks, setStatus, shortId, updateTask } from './tasks.ts';
import { orchestrator, pickAccount } from './orchestrator.ts';
import { addWorktree, commitAll, deleteBranchIfMerged, git, hasCommitsAhead, removeWorktree, revParse, snapshotCommit } from './util/git.ts';
import { resumeWorthIt, ROLE_EFFORT } from './worker.ts';
import { addDirective, formatScope } from './directives.ts';
import { appConfig } from './config.ts';
import { absorbCheckout, autoCommit, baseRef, ensureBase } from './checkout.ts';
import { attachmentNote, copyTaskAttachments, runFiles, sessionRefs, validateTaskAttachments } from './attachments.ts';
import type { AttachmentRef } from './attachments.ts';

/** The chat attachment ids an action names (`attachments`, or `images` as older prompts wrote it). */
const attachedIds = (a: { attachments?: string[]; images?: string[] }) => [...(a.attachments ?? []), ...(a.images ?? [])];

/** A charter as an action carries it. */
type CharterInput = { objective: string; brief?: string; done_when?: string[] };

/** One short line per event: time, task, what happened, title (details are in plexus_task / plexus_task_log). */
export function eventLine(e: { type: string; data: any; createdAt: string }): string {
  const d = e.data ?? {};
  const task = d.seq != null ? `T${d.seq}` : typeof d.task === 'string' ? d.task.split('-').pop() : '';
  const text = String(d.title ?? d.message ?? d.file ?? '').split('\n')[0];
  return [e.createdAt.slice(11, 16), task, e.type.replace(/^task\./, ''), d.status ?? '', text.length > 60 ? `${text.slice(0, 59)}…` : text]
    .filter(Boolean).join(' ');
}

/**
 * The project state for the coordinator. With `since` (the time of its last reply in a resumed conversation) only what
 * changed: active tasks (short), tasks that finished since, and new events; the rest is already in its conversation.
 */
const TASK_LIFECYCLE = new Set(['task.created', 'task.updated', 'task.started', 'task.result', 'task.merged']);

export function statusDigest(projectId: string, since?: string | null, sessionId?: string | null): StatusDigest {
  const tasks = listTasks(projectId);
  const sessions = listSessions(projectId, true);
  const current = sessions.find(s => s.id === sessionId)?.requestId;
  const requests = listRequests(projectId).filter(r => r.status === 'open').map(r => {
    const work = tasks.filter(t => t.requestId === r.id);
    const chats = sessions.filter(s => s.requestId === r.id || work.some(t => t.originSessionId === s.id));
    const obj = r.objective.replace(/\s+/g, ' ').trim();
    const charter = obj ? ` · objective${r.charterBy === 'user' ? ' (by user)' : ''}: ${obj.length > 120 ? `${obj.slice(0, 119)}…` : obj}` : ' · no charter';
    const stage = r.stage === 'awaiting' ? `awaiting acceptance (round ${latestReviewRound(r.id)})` : r.stage;
    const lead = latestLead(tasks, r.id), held = leadState(r.id)?.held;
    return `R${r.seq} ${JSON.stringify(r.title)}${r.id === current ? ' (default)' : ''}${charter}${stage && stage !== 'open' ? ` · ${stage}` : ''}${lead ? ` · lead ${shortId(lead)}` : ''}${held != null ? ` · escalated: ${held}` : ''} · ${work.map(shortId).join(',') || '-'} · sessions: ${chats.map(s => s.title || s.id).join(', ') || '-'}`;
  }).join('\n');
  const active = tasks.filter(t => !['done', 'cancelled'].includes(t.status));
  const fmt = (t: Task) => `${shortId(t)} [${t.status}] (${t.role}${t.accountId ? ` @${t.accountId}` : ''}${t.pinnedAccountId ? ` pin:${t.pinnedAccountId}` : ''}) ${t.title}` +
    `${t.deps.length ? ` deps:${t.deps.map(d => d.split('-').pop()).join(',')}` : ''}${t.paths.length ? ` paths:${t.paths.slice(0, 4).join(',')}` : ''}${t.error ? ` — ${t.error.slice(0, 150)}` : ''}`;
  const accounts = listAccounts().map(a => `${a.id} (${a.provider}) ${a.enabled ? a.state : 'disabled'}${a.cooldownUntil ? ` until ${a.cooldownUntil}` : ''}` +
    `${a.quota?.primary ? ` 5h:${a.quota.primary.usedPercent ?? '?'}%` : ''}${a.quota?.secondary ? ` week:${a.quota.secondary.usedPercent ?? '?'}%` : ''} running:${a.running ?? 0}`).join('\n');
  // Task lifecycle events repeat what the task lines below already say (status, result summary), so they stay out.
  const evs = recentEvents(projectId, appConfig().digestEvents).filter(e => !TASK_LIFECYCLE.has(e.type) && (!since || e.createdAt > since));
  const events = evs.map(eventLine).join('\n');
  const finished = tasks.filter(t => ['done', 'cancelled'].includes(t.status) && (!since || t.updatedAt > since));
  const nDone = appConfig().digestDone;
  const done = since ? finished : nDone ? finished.filter(t => t.status === 'done').slice(-nDone) : [];
  const doneLine = done.length ? `(${since ? 'finished since' : 'recently done'}) ${done.map(t => `${shortId(t)} [${t.status}] ${t.title}${t.result?.summary ? ` — ${t.result.summary.slice(0, 200)}` : ''}`).join('; ')}` : '';
  return {
    tasks: [...active.map(fmt), doneLine].filter(Boolean).join('\n') || '(no tasks yet)',
    accounts: accounts || '(no accounts)',
    events: events || '(none)',
    counts: JSON.stringify(countByStatus(projectId)),
    requests,
  };
}

export function parseCoordinatorOutput(text: string): CoordinatorOutput | null {
  const candidates = [text.trim()];
  const block = [...text.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/g)].map(m => m[1]);
  candidates.push(...block);
  const a = text.indexOf('{'), b = text.lastIndexOf('}');
  if (a >= 0 && b > a) candidates.push(text.slice(a, b + 1));
  for (const c of candidates) {
    try {
      const r = CoordinatorOutputSchema.safeParse(JSON.parse(c));
      if (r.success) return r.data;
    } catch { /* next */ }
  }
  return null;
}

/**
 * The single agent a new chat request can continue: the last solo task of the same chat session, if its conversation is
 * still cheap to resume. Conversation reuse stays scoped to the chat, independently of Request grouping.
 */
function soloLane(projectId: string, sessionId?: string | null): Task | null {
  const last = listTasks(projectId).filter(t => t.kind === 'solo' && t.status === 'done' && t.cliSessionId && (!sessionId || t.originSessionId === sessionId)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
  return last && resumeWorthIt(last.cliCtxTokens, last.cliUsedAt) ? last : null;
}

/**
 * The coordinator conversation a new single agent can fork (Claude only: Codex cannot copy a thread): the agent then
 * starts with everything the coordinator read and discussed instead of re-reading the code. Only while that conversation
 * is still cheap to continue. `turn` is the turn that just ended (its reply is not posted yet when its actions run).
 */
function coordinatorFork(projectId: string, sessionId: string | null | undefined, turn?: { ctx: number; at: string }): Partial<Task> | null {
  if (!sessionId) return null;
  const p = mustProject(projectId);
  if (!p.settings.resumeSessions) return null;
  let s; try { s = mustSession(sessionId); } catch { return null; }
  if (!s.cliSessionId || !s.cliAccountId) return null;
  const acct = getAccount(s.cliAccountId);
  if (!acct || acct.provider !== 'claude') return null;
  const last = turn ?? (() => {
    const m = listMessages(projectId, 60, sessionId).filter(x => x.author === 'coordinator' && x.meta?.cli).at(-1);
    return m ? { ctx: Number((m.meta?.tokens as any)?.lastCtx ?? 0), at: m.createdAt } : null;
  })();
  if (!last || !resumeWorthIt(last.ctx, last.at)) return null;
  return { cliSessionId: s.cliSessionId, cliAccountId: acct.id, cliCtxTokens: last.ctx, cliUsedAt: last.at, cliForkCwd: p.path, lastAccountId: acct.id };
}

const accountRef = (ref: string) => {
  if (!ref || ref === 'auto') return null;
  const a = getAccount(ref) ?? listAccounts().find(x => x.label === ref);
  if (!a) throw new Error(`unknown account ${ref}`);
  return a.id;
};

const RESUME_HELD = 'resume held';

/** Pipeline work a resume would continue: unfinished tasks that are not chat requests. */
function unfinishedPipeline(projectId: string): Task[] {
  return listTasks(projectId).filter(t => !t.adhoc && ['pending', 'interrupted', 'blocked', 'in_review'].includes(t.status));
}

/** Apply coordinator / user actions. Returns human-readable summaries. */
export function applyActions(projectId: string, actions: CoordinatorAction[], by = 'coordinator', sessionId?: string | null, turn?: { ctx: number; at: string }): string[] {
  const p = mustProject(projectId);
  const done: string[] = [];
  const task = (ref: string) => { const t = findTask(projectId, ref); if (!t || t.projectId !== projectId) throw new Error(`unknown task ${ref}`); return t; };
  const followIds = (f: string | string[] | undefined) => f === undefined ? undefined : (Array.isArray(f) ? f : [f]).map(ref => task(ref).id);
  const session = () => {
    const s = sessionId ? mustSession(sessionId) : null;
    if (s && s.projectId !== projectId) throw new Error('chat session belongs to another project');
    return s;
  };
  const request = (ref: string) => {
    const r = findRequest(projectId, ref);
    if (!r) throw new Error(`unknown request ${ref}`);
    return r;
  };
  // Charters written by the user stay as they are unless the user asked (force) or approved this action (by !== coordinator).
  const charterBy = by === 'coordinator' ? 'coordinator' as const : 'user' as const;
  const writeCharter = (r: Request, c: CharterInput, force = false): Request | null => {
    if (r.charterBy === 'user' && charterBy === 'coordinator' && !force) return null;
    return setCharter(r.id, { objective: c.objective, brief: c.brief, doneWhen: c.done_when }, charterBy);
  };
  // A charter given with the work sets up a new Request (or one that has none yet); an existing charter is not replaced.
  // A Request made by grouping a follow-up is named after `requestTitle` (the user's goal as it stands now) when given.
  const setUp = (choice: RequestChoice, charter?: CharterInput, requestTitle?: string): string => {
    const r = choice.request;
    if (charter && (choice.created || !hasCharter(r))) writeCharter(r, charter);
    if (requestTitle?.trim() && choice.created) updateRequest(r.id, { title: requestTitle.trim() });
    if (choice.adopted.length) {
      done.push(`R${r.seq} ${choice.created ? 'created for this follow-up' : 'joined'}; moved ${choice.adopted.map(shortId).join(', ')} into it` +
        (choice.created && !charter ? `: give it a charter for the user's combined goal (set_request_charter R${r.seq})` : ''));
    }
    return r.id;
  };
  // Which Request new chat work joins (see request-grouping.ts): "none" → standalone; "new" → a new one; "R3" → that one;
  // else the Request of the work it follows, else the chat's default (only the user sets it), else a new Request when it
  // follows standalone work (grouping both), else none: one simple pass stays standalone.
  const workRequest = (ref: string | undefined, title: string, follows?: string[], charter?: CharterInput, requestTitle?: string): string | null => {
    const s = session();
    if (ref === 'none') return null;
    const followed = (follows ?? []).map(id => getTask(id)!).filter(Boolean);
    if (ref === 'new') {
      // Keep the supplied task/chat title verbatim, including the user's language; existing titles stay untouched.
      const r = createRequest(projectId, { title: requestTitle?.trim() || title });
      return setUp({ request: r, created: true, adopted: adoptIntoRequest(projectId, followed, r.id) }, charter);
    }
    if (ref !== undefined) {
      let r = request(ref);
      if (r.status === 'closed') r = reopenRequest(r.id);
      return setUp({ request: r, created: false, adopted: adoptIntoRequest(projectId, followed, r.id) }, charter);
    }
    const choice = requestForFollowUp(projectId, followed, s?.requestId ?? null, title);
    if (choice) return setUp(choice, charter, requestTitle);
    // A charter says the work has a goal to hold and accept: it gets a Request even without "new".
    return charter ? workRequest('new', title, follows, charter, requestTitle) : null;
  };
  for (const a of actions) {
    try {
      switch (a.type) {
        case 'pause': orchestrator.pause(projectId, sessionId); done.push('paused'); break;
        case 'resume': {
          // The coordinator never restarts the user's unfinished pipeline on its own: that needs the user's approval.
          const left = by === 'coordinator' ? unfinishedPipeline(projectId) : [];
          if (left.length) { done.push(`${RESUME_HELD}: ${left.length} unfinished pipeline task(s) would continue (${left.slice(0, 8).map(shortId).join(', ')}); the user approves it as a proposal`); break; }
          void orchestrator.resume(projectId, sessionId); done.push('resumed'); break;
        }
        case 'stop': orchestrator.stop(projectId, sessionId); done.push('stopped'); break;
        case 'plan_request': {
          session();
          const r = request(a.request), t = planRequest(projectId, r.id, sessionId);
          done.push(`${shortId(t)} plans R${r.seq} as lead`);
          void orchestrator.tick();
          break;
        }
        case 'resume_request': {
          const r = request(a.request);
          resumeLead(r.id);
          done.push(`resumed R${r.seq}`);
          void orchestrator.tick();
          break;
        }
        case 'add_task': {
          validateTaskAttachments(sessionId, attachedIds(a));
          const follows = followIds(a.follows);
          const requestId = workRequest(a.request, a.title, follows, a.charter, a.request_title);
          const status = mustProject(projectId).status;
          // The pipeline is paused / stopped / not started: the task is part of this chat request. It runs now (with its
          // review, fixes and merge) and the rest of the pipeline stays as it is. It can only wait for finished work or
          // for other tasks of a request: a paused pipeline task would never run.
          const request = status !== 'running' && status !== 'completed';
          const refs = a.depends_on.map(d => findTask(projectId, d)).filter((x): x is Task => !!x);
          const kept = request ? refs.filter(d => d.adhoc || d.status === 'done') : refs;
          const dropped = refs.filter(d => !kept.includes(d));
          const t = createTask(projectId, { title: a.title, description: a.description, role: a.role, kind: a.role === 'implementer' ? 'build' : 'custom', deps: kept.map(d => d.id), priority: a.priority ?? 70, originSessionId: sessionId, adhoc: request, requestId, follows });
          copyTaskAttachments(sessionId, attachedIds(a), t.id);
          done.push(`added ${shortId(t)} "${t.title}"${request ? ` (runs now for this request; the ${status} pipeline is not touched)` : ''}` +
            (dropped.length ? `; not waiting for ${dropped.map(shortId).join(', ')} (paused pipeline work)` : ''));
          if (request) void orchestrator.tick();
          else if (status === 'completed') { void orchestrator.resume(projectId, sessionId); done.push('project resumed'); }
          break;
        }
        case 'solo_task': {
          validateTaskAttachments(sessionId, attachedIds(a));
          // One agent on the coordinator's model, outside the project pipeline. It forks the coordinator's conversation when
          // it can (it knows what was just investigated and agreed); otherwise it continues the last single agent when that
          // one is still cheap to resume (it knows the code already), unless asked for a fresh one.
          const pin = a.account ? accountRef(a.account) : null;
          // Reusing the last agent's conversation (soloLane) is not "follows": only an explicit follows links the tasks.
          const follows = followIds(a.follows);
          const requestId = workRequest(a.request, a.title, follows, a.charter, a.request_title);
          const fork = a.fresh ? null : coordinatorFork(projectId, sessionId, turn);
          const forkOk = fork && (!pin || pin === fork.cliAccountId);
          const lane = a.fresh || forkOk ? null : soloLane(projectId, sessionId);
          const t = createTask(projectId, { title: a.title, description: a.description, role: 'solo', kind: 'solo', priority: 75, originSessionId: sessionId, adhoc: true, laneFrom: lane, pinnedAccountId: pin, requestId, follows });
          copyTaskAttachments(sessionId, attachedIds(a), t.id);
          if (forkOk) updateTask(t.id, fork!, true);
          done.push(`${shortId(t)} "${t.title}" started (single agent${forkOk ? ', continuing from this conversation' : t.laneFrom && lane ? `, continuing ${shortId(lane)}'s conversation` : ''})`);
          void orchestrator.tick();
          break;
        }
        case 'continue_task': {
          const prev = task(a.task_id);
          session();
          const follows = followIds(a.follows);
          const joined = (follows ?? []).some(f => getTask(f)?.requestId);
          const t = orchestrator.continueTask(prev.id, a.instructions, a.title, sessionId, false, attachedIds(a), follows);
          // Continuing standalone work grouped both into a new Request: name it and give it the charter sent with it.
          if (t.id !== prev.id && !prev.requestId && t.requestId) {
            setUp({ request: request(t.requestId), created: !joined, adopted: [getTask(prev.id)!] }, a.charter, a.request_title);
          }
          done.push(t.id === prev.id ? `message queued for ${shortId(prev)} (still active)` : `${shortId(t)} continues ${shortId(prev)}${t.laneFrom ? ' in its conversation' : ''}`);
          break;
        }
        case 'send_message': { const t = task(a.task_id); const copied = copyTaskAttachments(sessionId, attachedIds(a), t.id); orchestrator.sendMessage(t.id, [a.text, attachmentNote(copied)].filter(Boolean).join('\n')); done.push(`message for ${shortId(t)} queued`); break; }
        case 'set_request_charter': {
          const r = request(a.request);
          const out = writeCharter(r, a, !!a.force);
          done.push(out ? `charter of R${r.seq} set` : `charter of R${r.seq} kept: the user wrote it (set "force": true only when the user asks to change it)`);
          break;
        }
        case 'verify_request': { const r = request(a.request); orchestrator.verifyRequest(r.id); done.push(`verifying R${r.seq}`); break; }
        case 'accept_request': { const r = request(a.request); orchestrator.acceptRequest(r.id); done.push(`accepted R${r.seq}`); break; }
        case 'reject_request': { const r = request(a.request); orchestrator.rejectRequest(r.id, a.feedback); done.push(`returned R${r.seq} for rework`); break; }
        case 'close_request': { const r = request(a.request); closeRequest(r.id); done.push(`closed R${r.seq}`); break; }
        case 'reopen_request': { const r = request(a.request); reopenRequest(r.id); done.push(`reopened R${r.seq}`); break; }
        case 'move_task': {
          const t = task(a.task_id), r = request(a.request);
          updateTask(t.id, { requestId: r.id });
          done.push(`moved ${shortId(t)} to R${r.seq}`);
          break;
        }
        case 'set_session_request': {
          const s = session();
          if (!s) throw new Error('chat session is required');
          // The chat's default: new work in this chat joins it (unless it says "none" or follows other work).
          updateSession(s.id, { requestId: a.request === 'none' ? null : workRequest(a.request, s.title || 'New request') });
          done.push(`session request set to ${a.request}`);
          break;
        }
        case 'assign_account': {
          const t = task(a.task_id);
          const id = accountRef(a.account);
          updateTask(t.id, { pinnedAccountId: id });
          done.push(id ? `${shortId(t)} pinned to ${id}` : `${shortId(t)} unpinned`);
          void orchestrator.tick();
          break;
        }
        case 'remove_directive': {
          const gone = removeDirectives(p, a.match);
          done.push(gone.length ? `removed ${gone.length} directive(s)` : `no directive matched "${a.match}"`);
          break;
        }
        case 'cancel_task': { const t = task(a.task_id); orchestrator.cancelTask(t.id); done.push(`cancelled ${shortId(t)}`); break; }
        case 'retry_task': { const t = task(a.task_id); orchestrator.retryTask(t.id); done.push(`retrying ${shortId(t)}`); break; }
        case 'reprioritize': { const t = task(a.task_id); updateTask(t.id, { priority: a.priority }); done.push(`${shortId(t)} priority → ${a.priority}`); break; }
        case 'update_task': { const t = task(a.task_id); updateTask(t.id, { description: a.description }); done.push(`updated ${shortId(t)}`); break; }
        case 'record_decision': recordDecision(p, a, `user via ${by}`); done.push(`decision "${a.title}" recorded`); break;
        case 'add_directive': {
          const scope = { for: (a.for ?? []).map(x => x.trim().toLowerCase()).filter(Boolean), paths: (a.paths ?? []).map(x => x.trim()).filter(Boolean) };
          const replaced = addDirective(p, a.text, scope, now());
          done.push(`directive ${replaced ? 'updated' : 'added'}${formatScope(scope) ? ` ${formatScope(scope).trim()}` : ' (for everyone)'}`);
          break;
        }
        case 'set_goal': updateProject(projectId, { goal: a.goal }); done.push('goal updated'); break;
        case 'replan': {
          let n = 0;
          for (const t of listTasks(projectId)) if (['pending', 'interrupted', 'blocked'].includes(t.status) && ['build', 'custom'].includes(t.kind)) { orchestrator.cancelTask(t.id); n++; }
          appendMemory(p, 'directives.md', `- Replan requested: ${a.reason} _(${now().slice(0, 16)})_`);
          createTask(projectId, { title: 'Re-plan remaining work', role: 'planner', kind: 'plan', priority: 95, originSessionId: sessionId, description: `Re-plan the remaining work. Reason: ${a.reason}\nInspect what is already built on the main branch and plan only what is missing or must change.` });
          updateProject(projectId, { phase: 'plan' });
          done.push(`replanning (cancelled ${n} pending task(s))`);
          break;
        }
      }
    } catch (e: any) { done.push(`failed: ${a.type} — ${e?.message ?? e}`); }
  }
  return done;
}

// ---------------- the coordinator's own edits ----------------

/**
 * Work the coordinator did itself (a main-checkout edit or a merged workspace) becomes a finished task of kind
 * `coordinator`, so it shows up with the other tasks: title = message, paths = files changed, linked to its chat session.
 */
export function recordCoordinatorWork(projectId: string, how: 'main' | 'workspace', message: string, files: string[], sessionId?: string | null, follows: string[] = []): Task | null {
  const msg = message.trim() || (how === 'main' ? 'Coordinator edit' : 'Coordinator change');
  if (!files.length) return null;
  const where = how === 'main' ? 'Edited in the project folder' : 'Merged from the coordinator worktree';
  const session = sessionId ? mustSession(sessionId) : null;
  if (session && session.projectId !== projectId) throw new Error('chat session belongs to another project');
  // The same rule as delegated work (request-grouping.ts): a simple edit stays standalone; an edit that follows earlier
  // work joins its Request, or groups standalone work with it into a new one.
  const followed = follows.map(ref => findTask(projectId, ref)).filter((t): t is Task => !!t && t.projectId === projectId);
  const title = msg.split(/\r?\n/)[0].slice(0, 120);
  const requestId = requestForFollowUp(projectId, followed, session?.requestId ?? null, title)?.request.id ?? null;
  const t = createTask(projectId, {
    title, description: msg, role: 'coordinator', kind: 'coordinator', adhoc: true,
    priority: 0, paths: files, originSessionId: sessionId ?? null, requestId, follows: followed.map(x => x.id),
  });
  return setStatus(t.id, 'done', { result: AgentResultSchema.parse({ status: 'done', summary: `${where}: ${files.length} file${files.length === 1 ? '' : 's'} changed.` }) });
}

/** Snapshot of the project folder when the coordinator started editing it, to list the files it changed. */
const mainSnaps = new Map<string, { snap: string; at: number }>();
const folderSnapshot = async (p: Project) =>
  snapshotCommit(p.path, await revParse(p.path, 'HEAD'), 'plexus: folder before coordinator edit (not on any branch)').catch(() => null);
const changedFiles = async (repo: string, ...range: string[]) =>
  (await git(repo, 'diff', '--name-only', '--no-renames', ...range)).stdout.split(/\r?\n/).map(x => x.trim()).filter(Boolean);

/** Another chat session holds the main checkout (a holder or caller without a session never conflicts). */
const heldByOther = (projectId: string, sessionId?: string | null) => {
  const holder = orchestrator.mainHolder(projectId);
  return holder && sessionId && holder !== sessionId ? holder : null;
};

/**
 * Start editing the main checkout: merges wait until plexus_main_commit (or 10 minutes). One chat session at a time:
 * while another one edits the folder, the answer says so at once (waiting would stall the tool call for minutes).
 */
export async function beginMainEdit(projectId: string, sessionId?: string | null): Promise<string> {
  const p = mustProject(projectId);
  if (heldByOther(p.id, sessionId)) {
    return `Not started: another chat session is editing ${p.path} right now (until its plexus_main_commit, ${appConfig().mainHoldMin} min at most). ` +
      'Do not edit the project folder. Use plexus_workspace (your own worktree) or a solo_task instead, or try again later.';
  }
  await orchestrator.holdMain(p.id, sessionId ?? null);
  // A second begin within the same hold keeps the first snapshot; an old one (the hold timed out) is replaced.
  const held = mainSnaps.get(p.id);
  if (!held || Date.now() - held.at > appConfig().mainHoldMin * 60_000) {
    const snap = await folderSnapshot(p);
    if (snap) mainSnaps.set(p.id, { snap, at: Date.now() }); else mainSnaps.delete(p.id);
  }
  const st = (await git(p.path, 'status', '--short')).stdout.trim();
  return `Merges are held until plexus_main_commit (10 min at most). You may edit ${p.path} now.` +
    (autoCommit() ? '' : ' Do not run git commit there: your edits stay uncommitted for the user to review and commit.') +
    (st ? `
Already uncommitted there (the user's own work or earlier Plexus changes: leave it alone):
${st}` : '');
}

/**
 * The coordinator finished editing the main checkout: let merges continue. Without auto-commit nothing is committed; the
 * folder (with the edits) becomes the base later tasks start from. With auto-commit the edits are committed on the branch.
 * A session that does not hold the folder (its hold timed out and another session took it) changes nothing.
 */
export async function commitMainEdit(projectId: string, message: string, sessionId?: string | null, follows: string[] = []): Promise<string> {
  const p = mustProject(projectId);
  if (heldByOther(p.id, sessionId)) {
    return 'Nothing done: your hold on the project folder ran out and another chat session is editing it now. ' +
      "Your edits stay in the folder as they are; that session's commit takes them in.";
  }
  const before = mainSnaps.get(p.id)?.snap;
  mainSnaps.delete(p.id);
  try {
    const after = before ? await folderSnapshot(p) : null;
    if (before && after) recordCoordinatorWork(p.id, 'main', message, await changedFiles(p.path, before, after), sessionId, follows);
    if (!autoCommit()) {
      const notice = await absorbCheckout(p);
      return notice || 'Done. Your edits are left uncommitted in the project folder (the user commits them); tasks started from now on see them.';
    }
    const ok = await commitAll(p.path, message.trim() || 'chore: coordinator edit');
    return ok ? `Committed on ${p.mainBranch}: ${(await git(p.path, 'log', '--oneline', '-1')).stdout.trim()}` : 'Nothing to commit.';
  } finally { orchestrator.releaseMain(p.id); }
}

/**
 * Each chat session has its own coordinator worktree and branch, so two chats working at once never share (or reset)
 * each other's edits. Session ids are `<project>-c<hex>`: the last part names the worktree and branch.
 */
const LEGACY_COORD_BRANCH = 'plexus/coordinator';
const COORD_DIR = 'coordinator-';
const coordKey = (sessionId: string) => sessionId.split('-').pop()!;
const coordBranch = (sessionId: string) => `plexus/coord-${coordKey(sessionId)}`;
const coordWorktree = (p: Project, sessionId: string) => join(ensure(join(paths.worktrees, p.id)), COORD_DIR + coordKey(sessionId));
/** The session a workspace call belongs to: the one named, or the project's default chat (older callers name none). */
const workspaceSession = (projectId: string, sessionId?: string | null) => {
  const s = sessionId ? mustSession(sessionId) : defaultSession(projectId);
  if (s.projectId !== projectId) throw new Error('chat session belongs to another project');
  return s.id;
};

/** The coordinator's own worktree for larger edits, on its branch, fresh from the base when nothing is pending. */
export async function coordinatorWorkspace(projectId: string, sessionId?: string | null): Promise<string> {
  const p = mustProject(projectId);
  const sid = workspaceSession(p.id, sessionId);
  await ensureBase(p);
  const base = baseRef(p);
  const wt = coordWorktree(p, sid), branch = coordBranch(sid);
  if (!existsSync(wt)) await addWorktree(p.path, wt, { branch, newBranchFrom: base });
  else if (!(await hasCommitsAhead(p.path, branch, base)) && !(await git(wt, 'status', '--porcelain')).stdout.trim()) {
    await git(wt, 'reset', '--hard', base);
  }
  return `Your worktree: ${wt} (branch ${branch}, Plexus-internal, used by this chat only). Edit and test there, then call plexus_workspace_merge.` +
    (autoCommit() ? '' : ' The result reaches the project folder as uncommitted changes; the user commits them.');
}

/** Merge the coordinator's worktree into the base through the merge queue (its branch is internal to Plexus). */
export async function mergeCoordinatorWorkspace(projectId: string, message: string, sessionId?: string | null, follows: string[] = []): Promise<string> {
  const p = mustProject(projectId);
  const sid = workspaceSession(p.id, sessionId);
  const wt = coordWorktree(p, sid), branch = coordBranch(sid);
  if (!existsSync(wt)) return 'No coordinator worktree: call plexus_workspace first.';
  const base = baseRef(p);
  await commitAll(wt, message.trim() || 'chore: coordinator change');
  if (!(await hasCommitsAhead(p.path, branch, base))) return 'Nothing to merge.';
  const files = await changedFiles(p.path, `${base}...${branch}`).catch(() => [] as string[]);
  const r = await orchestrator.mergeCoordinatorBranch(p, branch, `merge coordinator: ${message.trim() || 'change'}`);
  if (r.ok) { await git(wt, 'reset', '--hard', base); recordCoordinatorWork(p.id, 'workspace', message, files, sid, follows); }
  const done = autoCommit() ? `Merged into ${p.mainBranch}.` : 'Merged; the changes are in the project folder, uncommitted (the user commits them).';
  return r.ok ? done : `Not merged (${r.detail.slice(0, 800)}). Resolve it in your worktree (git merge ${base}) and try again.`;
}

/**
 * Remove a coordinator worktree. Unmerged edits are committed on its branch first, and a branch with commits of its own
 * stays (plexus/coord-…), so nothing is lost; a branch fully in the base is deleted.
 */
async function dropWorkspace(p: Project, wt: string, branch: string): Promise<void> {
  if (!existsSync(wt)) return;
  await commitAll(wt, 'wip: coordinator chat closed').catch(() => false);
  await removeWorktree(p.path, wt).catch(() => {});
  await deleteBranchIfMerged(p.path, branch, baseRef(p)).catch(() => false);
}

/** A chat session is being deleted: its hold on the project folder ends and its worktree goes. */
export async function closeSessionWorkspace(projectId: string, sessionId: string): Promise<void> {
  const p = mustProject(projectId);
  if (orchestrator.mainHolder(p.id) === sessionId) { mainSnaps.delete(p.id); orchestrator.releaseMain(p.id); }
  if (folderProblem(p)) return;
  await dropWorkspace(p, coordWorktree(p, sessionId), coordBranch(sessionId));
}

/**
 * Startup sweep: worktrees of deleted chat sessions, and the single shared worktree of earlier versions when it holds
 * nothing (with unmerged work it stays, on branch plexus/coordinator, for the user to merge or delete).
 */
export async function sweepCoordinatorWorkspaces(): Promise<void> {
  for (const p of listProjects()) {
    if (folderProblem(p)) continue;
    const dir = join(paths.worktrees, p.id);
    if (!existsSync(dir)) continue;
    try {
      const live = new Set(listSessions(p.id, true).map(s => coordKey(s.id)));
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(COORD_DIR) || live.has(name.slice(COORD_DIR.length))) continue;
        await dropWorkspace(p, join(dir, name), `plexus/coord-${name.slice(COORD_DIR.length)}`);
      }
      const legacy = join(dir, 'coordinator');
      if (existsSync(legacy) && !(await hasCommitsAhead(p.path, LEGACY_COORD_BRANCH, baseRef(p))) && !(await git(legacy, 'status', '--porcelain')).stdout.trim()) {
        await removeWorktree(p.path, legacy);
        await deleteBranchIfMerged(p.path, LEGACY_COORD_BRANCH, baseRef(p));
      }
    } catch { /* the next start tries again */ }
  }
}

// ---------------- chat ----------------

/** One answer at a time per chat session: a resumed CLI conversation must not get two turns at once. */
const chatLocks = new Map<string, Promise<unknown>>();

export async function handleChat(projectId: string, text: string, sessionId?: string | null, files: AttachmentRef[] = []): Promise<void> {
  mustProject(projectId);
  const session = sessionId ? mustSession(sessionId) : defaultSession(projectId);
  if (session.projectId !== projectId) throw new Error('chat session belongs to another project');
  const userMsg = postMessage(projectId, 'user', text, files.length ? { attachments: files } : null, session.id);
  autoTitle(session.id, text || files[0]?.name || 'Attachment');
  const run = (chatLocks.get(session.id) ?? Promise.resolve()).catch(() => {}).then(() => answer(projectId, session.id, userMsg.id, text, files));
  chatLocks.set(session.id, run);
  try { await run; } finally { if (chatLocks.get(session.id) === run) chatLocks.delete(session.id); }
}

/** The account the coordinator would answer the next message on, and with which model/effort setting. */
export function coordinatorTarget(p: Project, session?: Pick<ChatSession, 'coordAccountId' | 'coordModel' | 'coordEffort' | 'coordAuto'> | null) {
  const role = getRole('coordinator');
  const fake = { role: 'coordinator', kind: 'custom', status: 'pending', authorAccountId: null, lastAccountId: null, pinnedAccountId: null, cliAccountId: null } as unknown as Task;
  // Chat must stay responsive: the coordinator may share an account with a running worker
  // (a CLI account can run several sessions; they just share its quota).
  const accounts = listAccounts().map(a => ({ ...a, running: 0 }));
  const canRun = (id: string) => pickAccount(p, fake, accounts.filter(a => a.id === id));
  const pinnedId = p.settings.coordinatorAccountId;
  // A session stays on the account, model and effort it was given while that account can run: no re-ranking by quota.
  const storedId = session?.coordAccountId ?? null;
  const stored = storedId ? canRun(storedId) : null;
  if (stored) {
    return { role, accounts, pinnedId, pinned: stored.id === pinnedId ? stored : null, account: stored,
      model: session!.coordModel ?? undefined, effort: session!.coordEffort ?? undefined, moved: null, stored: true, auto: session!.coordAuto };
  }
  // No choice yet, or the stored account cannot run: the pinned account when it can run, else automatic selection.
  // A session set to Automatic stays automatic: the project's pinned account does not take it over.
  const pinned = pinnedId && pinnedId !== storedId && !(storedId && session?.coordAuto) ? canRun(pinnedId) : null;
  const account = pinned ?? pickAccount(p, fake, accounts.filter(a => a.id !== storedId));
  const model = account ? p.settings.coordinatorModels?.[account.provider] || role.models[account.provider] : undefined;
  const effort = account ? p.settings.coordinatorEfforts?.[account.provider] || role.efforts?.[account.provider] || ROLE_EFFORT.coordinator : undefined;
  let moved: { from: string; why: string } | null = null;
  if (storedId) {
    const a = accounts.find(x => x.id === storedId);
    const why = !a ? 'no longer exists' : !a.enabled ? 'is disabled'
      : a.cooldownUntil && a.cooldownUntil > now() ? `is out of quota until ${a.cooldownUntil}` : `is ${a.state}`;
    moved = { from: a ? a.label || a.id : storedId, why };
  }
  // A pick is "automatic" unless it is the project's pinned account (what a new chat starts from).
  return { role, accounts, pinnedId, pinned, account, model, effort, moved, stored: false, auto: !account || account.id !== pinnedId };
}

/**
 * A coordinator picker change in one chat session: changes only that session's stored account/model/effort (used for
 * its next message), never the project settings (the default for new chats) nor other sessions.
 * `accountId: null` = Automatic: drops the session's own account choice; it gets an automatically picked account (not
 * the project's pinned one), kept until that account cannot run. A model/effort change applies to the account the
 * session answers on; `null` there means the coordinator role's default.
 */
export function setSessionChoice(sessionId: string, patch: { accountId?: string | null; model?: string | null; effort?: string | null }): ChatSession {
  const s = mustSession(sessionId);
  const p = mustProject(s.projectId);
  const role = getRole('coordinator');
  let acc, auto: boolean;
  if ('accountId' in patch && !patch.accountId) {
    acc = coordinatorTarget({ ...p, settings: { ...p.settings, coordinatorAccountId: null } }, null).account;
    if (!acc) { setSessionCoordinator(s.id, null); return mustSession(s.id); }
    auto = true;
  } else if (patch.accountId) {
    acc = getAccount(patch.accountId);
    if (!acc) throw new Error(`unknown account ${patch.accountId}`);
    auto = false;
  } else {
    const t = coordinatorTarget(p, s);
    acc = t.account;
    if (!acc) throw new Error('no account can answer right now');
    auto = t.auto;
  }
  const prov = acc.provider;
  // Same provider as the stored choice: keep its model/effort; otherwise start from the project's defaults for it.
  const keep = !!s.coordAccountId && getAccount(s.coordAccountId)?.provider === prov;
  const model = 'model' in patch ? patch.model || role.models[prov] || null
    : keep ? s.coordModel : p.settings.coordinatorModels?.[prov] || role.models[prov] || null;
  const effort = 'effort' in patch ? patch.effort || role.efforts?.[prov] || ROLE_EFFORT.coordinator
    : keep ? s.coordEffort : p.settings.coordinatorEfforts?.[prov] || role.efforts?.[prov] || ROLE_EFFORT.coordinator;
  setSessionCoordinator(s.id, { accountId: acc.id, model, effort, auto });
  return mustSession(s.id);
}

/** Tool calls kept with one coordinator reply (the rest are in its log). */
const MAX_ACTIVITY = 200;

/**
 * The words of a coordinator message worth showing while it works: its JSON answer (bare or in a ```json block) is
 * left out, since it becomes the reply and its actions. Empty when the message is only that JSON.
 */
export function chatProse(text: string): string {
  const t = text.replace(/```json\s*\n[\s\S]*?(```|$)/g, '').trim();
  if (t.startsWith('{') && parseCoordinatorOutput(t)) return '';
  const brace = t.search(/\n\s*\{\s*"reply"/);
  return (brace >= 0 ? t.slice(0, brace) : t).trim();
}

/** The `plexus` MCP server the coordinator's CLI starts (it calls back into this daemon's API). */
export function coordinatorMcp(projectId: string, sessionId: string): McpServerSpec | undefined {
  if (!runtime.port || !runtime.token) return undefined;
  return plexusMcp({ PLEXUS_API: `http://127.0.0.1:${runtime.port}`, PLEXUS_TOKEN: runtime.token, PLEXUS_PROJECT: projectId, PLEXUS_SESSION: sessionId });
}

async function answer(projectId: string, sessionId: string, userMsgId: number, text: string, files: AttachmentRef[] = []): Promise<void> {
  const p = mustProject(projectId);
  const say = (author: 'system' | 'coordinator', body: string, meta: Record<string, unknown> | null = null) => postMessage(projectId, author, body, meta, sessionId);
  const missing = folderProblem(p);
  if (missing) { say('system', missing, { level: 'attention' }); return; }
  const session = mustSession(sessionId);
  const { role, accounts, pinnedId, pinned, account, model, effort, moved, auto } = coordinatorTarget(p, session);
  if (moved && account) say('system', `${moved.from} ${moved.why}; this chat moves to ${account.label || account.id}.`);
  else if (pinnedId && !pinned && account && !session.coordAccountId) {
    const a = accounts.find(x => x.id === pinnedId);
    say('system', `${a ? `${a.label || a.id} is ${a.enabled ? a.state : 'disabled'}` : `Account ${pinnedId} no longer exists`}; the coordinator answers on ${account.label || account.id} instead.`);
  }
  if (!account) {
    say('system', 'No account is available to answer right now. The controls (pause/stop/resume, task actions) still work; your message is kept in the history.', { level: 'attention' });
    return;
  }
  if (session.coordAccountId !== account.id) setSessionCoordinator(sessionId, { accountId: account.id, model: model ?? null, effort: effort ?? null, auto });
  const eff = await effortForRun(account, model, effort);
  if (eff.warning) say('system', `Coordinator: ${eff.warning}.`);

  // Continue the provider CLI conversation when it belongs to this very account (its history lives in the account's home)
  // and has not grown too large; otherwise start one with the recent chat history of this session in the prompt.
  const mcp = coordinatorMcp(projectId, sessionId);
  const tools = !!mcp;
  const lastReply = listMessages(projectId, Math.max(40, appConfig().chatHistoryMessages * 2), sessionId).filter(m => m.author === 'coordinator' && m.id < userMsgId).at(-1);
  const lastCtx = Number((lastReply?.meta?.tokens as any)?.lastCtx ?? 0);
  // Role, how it works and the output format: the system prompt, sent every turn (a Claude resume does not keep it).
  const system = buildCoordinatorSystem(p, role, tools);
  const available = sessionRefs(sessionId);
  const fmtSize = (n?: number) => n == null ? '' : n < 1024 ? `, ${n} B` : n < 1024 * 1024 ? `, ${Math.max(1, Math.round(n / 1024))} KB` : `, ${(n / 1024 / 1024).toFixed(1)} MB`;
  const attachmentIndex = available.length ? `\n\n# CHAT ATTACHMENTS\n${available.map(x => `${x.id}: ${x.name} (${x.kind === 'image' ? 'image' : x.mime}${fmtSize(x.size)}) ${x.path}`).join('\n')}` : '';
  const fullPrompt = () => buildCoordinatorPrompt(p, statusDigest(projectId, null, sessionId), listMessages(projectId, Math.max(40, appConfig().chatHistoryMessages * 2), sessionId).filter(m => m.id < userMsgId), text);
  const deltaPrompt = () => buildCoordinatorTurnPrompt(p, statusDigest(projectId, lastReply?.createdAt ?? null, sessionId),
    messagesAfter(sessionId, session.cliSyncedMessageId, userMsgId).filter(m => !(m.author === 'coordinator' && m.meta?.cli)), text, tools);
  const activity: ChatActivity = { tools: [], plan: null };
  const attempt = (resumeId: string | undefined, tag: string) => {
    const logPath = join(ensure(join(paths.logs, projectId)), `chat-${Date.now()}-${account.id}${tag}.log`);
    const prompt = (resumeId ? deltaPrompt() : fullPrompt()) + attachmentIndex;
    // The prompt heads the log (the CLI's stream follows), and the user's message points to it: the chat shows it on demand.
    writeFileSync(logPath, `# prompt${resumeId ? ` (resuming ${resumeId})` : ''} (${now()})\n${system}\n\n${prompt}\n\n# output\n`);
    const um = getMessage(userMsgId);
    if (um) updateMessageMeta(userMsgId, { ...(um.meta ?? {}), promptLog: logPath, promptChars: prompt.length, promptResumed: !!resumeId });
    // The coordinator works in the project folder with full permissions (read, edit, run) and the plexus tools.
    // Its tool calls and checklist stream to the chat while it works and stay with its reply (its text is the reply).
    activity.tools = []; activity.plan = null; activity.steps = [];
    bus.emitEvent('chat.activity', projectId, { sessionId, reset: true }, false);
    return adapterFor(account.provider).run({
      account, cwd: p.path, prompt, system, systemOnResume: true, resumeId, model, effort: eff.effort, readOnly: false, ...runFiles(files),
      mcp, autocompact: p.settings.autocompactTokens, timeoutMs: role.maxRuntimeMin * 60_000, idleTimeoutMs: appConfig().chatIdleTimeoutMin * 60_000, logPath,
      onEvent: e => {
        let text: string;
        if (e.kind === 'plan') { activity.plan = parsePlan(e.text); text = e.text; }
        else if (e.kind === 'tool' && activity.steps!.length < MAX_ACTIVITY) {
          text = e.text.slice(0, 300);
          activity.tools.push(text); activity.steps!.push({ kind: 'tool', text });
        } else if (e.kind === 'text' && activity.steps!.length < MAX_ACTIVITY && (text = chatProse(e.text).slice(0, 4000))) {
          activity.steps!.push({ kind: 'text', text });
        } else return;
        bus.emitEvent('chat.activity', projectId, { sessionId, kind: e.kind, text }, false);
      },
    });
  };

  runningByAccount.set(account.id, (runningByAccount.get(account.id) ?? 0) + 1);
  bus.emitEvent('chat.thinking', projectId, { account: account.id, thinking: true, sessionId }, false);
  try {
    const sameCli = session.cliSessionId && session.cliAccountId === account.id;
    const tooBig = lastCtx > appConfig().chatCtxMaxK * 1000;
    const resumeId = sameCli && !tooBig ? session.cliSessionId! : undefined;
    let out = await attempt(resumeId, resumeId ? '-resume' : '');
    // The CLI no longer knows the conversation (purged, other machine...): start over from this session's history.
    const lostCli = !!resumeId && out.classification.state === 'task_error';
    if (lostCli) { const failed = out.usage; out = await attempt(undefined, ''); out.usage = addUsage(failed, out.usage); }
    applyClassification(account.id, out.classification, out.quota);
    const usable = ['ok', 'warning'].includes(out.classification.state);
    if (usable && out.sessionId) setCliSession(sessionId, { sessionId: out.sessionId, accountId: account.id, syncedMessageId: userMsgId });
    else if (lostCli) setCliSession(sessionId, null);

    const parsed = parseCoordinatorOutput(out.finalText);
    // The words after the last tool call are the answer itself (posted as the reply): the kept steps end at that call.
    const steps = activity.steps ?? [];
    const lastTool = steps.map(x => x.kind).lastIndexOf('tool');
    activity.steps = steps.slice(0, lastTool + 1);
    if (!activity.steps.length) delete activity.steps;
    const meta: Record<string, unknown> = { account: account.id, model, effort: eff.effort ?? null, tokens: out.usage, cli: usable && !!out.sessionId, resumed: !!resumeId && !lostCli, tools, ...(tooBig && sameCli ? { freshContext: true } : {}),
      ...(activity.tools.length || activity.plan ? { activity } : {}) };
    if (!parsed) {
      const why = !usable ? ` (${account.id}: ${out.classification.state})` : '';
      say('coordinator', out.finalText.trim() || `I could not produce an answer${why}. Please try again.`, meta);
      return;
    }
    const turn = usable && out.sessionId ? { ctx: out.usage?.lastCtx ?? 0, at: now() } : undefined;
    const applied = applyActions(projectId, parsed.actions, 'coordinator', sessionId, turn);
    meta.applied = applied;
    let proposal = parsed.proposal?.actions.length ? parsed.proposal : null;
    // A held resume becomes a proposal: the user sees which unfinished tasks would continue and decides.
    const held = applied.find(x => x.startsWith(RESUME_HELD));
    if (held && !proposal?.actions.some(x => x.type === 'resume')) {
      const why = `Resume the project: ${held.slice(RESUME_HELD.length + 2).replace(/; the user approves it as a proposal$/, '')}.`;
      proposal = proposal
        ? { summary: `${proposal.summary}\n${why}`, actions: [...proposal.actions, { type: 'resume' }] }
        : { summary: why, actions: [{ type: 'resume' }] };
    }
    if (proposal) meta.proposal = { ...proposal, status: 'pending' };
    say('coordinator', parsed.reply, meta);
  } finally {
    runningByAccount.set(account.id, Math.max(0, (runningByAccount.get(account.id) ?? 1) - 1));
    bus.emitEvent('chat.thinking', projectId, { account: account.id, thinking: false, sessionId }, false);
  }
}

export function resolveProposal(messageId: number, approve: boolean): string[] {
  const m = getMessage(messageId);
  const prop = m?.meta?.proposal as { summary: string; actions: CoordinatorAction[]; status: string } | undefined;
  if (!m || !prop) throw new Error('no proposal on this message');
  if (prop.status !== 'pending') throw new Error(`proposal already ${prop.status}`);
  const applied = approve ? applyActions(m.projectId, prop.actions, 'approved proposal', m.sessionId) : [];
  updateMessageMeta(m.id, { ...m.meta, proposal: { ...prop, status: approve ? 'approved' : 'rejected', applied } });
  postMessage(m.projectId, 'system', approve ? `Proposal approved: ${applied.join('; ')}` : 'Proposal rejected.', null, m.sessionId);
  return applied;
}
