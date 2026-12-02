import { getDb } from './db.ts';

/** Projects stopping for archive or removal cannot start workers or coordinator turns. */
export const removingProjects = new Set<string>();

export function assertProjectAvailable(id: string, allowArchived = false): void {
  if (removingProjects.has(id)) throw new Error('This project is stopping or being removed.');
  if (!allowArchived && getDb().prepare('SELECT archived FROM projects WHERE id = ?').get(id)?.archived)
    throw new Error('This project is archived. Restore it in Settings > Archived first.');
}
