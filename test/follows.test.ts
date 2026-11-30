import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { branchFiles, inferFollows, isShared, MAX_INFERRED, mergeHistory } from '../src/server/follows.ts';
import type { Task } from '../src/shared/types.ts';

const task = (seq: number, extra: Partial<Task> = {}): Task => ({
  id: `p-T${seq}`, seq, title: `Task ${seq}`, status: 'done', requestId: 'r1', parentId: null, deps: [], follows: [], ...extra,
} as Task);

test('shared files never create a link', () => {
  for (const f of ['ui/src/styles.css', 'src/shared/types.ts', 'test/a.test.ts', 'README.md', 'docs/x.MD', 'package-lock.json', 'ui/package-lock.json', '.plexus/memory/decisions.md'])
    assert.ok(isShared(f), f);
  for (const f of ['ui/src/network/layout.ts', 'src/server/tasks.ts']) assert.ok(!isShared(f), f);
});

test('infers the most recent done task of the same Request per file, skipping shared files and other Requests', () => {
  const tasks = [task(1), task(2), task(3, { requestId: 'r2' }), task(4, { status: 'failed' }), task(9, { status: 'running' })];
  const history = [
    { seq: 4, files: ['a.ts'] },          // newest, but not done
    { seq: 3, files: ['a.ts', 'b.ts'] },  // other Request
    { seq: 2, files: ['a.ts', 'styles.css'] },
    { seq: 1, files: ['a.ts', 'b.ts', 'c.ts'] },
  ];
  assert.deepEqual(inferFollows(tasks[4], ['a.ts', 'b.ts', 'ui/src/styles.css', 'z.ts'], history, tasks), ['p-T2', 'p-T1']);
  assert.equal(inferFollows(tasks[4], ['ui/src/styles.css', 'README.md'], history, tasks), null, 'only shared files');
  assert.equal(inferFollows({ ...tasks[4], requestId: null }, ['a.ts'], history, tasks), null, 'no Request, no inference');
});

test('keeps existing follows first, adds no duplicates, self links or cycles, and caps new links', () => {
  const tasks = [task(1), task(2), task(3, { follows: ['p-T9'] }), task(4), task(5), task(6), task(7, { parentId: 'p-T9' })];
  const cur = task(9, { status: 'running', follows: ['p-T1'] });
  const all = [...tasks, cur];
  const history = [
    { seq: 7, files: ['self.ts'] },  // a fix of the current task: its root is the current task
    { seq: 3, files: ['loop.ts'] },  // already builds on the current task
    { seq: 1, files: ['a.ts'] },     // already linked by the coordinator
    { seq: 2, files: ['b.ts'] }, { seq: 4, files: ['c.ts'] }, { seq: 5, files: ['d.ts'] }, { seq: 6, files: ['e.ts'] },
  ];
  const got = inferFollows(cur, ['self.ts', 'loop.ts', 'a.ts', 'b.ts', 'c.ts', 'd.ts', 'e.ts'], history, all)!;
  assert.deepEqual(got, ['p-T1', 'p-T2', 'p-T4', 'p-T5']);
  assert.equal(got.length - 1, MAX_INFERRED);
  assert.equal(inferFollows(cur, ['a.ts'], history, all), null, 'nothing new to add');
});

test('a fix task in the history links its root task', () => {
  const tasks = [task(1), task(2, { parentId: 'p-T1' })];
  const cur = task(5, { status: 'running' });
  assert.deepEqual(inferFollows(cur, ['a.ts'], [{ seq: 2, files: ['a.ts'] }], [...tasks, cur]), ['p-T1']);
});

test('reads merged files from the base history and a branch diff with git', () => {
  const runtime = resolve('.plexus-task/test-runtime');
  mkdirSync(runtime, { recursive: true });
  const repo = mkdtempSync(join(runtime, 'follows-'));
  const g = (...args: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, stdio: 'pipe' }).toString();
  g('init', '-q', '-b', 'main');
  writeFileSync(join(repo, 'base.ts'), '1');
  g('add', '-A'); g('commit', '-qm', 'base');
  g('checkout', '-qb', 't1');
  writeFileSync(join(repo, 'a.ts'), '1'); writeFileSync(join(repo, 'notes.md'), '1');
  g('add', '-A'); g('commit', '-qm', 'work');
  g('checkout', '-q', 'main');
  writeFileSync(join(repo, 'base.ts'), '2');
  g('add', '-A'); g('commit', '-qm', 'user edit');
  g('merge', '-q', '--no-ff', 't1', '-m', 'merge T1: first');
  g('checkout', '-qb', 't2');
  writeFileSync(join(repo, 'a.ts'), '2'); writeFileSync(join(repo, 'b.ts'), '1');
  g('add', '-A'); g('commit', '-qm', 'more');
  g('checkout', '-q', 'main');
  return Promise.all([mergeHistory(repo, 'main'), branchFiles(repo, 'main', 't2')]).then(([history, files]) => {
    assert.deepEqual(history, [{ seq: 1, files: ['a.ts', 'notes.md'] }]);
    assert.deepEqual(files.sort(), ['a.ts', 'b.ts']);
  });
});
