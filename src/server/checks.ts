// Plexus verifies code itself (docs/11-token-and-time-waste-audit.md, level 2). After a code task's agent reports, Plexus
// runs the project's checks (typecheck, tests) in the worktree: that costs no tokens, and only the failures go back into
// the agent's conversation. Agents therefore no longer run the full suite again and again (62 minutes of tests in the
// audited Claude runs, with their output carried in the context of every later call).
//
// Results are cached per worktree state (the HEAD tree plus the uncommitted changes), so a state that passed is not run
// again (a retry, a review, a later round that changed nothing).
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { childEnv, killTree } from './util/proc.ts';
import { git } from './util/git.ts';

export const CHECKS_FILE = '.plexus-task/checks.json';

/**
 * The commands that verify a project: the configured ones (separated by `;` or new lines), else found from it: npm `typecheck` and `test`
 * scripts (not npm's placeholder), or pytest.
 */
export function checkCommands(dir: string, configured = ''): string[] {
  const own = configured.split(/\r?\n|;/).map(s => s.trim()).filter(s => s && !s.startsWith('#'));
  if (own.length) return own;
  const out: string[] = [];
  const pkgFile = join(dir, 'package.json');
  if (existsSync(pkgFile)) {
    let scripts: Record<string, string> = {};
    try { scripts = JSON.parse(readFileSync(pkgFile, 'utf8'))?.scripts ?? {}; } catch { /* not JSON: no scripts */ }
    if (typeof scripts.typecheck === 'string') out.push('npm run typecheck');
    if (typeof scripts.test === 'string' && !/no test specified/.test(scripts.test)) out.push('npm test');
    return out;
  }
  const pyproject = join(dir, 'pyproject.toml');
  if (existsSync(join(dir, 'pytest.ini')) || (existsSync(pyproject) && /\[tool\.pytest/.test(readFileSync(pyproject, 'utf8')))) out.push('python -m pytest -q');
  return out;
}

export interface CheckRun { command: string; ok: boolean; ms: number; summary: string }
export interface CheckOutcome { ok: boolean; cached: boolean; key: string; runs: CheckRun[] }

/** The state the checks ran on: the HEAD tree and the uncommitted changes (tracked diff, untracked files and their content). */
export async function worktreeKey(dir: string): Promise<string> {
  const [tree, status, diff] = await Promise.all([
    git(dir, 'rev-parse', 'HEAD^{tree}'), git(dir, 'status', '--porcelain', '--untracked-files=all'), git(dir, 'diff', 'HEAD'),
  ]);
  const h = createHash('sha1').update(tree.stdout).update('\0').update(status.stdout).update('\0').update(diff.stdout);
  for (const line of status.stdout.split('\n')) {
    if (!line.startsWith('?? ') || line.startsWith('?? .plexus-task/')) continue; // Plexus's own notes (the cache itself)
    const file = join(dir, line.slice(3).replace(/^"|"$/g, ''));
    try { h.update('\0').update(readFileSync(file)); } catch { /* a folder or vanished */ }
  }
  return h.digest('hex');
}

const FAIL_LINE = /(✖|✗|not ok \d|FAIL\b|failed|Error:|error TS\d|AssertionError|expected|actual|Expected|Received|Traceback|at .+:\d+:\d+)/;

/** What an agent needs of a failing command's output: the failure lines (with one line after each) and the last lines. */
export function failureSummary(output: string, max = 4000): string {
  const lines = output.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map(l => l.trimEnd()).filter(Boolean);
  const keep = new Set<number>();
  lines.forEach((l, i) => { if (FAIL_LINE.test(l)) { keep.add(i); keep.add(i + 1); } });
  for (let i = Math.max(0, lines.length - 15); i < lines.length; i++) keep.add(i);
  const picked: string[] = [];
  let last = -2;
  for (const i of [...keep].filter(i => i < lines.length).sort((a, b) => a - b)) {
    if (i > last + 1 && picked.length) picked.push('…');
    picked.push(lines[i]);
    last = i;
  }
  const text = picked.join('\n');
  return text.length > max ? `…\n${text.slice(-max)}` : text;
}

function runCommand(dir: string, command: string, timeoutMs: number, signal?: AbortSignal): Promise<{ ok: boolean; ms: number; output: string }> {
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(command, { cwd: dir, shell: true, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: childEnv('npm', { ...process.env, CI: '1', FORCE_COLOR: '0', NO_COLOR: '1' }), detached: process.platform !== 'win32' });
    let out = '';
    const keep = (d: Buffer) => { out = (out + d.toString('utf8')).slice(-200_000); };
    child.stdout!.on('data', keep);
    child.stderr!.on('data', keep);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    // Dropping the pipes too: a process the kill misses must not keep the command (and the account slot) open.
    const onAbort = () => { killTree(child); child.stdout!.destroy(); child.stderr!.destroy(); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const done = (ok: boolean) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve({ ok, ms: Date.now() - started, output: timedOut ? `${out}\n(timed out after ${Math.round(timeoutMs / 60000)} min)` : out }); };
    child.on('error', e => { out += `\n${e.message}`; done(false); });
    child.on('close', code => done(code === 0 && !timedOut));
  });
}

/**
 * Run the commands in `dir` (all of them: a typecheck failure and a test failure are both worth knowing), cached by state.
 * An abort kills the running command and starts no other; that outcome is not ok and not cached.
 */
export async function runChecks(dir: string, commands: string[], timeoutMs: number, signal?: AbortSignal, onCommand?: (command: string) => void): Promise<CheckOutcome> {
  const key = await worktreeKey(dir);
  const file = join(dir, CHECKS_FILE);
  try {
    const prev = JSON.parse(readFileSync(file, 'utf8'));
    if (prev?.key === key && prev.ok && JSON.stringify(prev.runs?.map((r: CheckRun) => r.command)) === JSON.stringify(commands)) return { ...prev, cached: true };
  } catch { /* no cache yet */ }
  const runs: CheckRun[] = [];
  for (const command of commands) {
    if (signal?.aborted) break;
    onCommand?.(command);
    const r = await runCommand(dir, command, timeoutMs, signal);
    if (signal?.aborted) break;
    runs.push({ command, ok: r.ok, ms: r.ms, summary: r.ok ? '' : failureSummary(r.output) });
  }
  if (signal?.aborted) return { ok: false, cached: false, key, runs };
  const outcome: CheckOutcome = { ok: runs.every(r => r.ok), cached: false, key, runs };
  try { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(outcome, null, 2)); } catch { /* cache is best effort */ }
  return outcome;
}

/** One line per command, for logs and the chat. */
export const checksLine = (o: CheckOutcome) =>
  o.runs.map(r => `${r.ok ? 'ok' : 'FAILED'}: ${r.command} (${Math.round(r.ms / 1000)}s)`).join('; ') + (o.cached ? ' (unchanged since the last passing run)' : '');
