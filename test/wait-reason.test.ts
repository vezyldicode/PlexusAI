import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testHome } from './helpers.ts';
import { waitText } from '../ui/src/activity-text.ts';

testHome('plexus-wait-reason');
const { seedRoles } = await import('../src/server/roles.ts');
const { createProject } = await import('../src/server/projects.ts');
const { createTask, getTask, setStatus, updateTask } = await import('../src/server/tasks.ts');
const { waitReason } = await import('../src/server/orchestrator.ts');
seedRoles();

const p = createProject({ path: join(mkdtempSync(join(tmpdir(), 'plexus-wr-')), 'proj'), goal: 'x' });
const acc = (id: string, extra: object = {}) => ({ id, provider: 'claude', label: id, home: '', enabled: true, priority: 10, maxConcurrency: 1, running: 0, state: 'ok', quota: { primary: { usedPercent: 10 } }, cooldownUntil: null, ...extra }) as any;
const build = (title: string, extra: object = {}) => createTask(p.id, { title, description: 'd', role: 'implementer', kind: 'build', ...extra });
const reason = (id: string, accounts: any[]) => {
  const t = getTask(id)!;
  return waitReason({ ...p, status: 'running' } as any, t, accounts, [t], []);
};

test('an unfinished dependency is named', () => {
  const dep = build('dep');
  const t = build('t', { deps: [dep.id] });
  const proj = { ...p, status: 'running' } as any;
  const r = waitReason(proj, getTask(t.id)!, [acc('a')], [getTask(dep.id)!, getTask(t.id)!], []);
  assert.equal(r?.code, 'deps');
  assert.match(r!.text, new RegExp(`T${dep.seq}`));
});

test('no reason when an account can take the task', () => {
  const t = build('free');
  assert.equal(reason(t.id, [acc('a')]), null);
});

test('accounts at their concurrency are busy, not out of quota', () => {
  const t = build('busy');
  assert.equal(reason(t.id, [acc('a', { running: 1 })])?.code, 'busy');
});

test('a limited account gives the earliest reset', () => {
  const t = build('limited');
  const soon = new Date(Date.now() + 3_600_000).toISOString();
  const later = new Date(Date.now() + 7_200_000).toISOString();
  const r = reason(t.id, [acc('a', { state: 'limited', cooldownUntil: later }), acc('b', { state: 'limited', cooldownUntil: soon })]);
  assert.equal(r?.code, 'quota');
  assert.equal(r?.until, soon);
});

test('a requested provider without a usable account', () => {
  const t = build('codex only');
  updateTask(t.id, { requestedProvider: 'codex' });
  const r = reason(t.id, [acc('a')]);
  assert.equal(r?.code, 'provider');
  assert.match(r!.text, /Codex/);
});

test('the project parallel limit', () => {
  const running = build('running');
  setStatus(running.id, 'running');
  const t = build('queued');
  const proj = { ...p, status: 'running', settings: { ...p.settings, maxParallel: 1 } } as any;
  const r = waitReason(proj, getTask(t.id)!, [acc('a')], [getTask(running.id)!, getTask(t.id)!], [getTask(running.id)!]);
  assert.equal(r?.code, 'project-limit');
});

test('a paused project holds pipeline tasks', () => {
  const t = build('paused');
  const r = waitReason({ ...p, status: 'paused' } as any, getTask(t.id)!, [acc('a')], [getTask(t.id)!], []);
  assert.equal(r?.code, 'project');
});

test('the line shows the reset time in local time, or the old sentence without a reason', () => {
  assert.equal(waitText(null), 'Waiting for an account and its dependencies');
  assert.equal(waitText({ text: 'Waiting for T3' }), 'Waiting for T3');
  const until = new Date(2026, 5, 10, 14, 5).toISOString();
  const line = waitText({ text: 'Accounts are at their limit', until }, new Date(2026, 5, 10, 9, 0));
  assert.match(line, /^Accounts are at their limit · resets .*(14|2).*05/);
  assert.doesNotMatch(line, /Jun/);
});
