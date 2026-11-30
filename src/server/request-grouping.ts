import type { Request, Task } from '../shared/types.ts';
import { createRequest, getRequest, reopenRequest } from './requests.ts';
import { listTasks, updateTask } from './tasks.ts';

/**
 * When chat work gets a Request.
 *
 * A simple change the user asked for and that one task (or one coordinator edit) settles stays standalone: no Request,
 * it shows under "From chat". Work that needs more (several steps, a goal to hold, agents to coordinate, acceptance of
 * the whole) gets one up front ("request": "new" with a charter).
 *
 * Standalone work that gets a follow-up (a fix for it, or the user changing or extending what they asked) is no longer
 * one pass: the follow-up and the work it follows move into one Request at once. A task's own review / fix cycle
 * (sub-tasks with a parent) is part of that one pass and never groups anything by itself.
 */

/** Move standalone tasks, with their sub-tasks (review, fixes, merge) that have no Request either, into a Request. */
export function adoptIntoRequest(projectId: string, seeds: Task[], requestId: string): Task[] {
  const loose = new Set(seeds.filter(t => !t.requestId).map(t => t.id));
  if (!loose.size) return [];
  const all = listTasks(projectId);
  const byId = new Map(all.map(t => [t.id, t]));
  const underSeed = (t: Task) => {
    const seen = new Set<string>();
    for (let cur: Task | undefined = t; cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
      if (loose.has(cur.id)) return true;
      seen.add(cur.id);
    }
    return false;
  };
  return all.filter(t => !t.requestId && underSeed(t)).map(t => updateTask(t.id, { requestId }));
}

export interface RequestChoice { request: Request; created: boolean; adopted: Task[] }

/**
 * The Request new work joins, given what it follows and an explicit or default Request (`chosen`). `null` = standalone.
 *  - a followed task's Request wins over the default;
 *  - else `chosen` (explicit "R3", or the chat's default the user picked);
 *  - else, when it follows standalone work, a new Request (`title`) that the followed work moves into;
 *  - else none.
 * Standalone followed work always moves into the Request the new work joins.
 */
export function requestForFollowUp(projectId: string, followed: Task[], chosen: string | null, title: string): RequestChoice | null {
  const id = followed.find(t => t.requestId)?.requestId ?? chosen;
  let request = id ? getRequest(id) : null;
  let created = false;
  if (!request) {
    if (!followed.some(t => !t.requestId)) return null;
    request = createRequest(projectId, { title });
    created = true;
  }
  if (request.status === 'closed') request = reopenRequest(request.id);
  return { request, created, adopted: adoptIntoRequest(projectId, followed, request.id) };
}
