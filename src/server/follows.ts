// "Builds on" links inferred at merge time: a task that changes files an earlier task of its Request changed builds on
// that task. Git only (no model call); the coordinator's own `follows` are kept and come first.
import type { Task } from '../shared/types.ts';
import { git } from './util/git.ts';

/** Files many tasks touch without building on each other: they never create a link. */
export const SHARED_FILES: RegExp[] = [
  /(^|\/)styles\.css$/,
  /^src\/shared\/types\.ts$/,
  /^tests?\//,
  /\.md$/i,
  /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/,
  /^\.plexus(-task)?\//,
];
export const MAX_INFERRED = 3;

export const isShared = (file: string) => SHARED_FILES.some(re => re.test(file.replace(/\\/g, '/')));

/** One merge on the base: the task it merged (from the "merge T12: ..." subject) and the files it changed. */
export interface MergedEntry { seq: number; files: string[] }

/** Merges on `base`, newest first, with the files each changed against the previous base. */
export async function mergeHistory(repo: string, base: string, limit = 400): Promise<MergedEntry[]> {
  const r = await git(repo, 'log', '--first-parent', '-m', '--name-only', '--format=%x00%s', `-n${limit}`, base, '--');
  if (r.code !== 0) return [];
  const out: MergedEntry[] = [];
  for (const block of r.stdout.split('\0').slice(1)) {
    const [subject, ...rest] = block.split('\n');
    const m = /^merge T(\d+):/.exec(subject);
    if (m) out.push({ seq: Number(m[1]), files: rest.map(f => f.trim()).filter(Boolean) });
  }
  return out;
}

/** Files `branch` changed since it left `base`. */
export async function branchFiles(repo: string, base: string, branch: string): Promise<string[]> {
  const r = await git(repo, 'diff', '--name-only', `${base}...${branch}`);
  return r.code === 0 ? r.stdout.split('\n').map(f => f.trim()).filter(Boolean) : [];
}

/**
 * The follows list for `t` after merging `changed`: its existing links, then for each non-shared file the most recent
 * done task of the same Request that changed it (as its root task), without duplicates, self links or cycles, and at
 * most MAX_INFERRED new links. Returns null when nothing is added.
 */
export function inferFollows(t: Task, changed: string[], history: MergedEntry[], tasks: Task[]): string[] | null {
  if (!t.requestId) return null;
  const byId = new Map(tasks.map(x => [x.id, x]));
  const bySeq = new Map(tasks.map(x => [x.seq, x]));
  const rootOf = (x: Task): Task => {
    const seen = new Set<string>();
    let cur = x;
    while (cur.parentId && !seen.has(cur.id)) {
      const p = byId.get(cur.parentId);
      if (!p || p.requestId !== x.requestId) break;
      seen.add(cur.id); cur = p;
    }
    return cur;
  };
  const self = rootOf(t).id;
  // A candidate that (through its own links) already builds on `t` would close a loop.
  const reaches = (from: string, to: string): boolean => {
    const stack = [from], seen = new Set<string>();
    while (stack.length) {
      const id = stack.pop()!;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      const x = byId.get(id);
      if (x) stack.push(...x.follows, ...(x.parentId ? [x.parentId] : []));
    }
    return false;
  };
  const eligible = history
    .map(h => ({ files: new Set(h.files), task: bySeq.get(h.seq) }))
    .filter((h): h is { files: Set<string>; task: Task } => !!h.task && h.task.requestId === t.requestId && h.task.status === 'done');
  const result = [...t.follows];
  let added = 0;
  for (const file of changed) {
    if (added >= MAX_INFERRED) break;
    if (isShared(file)) continue;
    const hit = eligible.find(h => h.files.has(file));
    if (!hit) continue;
    const prior = rootOf(hit.task).id;
    if (prior === self || prior === t.id || result.includes(prior) || reaches(prior, t.id) || reaches(prior, self)) continue;
    result.push(prior);
    added++;
  }
  return added ? result : null;
}
