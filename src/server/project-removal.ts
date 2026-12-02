import { lstatSync, readdirSync, rmSync, rmdirSync, unlinkSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getAccount } from './accounts.ts';
import { listSessions } from './chat.ts';
import { abortProjectChats, projectChatsBusy } from './coordinator.ts';
import { getDb } from './db.ts';
import { orchestrator } from './orchestrator.ts';
import { paths } from './paths.ts';
import { assertProjectAvailable, removingProjects } from './project-lifecycle.ts';
import { deleteProject, listProjects, mustProject } from './projects.ts';
import { listTasks } from './tasks.ts';
import { git, removeWorktree, unlinkLinks } from './util/git.ts';
import { worktreeSetupBusy } from './worktree-setup.ts';

/** Refuse traversal through a link in any parent; the final path may itself be a link to unlink. */
export function checkRemovalPath(root: string, path: string): void {
  const rel = relative(resolve(root), resolve(path));
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('Path is outside its expected root');
  let parent = resolve(root);
  for (const part of rel.split(sep)) {
    try { if (lstatSync(parent).isSymbolicLink()) throw new Error(`Refusing to follow link ${parent}`); }
    catch (e: any) { if (e.code !== 'ENOENT') throw e; }
    parent = join(parent, part);
  }
}

/** Caller must hold the lifecycle gate before stopping, so no work can enter during the wait. */
export async function stopProjectWork(id: string): Promise<void> {
  orchestrator.stop(id);
  abortProjectChats(id);
  orchestrator.releaseMain(id);
  const deadline = Date.now() + 15_000;
  while (orchestrator.projectBusy(id) || projectChatsBusy(id) || worktreeSetupBusy(join(paths.worktrees, id))) {
    if (Date.now() >= deadline) throw new Error('Running work has not stopped after 15 seconds. The project was kept. Retry once it has stopped.');
    await delay(50);
  }
}

export async function removeProject(id: string, allData = false) {
  const p = mustProject(id);
  assertProjectAvailable(id, true);
  removingProjects.add(id);
  const left: { path: string; error: string }[] = [];
  const attempt = async (path: string, fn: () => unknown | Promise<unknown>) => {
    try { await fn(); } catch (e: any) { left.push({ path, error: e.message }); }
  };
  try {
    await stopProjectWork(id);
    const tasks = listTasks(id), sessions = listSessions(id, true);
    const drafts = [...tasks.map(t => `task:${t.id}`), ...sessions.map(s => s.id)];
    if (!allData) { deleteProject(id); return { ok: true, left, drafts }; }

    // Never recurse into junction targets, including a linked .plexus or project worktree root.
    const remove = (root: string, path: string) => {
      checkRemovalPath(root, path);
      let st; try { st = lstatSync(path); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
      if (st.isSymbolicLink()) {
        try { unlinkSync(path); } catch { rmdirSync(path); }
      } else if (st.isDirectory()) {
        const before = left.length;
        for (const entry of readdirSync(path)) {
          const child = join(path, entry);
          try { remove(root, child); } catch (e: any) { left.push({ path: child, error: e.message }); }
        }
        try { rmdirSync(path); } catch (e) { if (left.length === before) throw e; }
      } else rmSync(path, { force: true });
    };
    for (const t of tasks) await attempt(join(paths.home, 'attachments', 'tasks', t.id), () => remove(paths.home, join(paths.home, 'attachments', 'tasks', t.id)));
    for (const s of sessions) await attempt(join(paths.home, 'attachments', 'sessions', s.id), () => remove(paths.home, join(paths.home, 'attachments', 'sessions', s.id)));

    const wtRoot = join(paths.worktrees, id);
    const branches = new Set(tasks.map(t => t.branch).filter((b): b is string => !!b && /^(plexus|swarm)\//.test(b)));
    for (const s of sessions) branches.add(`plexus/coord-${s.id.split('-').pop()}`);
    await attempt(wtRoot, async () => {
      checkRemovalPath(paths.home, wtRoot);
      let st; try { st = lstatSync(wtRoot); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
      if (!st.isSymbolicLink()) for (const entry of readdirSync(wtRoot)) {
        const path = join(wtRoot, entry);
        await attempt(path, async () => {
          checkRemovalPath(paths.home, path);
          if (lstatSync(path).isSymbolicLink()) { remove(paths.home, path); return; }
          const branch = await git(path, 'symbolic-ref', '--short', 'HEAD');
          if (!branch.code && ['plexus/coordinator', 'swarm/coordinator'].includes(branch.stdout.trim()) && entry === 'coordinator') branches.add(branch.stdout.trim());
          if (/^coordinator-c[0-9a-f]+$/.test(entry)) branches.add(`plexus/coord-${entry.slice('coordinator-'.length)}`);
          try {
            unlinkLinks(path, Infinity);
            await removeWorktree(p.path, path);
          } catch {
            // A locked child must not prevent cleanup of its siblings.
            const before = left.length;
            remove(paths.home, path);
            if (left.length === before) await removeWorktree(p.path, path);
          }
        });
      }
      // Failed children stay available for the user to remove manually.
      if (!left.some(x => x.path.startsWith(wtRoot + sep))) remove(paths.home, wtRoot);
    });

    if ((await git(p.path, 'rev-parse', '--git-dir')).code === 0) {
      // A repository can be registered more than once. Its other project's recorded branches stay.
      const common = (await git(p.path, 'rev-parse', '--path-format=absolute', '--git-common-dir')).stdout.trim();
      for (const other of listProjects().filter(x => x.id !== id)) {
        if ((await git(other.path, 'rev-parse', '--path-format=absolute', '--git-common-dir')).stdout.trim() !== common) continue;
        for (const t of listTasks(other.id)) if (t.branch) branches.delete(t.branch);
        for (const s of listSessions(other.id, true)) branches.delete(`plexus/coord-${s.id.split('-').pop()}`);
      }
      const refs = await git(p.path, 'for-each-ref', '--format=%(refname)', `refs/plexus/${id}/`);
      for (const ref of refs.stdout.trim().split('\n').filter(Boolean)) await attempt(`${p.path} :: ${ref}`, async () => {
        const r = await git(p.path, 'update-ref', '-d', ref.trim());
        if (r.code) throw new Error(r.stderr);
      });
      const checkedOut = (await git(p.path, 'worktree', 'list', '--porcelain')).stdout.split('\n').map(line => line.trim());
      for (const branch of branches) await attempt(`${p.path} :: refs/heads/${branch}`, async () => {
        if (!/^(plexus|swarm)\//.test(branch)) return;
        if (checkedOut.includes(`branch refs/heads/${branch}`)) throw new Error('Kept because this branch is checked out');
        if ((await git(p.path, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`)).code) return;
        const r = await git(p.path, 'branch', '-D', '--', branch);
        if (r.code) throw new Error(r.stderr);
      });
    }

    const conversations = [...tasks, ...sessions].filter(x => x.cliSessionId && x.cliAccountId);
    for (const accountId of new Set(conversations.map(x => x.cliAccountId!))) {
      const account = getAccount(accountId);
      if (!account) continue;
      const ids = new Set(conversations.filter(x => x.cliAccountId === accountId).map(x => x.cliSessionId!));
      for (const sid of ids) {
        if (getDb().prepare('SELECT 1 FROM tasks WHERE project_id != ? AND cli_session_id = ? UNION ALL SELECT 1 FROM chat_sessions WHERE project_id != ? AND cli_session_id = ?').get(id, sid, id, sid)) ids.delete(sid);
      }
      if (!ids.size) continue;
      const scan = async (dir: string) => {
        checkRemovalPath(account.home, dir);
        let st; try { st = lstatSync(dir); } catch (e: any) { if (e.code === 'ENOENT') return; throw e; }
        if (st.isSymbolicLink()) throw new Error('Refusing to follow a linked CLI conversation folder');
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const path = join(dir, entry.name);
          if (entry.isDirectory()) await attempt(path, () => scan(path));
          else if ([...ids].some(sid => entry.name === `${sid}.jsonl` || (entry.name.startsWith('rollout-') && entry.name.endsWith(`-${sid}.jsonl`)))) {
            await attempt(path, () => remove(account.home, path));
          }
        }
      };
      for (const dir of account.provider === 'claude' ? ['projects'] : account.provider === 'codex' ? ['sessions', 'archived_sessions'] : [])
        await attempt(join(account.home, dir), () => scan(join(account.home, dir)));
    }
    for (const path of [join(paths.logs, id), join(p.path, '.plexus'), join(p.path, '.swarm')])
      await attempt(path, () => {
        if (path !== join(paths.logs, id) && listProjects().some(other => other.id !== id && resolve(other.path).toLowerCase() === resolve(p.path).toLowerCase()))
          throw new Error('Kept because another project uses the same folder');
        remove(path === join(paths.logs, id) ? paths.home : p.path, path);
      });
    const db = getDb();
    db.prepare('DELETE FROM runs WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)').run(id);
    for (const sid of new Set(conversations.map(x => x.cliSessionId!))) {
      // A fork/continuation may still be recorded by another project.
      if (!db.prepare('SELECT 1 FROM tasks WHERE project_id != ? AND cli_session_id = ? UNION ALL SELECT 1 FROM chat_sessions WHERE project_id != ? AND cli_session_id = ?').get(id, sid, id, sid))
        db.prepare('DELETE FROM cli_usage WHERE session_id = ?').run(sid);
    }
    deleteProject(id, false);
    return { ok: true, left, drafts };
  } finally { removingProjects.delete(id); }
}
