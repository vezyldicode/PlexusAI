import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testHome } from './helpers.ts';

testHome('plexus-wtsetup');
const { copyIgnoredFiles, ignoredPolicy, matchesPattern, pendingInstalls, syncIgnoredBack, untrackIgnored } = await import('../src/server/worktree-setup.ts');

const g = (dir: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: dir, encoding: 'utf8' }).trim();

function project(): { repo: string; wt: string } {
  const root = mkdtempSync(join(tmpdir(), 'plexus-wtsetup-'));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  g(repo, 'init', '-q', '-b', 'main');
  writeFileSync(join(repo, '.git', 'info', 'exclude'), '.plexus-task/\n'); // as Plexus's ensureRepo sets it
  writeFileSync(join(repo, '.gitignore'), '.env\nsecrets/\nnode_modules/\ndist/\n*.log\n');
  writeFileSync(join(repo, 'package.json'), '{"name":"x"}');
  writeFileSync(join(repo, 'package-lock.json'), '{}');
  mkdirSync(join(repo, 'ui'));
  writeFileSync(join(repo, 'ui', 'package.json'), '{"name":"ui"}');
  writeFileSync(join(repo, 'ui', 'pnpm-lock.yaml'), '');
  g(repo, 'add', '-A'); g(repo, 'commit', '-q', '-m', 'init');
  // What the user keeps out of git.
  writeFileSync(join(repo, '.env'), 'KEY=1\n');
  mkdirSync(join(repo, 'secrets', 'node_modules'), { recursive: true });
  writeFileSync(join(repo, 'secrets', 'key.pem'), 'pem');
  writeFileSync(join(repo, 'secrets', 'node_modules', 'x.js'), '');
  mkdirSync(join(repo, 'node_modules', 'zod'), { recursive: true });
  writeFileSync(join(repo, 'node_modules', 'zod', 'index.js'), '');
  mkdirSync(join(repo, 'dist'));
  writeFileSync(join(repo, 'dist', 'app.js'), '');
  writeFileSync(join(repo, 'debug.log'), '');
  const wt = join(root, 'wt');
  g(repo, 'worktree', 'add', '-q', '--detach', wt, 'main');
  return { repo, wt };
}

test('ignored config and secrets are copied into the worktree; dependencies, build output and logs are not', async () => {
  const { repo, wt } = project();
  const r = await copyIgnoredFiles(repo, wt);
  assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'KEY=1\n');
  assert.equal(readFileSync(join(wt, 'secrets', 'key.pem'), 'utf8'), 'pem');
  assert.ok(!existsSync(join(wt, 'secrets', 'node_modules')), 'regenerated folders inside a copied folder are left out');
  assert.ok(!existsSync(join(wt, 'node_modules')));
  assert.ok(!existsSync(join(wt, 'dist')));
  assert.ok(!existsSync(join(wt, 'debug.log')));
  assert.deepEqual(r.copied.sort(), ['.env', 'secrets/key.pem']);
  // Still ignored in the worktree: nothing to commit.
  assert.equal(g(wt, 'status', '--porcelain'), '');
});

test('a file the agent already changed in the worktree is not overwritten', async () => {
  const { repo, wt } = project();
  writeFileSync(join(wt, '.env'), 'KEY=mine\n');
  await copyIgnoredFiles(repo, wt);
  assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'KEY=mine\n');
});

test('copied ignored files the agent changed or deleted, and new ones it listed, go back; the user\'s own changes are kept', async () => {
  const { repo, wt } = project();
  writeFileSync(join(repo, 'local.json'), 'u0');
  writeFileSync(join(repo, '.git', 'info', 'exclude'), 'local.json\n', { flag: 'a' });
  await copyIgnoredFiles(repo, wt);
  writeFileSync(join(wt, '.env'), 'KEY=2\n');                 // changed by the agent only
  writeFileSync(join(wt, 'secrets', 'new.pem'), 'new');        // created by the agent and listed
  writeFileSync(join(wt, 'secrets', 'scratch.pem'), 'tmp');    // created, not listed
  writeFileSync(join(wt, '.plexus-task', 'new-ignored-files.txt'), 'secrets/new.pem\nnot-ignored.txt\n../outside\n');
  writeFileSync(join(wt, 'not-ignored.txt'), 'x');
  rmSync(join(wt, 'secrets', 'key.pem'));                      // deleted
  writeFileSync(join(wt, 'local.json'), 'agent');
  writeFileSync(join(repo, 'local.json'), 'user');             // the user changed it too
  const r = await syncIgnoredBack(repo, wt);
  assert.equal(readFileSync(join(repo, '.env'), 'utf8'), 'KEY=2\n');
  assert.equal(readFileSync(join(repo, 'secrets', 'new.pem'), 'utf8'), 'new');
  assert.ok(!existsSync(join(repo, 'secrets', 'scratch.pem')), 'a new file goes back only when listed');
  assert.ok(!existsSync(join(repo, 'not-ignored.txt')), 'a file the project does not ignore travels through git, not this');
  assert.deepEqual(r.refused.sort(), ['../outside', 'not-ignored.txt']);
  assert.ok(!existsSync(join(repo, 'secrets', 'key.pem')));
  assert.equal(readFileSync(join(repo, 'local.json'), 'utf8'), 'user');
  assert.deepEqual(r.conflicts, ['local.json']);
  assert.equal(g(repo, 'status', '--porcelain'), '', 'nothing of it reaches git in the project');
  // A second delivery has nothing left to do.
  const again = await syncIgnoredBack(repo, wt);
  assert.deepEqual([again.written, again.deleted], [[], []]);
});

test('build output an agent leaves in the source tree (C++, Java, Python) never reaches the folder', async () => {
  const { repo, wt } = project();
  writeFileSync(join(repo, '.gitignore'), '.env\n*.o\n*.class\ncmake-build-debug/\ncompile_commands.json\n*.egg-info/\n');
  await copyIgnoredFiles(repo, wt);
  writeFileSync(join(wt, '.gitignore'), readFileSync(join(repo, '.gitignore')));
  mkdirSync(join(wt, 'src'), { recursive: true });
  writeFileSync(join(wt, 'src', 'main.o'), 'obj');
  writeFileSync(join(wt, 'src', 'Main.class'), 'cls');
  writeFileSync(join(wt, 'compile_commands.json'), '[]');
  mkdirSync(join(wt, 'cmake-build-debug'), { recursive: true });
  writeFileSync(join(wt, 'cmake-build-debug', 'CMakeCache.txt'), 'abs path');
  mkdirSync(join(wt, 'pkg.egg-info'), { recursive: true });
  writeFileSync(join(wt, 'pkg.egg-info', 'PKG-INFO'), 'x');
  const r = await syncIgnoredBack(repo, wt);
  assert.deepEqual([r.written, r.deleted, r.conflicts], [[], [], []]);
  for (const f of ['src/main.o', 'src/Main.class', 'compile_commands.json', 'cmake-build-debug', 'pkg.egg-info']) assert.ok(!existsSync(join(repo, f)), f);
});

test('project setting: none copies nothing and sends nothing back; listed copies only matching paths', async () => {
  const none = project();
  assert.deepEqual((await copyIgnoredFiles(none.repo, none.wt, { mode: 'none', patterns: [] })).copied, []);
  assert.ok(!existsSync(join(none.wt, '.env')));
  writeFileSync(join(none.wt, '.env'), 'made up');
  mkdirSync(join(none.wt, '.plexus-task'), { recursive: true }); // prepareWorktree makes it
  writeFileSync(join(none.wt, '.plexus-task', 'new-ignored-files.txt'), '.env\n');
  await syncIgnoredBack(none.repo, none.wt, { mode: 'none', patterns: [] });
  assert.equal(readFileSync(join(none.repo, '.env'), 'utf8'), 'KEY=1\n', 'the folder is untouched');

  const listed = project();
  const pol = { mode: 'listed' as const, patterns: ['.env'] };
  assert.deepEqual((await copyIgnoredFiles(listed.repo, listed.wt, pol)).copied, ['.env']);
  assert.ok(!existsSync(join(listed.wt, 'secrets', 'key.pem')));
  writeFileSync(join(listed.wt, '.env'), 'KEY=9\n');
  mkdirSync(join(listed.wt, 'secrets'), { recursive: true });
  writeFileSync(join(listed.wt, 'secrets', 'key.pem'), 'agent');
  writeFileSync(join(listed.wt, '.plexus-task', 'new-ignored-files.txt'), 'secrets/key.pem\n');
  const r = await syncIgnoredBack(listed.repo, listed.wt, pol);
  assert.deepEqual(r.written, ['.env']);
  assert.deepEqual(r.refused, ['secrets/key.pem'], 'not allowed by the listed paths');
  assert.equal(readFileSync(join(listed.repo, 'secrets', 'key.pem'), 'utf8'), 'pem');
});

test('listed paths match like .gitignore', () => {
  const m = (rel: string, p: string) => matchesPattern(rel, p);
  assert.ok(m('.env', '.env') && m('app/.env', '.env'), 'a name matches anywhere');
  assert.ok(!m('app/.env', '/.env') && m('.env', '/.env'), 'a leading / anchors at the root');
  assert.ok(m('config/dev.local.json', 'config/*.local.json') && !m('config/a/dev.local.json', 'config/*.local.json'));
  assert.ok(m('config/a/dev.local.json', 'config/**/*.local.json') && m('config/dev.local.json', 'config/**/*.local.json'));
  assert.ok(m('secrets/k.pem', 'secrets/') && m('secrets/a/b.pem', 'secrets') && !m('secretsx/k.pem', 'secrets'));
  assert.deepEqual(ignoredPolicy({ ignoredFiles: 'listed', ignoredFilesPaths: ' .env, secrets/ ,,' }).patterns, ['.env', 'secrets/']);
  assert.equal(ignoredPolicy({}).mode, 'all');
});

test('an ignored file the agent forced into git is taken out of the branch and still reaches the folder', async () => {
  const { repo, wt } = project();
  await copyIgnoredFiles(repo, wt);
  g(wt, 'checkout', '-q', '-b', 'task');
  writeFileSync(join(wt, '.env'), 'FORCED=1\n');
  writeFileSync(join(wt, 'ok.txt'), 'ok');
  g(wt, 'add', '-f', '.env', 'ok.txt'); g(wt, 'commit', '-q', '-m', 'agent');
  assert.deepEqual(await untrackIgnored(repo, 'task', 'main'), ['.env']);
  assert.equal(g(wt, 'diff', '--name-only', 'main...HEAD'), 'ok.txt');
  assert.equal(readFileSync(join(wt, '.env'), 'utf8'), 'FORCED=1\n', 'left on disk');
  await syncIgnoredBack(repo, wt);
  assert.equal(readFileSync(join(repo, '.env'), 'utf8'), 'FORCED=1\n');
});

test('a branch no worktree has checked out loses the ignored file too; one the user tracks on purpose stays', async () => {
  const { repo } = project();
  writeFileSync(join(repo, 'keep.log'), 'mine');
  g(repo, 'add', '-f', 'keep.log'); g(repo, 'commit', '-q', '-m', 'user tracks a log on purpose');
  const tmp = mkdtempSync(join(tmpdir(), 'plexus-wtsetup-loose-'));
  const loose = join(tmp, 'wt');
  g(repo, 'worktree', 'add', '-q', '-b', 'loose', loose, 'main~1');
  writeFileSync(join(loose, '.env'), 'X=1\n');
  writeFileSync(join(loose, 'keep.log'), 'mine');
  g(loose, 'add', '-f', '.env', 'keep.log'); g(loose, 'commit', '-q', '-m', 'agent');
  g(repo, 'worktree', 'remove', '--force', loose);
  assert.deepEqual(await untrackIgnored(repo, 'loose', 'main~1'), ['.env']);
  assert.deepEqual(g(repo, 'ls-tree', '-r', '--name-only', 'loose').split('\n').sort(), ['.gitignore', 'keep.log', 'package-lock.json', 'package.json', 'ui/package.json', 'ui/pnpm-lock.yaml']);
});

test('each folder with a tracked lockfile and no node_modules gets the install for its package manager', async () => {
  const { wt } = project();
  const pending = await pendingInstalls(wt);
  assert.deepEqual(pending.map(p => [p.dir, p.command]), [
    [wt, 'npm ci --no-audit --no-fund'],
    [join(wt, 'ui'), 'pnpm install --frozen-lockfile'],
  ]);
  mkdirSync(join(wt, 'ui', 'node_modules'));
  assert.deepEqual((await pendingInstalls(wt)).map(p => p.dir), [wt]);
});
