import type { Request, Task } from '../types.ts';
import { requestStageDot, type StageDot } from './acceptance.ts';

/**
 * Lays the agent network out in three columns:
 *  - From chat and Maintenance stacked on the left, then the coordinator (main agent),
 *  - one "Pipeline" lane for the phase tasks (analyse → architect → plan → QA → evaluate),
 *  - one lane per feature: a root build task followed by its review / fix / integrate children,
 *  - one lane per Request, newest first, on the right.
 * From chat and Maintenance use two-column grids for independent tasks.
 * Positions are deterministic so nodes don't jump around while Plexus runs.
 */

export const NODE_W = 208;
export const NODE_H = 76;
export const COORD_W = 208;
export const COORD_H = 76;
const COL = 256;          // node width + horizontal gap
const ROW = 92;           // node height + vertical gap inside a lane
const LANE_LABEL = 28;    // lane title above its nodes
const LANE_GAP = 32;      // space between lanes

const PIPELINE_KINDS = new Set(['ingest', 'architect', 'plan', 'qa', 'evaluate']);
const FINISHED = new Set(['done', 'cancelled']);
const CHAT = 'chat';
const CHAT_COLS = 2; // as wide as the pipeline lane
const MAINTENANCE = 'maintenance';
const GRID = new Set([CHAT, MAINTENANCE]);
const SIDE_W = (CHAT_COLS - 1) * COL + NODE_W;
const COORD_LEFT = 12 + SIDE_W + 96;
const MAIN_LEFT = COORD_LEFT + COORD_W + 96;
const STAGE_DOT = 14; // 8px dot + 6px gap before a Request title

/** Where a task came from: the planned pipeline, the coordinator chat, or the coordinator's own edit. */
export const originOf = (t: Task): 'plan' | 'chat' | 'coordinator' => (t.kind === 'coordinator' ? 'coordinator' : t.adhoc ? 'chat' : 'plan');

export interface NodeBox { id: string; x: number; y: number; task: Task }
export interface Edge { id: string; from: string; to: string; kind: 'assign' | 'parent' | 'dep' | 'flow' | 'follows'; live: boolean; d: string }
export interface Lane { id: string; title: string; x: number; y: number; w: number; h: number; done: number; total: number; finished: boolean; running: number; requestId?: string; stage?: { key: StageDot; label: string }; collapsed: boolean }
export interface Graph { nodes: NodeBox[]; edges: Edge[]; lanes: Lane[]; coord: { x: number; y: number }; width: number; height: number; hiddenLanes: number }

export const COORDINATOR = 'coordinator';

/** Reserve the chevron, stage dot, gaps and three header controls; expanded blocks follow only the task columns. */
export const requestLaneWidth = (collapsed: boolean, columns: number, titleWidth: number): number =>
  collapsed ? Math.ceil(titleWidth) + 108 + STAGE_DOT : (Math.max(1, columns) - 1) * COL + NODE_W;

/**
 * `chatDropZone`: a task with a Request is being dragged, so show "From chat" even when empty
 * as the place to drop it to clear its Request.
 */
export function layout(tasks: Task[], showFinished: boolean, requests: Request[] = [], collapsedRequests: ReadonlyMap<string, boolean> = new Map(), measureTitle: (title: string) => number = title => [...title].length * 8, chatDropZone = false): Graph {
  const byId = new Map(tasks.map(t => [t.id, t]));
  const requestsById = new Map(requests.map(r => [r.id, r]));
  const rootOf = (t: Task): Task => {
    let cur = t;
    const seen = new Set<string>();
    while (cur.parentId && byId.has(cur.parentId) && !seen.has(cur.id)) { seen.add(cur.id); cur = byId.get(cur.parentId)!; }
    return cur;
  };
  const depthOf = (t: Task): number => {
    let d = 0, cur = t;
    const seen = new Set<string>();
    while (cur.parentId && byId.has(cur.parentId) && !seen.has(cur.id)) { seen.add(cur.id); cur = byId.get(cur.parentId)!; d++; }
    return d;
  };
  const requestDepth = (t: Task): number => {
    let d = 0, cur = t;
    const seen = new Set<string>([t.id]);
    while (true) {
      const next = [...cur.follows, cur.parentId].map(id => id && byId.get(id)).find(p => p && p.requestId === t.requestId && !seen.has(p.id));
      if (!next) return d;
      seen.add(next.id); cur = next; d++;
    }
  };

  // Group into lanes.
  const sorted = [...tasks].sort((a, b) => a.seq - b.seq);
  const pipelineRoots = sorted.filter(t => !t.parentId && PIPELINE_KINDS.has(t.kind));
  // Checking the docs opens the analyse → architect flow; alone it is upkeep, like compacting the decision log.
  const docsOnly = pipelineRoots.every(t => t.kind === 'ingest');
  const maintenance = (r: Task) => !r.parentId && (r.kind === 'compact' || (docsOnly && r.kind === 'ingest'));
  const pipeIndex = new Map(pipelineRoots.map((t, i) => [t.id, i]));
  const laneOf = new Map<string, string>();
  const laneTasks = new Map<string, Task[]>();
  const laneOrder: string[] = [];
  for (const t of sorted) {
    const r = rootOf(t);
    const key = t.requestId ? `request:${t.requestId}` : r.adhoc ? CHAT : maintenance(r) ? MAINTENANCE : PIPELINE_KINDS.has(r.kind) && !r.parentId ? 'pipeline' : r.id;
    laneOf.set(t.id, key);
    if (!laneTasks.has(key)) { laneTasks.set(key, []); laneOrder.push(key); }
    laneTasks.get(key)!.push(t);
  }
  // An empty "From chat" lane only appears while it is a drop destination.
  if (!laneTasks.has(CHAT) && chatDropZone) {
    laneTasks.set(CHAT, []);
    laneOrder.push(CHAT);
  }
  // Pipeline first, features in creation order, then newest Requests, unassigned chat work and upkeep.
  const rank = (k: string) => (k === 'pipeline' ? 0 : k === CHAT ? 3 : k === MAINTENANCE ? 4 : k.startsWith('request:') ? 2 : 1);
  laneOrder.sort((a, b) => rank(a) - rank(b) || (rank(a) === 2 ? (requestsById.get(b.slice(8))?.seq ?? 0) - (requestsById.get(a.slice(8))?.seq ?? 0) : 0));

  const nodes: NodeBox[] = [];
  const lanes: Lane[] = [];
  const pos = new Map<string, NodeBox>();
  let mainY = 4;
  let sideY = 4;
  let maxX = COORD_LEFT + COORD_W;
  let hiddenLanes = 0;

  for (const key of laneOrder) {
    const side = GRID.has(key);
    const x = side ? 12 : MAIN_LEFT;
    const y = side ? sideY : mainY;
    const list = laneTasks.get(key)!;
    const requestId = key.startsWith('request:') ? key.slice(8) : undefined;
    const request = requestId ? requestsById.get(requestId) : undefined;
    const stage = requestId ? requestStageDot(request) : undefined;
    const done = list.filter(t => FINISHED.has(t.status)).length;
    const finished = list.length > 0 && key !== 'pipeline' && !(key === CHAT && chatDropZone) && (request?.status === 'closed' || done === list.length);
    if (finished && !showFinished) { hiddenLanes++; continue; }
    const title = requestId ? `R${request?.seq ?? '?'} ${request?.title ?? requestId}` : key === 'pipeline' ? 'Pipeline' : key === CHAT ? 'From chat' : key === MAINTENANCE ? 'Maintenance' : `T${list[0].seq} ${list[0].title}`;
    const collapsed = !!requestId && (collapsedRequests.get(requestId) ?? finished);
    if (collapsed) {
      const w = requestLaneWidth(true, 0, measureTitle(title));
      lanes.push({ id: key, requestId, stage, title, x, y, w, h: LANE_LABEL, done, total: list.length, finished, running: list.filter(t => t.status === 'running').length, collapsed });
      maxX = Math.max(maxX, x + w + 12);
      if (side) sideY += LANE_LABEL + LANE_GAP;
      else mainY += LANE_LABEL + LANE_GAP;
      continue;
    }

    const cols = new Map<number, Task[]>();
    // Chat and maintenance lanes: newest first, so recent work stays near the top.
    const grid = GRID.has(key);
    const ordered = grid ? [...list].reverse() : list;
    ordered.forEach((t, i) => {
      const col = grid ? i % CHAT_COLS : key === 'pipeline' ? (pipeIndex.get(rootOf(t).id) ?? 0) + depthOf(t) : requestId ? requestDepth(t) : depthOf(t);
      if (!cols.has(col)) cols.set(col, []);
      cols.get(col)!.push(t);
    });
    const rows = Math.max(1, ...[...cols.values()].map(c => c.length));
    const top = y + LANE_LABEL;
    for (const [col, ts] of cols) {
      ts.forEach((t, i) => {
        const n = { id: t.id, x: x + col * COL, y: top + i * ROW, task: t };
        nodes.push(n); pos.set(t.id, n);
        maxX = Math.max(maxX, n.x + NODE_W);
      });
    }
    const colCount = Math.max(grid ? CHAT_COLS : 1, ...[...cols.keys()].map(c => c + 1));
    lanes.push({
      id: key, requestId, stage, collapsed, title,
      x, y, w: requestId ? requestLaneWidth(false, colCount, 0) : (colCount - 1) * COL + NODE_W, h: LANE_LABEL + (rows - 1) * ROW + NODE_H,
      done, total: list.length, finished, running: list.filter(t => t.status === 'running').length,
    });
    maxX = Math.max(maxX, x + lanes[lanes.length - 1].w + 12);
    if (side) sideY = top + (rows - 1) * ROW + NODE_H + LANE_GAP;
    else mainY = top + (rows - 1) * ROW + NODE_H + LANE_GAP;
  }

  // The coordinator stays level with the first main lane when the view is anchored top-left.
  const coord = { x: COORD_LEFT, y: lanes.length ? LANE_LABEL : 0 };
  // Lane backgrounds extend 12px sideways, 4px above and 12px below the content.
  const height = Math.max(coord.y + COORD_H, ...lanes.map(l => l.y + l.h + 12));

  // Edges.
  const edges: Edge[] = [];
  const add = (from: string, to: string, kind: Edge['kind']) => {
    const a = from === COORDINATOR ? { x: coord.x, y: coord.y, w: COORD_W, h: COORD_H } : pos.get(from) && { ...pos.get(from)!, w: NODE_W, h: NODE_H };
    const b = pos.get(to);
    if (!a || !b) return;
    const live = b.task.status === 'running';
    edges.push({ id: `${kind}:${from}>${to}`, from, to, kind, live, d: curve(a.x + a.w, a.y + a.h / 2, b.x, b.y + NODE_H / 2) });
  };
  const visible = (id: string) => pos.has(id);
  const preds = (t: Task) => [...new Set([t.parentId, ...t.follows, ...t.deps])].filter((id): id is string => !!id && id !== t.id && visible(id));
  /** Whether `target` is an earlier task of `from`, directly or through a chain of visible tasks. */
  const reaches = (from: string, target: string, seen = new Set<string>()): boolean => {
    if (from === target) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    const t = byId.get(from);
    return !!t && preds(t).some(p => reaches(p, target, seen));
  };
  // A link the chain already implies (T43→T47 when T47 builds on T46, which builds on T45 → T43) would run under the cards.
  const implied = (t: Task, from: string) => preds(t).some(p => p !== from && reaches(p, from));
  let prevPipe: string | null = null;
  for (const t of pipelineRoots) {
    if (!visible(t.id) || laneOf.get(t.id) !== 'pipeline') continue;
    add(prevPipe ?? COORDINATOR, t.id, prevPipe ? 'flow' : 'assign');
    prevPipe = t.id;
  }
  for (const t of sorted) {
    if (!visible(t.id)) continue;
    const hasPredecessor = [t.parentId, ...t.follows, ...t.deps].some(id => id && id !== t.id && byId.has(id));
    if (t.parentId && visible(t.parentId)) add(t.parentId, t.id, 'parent');
    // Request work has one coordinator entry per chain, even when its predecessor is hidden.
    else if (laneOf.get(t.id) !== 'pipeline' && !GRID.has(laneOf.get(t.id)!) && (originOf(t) === 'plan' || !hasPredecessor)) add(COORDINATOR, t.id, 'assign');
    for (const d of t.deps) {
      if (!visible(d) || implied(t, d)) continue;
      if (laneOf.get(d) === 'pipeline' && laneOf.get(t.id) === 'pipeline') continue; // already drawn as flow
      add(d, t.id, 'dep');
    }
    // One "builds on" edge per earlier task the chain doesn't already imply; a parent or dependency edge already says more.
    for (const f of new Set(t.follows)) if (f !== t.id && f !== t.parentId && !t.deps.includes(f) && visible(f) && !implied(t, f)) add(f, t.id, 'follows');
  }
  // Running agents report back to the coordinator; draw their edges last so the signal sits on top.
  edges.sort((a, b) => Number(a.live) - Number(b.live) || order(a.kind) - order(b.kind));

  return { nodes, edges, lanes, coord, width: maxX, height, hiddenLanes };
}

const order = (k: Edge['kind']) => ({ dep: 0, assign: 1, flow: 2, follows: 3, parent: 4 })[k];

function curve(x1: number, y1: number, x2: number, y2: number): string {
  if (x2 > x1 + 16) {
    const c = Math.max(32, (x2 - x1) / 2);
    return `M${x1},${y1} C${x1 + c},${y1} ${x2 - c},${y2} ${x2},${y2}`;
  }
  // Target sits left of (or under) the source: loop out to the right and come back in from the left.
  const c = 64;
  return `M${x1},${y1} C${x1 + c},${y1} ${x2 - c},${y2} ${x2},${y2}`;
}
