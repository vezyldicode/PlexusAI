import type { Request } from '../shared/types.ts';
import { getDb, now } from './db.ts';
import { bus } from './events.ts';

const rowToRequest = (r: any): Request => ({
  id: r.id, projectId: r.project_id, seq: r.seq, title: r.title, status: r.status,
  createdAt: r.created_at, updatedAt: r.updated_at, closedAt: r.closed_at,
});

export function createRequest(projectId: string, r: { title: string }): Request {
  const db = getDb();
  const seq = ((db.prepare('SELECT MAX(seq) AS m FROM requests WHERE project_id = ?').get(projectId) as any)?.m ?? 0) + 1;
  const id = `${projectId}-R${seq}`, t = now();
  db.prepare('INSERT INTO requests (id, project_id, seq, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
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
  return changeRequest(id, { status: 'closed' });
}

export function reopenRequest(id: string): Request {
  return changeRequest(id, { status: 'open' });
}

function changeRequest(id: string, patch: { title?: string; status?: Request['status'] }): Request {
  const r = getRequest(id);
  if (!r) throw new Error(`no such request ${id}`);
  const t = now(), status = patch.status ?? r.status;
  const closedAt = status === 'closed' ? r.closedAt ?? t : null;
  getDb().prepare('UPDATE requests SET title = ?, status = ?, updated_at = ?, closed_at = ? WHERE id = ?')
    .run(patch.title ?? r.title, status, t, closedAt, id);
  const out = getRequest(id)!;
  bus.emitEvent('request.updated', r.projectId, out);
  return out;
}
