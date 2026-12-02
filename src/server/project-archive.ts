import type { ProjectStatus } from '../shared/types.ts';
import { syncBranch, unwatchBranch } from './branch.ts';
import { getDb } from './db.ts';
import { orchestrator } from './orchestrator.ts';
import { assertProjectAvailable, removingProjects } from './project-lifecycle.ts';
import { stopProjectWork } from './project-removal.ts';
import { mustProject, setProjectStatus, updateProject } from './projects.ts';

export async function setProjectArchived(id: string, archived: boolean) {
  assertProjectAvailable(id, true);
  const p = mustProject(id);
  if (p.archived === archived) return p;
  const db = getDb();
  if (!archived) {
    const saved = db.prepare('SELECT archived_status FROM projects WHERE id = ?').get(id)?.archived_status as ProjectStatus | null;
    // Older display-only archives retain their original status in the status column.
    db.prepare("UPDATE tasks SET status = 'interrupted', account_id = NULL WHERE project_id = ? AND status = 'running'").run(id);
    setProjectStatus(id, saved ?? p.status);
    db.prepare('UPDATE projects SET archived_status = NULL WHERE id = ?').run(id);
    const restored = updateProject(id, { archived: false });
    syncBranch(id);
    void orchestrator.tick();
    return restored;
  }
  removingProjects.add(id);
  db.prepare('UPDATE projects SET archived_status = ? WHERE id = ?').run(p.status, id);
  unwatchBranch(id);
  try {
    await stopProjectWork(id);
    // Outcome processing is skipped while stopping. Keep these tasks resumable.
    db.prepare("UPDATE tasks SET status = 'interrupted', account_id = NULL WHERE project_id = ? AND status = 'running'").run(id);
    return updateProject(id, { archived: true });
  } catch (e) {
    db.prepare('UPDATE projects SET archived_status = NULL WHERE id = ?').run(id);
    throw e;
  } finally {
    removingProjects.delete(id);
    if (!mustProject(id).archived) updateProject(id, {});
  }
}
