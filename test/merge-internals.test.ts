import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'plexus-merge-internals-'));
process.env.PLEXUS_HOME = join(root, 'home');
const { baseRef, mergeIntoBase, prepareProjectRepo, reconcile } = await import('../src/server/checkout.ts');
const { addWorktree } = await import('../src/server/util/git.ts');
const { updateConfig } = await import('../src/server/config.ts');
const { createProject, listMessages } = await import('../src/server/projects.ts');
const { orchestrator } = await import('../src/server/orchestrator.ts');

const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=u', '-c', 'user.email=u@u', ...args], { cwd, encoding: 'utf8' }).trim();
const internalPaths = ['.plexus/memory/decisions.md', '.plexus-task/result.json'];
function write(dir: string, path: string, text: string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

for (const autoCommit of [false, true]) {
  for (const coordinator of [false, true]) {
    test(`${autoCommit ? 'auto-commit' : 'hidden base'} ${coordinator ? 'coordinator' : 'task'} merge drops internal paths and preserves local copies`, async () => {
      updateConfig({ autoCommit });
      try {
        const dir = mkdtempSync(join(root, 'repo-'));
        const p = createProject({ path: dir, goal: '' });
        git(dir, 'init', '-q', '-b', 'main');
        write(dir, 'normal.txt', 'initial\n');
        git(dir, 'add', 'normal.txt');
        git(dir, 'commit', '-qm', 'initial');
        await prepareProjectRepo(p);
        const head = git(dir, 'rev-parse', 'HEAD');
        for (const path of internalPaths) write(dir, path, `local ${path}\r\n`);
        const wt = join(root, `wt-${p.id}`);
        const branch = `plexus/${p.id}`;
        await addWorktree(dir, wt, { branch, newBranchFrom: baseRef(p) });

        // The second merge modifies paths previously dropped from the base (modify/delete conflicts).
        for (const round of [1, 2]) {
          for (const path of internalPaths) write(wt, path, `agent ${round}\n`);
          write(wt, 'normal.txt', `normal ${round}\n`);
          git(wt, 'add', '-f', '--', ...internalPaths, 'normal.txt');
          git(wt, 'commit', '-qm', `agent ${round}`);
          const r = coordinator
            ? await orchestrator.mergeCoordinatorBranch(p, branch, `merge ${round}`)
            : await mergeIntoBase(p, branch, `merge ${round}`);
          assert.ok(r.ok, r.detail);
          if (coordinator) {
            assert.ok(listMessages(p.id).some(m => m.author === 'system' && m.text.includes('Dropped local Plexus paths') && internalPaths.every(path => m.text.includes(path))));
          } else {
            for (const path of internalPaths) assert.ok(r.detail.includes(path), r.detail);
          }
          assert.equal(git(dir, 'ls-tree', '-r', '--name-only', baseRef(p), '--', '.plexus', '.plexus-task'), '');
          assert.equal(readFileSync(join(dir, 'normal.txt'), 'utf8').replace(/\r\n/g, '\n'), `normal ${round}\n`);
          for (const path of internalPaths) assert.equal(readFileSync(join(dir, path), 'utf8'), `local ${path}\r\n`);
          assert.equal(git(dir, 'ls-files', '--', '.plexus', '.plexus-task'), '');
          const sync = await reconcile(p);
          assert.equal(sync.ok, true, JSON.stringify(sync));
          assert.equal(sync.busy, undefined);
        }
        if (!autoCommit) assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
      } finally {
        updateConfig({ autoCommit: false });
      }
    });
  }

  test(`${autoCommit ? 'auto-commit' : 'hidden base'} merge still rejects ordinary file conflicts`, async () => {
    updateConfig({ autoCommit });
    try {
      const dir = mkdtempSync(join(root, 'conflict-'));
      const p = createProject({ path: dir, goal: '' });
      git(dir, 'init', '-q', '-b', 'main');
      write(dir, 'normal.txt', 'initial\n');
      git(dir, 'add', 'normal.txt');
      git(dir, 'commit', '-qm', 'initial');
      await prepareProjectRepo(p);
      const branches = ['left', 'right'].map(name => `plexus/${p.id}-${name}`);
      for (const branch of branches) {
        const wt = join(root, branch.replaceAll('/', '-'));
        await addWorktree(dir, wt, { branch, newBranchFrom: baseRef(p) });
        write(wt, 'normal.txt', `${branch}\n`);
        write(wt, internalPaths[0], 'agent\n');
        git(wt, 'add', '-f', '--', internalPaths[0], 'normal.txt');
        git(wt, 'commit', '-qm', branch);
      }
      assert.equal((await mergeIntoBase(p, branches[0], 'left')).ok, true);
      const before = git(dir, 'rev-parse', baseRef(p));
      const r = await mergeIntoBase(p, branches[1], 'right');
      assert.equal(r.ok, false);
      assert.equal(r.conflict, true);
      assert.equal(git(dir, 'rev-parse', baseRef(p)), before);
      assert.equal(readFileSync(join(dir, 'normal.txt'), 'utf8').replace(/\r\n/g, '\n'), `${branches[0]}\n`);
    } finally {
      updateConfig({ autoCommit: false });
    }
  });
}
