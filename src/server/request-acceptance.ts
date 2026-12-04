import type { AgentResult, Request, RequestReview, Task } from '../shared/types.ts';
import { listSessions } from './chat.ts';
import { getDb } from './db.ts';
import { postMessage } from './projects.ts';
import { addReview, decideReview, getRequest, hasCharter, listRequests, listReviews, setStage } from './requests.ts';
import { createTask, getTask, listTasks, setStatus } from './tasks.ts';
import { carriedChoice } from './roles.ts';
import { leadState } from './request-lead.ts';
import { assertProjectAvailable } from './project-lifecycle.ts';

const terminal = (t: Task) => ['done', 'failed', 'cancelled'].includes(t.status);
const settled = (tasks: Task[]) => tasks.every(terminal) && tasks.some(t => t.status === 'done' && t.kind !== 'evaluate' && t.role !== 'lead');
const workOf = (r: Request) => listTasks(r.projectId).filter(t => t.requestId === r.id);
const charterCriteria = (r: Request) => r.doneWhen.length ? r.doneWhen : [r.objective || r.brief];

function changedSinceEvaluation(r: Request, work: Task[], evaluator: Task) {
  return work.some(t => t.seq > evaluator.seq || (t.id !== evaluator.id && !terminal(t))) ||
    !!(r.charterAt && r.charterAt > evaluator.createdAt) ||
    JSON.stringify(evaluator.acceptance) !== JSON.stringify(charterCriteria(r));
}

function transaction<T>(work: () => T): T {
  const db = getDb();
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

function notice(r: Request, work: Task[], message: string) {
  const sessions = listSessions(r.projectId, true).filter(s => s.requestId === r.id || work.some(t => t.originSessionId === s.id));
  for (const id of sessions.length ? sessions.map(s => s.id) : [null]) {
    postMessage(r.projectId, 'system', message, { level: 'attention' }, id);
  }
}

function start(r: Request, work: Task[], after?: Task) {
  const criteria = charterCriteria(r);
  const latest = work.filter(t => t.status === 'done' && t.kind !== 'evaluate' && t.role !== 'lead').at(-1);
  const t = createTask(r.projectId, {
    role: 'evaluator', kind: 'evaluate', title: `Verify R${r.seq}: ${r.title}`, adhoc: true, requestId: r.id,
    acceptance: criteria, parentId: after?.id, originSessionId: latest?.originSessionId,
    authorAccountId: latest?.authorAccountId, priority: 85,
    description: 'Verify each Request criterion on the merged base with real evidence. Note any conflict with the project goal or recorded decisions. ' +
      'Return one evaluation.criteria entry per D number. Mark checks requiring a person as blocked with needs. Include how to try it and limitations in evaluation.report.\n' +
      criteria.map((c, i) => `D${i + 1}. ${c}`).join('\n'),
  });
  setStage(r.id, 'verifying');
  return t;
}

export function verifyRequest(id: string) {
  return transaction(() => {
    const r = getRequest(id);
    if (r) assertProjectAvailable(r.projectId);
    if (!r || !hasCharter(r) || r.status !== 'open' || (r.stage && r.stage !== 'open' && r.stage !== 'ready'))
      throw new Error('Request is not ready for verification');
    const work = workOf(r);
    if (leadState(r.id)?.held != null || !settled(work)) throw new Error('Request still has unfinished work or no completed task');
    return start(r, work);
  });
}

/** Reconcile on scheduler passes so cancellation, coordinator edits and daemon restarts use the same transitions. */
export function refreshRequests(projectId: string, tasks: Task[]) {
  for (let r of listRequests(projectId)) {
    if (r.status !== 'open') continue;
    if (leadState(r.id)?.held != null) continue;
    const work = tasks.filter(t => t.requestId === r.id);
    if (r.stage === 'awaiting') {
      const evaluator = work.filter(t => t.kind === 'evaluate').at(-1);
      if (evaluator && !changedSinceEvaluation(r, work, evaluator)) continue;
      r = setStage(r.id, 'open');
    }
    if (!hasCharter(r)) {
      if (r.stage === 'ready') setStage(r.id, 'open');
      continue;
    }
    if (!settled(work)) {
      if (r.stage === 'ready') setStage(r.id, 'open');
      continue;
    }
    if (r.stage === 'rework') {
      const review = listReviews(r.id).at(-1);
      const fix = work.find(t => t.kind === 'solo' && t.parentId === review?.taskId);
      if (fix && terminal(fix)) transaction(() => start(r, work, fix));
      continue;
    }
    if (r.stage === 'verifying') {
      const evaluator = work.filter(t => t.kind === 'evaluate').at(-1);
      if (!evaluator || !['failed', 'cancelled'].includes(evaluator.status)) continue;
    } else if (r.stage && r.stage !== 'open') continue;
    setStage(r.id, 'ready');
    notice(r, work, `R${r.seq} “${r.title}” is ready. Ask to verify it when you want an acceptance report.`);
  }
}

function createFix(r: Request, review: RequestReview, description: string, work: Task[]) {
  const done = work.filter(t => t.status === 'done');
  const lane = done.filter(t => t.kind !== 'evaluate' && t.role !== 'lead').at(-1);
  createTask(r.projectId, {
    role: 'solo', kind: 'solo', title: `Fix R${r.seq} after acceptance round ${review.round}`, description,
    requestId: r.id, parentId: review.taskId, adhoc: true, priority: 80, laneFrom: lane,
    originSessionId: lane?.originSessionId, choice: lane ? carriedChoice(lane) : undefined, follows: done.map(t => t.id),
  });
  setStage(r.id, 'rework');
}

export function finishRequestEvaluation(t: Task, result: AgentResult, gapList: (ev: AgentResult['evaluation'], followUps: AgentResult['follow_up_tasks']) => string) {
  transaction(() => {
    setStatus(t.id, 'done');
    const r = getRequest(t.requestId!)!;
    const criteria = t.acceptance.map((text, i) => {
      const id = `D${i + 1}`;
      const matches = result.evaluation?.criteria.filter(c => c.id === id) ?? [];
      const c = matches.length === 1 && matches[0].evidence.trim() ? matches[0] : null;
      return c ? { ...c, text, ...(c.pass === 'blocked' && { needs: c.needs ?? 'human' as const }) }
        : { id, text, pass: 'blocked' as const, needs: 'human' as const, evidence: 'Evaluator supplied no unambiguous evidence.' };
    });
    const report = [...criteria.map(c => `${c.id} · ${c.pass === true ? 'passed' : c.pass === false ? 'failing' : `blocked (needs ${c.needs})`}: ${c.text}\n${c.evidence}`),
      result.evaluation?.report || result.summary].filter(Boolean).join('\n\n');
    const previous = listReviews(r.id).at(-1);
    const review = addReview(r.id, t.id, criteria, report);
    if (r.status !== 'open' || r.stage !== 'verifying') return;
    const work = workOf(r);
    if (changedSinceEvaluation(r, work, t)) {
      setStage(r.id, 'open');
      return;
    }
    if (!t.parentId && (!previous || previous.verdict) && criteria.some(c => c.pass === false)) {
      createFix(r, review, gapList({ complete: false, criteria }, []), work);
    } else {
      setStage(r.id, 'awaiting');
      notice(r, work, `R${r.seq} awaits acceptance (round ${review.round}).\n\n${report}`);
    }
  });
}

export function verdict(id: string, decision: 'accepted' | 'rejected', feedback?: string) {
  return transaction(() => {
    const r = getRequest(id);
    if (!r || r.stage !== 'awaiting' || r.status !== 'open') throw new Error('Request is not awaiting acceptance');
    const work = workOf(r);
    const review = listReviews(id).at(-1)!;
    const evaluator = getTask(review.taskId);
    if (!settled(work) || !evaluator || changedSinceEvaluation(r, work, evaluator)) throw new Error('Request work changed since verification');
    if (decision === 'rejected' && !feedback?.trim()) throw new Error('Rejection requires feedback');
    const updated = decideReview(id, decision, feedback);
    if (decision === 'rejected') {
      const gaps = review.criteria.filter(c => c.pass === false).map(c => `${c.id}: ${c.text}\n${c.evidence}`);
      createFix(r, review, [feedback, ...gaps].join('\n\n'), work);
    }
    return updated;
  });
}
