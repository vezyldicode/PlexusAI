import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Provider, Role, Task } from '../shared/types.ts';
import { cleanRating } from './levels.ts';
import { cleanEfforts } from './models.ts';
import { appRoot, paths } from './paths.ts';
import { inheritedChoice, type TaskChoice } from './tasks.ts';

const defaultsFile = join(appRoot, 'defaults', 'roles.json');
const NAME = /^[a-z][a-z0-9-]{0,40}$/;

export function defaultRoles(): Role[] {
  return JSON.parse(readFileSync(defaultsFile, 'utf8'));
}

export const BUILTIN_ROLES = new Set(defaultRoles().map(r => r.name));

const instructionsHash = (s: string) => createHash('sha256').update(s.trimEnd()).digest('hex').slice(0, 16);

/** Hashes of earlier built-in instructions per role (defaults/roles-history.json). */
function previousDefaults(): Record<string, string[]> {
  const f = join(appRoot, 'defaults', 'roles-history.json');
  try { return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : {}; } catch { return {}; }
}

/** Models and efforts earlier versions wrote into role files; roles now carry ratings instead (Settings → Models). */
const SEEDED: Record<string, { models: Partial<Record<Provider, string>>; efforts?: Partial<Record<Provider, string>> }> = {
  ...Object.fromEntries(['analyst', 'architect', 'lead', 'planner', 'solo', 'reviewer', 'evaluator'].map(r => [r, { models: { claude: 'opus' } }])),
  ...Object.fromEntries(['implementer', 'qa', 'integrator'].map(r => [r, { models: { claude: 'sonnet' } }])),
  librarian: { models: { claude: 'haiku' }, efforts: { codex: 'low' } },
};

/** Give a role file from before ratings its default ratings; values the user chose stay and still win over a rating. */
function addRatings(r: Role): void {
  const f = join(paths.roles, `${r.name}.json`);
  const meta = JSON.parse(readFileSync(f, 'utf8'));
  if ('intelligence' in meta || 'thoroughness' in meta || !r.intelligence) return;
  const seeded = SEEDED[r.name];
  const unseed = (own: Record<string, string> = {}, was: Partial<Record<string, string>> = {}) =>
    Object.fromEntries(Object.entries(own).filter(([p, v]) => was[p] !== v));
  writeFileSync(f, JSON.stringify({ ...meta, models: unseed(meta.models, seeded?.models), efforts: unseed(meta.efforts, seeded?.efforts),
    intelligence: r.intelligence, thoroughness: r.thoroughness }, null, 2));
}

/**
 * Seed missing default roles into the user's role directory, and upgrade the instructions of built-in roles the user
 * never edited (they still match an earlier default). Edited instructions and the role settings (models, efforts...)
 * are never overwritten.
 */
export function seedRoles(): void {
  const old = previousDefaults();
  for (const r of defaultRoles()) {
    if (!existsSync(join(paths.roles, `${r.name}.json`))) { writeRole(r); continue; }
    addRatings(r);
    const md = join(paths.roles, `${r.name}.md`);
    const cur = existsSync(md) ? readFileSync(md, 'utf8') : '';
    if (cur.trimEnd() !== r.instructions.trimEnd() && (old[r.name] ?? []).includes(instructionsHash(cur))) writeFileSync(md, r.instructions.trimEnd() + '\n');
  }
}

function writeRole(r: Role) {
  const { instructions, ...meta } = r;
  writeFileSync(join(paths.roles, `${r.name}.json`), JSON.stringify(meta, null, 2));
  writeFileSync(join(paths.roles, `${r.name}.md`), instructions.trimEnd() + '\n');
}

export function listRoles(): Role[] {
  return readdirSync(paths.roles).filter(f => f.endsWith('.json')).map(f => readRole(f.slice(0, -5))!).filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function readRole(name: string): Role | null {
  const meta = join(paths.roles, `${name}.json`);
  if (!existsSync(meta)) return null;
  const m = JSON.parse(readFileSync(meta, 'utf8'));
  const mdPath = join(paths.roles, `${name}.md`);
  return {
    name, description: m.description ?? '', providers: m.providers ?? [], models: m.models ?? {}, efforts: m.efforts ?? {},
    intelligence: cleanRating(m).intelligence ?? null, thoroughness: cleanRating(m).thoroughness ?? null, skills: m.skills ?? [],
    writesCode: !!m.writesCode, maxRuntimeMin: m.maxRuntimeMin ?? 60,
    onlyListed: !!m.onlyListed, maxParallel: Math.max(0, Number(m.maxParallel ?? 0) || 0),
    instructions: existsSync(mdPath) ? readFileSync(mdPath, 'utf8') : '',
  };
}

export function getRole(name: string): Role {
  return readRole(name) ?? readRole('implementer')!;
}

/**
 * The choice a fix, merge or continuation carries over. It may run under another role, so an unrated task's own role default goes with it:
 * the same model keeps the author's conversation (and its cache). Single-agent work keeps the coordinator's setting instead.
 */
export function carriedChoice(t: Task): TaskChoice {
  if (t.kind === 'solo') return inheritedChoice(t);
  const role = getRole(t.role);
  return { ...inheritedChoice(t), intelligence: t.intelligence ?? role.intelligence, thoroughness: t.thoroughness ?? role.thoroughness };
}

export function saveRole(r: Role): Role {
  if (!NAME.test(r.name)) throw new Error('role name must be lowercase letters, digits and dashes');
  writeRole({ ...r, providers: [...new Set(r.providers ?? [])], models: r.models ?? {}, efforts: cleanEfforts(r.efforts ?? {}),
    intelligence: cleanRating(r).intelligence ?? null, thoroughness: cleanRating(r).thoroughness ?? null, skills: r.skills ?? [], onlyListed: !!r.onlyListed, maxParallel: Math.max(0, Math.floor(Number(r.maxParallel) || 0)) });
  return readRole(r.name)!;
}

export function deleteRole(name: string): void {
  if (BUILTIN_ROLES.has(name)) throw new Error('built-in roles can be edited or reset, not deleted');
  rmSync(join(paths.roles, `${name}.json`), { force: true });
  rmSync(join(paths.roles, `${name}.md`), { force: true });
}

export function resetRole(name: string): Role {
  const d = defaultRoles().find(r => r.name === name);
  if (!d) throw new Error('not a built-in role');
  writeRole(d);
  return readRole(name)!;
}
