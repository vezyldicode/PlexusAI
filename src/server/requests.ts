import type { Request, RequestCharter, RequestReview, RequestReviewCriterion, RequestStage, ReviewVerdict } from '../shared/types.ts';
import { getDb, now } from './db.ts';
import { bus } from './events.ts';

const parseList = (s: string | null): string[] => {
  if (!s) return [];
  try { const v = JSON.parse(s); return Array.isArray(v) ? v.map(String) : []; } catch { return []; }
};

const rowToRequest = (r: any): Request => ({
  id: r.id, projectId: r.project_id, seq: r.seq, title: r.title, status: r.status, stage: r.stage,
  objective: r.objective ?? '', brief: r.brief ?? '', doneWhen: parseList(r.done_when),
  charterBy: r.charter_by === 'user' || r.charter_by === 'coordinator' ? r.charter_by : null, charterAt: r.charter_at ?? null,
  createdAt: r.created_at, updatedAt: r.updated_at, closedAt: r.closed_at,
});

export function createRequest(projectId: string, r: { title: string }): Request {
  const db = getDb();
  const seq = ((db.prepare('SELECT MAX(seq) AS m FROM requests WHERE project_id = ?').get(projectId) as any)?.m ?? 0) + 1;
  const id = `${projectId}-R${seq}`, t = now();
  db.prepare("INSERT INTO requests (id, project_id, seq, title, created_at, updated_at, stage) VALUES (?, ?, ?, ?, ?, ?, 'open')")
    .run(id, projectId, seq, r.title, t, t);
  const request = getRequest(id)!;
  bus.emitEvent('request.created', projectId, request);
  return request;
}

export function listRequests(projectId: string): Request[] {
  return (getDb().prepare('SELECT * FROM requests WHERE project_id = ? ORDER BY seq').all(projectId) as any[]).map(rowToRequest);
}

export function getRequest(id: string): Request | null {
  const r = getDb().prepare('SELECT * FROM requests WHERE id = ?').get(id);
  return r ? rowToRequest(r) : null;
}

export function findRequest(projectId: string, ref: string): Request | null {
  const r = getRequest(ref) ?? getRequest(`${projectId}-${ref.toUpperCase()}`);
  return r?.projectId === projectId ? r : null;
}

export function updateRequest(id: string, patch: { title?: string }): Request {
  return changeRequest(id, patch);
}

export function closeRequest(id: string): Request {
  const r = getRequest(id);
  if (!r) throw new Error(`no such request ${id}`);
  if (r.status === 'closed') return r;
  const review = getDb().prepare('SELECT verdict FROM request_reviews WHERE request_id = ? ORDER BY round DESC LIMIT 1').get(id);
  if (review?.verdict === null) return decideReview(id, 'closed_unverified');
  return changeRequest(id, { status: 'closed', stage: null });
}

export function reopenRequest(id: string): Request {
  const r = getRequest(id);
  if (r?.status === 'open') return r;
  return changeRequest(id, { status: 'open', stage: 'open' });
}

export function setStage(id: string, stage: RequestStage): Request {
  if (stage === 'accepted') return decideReview(id, 'accepted');
  return changeRequest(id, { stage });
}

const rowToReview = (r: any): RequestReview => ({
  id: r.id, requestId: r.request_id, taskId: r.task_id, round: r.round, criteria: JSON.parse(r.criteria),
  report: r.report, verdict: r.verdict, feedback: r.feedback, createdAt: r.created_at, decidedAt: r.decided_at,
});

export function listReviews(id: string): RequestReview[] {
  return getDb().prepare('SELECT * FROM request_reviews WHERE request_id = ? ORDER BY round').all(id).map(rowToReview);
}

export function latestReviewRound(id: string): number {
  const row = getDb().prepare('SELECT MAX(round) AS round FROM request_reviews WHERE request_id = ?').get(id);
  return Number(row?.round ?? 0);
}

export function addReview(id: string, taskId: string, criteria: RequestReviewCriterion[], report: string): RequestReview {
  return rowToReview(getDb().prepare(`INSERT INTO request_reviews (request_id, round, task_id, criteria, report, created_at)
    SELECT ?, COALESCE(MAX(round), 0) + 1, ?, ?, ?, ? FROM request_reviews WHERE request_id = ? RETURNING *`)
    .get(id, taskId, JSON.stringify(criteria), report, now(), id));
}

export function decideReview(id: string, verdict: ReviewVerdict, feedback?: string): Request {
  const r = getRequest(id);
  if (!r || r.status !== 'open' || (verdict !== 'closed_unverified' && r.stage !== 'awaiting'))
    throw new Error('Request is not awaiting acceptance');
  if (verdict === 'rejected' && !feedback?.trim()) throw new Error('feedback is required');
  const db = getDb(), t = now();
  const closed = verdict !== 'rejected';
  const stage = verdict === 'accepted' ? 'accepted' : verdict === 'rejected' ? 'rework' : null;
  db.exec('SAVEPOINT decide_review');
  try {
    const changed = db.prepare(`UPDATE request_reviews SET verdict = ?, feedback = ?, decided_at = ?
      WHERE verdict IS NULL AND id = (SELECT id FROM request_reviews WHERE request_id = ? ORDER BY round DESC LIMIT 1)`)
      .run(verdict, feedback ?? null, t, id);
    if (!changed.changes) throw new Error('no pending Request review');
    db.prepare('UPDATE requests SET stage = ?, status = ?, closed_at = ?, updated_at = ? WHERE id = ?')
      .run(stage, closed ? 'closed' : 'open', closed ? t : null, t, id);
    db.exec('RELEASE decide_review');
  } catch (err) {
    db.exec('ROLLBACK TO decide_review; RELEASE decide_review');
    throw err;
  }
  return notifyRequest(id);
}

/**
 * The user marks an open Request done without (or before) verification. A pending review takes the verdict; otherwise
 * a review round without criteria records the decision, so the history says it was accepted unverified.
 */
export function markDone(id: string): Request {
  const r = getRequest(id);
  if (!r) throw new Error(`no such request ${id}`);
  if (r.status !== 'open' || r.stage === 'accepted') throw new Error('Request is not open');
  const db = getDb(), t = now();
  const note = 'Marked done by the user without verification.';
  db.exec('SAVEPOINT mark_done');
  try {
    const pending = db.prepare(`UPDATE request_reviews SET verdict = 'accepted', feedback = ?, decided_at = ?
      WHERE verdict IS NULL AND id = (SELECT id FROM request_reviews WHERE request_id = ? ORDER BY round DESC LIMIT 1)`).run(note, t, id);
    if (!pending.changes) {
      const round = latestReviewRound(id) + 1;
      db.prepare(`INSERT INTO request_reviews (request_id, round, task_id, criteria, report, verdict, created_at, decided_at)
        VALUES (?, ?, ?, '[]', ?, 'accepted', ?, ?)`).run(id, round, `${id}:done:${round}`, note, t, t);
    }
    db.prepare(`UPDATE requests SET stage = 'accepted', status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?`).run(t, t, id);
    db.exec('RELEASE mark_done');
  } catch (err) {
    db.exec('ROLLBACK TO mark_done; RELEASE mark_done');
    throw err;
  }
  return notifyRequest(id);
}

/** Whether a Request has any charter text. */
export const hasCharter = (r: Pick<Request, 'objective' | 'brief' | 'doneWhen'>) => !!(r.objective.trim() || r.brief.trim() || r.doneWhen.length);

/**
 * Set the charter fields given (others stay) and record who wrote it. Lists are trimmed, empty items dropped.
 * Returns the Request unchanged (no event) when nothing differs.
 */
export function setCharter(id: string, c: RequestCharter, by: 'user' | 'coordinator'): Request {
  const r = getRequest(id);
  if (!r) throw new Error(`no such request ${id}`);
  const objective = c.objective !== undefined ? c.objective.trim() : r.objective;
  const brief = c.brief !== undefined ? c.brief.trim() : r.brief;
  const doneWhen = c.doneWhen !== undefined ? c.doneWhen.map(s => String(s).trim()).filter(Boolean) : r.doneWhen;
  if (objective === r.objective && brief === r.brief && JSON.stringify(doneWhen) === JSON.stringify(r.doneWhen) && r.charterBy === by) return r;
  const t = now();
  getDb().prepare('UPDATE requests SET objective = ?, brief = ?, done_when = ?, charter_by = ?, charter_at = ?, updated_at = ? WHERE id = ?')
    .run(objective, brief, JSON.stringify(doneWhen), by, t, t, id);
  const out = getRequest(id)!;
  bus.emitEvent('request.updated', r.projectId, out);
  return out;
}

function changeRequest(id: string, patch: { title?: string; status?: Request['status']; stage?: RequestStage }): Request {
  const r = getRequest(id);
  if (!r) throw new Error(`no such request ${id}`);
  const t = now(), status = patch.status ?? r.status;
  const closedAt = status === 'closed' ? r.closedAt ?? t : null;
  getDb().prepare('UPDATE requests SET title = ?, status = ?, stage = ?, updated_at = ?, closed_at = ? WHERE id = ?')
    .run(patch.title ?? r.title, status, patch.stage === undefined ? r.stage : patch.stage, t, closedAt, id);
  return notifyRequest(id);
}

function notifyRequest(id: string): Request {
  const out = getRequest(id)!;
  bus.emitEvent('request.updated', out.projectId, out);
  return out;
}
