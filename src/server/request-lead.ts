import type { AgentResult, Project, Task } from '../shared/types.ts';
import { getDb } from './db.ts';
import { postMessage } from './projects.ts';
import { getRequest, hasCharter, listRequests, setStage } from './requests.ts';
import { cleanRating } from './levels.ts';
import { createTask, findTask, inheritedChoice, listTasks, shortId, updateTask } from './tasks.ts';
import { baseRef } from './checkout.ts';
import { git } from './util/git.ts';
import { readRole } from './roles.ts';
import { assertProjectAvailable, removingProjects } from './project-lifecycle.ts';

const terminal = (t: Task) => ['done', 'failed', 'cancelled'].includes(t.status);
export const latestLead = (tasks: Task[], id: string) => tasks.filter(t => t.requestId === id && t.role === 'lead').at(-1);
export function leadState(id: string): { seen: string[]; held: string | null } | null {
  const row = getDb().prepare('SELECT seen, held FROM request_leads WHERE request_id = ?').get(id);
  return row ? { seen: JSON.parse(String(row.seen)), held: row.held as string | null } : null;
}

export function planRequest(projectId: string, id: string, sessionId?: string | null) {
  assertProjectAvailable(projectId);
  const r = getRequest(id), tasks = listTasks(projectId);
  if (!r || r.projectId !== projectId || r.status !== 'open' || !hasCharter(r)) throw new Error('An open chartered Request is required');
  if (latestLead(tasks, id)) throw new Error('Request already has a lead');
  const t = createTask(projectId, { role: 'lead', kind: 'plan', title: `Plan R${r.seq}: ${r.title}`,
    description: 'Plan the remaining Request work from its charter and the project context. Return tasks with D criteria and disjoint paths. Do not duplicate existing work.',
    requestId: id, adhoc: true, originSessionId: sessionId, priority: 90 });
  getDb().prepare('INSERT INTO request_leads (request_id, seen) VALUES (?, ?)').run(id, JSON.stringify(tasks.filter(t => t.requestId === id && t.status === 'done').map(t => t.id)));
  setStage(id, 'open');
  return t;
}

export function resumeLead(id: string) {
  const r = getRequest(id);
  if (r) assertProjectAvailable(r.projectId);
  getDb().prepare('UPDATE request_leads SET held = NULL WHERE request_id = ?').run(id);
}

/** One implementation for project plans and Request plans; Request references stay inside their boundary. */
export function createPlannedTasks(p: Project, plan: Task, items: NonNullable<AgentResult['tasks']>) {
  const budget = p.settings.maxTasks - listTasks(p.id).length;
  const scoped = plan.role === 'lead' && !!plan.requestId;
  const refs = new Map<string, string>();
  if (scoped) for (const t of listTasks(p.id).filter(t => t.requestId === plan.requestId)) {
    refs.set(t.id, t.id); refs.set(shortId(t), t.id);
  }
  const created = items.slice(0, Math.max(0, budget)).map(it => {
    const role = it.role || 'implementer';
    const t = createTask(p.id, {
      title: it.title, description: it.description, role, kind: scoped && role === 'solo' ? 'solo' : role === 'implementer' ? 'build' : 'custom',
      acceptance: it.acceptance, acIds: it.ac_ids, priority: it.priority ?? 50, paths: it.paths,
      originSessionId: plan.originSessionId, skills: plan.skills, choice: cleanRating(it), ...(scoped ? { requestId: plan.requestId, adhoc: true } : {}),
    });
    if (it.key) refs.set(it.key, t.id);
    refs.set(it.title, t.id);
    return t;
  });
  items.slice(0, created.length).forEach((it, i) => {
    const resolve = (keys: string[]) => keys.map(k => {
      const id = refs.get(k);
      if (scoped && !id) throw new Error(`unknown or out-of-Request reference ${k}`);
      return id;
    }).filter((id): id is string => !!id && id !== created[i].id);
    updateTask(created[i].id, { deps: resolve(it.depends_on), follows: resolve(it.follows ?? []) }, true);
  });
  if (items.length > created.length) postMessage(p.id, 'system', `Task budget reached: ${items.length - created.length} planned task(s) were not created (maxTasks=${p.settings.maxTasks}).`);
  return created;
}

/** Validate additions before any rows are created, including references and cycles. */
function validateAdditions(p: Project, lead: Task, items: NonNullable<AgentResult['tasks']>) {
  const work = listTasks(p.id).filter(t => t.requestId === lead.requestId);
  const existing = new Set(work.flatMap(t => [t.id, shortId(t)]));
  const keys = new Set<string>();
  for (const it of items) {
    if (it.role === 'lead' || !readRole(it.role)) throw new Error(`lead cannot add role ${it.role}`);
    for (const key of new Set([it.key, it.title].filter((k): k is string => !!k))) {
      if (existing.has(key) || keys.has(key)) throw new Error(`duplicate task key ${key}`);
      keys.add(key);
    }
  }
  const visiting = new Set<object>(), visited = new Set<object>();
  const visit = (it: typeof items[number]) => {
    if (visiting.has(it)) throw new Error('cyclic task dependencies');
    if (visited.has(it)) return;
    visiting.add(it);
    for (const ref of [...it.depends_on, ...(it.follows ?? [])]) {
      if (!existing.has(ref) && !keys.has(ref)) throw new Error(`unknown or out-of-Request reference ${ref}`);
    }
    for (const ref of it.depends_on) {
      const dep = items.find(t => t.key === ref || t.title === ref);
      if (dep) visit(dep);
    }
    visiting.delete(it); visited.add(it);
  };
  items.forEach(visit);
  if (items.length > p.settings.maxTasks - listTasks(p.id).length) throw new Error('Request plan exceeds task budget');
}

export function finishLead(p: Project, lead: Task, result: AgentResult) {
  const db = getDb();
  db.exec('SAVEPOINT finish_lead');
  try {
    applyLead(p, lead, result);
    updateTask(lead.id, { status: 'done' });
    db.exec('RELEASE finish_lead');
  } catch (e) { db.exec('ROLLBACK TO finish_lead; RELEASE finish_lead'); throw e; }
}

function applyLead(p: Project, lead: Task, result: AgentResult) {
  const r = getRequest(lead.requestId!)!;
  const changes: string[] = [], rejected: string[] = [];
  const decision = result.lead;
  const notice = (text: string, attention = false) => postMessage(p.id, 'agent', `R${r.seq} lead: ${text}`, { taskId: lead.id, ...(attention ? { level: 'attention' } : {}) }, lead.originSessionId);
  const hold = (reason: string) => getDb().prepare('UPDATE request_leads SET held = ? WHERE request_id = ?').run(reason, r.id);
  if (decision?.decision === 'escalate') {
    hold(decision.reason); notice(`escalated — ${decision.reason}`, true); return;
  }
  const target = (ref: string, message = false) => {
    const t = findTask(p.id, ref);
    if (!t || t.requestId !== r.id || t.role === 'lead' || (message ? t.status !== 'running' :
      t.status !== 'pending' || !!t.cliSessionId || !!t.lastAccountId || t.attempts > 0 ||
      !!getDb().prepare('SELECT 1 FROM runs WHERE task_id = ? LIMIT 1').get(t.id))) {
      rejected.push(`rejected ${ref}: unknown, outside this Request, or already started`); return null;
    }
    return t;
  };
  if (lead.kind === 'plan' || decision?.decision === 'adjust') {
    const additions = lead.kind === 'plan' ? result.tasks ?? [] : decision?.add_tasks ?? [];
    try {
      if (lead.kind === 'plan' && !additions.length) throw new Error('lead returned no tasks');
      validateAdditions(p, lead, additions);
      for (const t of createPlannedTasks(p, lead, additions)) changes.push(`added ${shortId(t)}`);
    } catch (e: any) { rejected.push(`rejected additions: ${e.message}`); hold(e.message); }
    if (decision?.decision === 'adjust') {
      for (const item of decision.update_tasks ?? []) {
        const t = target(item.id);
        if (t) { updateTask(t.id, { ...(item.description !== undefined && { description: item.description }), ...cleanRating(item) }); changes.push(`updated ${shortId(t)}`); }
      }
      for (const id of decision.cancel_tasks ?? []) {
        const t = target(id);
        if (t) { updateTask(t.id, { status: 'cancelled' }); changes.push(`cancelled ${shortId(t)}`); }
      }
    }
  } else if (!decision) { hold('Checkpoint supplied no lead decision'); rejected.push('missing lead decision'); }
  for (const item of decision?.messages ?? []) {
    const t = target(item.id, true);
    if (t) { updateTask(t.id, { inbox: [...t.inbox, item.text] }); changes.push(`messaged ${shortId(t)}`); }
  }
  notice(`${lead.kind === 'plan' ? 'planned' : decision?.decision === 'adjust' ? 'adjusted' : 'continue'} — ${[...changes, ...rejected, decision?.reason].filter(Boolean).join('; ') || result.summary}`, !!leadState(r.id)?.held);
}

/** Reconcile before scheduling: a pending checkpoint gates new writers; concurrent finishes form the next batch. */
export async function refreshLeads(p: Project) {
  if (p.archived || removingProjects.has(p.id)) return;
  for (const r of listRequests(p.id).filter(r => r.status === 'open')) {
    const state = leadState(r.id);
    if (!state || state.held != null) continue;
    const tasks = listTasks(p.id), lead = latestLead(tasks, r.id);
    if (!lead || !terminal(lead)) continue;
    if (lead.status !== 'done' && !state.seen.includes(lead.id)) {
      getDb().prepare('UPDATE request_leads SET held = ?, seen = ? WHERE request_id = ?').run('Lead did not finish; retry it or resume the Request.', JSON.stringify([...state.seen, lead.id]), r.id);
      postMessage(p.id, 'agent', `R${r.seq} lead: escalated — lead did not finish. Retry ${shortId(lead)} or resume the Request.`, { taskId: lead.id, level: 'attention' }, lead.originSessionId);
      continue;
    }
    const work = tasks.filter(t => t.requestId === r.id && t.role !== 'lead' && !['review', 'evaluate', 'coordinator'].includes(t.kind));
    const finished = work.filter(t => t.status === 'done' && !state.seen.includes(t.id));
    if (!finished.length) continue;
    if (!work.some(t => !terminal(t))) {
      getDb().prepare('UPDATE request_leads SET seen = ? WHERE request_id = ?').run(JSON.stringify([...state.seen, ...finished.map(t => t.id)]), r.id);
      continue;
    }
    const notes: string[] = [];
    for (const t of finished) {
      const commit = await git(p.path, 'log', baseRef(p), '--fixed-strings', '--grep', `merge ${shortId(t)}:`, '-1', '--format=%H');
      const sha = commit.stdout.trim();
      const stat = sha ? (await git(p.path, 'diff', '--stat', `${sha}^`, sha)).stdout.trim() : '(no merged file changes)';
      notes.push(`${shortId(t)}: ${t.result?.summary || t.title}\n${stat}`);
    }
    // Re-read after git awaits: a last merge may have finished while gathering evidence.
    if (!listTasks(p.id).some(t => t.requestId === r.id && t.role !== 'lead' && !terminal(t))) continue;
    createTask(p.id, { role: 'lead', kind: 'checkpoint', title: `Checkpoint R${r.seq}`,
      description: `Compare the merged work and remaining tasks with the charter and project goal. Return a lead decision.\n\nMerged since your last checkpoint:\n${notes.join('\n\n')}`,
      requestId: r.id, adhoc: true, laneFrom: lead, originSessionId: lead.originSessionId, priority: 95, follows: finished.map(t => t.id), choice: inheritedChoice(lead) });
    getDb().prepare('UPDATE request_leads SET seen = ? WHERE request_id = ?').run(JSON.stringify([...state.seen, ...finished.map(t => t.id)]), r.id);
  }
}

export function leadHolds(t: Task, tasks: Task[]) {
  if (!t.requestId) return false;
  if (leadState(t.requestId)?.held != null) return true;
  const lead = latestLead(tasks, t.requestId);
  const seen = leadState(t.requestId)?.seen ?? [];
  return t.role !== 'lead' && !!lead && (!terminal(lead) ||
    tasks.some(x => x.requestId === t.requestId && x.role !== 'lead' && !['review', 'evaluate', 'coordinator'].includes(x.kind) && x.status === 'done' && !seen.includes(x.id)));
}
