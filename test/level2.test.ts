// Level 2 of docs/11-token-and-time-waste-audit.md: Plexus's own checks, the context pack, quota-aware scheduling and
// leaner worktree setup (unit level; the verification loop end to end is in e2e-verify.test.ts).
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testHome } from './helpers.ts';

testHome('plexus-level2');
const { checkCommands, failureSummary, runChecks } = await import('../src/server/checks.ts');
const { codePack, parseRef } = await import('../src/server/context-pack.ts');
const { installsFor } = await import('../src/server/worktree-setup.ts');
const { waitsForQuotaReset, pickAccount } = await import('../src/server/orchestrator.ts');
const { buildChecksFailedPrompt, buildTaskParts } = await import('../src/server/prompts.ts');
const { createProject } = await import('../src/server/projects.ts');
const { createTask, getTask, updateTask } = await import('../src/server/tasks.ts');
const { getRole, seedRoles } = await import('../src/server/roles.ts');
seedRoles();

const dir = () => mkdtempSync(join(tmpdir(), 'plexus-l2-'));
const repo = () => {
  const d = dir();
  execFileSync('git', ['init', '-q'], { cwd: d });
  writeFileSync(join(d, 'a.txt'), 'one\n');
  execFileSync('git', ['add', '-A'], { cwd: d });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: d });
  return d;
};

test('check commands: configured ones, else the npm typecheck and test scripts (not the npm placeholder), else pytest', () => {
  const d = dir();
  assert.deepEqual(checkCommands(d, 'npm run lint; npm test\n# comment'), ['npm run lint', 'npm test']);
  assert.deepEqual(checkCommands(d), []);
  writeFileSync(join(d, 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc', test: 'node --test' } }));
  assert.deepEqual(checkCommands(d), ['npm run typecheck', 'npm test']);
  writeFileSync(join(d, 'package.json'), JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }));
  assert.deepEqual(checkCommands(d), []);
  const py = dir();
  writeFileSync(join(py, 'pyproject.toml'), '[tool.pytest.ini_options]\n');
  assert.deepEqual(checkCommands(py), ['python -m pytest -q']);
});

test('a failure summary keeps the failing lines and the end, not the whole log', () => {
  const log = [...Array.from({ length: 200 }, (_, i) => `ok ${i} - fine`), 'not ok 201 - totals', '  AssertionError: 3 !== 4', ...Array.from({ length: 50 }, (_, i) => `ok ${i + 202}`), '# fail 1'].join('\n');
  const s = failureSummary(log);
  assert.match(s, /not ok 201 - totals/);
  assert.match(s, /AssertionError: 3 !== 4/);
  assert.match(s, /# fail 1/);
  assert.ok(s.split('\n').length < 30, s);
});

test('checks run in the worktree, and a state that passed is not run again', async () => {
  const d = repo();
  writeFileSync(join(d, 'check.js'), "process.exit(require('fs').existsSync('fixed.txt') ? 0 : 1)\n");
  const cmd = ['node check.js'];
  const first = await runChecks(d, cmd, 60_000);
  assert.equal(first.ok, false);
  writeFileSync(join(d, 'fixed.txt'), 'x');
  const second = await runChecks(d, cmd, 60_000);
  assert.ok(second.ok && !second.cached);
  const third = await runChecks(d, cmd, 60_000);
  assert.ok(third.ok && third.cached, 'unchanged state: cached');
  writeFileSync(join(d, 'fixed.txt'), 'changed, still untracked');
  assert.equal((await runChecks(d, cmd, 60_000)).cached, false, 'a changed untracked file runs the checks again');
  writeFileSync(join(d, 'a.txt'), 'two\n');
  assert.equal((await runChecks(d, cmd, 60_000)).cached, false, 'a changed tracked file runs the checks again');
});

test('the context pack reads the listed ranges with line numbers, refuses paths outside the folder and respects its size', () => {
  const d = dir();
  mkdirSync(join(d, 'src'));
  writeFileSync(join(d, 'src', 'a.ts'), Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n'));
  const pack = codePack(d, ['src/a.ts:10-12', '../secret.txt', 'missing.ts'], 10_000);
  assert.match(pack, /## src\/a\.ts \(lines 10-12 of 50\)\n```\n10\tline 10\n11\tline 11\n12\tline 12\n```/);
  assert.doesNotMatch(pack, /secret/);
  assert.match(pack, /missing\.ts \(not found\)/);
  assert.equal(parseRef('C:/Windows/win.ini', d), null);
  const small = codePack(d, ['src/a.ts', 'src/a.ts:1-2'], 120);
  assert.match(small, /Also relevant \(not included here[^)]*\): src\/a\.ts/);
});

test('the task prompt carries the pack and the checks Plexus runs; a failure turn carries only the failures', () => {
  const p = createProject({ path: join(dir(), 'proj'), goal: 'x' });
  const t = createTask(p.id, { title: 'Fix totals', description: 'd', role: 'implementer', kind: 'build', context: ['src/a.ts:1-3'] });
  assert.deepEqual(getTask(t.id)!.context, ['src/a.ts:1-3']);
  const { prompt } = buildTaskParts(p, getTask(t.id)!, getRole('implementer'), { id: 'a', provider: 'claude' } as any, '', [], { pack: '## src/a.ts\nX', checks: ['npm test'] });
  assert.match(prompt, /# CODE CONTEXT[\s\S]*## src\/a\.ts\nX[\s\S]*# TASK[\s\S]*Checks Plexus runs after you finish\n[\s\S]*- `npm test`[\s\S]*do not run them in full yourself/);
  const fail = buildChecksFailedPrompt(getTask(t.id)!, getRole('implementer'), [{ command: 'npm test', summary: 'not ok 1' }], 1, 2);
  assert.match(fail, /CHECKS FAILED \(round 1 of 2\)[\s\S]*## `npm test`\n```\nnot ok 1\n```[\s\S]*task_id: T1/);
});

test('installs: with paths only the root and the packages holding them; without paths everything', () => {
  const wt = join('W', 'wt');
  const all = [{ dir: wt }, { dir: join(wt, 'ui') }, { dir: join(wt, 'desktop') }];
  assert.deepEqual(installsFor(wt, all, ['ui/src/a.tsx']).install.map(x => x.dir), [wt, join(wt, 'ui')]);
  assert.deepEqual(installsFor(wt, all, ['ui/src/a.tsx']).skipped.map(x => x.dir), [join(wt, 'desktop')]);
  assert.equal(installsFor(wt, all, []).install.length, 3);
});

test('quota: a long task avoids an account near its limit; a task cut by the quota waits for a soon reset of its account', () => {
  const p = createProject({ path: join(dir(), 'proj2'), goal: 'x' });
  const acc = (id: string, used: number, extra: object = {}) => ({ id, provider: 'claude', label: id, home: '', enabled: true, priority: 10, maxConcurrency: 1, running: 0, state: 'ok', quota: { primary: { usedPercent: used } }, cooldownUntil: null, ...extra }) as any;
  const solo = createTask(p.id, { title: 's', role: 'solo', kind: 'solo' });
  const accounts = [acc('a', 92), acc('b', 40)];
  assert.equal(pickAccount(p, getTask(solo.id)!, accounts)!.id, 'b', 'the long run starts where quota is left');
  const build = createTask(p.id, { title: 'b', role: 'implementer', kind: 'build' });
  assert.equal(pickAccount(p, getTask(build.id)!, [acc('a', 92), acc('b', 92.5)])!.id, 'a');
  // Cut off on account a, whose window resets in 10 minutes: wait for it instead of starting cold on b.
  const soon = new Date(Date.now() + 10 * 60_000).toISOString();
  updateTask(solo.id, { status: 'interrupted', cliSessionId: 's1', cliAccountId: 'a', cliCtxTokens: 50_000, cliUsedAt: new Date().toISOString() });
  const limited = [acc('a', 100, { state: 'limited', cooldownUntil: soon }), acc('b', 10)];
  assert.ok(waitsForQuotaReset(getTask(solo.id)!, limited));
  assert.equal(pickAccount(p, getTask(solo.id)!, limited), null);
  const late = [acc('a', 100, { state: 'limited', cooldownUntil: new Date(Date.now() + 4 * 3_600_000).toISOString() }), acc('b', 10)];
  assert.equal(pickAccount(p, getTask(solo.id)!, late)!.id, 'b', 'a far reset: another account takes over');
});
