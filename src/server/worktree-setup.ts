// A task worktree gets the whole project, not only what git tracks. `git worktree add` brings tracked files only, so
// what the project keeps out of git on purpose (.env, secret keys, local config) and its installed dependencies are
// missing. Plexus copies the ignored files in (all of them, only listed ones, or none: a project setting), installs
// dependencies, and when the task's work is accepted copies back into the project folder the copied files the agent
// changed or deleted, plus new ones it declared. Everything else an agent leaves ignored (build output of any
// language) stays in the worktree. None of it travels through git: a task branch that tracks a file the project
// ignores has it taken out of git before review or merge, so it never reaches the user's branches or Plexus's base.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { commitUntrack, commitUntrackOnBranch, git, worktreeOf } from './util/git.ts';
import { childEnv, killTree } from './util/proc.ts';

/**
 * Ignored folders that are regenerated, not configured: dependencies, build output, caches. Copying them is slow and
 * can break the worktree (a virtualenv or node_modules records its own absolute path); dependencies are installed.
 */
export const REGENERATED_DIRS = new Set([
  'node_modules', 'bower_components', '.pnpm-store', '.yarn-cache', '.venv', 'venv', '__pycache__', '.pytest_cache',
  '.mypy_cache', '.ruff_cache', '.tox', '.nox', 'dist', 'build', 'out', 'target', '.next', '.nuxt', '.svelte-kit',
  '.turbo', '.parcel-cache', '.cache', '.vite', 'coverage', '.nyc_output', '.gradle', '.terraform', '.idea', '.vs',
]);
/** Plexus's own files in a worktree (also ignored through .git/info/exclude): each task writes its own. */
const PLEXUS_PATHS = ['.plexus/', '.plexus-task/', '.claude/skills/', '.agents/skills/'];
const FILE_MAX_BYTES = 50 * 1024 * 1024;
const TOTAL_MAX_BYTES = 500 * 1024 * 1024;
/** Each copied file's hash as it was copied: the common state of folder and worktree for the copy back. */
export const IGNORED_BASE = '.plexus-task/ignored-base.json';
/** New ignored files the agent created that the project needs, one path per line (kept across runs of the worktree). */
export const NEW_IGNORED_LIST = '.plexus-task/new-ignored-files.txt';

/** Which of the project's ignored files Plexus copies in and back (project setting). */
export interface IgnoredPolicy { mode: 'all' | 'listed' | 'none'; patterns: string[] }

export function ignoredPolicy(s: { ignoredFiles?: IgnoredPolicy['mode']; ignoredFilesPaths?: string }): IgnoredPolicy {
  return { mode: s.ignoredFiles ?? 'all', patterns: (s.ignoredFilesPaths ?? '').split(/[,\n]/).map(x => x.trim()).filter(Boolean) };
}

/**
 * Gitignore-like match of a `/` path: `*` and `?` within one segment, `**` across segments; a pattern without `/`
 * matches a file name anywhere; a pattern matching a folder matches everything in it.
 */
export function matchesPattern(rel: string, pattern: string): boolean {
  let p = pattern.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p) return false;
  const anchored = p.includes('/');
  p = p.replace(/^\//, '');
  const re = p.split(/(\*\*\/?|\*|\?)/).map(t =>
    t === '**' || t === '**/' ? '(?:.*/)?' + (t === '**' ? '.*' : '') : t === '*' ? '[^/]*' : t === '?' ? '[^/]' : t.replace(/[.+^${}()|[\]\\]/g, '\\$&')).join('');
  return new RegExp(`^${anchored ? '' : '(?:.*/)?'}${re}(?:/.*)?$`).test(rel);
}

const allowed = (rel: string, pol: IgnoredPolicy) =>
  pol.mode === 'all' || (pol.mode === 'listed' && pol.patterns.some(p => matchesPattern(rel, p)));

const skipPath = (rel: string): boolean =>
  PLEXUS_PATHS.some(p => rel === p.slice(0, -1) || rel.startsWith(p)) ||
  // A nested repository's .git (a fixture, a demo) is history, not configuration: hundreds of files no agent needs.
  rel.replace(/\/$/, '').split('/').some(s => REGENERATED_DIRS.has(s) || s === '.git') || /\.log$/i.test(rel);

const hashOf = (buf: Buffer) => createHash('sha1').update(buf).digest('hex');
function hashFile(abs: string): string | null {
  try { return lstatSync(abs).isFile() ? hashOf(readFileSync(abs)) : null; } catch { return null; }
}

/**
 * The files git ignores in `dir` (its .gitignore files, .git/info/exclude, the global excludes), as `/` paths, except
 * regenerated folders, Plexus's own files, logs, links and very large files (those listed in `left`).
 */
export async function ignoredFiles(dir: string, left: string[] = []): Promise<string[]> {
  const r = await git(dir, 'ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory');
  if (r.code !== 0) throw new Error(`git ls-files failed: ${r.stderr.trim()}`);
  const out: string[] = [];
  const walk = (rel: string) => {
    if (skipPath(rel)) return;
    let st; try { st = lstatSync(join(dir, rel)); } catch { return; }
    // A link would point the worktree at the user's own files: deleting the worktree could then delete them.
    if (st.isSymbolicLink()) { left.push(`${rel} (link)`); return; }
    if (st.isDirectory()) { for (const e of readdirSync(join(dir, rel))) walk(`${rel}/${e}`); return; }
    if (!st.isFile()) return;
    if (st.size > FILE_MAX_BYTES) { left.push(`${rel} (over 50 MB)`); return; }
    out.push(rel);
  };
  for (const rel of r.stdout.split('\0').filter(Boolean)) walk(rel.replace(/\/$/, ''));
  return out.sort();
}

function readBase(wt: string): Record<string, string> {
  try { return JSON.parse(readFileSync(join(wt, IGNORED_BASE), 'utf8')); } catch { return {}; }
}
function writeBase(wt: string, base: Record<string, string>) {
  mkdirSync(dirname(join(wt, IGNORED_BASE)), { recursive: true });
  writeFileSync(join(wt, IGNORED_BASE), JSON.stringify(base));
}

export interface CopyReport { copied: string[]; skipped: string[] }

/**
 * Copy the project's ignored files that `pol` allows into `wt`. A path copied before is never copied again (the agent
 * may have changed or deleted it), and an existing file is never overwritten. The copies stay ignored in the worktree.
 */
export async function copyIgnoredFiles(repo: string, wt: string, pol: IgnoredPolicy = { mode: 'all', patterns: [] }): Promise<CopyReport> {
  const report: CopyReport = { copied: [], skipped: [] };
  if (pol.mode === 'none') return report;
  let files: string[];
  const left: string[] = [];
  try { files = await ignoredFiles(repo, left); } catch (e) { report.skipped.push(`(${(e as Error).message})`); return report; }
  report.skipped.push(...left.filter(l => allowed(l.replace(/ \([^)]*\)$/, ''), pol)));
  const base = readBase(wt);
  let total = 0;
  for (const rel of files) {
    if (!allowed(rel, pol)) continue;
    // Copied before: refreshed only while the agent has not touched it and the user changed it since (a reused worktree).
    const known = rel in base;
    if (known ? hashFile(join(wt, rel)) !== base[rel] : existsSync(join(wt, rel))) continue;
    let buf: Buffer;
    try { buf = readFileSync(join(repo, rel)); } catch { continue; }
    if (known && hashOf(buf) === base[rel]) continue;
    if (total + buf.length > TOTAL_MAX_BYTES) { report.skipped.push(`${rel} (over the 500 MB total)`); continue; }
    total += buf.length;
    mkdirSync(dirname(join(wt, rel)), { recursive: true });
    writeFileSync(join(wt, rel), buf);
    base[rel] = hashOf(buf);
    report.copied.push(rel);
  }
  writeBase(wt, base);
  return report;
}

export interface SyncBackReport {
  written: string[]; deleted: string[]; conflicts: string[];
  /** Lines of NEW_IGNORED_LIST that cannot go to the folder (not ignored there, outside the worktree, missing, …). */
  refused: string[];
}

/**
 * The new files listed in NEW_IGNORED_LIST that may go to the folder: relative, inside the worktree, regular files of
 * at most 50 MB, ignored by the project (anything else travels through git), allowed by `pol`.
 */
async function declaredFiles(repo: string, wt: string, pol: IgnoredPolicy, report: SyncBackReport): Promise<string[]> {
  let lines: string[];
  try { lines = readFileSync(join(wt, NEW_IGNORED_LIST), 'utf8').split(/\r?\n/); } catch { return []; }
  const ok: string[] = [];
  for (const line of lines) {
    const rel = line.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!rel || rel.startsWith('#')) continue;
    const st = (() => { try { return lstatSync(join(wt, rel)); } catch { return null; } })();
    if (/^\/|^[a-z]:/i.test(rel) || rel.split('/').includes('..') || skipPath(rel) || !allowed(rel, pol)
      || !st || !st.isFile() || st.size > FILE_MAX_BYTES) { report.refused.push(rel); continue; }
    ok.push(rel);
  }
  const ignored = new Set(await ignoredByProject(repo, ok));
  for (const rel of ok) if (!ignored.has(rel)) report.refused.push(rel);
  return ok.filter(rel => ignored.has(rel));
}

/**
 * Copy back into the project folder the ignored files that came from it and that the agent changed or deleted in `wt`,
 * and the new ones it listed in NEW_IGNORED_LIST. Nothing else: build output and caches an agent leaves (in any
 * language) never reach the folder. Three-way by hash: a folder file still as it was copied (or already as the agent
 * left it) is updated; one the user changed meanwhile is left alone and reported as a conflict.
 */
export async function syncIgnoredBack(repo: string, wt: string, pol: IgnoredPolicy = { mode: 'all', patterns: [] }): Promise<SyncBackReport> {
  const report: SyncBackReport = { written: [], deleted: [], conflicts: [], refused: [] };
  if (!existsSync(wt) || pol.mode === 'none') return report;
  const base = readBase(wt);
  const declared = await declaredFiles(repo, wt, pol, report);
  // A narrower setting since the copy also narrows what goes back.
  const copied = Object.keys(base).filter(rel => allowed(rel, pol));
  for (const rel of [...new Set([...copied, ...declared])].sort()) {
    // What is on disk, not what git calls ignored: a .gitignore edit in the worktree must not read as a deletion.
    const was = base[rel] ?? null, cur = hashFile(join(wt, rel));
    if (cur === was) continue;
    const dst = join(repo, rel), disk = hashFile(dst);
    if (disk !== cur) {
      if (disk !== was) { report.conflicts.push(rel); continue; }
      if (cur === null) { rmSync(dst, { force: true }); report.deleted.push(rel); }
      else { mkdirSync(dirname(dst), { recursive: true }); writeFileSync(dst, readFileSync(join(wt, rel))); report.written.push(rel); }
    }
    if (cur === null) delete base[rel]; else base[rel] = cur;
  }
  writeBase(wt, base);
  return report;
}

/** Those of `paths` the project folder's ignore rules match, tracked or not. */
async function ignoredByProject(repo: string, paths: string[]): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < paths.length; i += 200) {
    // -z needs --stdin; unquoted paths instead, one per line.
    // (check-ignore refuses --literal-pathspecs; it matches paths against the rules, not as patterns.)
    const c = await git(repo, '-c', 'core.quotePath=false', 'check-ignore', '--no-index', '--', ...paths.slice(i, i + 200));
    out.push(...c.stdout.split(/\r?\n/).filter(Boolean));
  }
  return out;
}

const UNTRACK_MSG = 'plexus: keep files the project ignores out of git';

/**
 * Files `branch` added since `baseRev` that the project folder ignores (forced in with `git add -f`, or un-ignored by
 * a .gitignore edit): taken out of git in a new commit on the branch, in the worktree that has it checked out (the
 * files stay on its disk) or, with none, through a temporary index. A file the user tracks in the folder themselves
 * stays. Returns the paths taken out.
 */
export async function untrackIgnored(repo: string, branch: string, baseRev: string): Promise<string[]> {
  const d = await git(repo, 'diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', `${baseRev}...refs/heads/${branch}`);
  // Plexus's own paths (.plexus/, .plexus-task/) are dropped by the merge itself, which reports them.
  const added = (d.code === 0 ? d.stdout.split('\0').filter(Boolean) : []).filter(f => !PLEXUS_PATHS.some(p => f.startsWith(p)));
  let ignored = await ignoredByProject(repo, added);
  if (!ignored.length) return [];
  const tracked = new Set<string>();
  for (let i = 0; i < ignored.length; i += 200) {
    const t = await git(repo, '--literal-pathspecs', 'ls-files', '-z', '--', ...ignored.slice(i, i + 200));
    for (const f of t.stdout.split('\0').filter(Boolean)) tracked.add(f);
  }
  ignored = ignored.filter(f => !tracked.has(f));
  if (!ignored.length) return [];
  const wt = await worktreeOf(repo, branch);
  const done = wt && existsSync(wt) ? await commitUntrack(wt, ignored, UNTRACK_MSG) : await commitUntrackOnBranch(repo, branch, ignored, UNTRACK_MSG);
  return done ? ignored : [];
}

/** Lockfile → the install that reproduces it exactly. */
const INSTALLERS: Record<string, (dir: string) => string> = {
  'pnpm-lock.yaml': () => 'pnpm install --frozen-lockfile',
  'bun.lock': () => 'bun install --frozen-lockfile',
  'bun.lockb': () => 'bun install --frozen-lockfile',
  'yarn.lock': dir => existsSync(join(dir, '.yarnrc.yml')) ? 'yarn install --immutable' : 'yarn install --frozen-lockfile',
  'package-lock.json': () => 'npm ci --no-audit --no-fund',
  'npm-shrinkwrap.json': () => 'npm ci --no-audit --no-fund',
};

/** The folders of `wt` that have a tracked lockfile and package.json but no node_modules yet, with their install. */
/**
 * With `paths` (the files a task will change), only the root and the packages that contain one of them are installed;
 * the others are reported as skipped. Without paths every package is installed.
 */
export function installsFor<T extends { dir: string }>(wt: string, all: T[], paths: string[] = []): { install: T[]; skipped: T[] } {
  if (!paths.length) return { install: all, skipped: [] };
  const norm = paths.map(p => p.replace(/\\/g, '/').replace(/^\.\//, ''));
  const rel = (d: string) => (d === wt ? '' : d.slice(wt.length + 1).replace(/\\/g, '/'));
  const needed = (d: T) => { const r = rel(d.dir); return !r || norm.some(p => p === r || p.startsWith(`${r}/`)); };
  return { install: all.filter(needed), skipped: all.filter(d => !needed(d)) };
}

export async function pendingInstalls(wt: string): Promise<{ dir: string; command: string }[]> {
  const r = await git(wt, 'ls-files', '-z');
  if (r.code !== 0) return [];
  const byDir = new Map<string, string>();
  for (const rel of r.stdout.split('\0').filter(Boolean)) {
    const make = INSTALLERS[basename(rel)];
    if (!make || rel.split('/').includes('node_modules')) continue;
    const dir = join(wt, dirname(rel));
    // One install per folder; pnpm/yarn/bun win over a stray package-lock.json next to them.
    if (byDir.has(dir) && /^npm /.test(make(dir))) continue;
    if (!existsSync(join(dir, 'package.json')) || existsSync(join(dir, 'node_modules'))) continue;
    byDir.set(dir, make(dir));
  }
  return [...byDir].map(([dir, command]) => ({ dir, command })).sort((a, b) => a.dir.length - b.dir.length);
}

const INSTALL_TIMEOUT_MS = 10 * 60_000;

/** Run a fixed install command (no user input in it) through the shell, which finds npm.cmd / pnpm.cmd on Windows. */
function runInstall(dir: string, command: string, log: (s: string) => void): Promise<boolean> {
  return new Promise(resolve => {
    const child = spawn(command, { cwd: dir, shell: true, windowsHide: true, env: childEnv('npm', { ...process.env, CI: '1' }), stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    const keep = (d: Buffer) => { tail = (tail + d.toString('utf8')).slice(-4000); };
    child.stdout!.on('data', keep);
    child.stderr!.on('data', keep);
    const timer = setTimeout(() => { tail += '\n(timed out)'; killTree(child); }, INSTALL_TIMEOUT_MS);
    const done = (ok: boolean) => { clearTimeout(timer); if (!ok) log(tail.trim()); resolve(ok); };
    child.on('error', e => { tail += `\n${e.message}`; done(false); });
    child.on('close', code => done(code === 0));
  });
}

/** Install every pending lockfile's dependencies. A failure is logged, never thrown: the agent can still install. */
export async function installDependencies(wt: string, log: (s: string) => void, paths: string[] = []): Promise<void> {
  const where = (dir: string) => (dir === wt ? '.' : dir.slice(wt.length + 1).replace(/\\/g, '/'));
  const { install, skipped } = installsFor(wt, await pendingInstalls(wt), paths);
  if (skipped.length) log(`not installed (outside the files this task changes; install there yourself only if you need it): ${skipped.map(s => where(s.dir)).join(', ')}`);
  for (const { dir, command } of install) {
    const where = dir === wt ? '.' : dir.slice(wt.length + 1).replace(/\\/g, '/');
    const started = Date.now();
    const ok = await runInstall(dir, command, log);
    log(`${ok ? 'installed' : 'FAILED'}: ${command} in ${where} (${Math.round((Date.now() - started) / 1000)}s)`);
  }
}

const listed = (xs: string[]) => xs.length > 30 ? `${xs.slice(0, 30).join(', ')} … (+${xs.length - 30})` : xs.join(', ');

/**
 * Bring `wt` to what the user's checkout has outside git. Writes what was done to `logFile` (inside the worktree's
 * task folder, where the agent reads it). With `waitMs`, returns false when the install still runs after that long
 * (it goes on in the background).
 */
export async function setupWorktree(repo: string, wt: string, logFile: string,
  opts: { install?: boolean; waitMs?: number; ignored?: IgnoredPolicy; paths?: string[] } = {}): Promise<boolean> {
  mkdirSync(dirname(logFile), { recursive: true });
  const log = (s: string) => { try { appendFileSync(logFile, s + '\n'); } catch { /* the log is a courtesy */ } };
  const pol = opts.ignored ?? { mode: 'all', patterns: [] };
  if (pol.mode === 'none') log('the project\'s git-ignored files (.env, keys, local config) are not copied here (project setting): do not ask for or recreate secrets; report checks that need them as blocked');
  const { copied, skipped } = await copyIgnoredFiles(repo, wt, pol);
  if (copied.length) log(`copied from the project (ignored by git; your changes to them go back to the project when the task is accepted): ${listed(copied)}`);
  if (pol.mode === 'listed') log(`only these ignored paths are copied (project setting): ${pol.patterns.join(', ') || '(none listed)'}`);
  if (skipped.length) log(`not copied: ${listed(skipped)}`);
  if (opts.install === false) return true;
  // One install per worktree at a time (a second call while it runs waits for the same one).
  let inst = installing.get(wt);
  if (!inst) {
    inst = installDependencies(wt, log, opts.paths).finally(() => installing.delete(wt));
    installing.set(wt, inst);
  }
  if (!opts.waitMs) { await inst; return true; }
  return Promise.race([inst.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), opts.waitMs).unref())]);
}

const installing = new Map<string, Promise<void>>();

/** Includes installs that a coordinator workspace call left running in the background. */
export function worktreeSetupBusy(root: string): boolean {
  return [...installing.keys()].some(wt => {
    const path = relative(root, wt);
    return !path || (path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path));
  });
}
