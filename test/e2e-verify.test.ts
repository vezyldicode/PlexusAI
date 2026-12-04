// Plexus verifies a code task itself (mock agents, no quota): its checks run in the worktree after the agent reports;
// a failure goes back into the same conversation as a short turn, and the work is merged once the checks pass. Checks
// that keep failing are reported on the result instead of looping.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { startTestDaemon, testHome, type TestDaemon } from './helpers.ts';

const root = testHome('plexus-verify');
const { orchestrator } = await import('../src/server/orchestrator.ts');
const { listRuns } = await import('../src/server/tasks.ts');
const { getDb } = await import('../src/server/db.ts');

let d: TestDaemon;
let acct: any;
const call = (method: string, path: string, body?: unknown) => d.call(method, path, body);
const cfg = (c: object) => writeFileSync(join(acct.home, 'mock.json'), JSON.stringify({ delayMs: 10, steps: 1, ...c }));
const project = (name: string, check: string) => {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'README.md'), '# Demo\n');
  writeFileSync(join(dir, 'check.js'), check);
  return dir;
};
const finished = (pid: string, label: string) => d.waitFor(async () => {
  const s = await call('GET', `/api/projects/${pid}`);
  const t = s.tasks.find((x: any) => x.kind === 'build');
  return t && ['done', 'failed'].includes(t.status) ? t : null;
}, 45_000, label);

before(async () => {
  d = await startTestDaemon();
  acct = await call('POST', '/api/accounts', { provider: 'mock', id: 'mock-1', maxConcurrency: 2 });
  cfg({});
});
after(async () => { await d?.shutdown(); });

test('a failing check goes back to the agent once, then the work passes and merges', { timeout: 60_000 }, async () => {
  // Passes only once the agent has written a second file: the mock writes alpha.txt first, then its task file on the fix turn.
  const dir = project('fixme', "const fs = require('fs');\nprocess.exit(fs.readdirSync('.').some(f => /^t\\d+\\.txt$/.test(f)) ? 0 : 1);\n");
  const p = await call('POST', '/api/projects', { path: dir, goal: 'Demo', settings: { checkCommands: 'node check.js', verifyRounds: 2 } });
  await call('POST', `/api/projects/${p.id}/actions`, { actions: [{ type: 'add_task', title: 'Write alpha', description: 'FILE: alpha.txt', role: 'implementer', depends_on: [] }] });
  const t = await finished(p.id, 'task with a failing check');
  await orchestrator.idle();
  assert.equal(t.status, 'done', t.error ?? '');
  assert.equal(t.result.status, 'done');
  assert.ok(!t.result.issues.some((i: string) => /checks still fail/.test(i)));
  const log = readFileSync(listRuns(t.id).at(-1)!.logPath, 'utf8');
  assert.match(log, /\[plexus\] checks: FAILED: node check\.js/);
  assert.match(log, /# CHECKS FAILED \(round 1 of 2\)/);
  assert.match(log, /\[plexus\] checks: ok: node check\.js/);
  assert.match(log, /Checks Plexus runs after you finish/);
});

test('work the agent left uncommitted is committed by Plexus and lands in the folder', { timeout: 60_000 }, async () => {
  cfg({ leaveUncommitted: true });
  try {
    const dir = project('uncommitted', 'process.exit(0);\n');
    const p = await call('POST', '/api/projects', { path: dir, goal: 'Demo', settings: { checkCommands: 'node check.js' } });
    await call('POST', `/api/projects/${p.id}/actions`, { actions: [{ type: 'add_task', title: 'Write gamma', description: 'FILE: gamma.txt', role: 'implementer', depends_on: [] }] });
    const t = await finished(p.id, 'task that does not commit');
    await orchestrator.idle();
    assert.equal(t.status, 'done', t.error ?? '');
    await d.waitFor(() => existsSync(join(dir, 'gamma.txt')), 15_000, 'gamma.txt merged into the folder');
  } finally { cfg({}); }
});

test('checks that keep failing end in a partial result with the failure named, not in a loop', { timeout: 60_000 }, async () => {
  const dir = project('broken', 'process.exit(1);\n');
  const p = await call('POST', `/api/projects`, { path: dir, goal: 'Demo', settings: { checkCommands: 'node check.js', verifyRounds: 1 } });
  await call('POST', `/api/projects/${p.id}/actions`, { actions: [{ type: 'add_task', title: 'Write beta', description: 'FILE: beta.txt', role: 'implementer', depends_on: [] }] });
  const t = await finished(p.id, 'task with a broken check');
  await orchestrator.idle();
  assert.equal(t.result.status, 'partial');
  assert.ok(t.result.issues.some((i: string) => /checks still fail after 1 round\(s\) of fixes: node check\.js/.test(i)), JSON.stringify(t.result.issues));
  const log = readFileSync(listRuns(t.id).at(-1)!.logPath, 'utf8');
  assert.equal((log.match(/# CHECKS FAILED/g) ?? []).length, 1, 'one fix round, then it stops');
  // The user is told in the chat: a line per failed round (its Skip & force merge closed once the checks are over), then the outcome.
  const msgs = (getDb().prepare('SELECT text, meta FROM messages WHERE project_id = ? ORDER BY id').all(p.id) as any[])
    .map(m => ({ text: m.text as string, meta: m.meta ? JSON.parse(m.meta) : null })).filter(m => m.meta?.taskId === t.id);
  const round = msgs.find(m => m.meta.checks);
  assert.ok(round, JSON.stringify(msgs));
  assert.match(round.text, /node check\.js failed \(round 1 of 1\)/);
  assert.deepEqual(round.meta.checks, { open: false, forced: false });
  assert.ok(msgs.some(m => /still fails after 1 round\(s\) of fixes/.test(m.text)));
});

test('Skip & force merge during the checks stops them and merges the work as it is, without a review', { timeout: 60_000 }, async () => {
  const s = await slowCheck('forceme');
  const st = await call('GET', `/api/projects/${s.p.id}`);
  assert.deepEqual(st.verifying, [s.t.id]);
  await call('POST', `/api/tasks/${s.t.id}/force-merge`);
  const t = await finished(s.p.id, 'the force-merged task');
  await orchestrator.idle();
  assert.equal(t.status, 'done', t.error ?? '');
  assert.ok(t.result.issues.some((i: string) => /Skip & force merge\): node check\.js, node second\.js/.test(i)), JSON.stringify(t.result.issues));
  const after = await call('GET', `/api/projects/${s.p.id}`);
  assert.ok(!after.tasks.some((x: any) => x.kind === 'review'), 'no review of a force-merged task');
  assert.deepEqual(after.verifying, []);
  await d.waitFor(() => existsSync(join(s.p.path, 'forceme.txt')), 15_000, 'forceme.txt merged into the folder');
  await d.waitFor(() => !alive(s.pid), 5_000, "the check's process to end");
  assert.ok(!existsSync(s.second), 'no further check is started');
  assert.match(readFileSync(listRuns(t.id).at(-1)!.logPath, 'utf8'), /\[plexus\] checks: skipped by the user \(force merge\)/);
  await assert.rejects(call('POST', `/api/tasks/${s.t.id}/force-merge`), /not running its checks/);
});

// A check that says it started (outside the worktree, with its process id) and then takes a minute.
async function slowCheck(name: string) {
  const mark = join(root, `${name}.pid`), second = join(root, `${name}.second`);
  const dir = project(name, `require('fs').writeFileSync(${JSON.stringify(mark)}, String(process.pid));\nsetTimeout(() => {}, 60_000);\n`);
  writeFileSync(join(dir, 'second.js'), `require('fs').writeFileSync(${JSON.stringify(second)}, 'x');\n`);
  const p = await call('POST', '/api/projects', { path: dir, goal: 'Demo', settings: { checkCommands: 'node check.js; node second.js', verifyRounds: 2 } });
  await call('POST', `/api/projects/${p.id}/actions`, { actions: [{ type: 'add_task', title: `Write ${name}`, description: `FILE: ${name}.txt`, role: 'implementer', depends_on: [] }] });
  const pid = Number(await d.waitFor(() => existsSync(mark) && readFileSync(mark, 'utf8'), 30_000, 'the slow check to start'));
  const t = (await call('GET', `/api/projects/${p.id}`)).tasks.find((x: any) => x.kind === 'build');
  return { p, pid, t, second };
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** The run ended as stopped, nothing more was started, and the account has no run left. */
async function stoppedInChecks(s: Awaited<ReturnType<typeof slowCheck>>) {
  await d.waitFor(() => listRuns(s.t.id).at(-1)!.endedAt, 10_000, 'the run to end');
  await orchestrator.idle();
  const runs = listRuns(s.t.id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].outcome, 'interrupted');
  assert.equal((runs[0].classification as any).reason, 'stopped by user');
  const a = (await call('GET', '/api/accounts')).find((x: any) => x.id === 'mock-1');
  assert.equal(a.running, 0, 'the account slot is free');
  await d.waitFor(() => !alive(s.pid), 5_000, "the check's process to end");
  assert.ok(!existsSync(s.second), 'no further check is started');
  assert.ok(!existsSync(join(s.t.worktree, '.plexus-task', 'checks.json')), 'the outcome is not cached');
  const log = readFileSync(runs[0].logPath, 'utf8');
  assert.match(log, /\[plexus\] checks: stopped/);
  assert.doesNotMatch(log, /# CHECKS FAILED/);
}

test('cancelling a task during its checks ends them and the run, and frees the account', { timeout: 60_000 }, async () => {
  const s = await slowCheck('cancelme');
  await call('POST', `/api/tasks/${s.t.id}/cancel`);
  await stoppedInChecks(s);
  assert.equal((await call('GET', `/api/projects/${s.p.id}`)).tasks.find((x: any) => x.id === s.t.id).status, 'cancelled');
});

test('stopping the project during the checks keeps the task and its work for a resume', { timeout: 60_000 }, async () => {
  const s = await slowCheck('stopme');
  getDb().prepare('UPDATE tasks SET adhoc = 0 WHERE id = ?').run(s.t.id); // pipeline work: a chat request is scheduled again at once
  await call('POST', `/api/projects/${s.p.id}/stop`, {});
  await stoppedInChecks(s);
  const t = (await call('GET', `/api/projects/${s.p.id}`)).tasks.find((x: any) => x.id === s.t.id);
  assert.equal(t.status, 'interrupted');
  assert.equal(t.attempts, 0, 'a stop is not a failed attempt');
  assert.ok(existsSync(join(s.t.worktree, 'stopme.txt')));
});
