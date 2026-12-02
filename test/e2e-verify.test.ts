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
});
