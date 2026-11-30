import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
const root = mkdtempSync(join(runtime, 'compaction-'));
process.env.PLEXUS_HOME = join(root, 'home');
const { Orchestrator } = await import('../src/server/orchestrator.ts');
const { createProject, postMessage, writeMemory } = await import('../src/server/projects.ts');
const { listTasks, setStatus } = await import('../src/server/tasks.ts');
const { closeDb } = await import('../src/server/db.ts');
after(() => closeDb());

test('compaction waits for real growth beyond its persisted output size, even after a restart', () => {
  const p = createProject({ path: join(root, 'project'), goal: 'Compaction', settings: { decisionsCompactAt: 6000 } });
  const orchestrator = new Orchestrator();
  writeMemory(p, 'decisions.md', 'x'.repeat(5999) + '\n');
  orchestrator.maybeCompactDecisions(p);
  assert.equal(listTasks(p.id).length, 0, 'the initial threshold is exclusive');
  writeMemory(p, 'decisions.md', 'x'.repeat(6999) + '\n');
  orchestrator.maybeCompactDecisions(p);
  orchestrator.maybeCompactDecisions(p);
  assert.equal(listTasks(p.id).length, 1, 'only one active compaction');
  setStatus(listTasks(p.id)[0].id, 'done');
  postMessage(p.id, 'system', 'Decision log compacted: 20 entries → 11 (7000 → 6800 chars). The previous text is in decisions-archive.md.');

  const restarted = new Orchestrator();
  for (const length of [6800, 7000, 9800]) {
    writeMemory(p, 'decisions.md', 'x'.repeat(length - 1) + '\n');
    restarted.maybeCompactDecisions(p);
    assert.equal(listTasks(p.id).length, 1, `no repeat at ${length} characters`);
  }
  writeMemory(p, 'decisions.md', 'x'.repeat(9800) + '\n');
  restarted.maybeCompactDecisions(p);
  assert.equal(listTasks(p.id).length, 2, 'growth beyond half the limit queues another compaction');
  setStatus(listTasks(p.id)[1].id, 'done');
  postMessage(p.id, 'system', 'Decision log compacted: 25 entries → 12 (9801 → 2000 chars). The previous text is in decisions-archive.md.');
  writeMemory(p, 'decisions.md', 'x'.repeat(5999) + '\n');
  restarted.maybeCompactDecisions(p);
  assert.equal(listTasks(p.id).length, 2, 'the configured limit still applies after a small digest');
  writeMemory(p, 'decisions.md', 'x'.repeat(6000) + '\n');
  restarted.maybeCompactDecisions(p);
  assert.equal(listTasks(p.id).length, 3, 'the latest compaction replaces the prior baseline');
});

test('disabled compaction and other projects do not inherit a compaction baseline', () => {
  const orchestrator = new Orchestrator();
  for (const limit of [0, 6000]) {
    const p = createProject({ path: join(root, `project-${limit}`), goal: 'Compaction', settings: { decisionsCompactAt: limit } });
    writeMemory(p, 'decisions.md', 'x'.repeat(7000));
    orchestrator.maybeCompactDecisions(p);
    assert.equal(listTasks(p.id).length, limit ? 1 : 0);
  }
});
