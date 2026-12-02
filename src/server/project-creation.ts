import { existsSync, lstatSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setProjectArchived } from './project-archive.ts';
import { removeProject } from './project-removal.ts';
import { createProject, listProjects, mustProject } from './projects.ts';
import { orchestrator } from './orchestrator.ts';

const pathKey = (path: string) => {
  const resolved = resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};
const fail = (message: string, details: object) => Object.assign(new Error(message), { statusCode: 409, ...details });

/** Resolve archived-path choices on the server, before creating folders or changing old data. */
export async function createOrRestoreProject(input: Record<string, any>) {
  if (typeof input.path !== 'string' || !input.path.trim()) throw new Error('path is required');
  const path = resolve(input.path);
  const old = listProjects().find(p => pathKey(p.path) === pathKey(path));
  if (old?.archived && !input.archiveAction)
    throw fail(`${old.name} is archived`, { code: 'PROJECT_ARCHIVED', project: { id: old.id, name: old.name } });
  if (input.archiveAction) {
    if (!old?.archived || old.id !== input.archivedProjectId) throw new Error('The archived project no longer matches this folder. Try again.');
    if (input.archiveAction === 'restore') return setProjectArchived(old.id, false);
    if (input.archiveAction !== 'replace') throw new Error('Unknown archived project action');
  }
  // Validate everything used by creation before destructive replacement.
  for (const key of ['name', 'goal']) if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error(`${key} must be a string`);
  if (input.start !== undefined && typeof input.start !== 'boolean') throw new Error('start must be a boolean');
  if (input.settings !== undefined && (!input.settings || typeof input.settings !== 'object' || Array.isArray(input.settings))) throw new Error('settings must be an object');
  if (existsSync(path) && !statSync(path).isDirectory()) throw new Error('project path is not a folder');
  let removed: Awaited<ReturnType<typeof removeProject>> | undefined;
  if (input.archiveAction === 'replace') {
    // Recheck immediately before deletion; removal owns the stop-and-wait gate.
    if (!mustProject(old!.id).archived) throw new Error('The project is no longer archived');
    removed = await removeProject(old!.id, true);
    const memoryLeft = ['.plexus', '.swarm'].map(name => join(path, name)).filter(file => {
      try { lstatSync(file); return true; } catch (e: any) { return e.code !== 'ENOENT'; }
    });
    if (memoryLeft.length) throw fail('Old Plexus memory could not be deleted. No new project was created.', {
      code: 'PROJECT_CLEANUP_INCOMPLETE', removedProjectId: old!.id, ...removed,
      left: [...removed.left, ...memoryLeft.filter(file => !removed!.left.some(x => x.path === file)).map(file => ({ path: file, error: 'Old project memory remains' }))],
    });
  }
  let createdProjectId: string | undefined;
  try {
    const project = createProject({ path, name: input.name, goal: input.goal, settings: input.settings });
    createdProjectId = project.id;
    if (input.start) await orchestrator.startProject(project.id, input.sessionId);
    return { ...mustProject(project.id), ...(removed && { removedProjectId: old!.id, drafts: removed.drafts, left: removed.left }) };
  } catch (e: any) {
    if (removed) throw fail(e.message, { code: 'PROJECT_CREATION_FAILED', removedProjectId: old!.id, createdProjectId, drafts: removed.drafts, left: removed.left });
    throw e;
  }
}
