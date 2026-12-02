import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { testHome, waitFor } from './helpers.ts';

const root = testHome('plexus-project-rm');
const { createProject, getProject } = await import('../src/server/projects.ts');
const { removeProject, checkRemovalPath } = await import('../src/server/project-removal.ts');
const { createTask, updateTask } = await import('../src/server/tasks.ts');
const { createSession, setCliSession } = await import('../src/server/chat.ts');
const { addAccount } = await import('../src/server/accounts.ts');
const { getDb } = await import('../src/server/db.ts');
const { paths } = await import('../src/server/paths.ts');
const { gitOk, addWorktree } = await import('../src/server/util/git.ts');
const { running } = await import('../src/server/worker.ts');
const { handleChat } = await import('../src/server/coordinator.ts');
const { adapterFor } = await import('../src/server/adapters/index.ts');
const { orchestrator } = await import('../src/server/orchestrator.ts');
const { seedRoles } = await import('../src/server/roles.ts');
seedRoles();

function file(path: string) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, 'keep or delete'); return path; }
function task(projectId: string, branch?: string) { return createTask(projectId, { title: 'Removal test', role: 'implementer', kind: 'custom', branch }); }
function run(taskId: string) {
  getDb().prepare('INSERT INTO runs (task_id, account_id, started_at, log_path) VALUES (?, ?, ?, ?)').run(taskId, 'test', new Date().toISOString(), 'test.log');
}
function usage(id: string) { getDb().prepare('INSERT INTO cli_usage (session_id, usage, updated_at) VALUES (?, ?, ?)').run(id, '{}', new Date().toISOString()); }
const existsRow = (table: string, column: string, id: string) => !!getDb().prepare(`SELECT 1 FROM ${table} WHERE ${column} = ?`).get(id);

test('plain removal keeps logs, worktrees, memory, runs and CLI usage', async () => {
  const p = createProject({ path: join(root, 'plain') });
  const t = task(p.id), s = createSession(p.id);
  updateTask(t.id, { cliSessionId: 'plain-cli', cliAccountId: 'test' });
  run(t.id); usage('plain-cli');
  const kept = [file(join(paths.logs, p.id, 'run.log')), file(join(paths.worktrees, p.id, 'work', 'edit.txt')), file(join(p.path, '.plexus', 'memory', 'note.md'))];
  const attachments = [file(join(paths.home, 'attachments', 'tasks', t.id, 'image.png')), file(join(paths.home, 'attachments', 'sessions', s.id, 'doc.pdf'))];
  const result = await removeProject(p.id);
  assert.equal(getProject(p.id), null);
  assert.deepEqual(result.left, []);
  kept.forEach(path => assert.ok(existsSync(path), path));
  attachments.forEach(path => assert.equal(existsSync(path), false, path));
  assert.ok(existsRow('runs', 'task_id', t.id));
  assert.ok(existsRow('cli_usage', 'session_id', 'plain-cli'));
});

test('full removal deletes owned data and unmerged work, preserving user files, other projects and checked-out branches', async () => {
  const repo = join(root, 'full'); mkdirSync(repo);
  await gitOk(repo, 'init', '-b', 'main');
  file(join(repo, 'user.txt'));
  await gitOk(repo, 'add', 'user.txt');
  await gitOk(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial');
  const p = createProject({ path: repo }), other = createProject({ path: join(root, 'other') });
  const t = task(p.id, 'plexus/owned-task'), s = createSession(p.id);
  const ot = task(other.id), os = createSession(other.id);
  const claude = addAccount({ id: 'rm-claude', provider: 'claude' });
  const codex = addAccount({ id: 'rm-codex', provider: 'codex' });
  updateTask(t.id, { cliSessionId: 'task-cli-id', cliAccountId: codex.id });
  setCliSession(s.id, { sessionId: 'chat-cli-id', accountId: claude.id, syncedMessageId: 0 });
  run(t.id); run(ot.id); usage('task-cli-id'); usage('chat-cli-id'); usage('other-cli-id');
  const deleted = [
    file(join(paths.logs, p.id, 'run.log')),
    file(join(repo, '.swarm', 'old-memory.md')),
    file(join(paths.home, 'attachments', 'tasks', t.id, 'file.zip')),
    file(join(paths.home, 'attachments', 'sessions', s.id, 'image.png')),
    file(join(claude.home, 'projects', 'folder', 'chat-cli-id.jsonl')),
    file(join(claude.home, 'projects', 'fork-copy', 'chat-cli-id.jsonl')),
    file(join(codex.home, 'sessions', '2026', '12', '02', 'rollout-date-task-cli-id.jsonl')),
    file(join(codex.home, 'archived_sessions', 'rollout-date-task-cli-id.jsonl')),
  ];
  const kept = [
    file(join(paths.logs, other.id, 'run.log')),
    file(join(paths.worktrees, other.id, 'work', 'user.txt')),
    file(join(other.path, '.plexus', 'memory', 'note.md')),
    file(join(paths.home, 'attachments', 'tasks', ot.id, 'file.zip')),
    file(join(paths.home, 'attachments', 'sessions', os.id, 'image.png')),
    file(join(claude.home, 'projects', 'folder', 'personal-chat.jsonl')),
    file(join(codex.home, 'sessions', '2026', '12', '02', 'rollout-date-personal-chat.jsonl')),
    file(join(repo, 'user-untracked.txt')), join(repo, 'user.txt'),
    file(join(paths.roles, 'custom.md')), file(join(paths.skills, 'custom.md')),
  ];
  const wt = join(paths.worktrees, p.id, 'task');
  await addWorktree(repo, wt, { branch: t.branch!, newBranchFrom: 'HEAD' });
  file(join(wt, 'unmerged.txt')); await gitOk(wt, 'add', 'unmerged.txt');
  await gitOk(wt, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'unmerged');
  const target = join(root, 'junction-target'); kept.push(file(join(target, 'package.json')));
  mkdirSync(join(wt, 'node_modules', 'nested'), { recursive: true });
  symlinkSync(target, join(wt, 'node_modules', 'nested', 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  await gitOk(repo, 'branch', `plexus/coord-${s.id.split('-').pop()}`);
  await gitOk(repo, 'branch', 'plexus/folder-sync'); task(p.id, 'plexus/folder-sync');
  await gitOk(repo, 'branch', 'swarm/old-task'); task(p.id, 'swarm/old-task');
  await gitOk(repo, 'branch', 'plexus/user-created');
  await gitOk(repo, 'checkout', '-b', 'plexus/checked-out'); task(p.id, 'plexus/checked-out');
  await gitOk(repo, 'update-ref', `refs/plexus/${p.id}/base`, 'HEAD');
  await gitOk(repo, 'update-ref', `refs/plexus/${p.id}/synced`, 'HEAD');
  await gitOk(repo, 'update-ref', `refs/plexus/${other.id}/base`, 'HEAD');
  const result = await removeProject(p.id, true);
  assert.equal(result.drafts.length, 5);
  assert.ok(result.drafts.includes(`task:${t.id}`));
  assert.ok(result.drafts.includes(s.id));
  assert.equal(result.left.length, 1, JSON.stringify(result.left));
  assert.match(result.left[0].error, /checked out/);
  deleted.concat(join(paths.worktrees, p.id), join(repo, '.plexus')).forEach(path => assert.equal(existsSync(path), false, path));
  kept.forEach(path => assert.ok(existsSync(path), path));
  assert.ok(getProject(other.id)); assert.equal(getProject(p.id), null);
  assert.equal(existsRow('runs', 'task_id', t.id), false); assert.ok(existsRow('runs', 'task_id', ot.id));
  assert.equal(existsRow('cli_usage', 'session_id', 'task-cli-id'), false);
  assert.equal(existsRow('cli_usage', 'session_id', 'chat-cli-id'), false);
  assert.ok(existsRow('cli_usage', 'session_id', 'other-cli-id'));
  const branches = (await gitOk(repo, 'branch', '--format=%(refname:short)')).split('\n');
  assert.deepEqual(branches.sort(), ['main', 'plexus/checked-out', 'plexus/user-created'].sort());
  assert.equal(await gitOk(repo, 'for-each-ref', '--format=%(refname)', `refs/plexus/${p.id}/`), '');
  assert.ok(await gitOk(repo, 'rev-parse', `refs/plexus/${other.id}/base`));
});

test('linked memory is unlinked; unsafe parents are reported while the rest is deleted', async () => {
  const p = createProject({ path: join(root, 'linked') });
  const target = join(root, 'memory-target'); const kept = file(join(target, 'private.txt'));
  rmSync(join(p.path, '.plexus'), { recursive: true });
  symlinkSync(target, join(p.path, '.plexus'), process.platform === 'win32' ? 'junction' : 'dir');
  const result = await removeProject(p.id, true);
  assert.deepEqual(result.left, []); assert.ok(existsSync(kept)); assert.equal(existsSync(join(p.path, '.plexus')), false);
  assert.throws(() => checkRemovalPath(root, join(root, '..', 'outside')), /outside/);
  assert.throws(() => checkRemovalPath(root, root), /outside/);
  const q = createProject({ path: join(root, 'unsafe-parent') });
  const linkRoot = join(paths.home, 'attachments', 'tasks');
  rmSync(linkRoot, { recursive: true, force: true });
  const outside = file(join(target, `${q.id}-T1`, 'private.txt')); task(q.id);
  symlinkSync(target, linkRoot, process.platform === 'win32' ? 'junction' : 'dir');
  const r = await removeProject(q.id, true);
  assert.ok(r.left.some(x => /Refusing to follow link/.test(x.error)));
  assert.equal(getProject(q.id), null); assert.ok(existsSync(outside));
  rmSync(linkRoot);
});

test('missing folder does not prevent full database and log removal', async () => {
  const p = createProject({ path: join(root, 'missing') }), t = task(p.id);
  run(t.id); const log = file(join(paths.logs, p.id, 'run.log'));
  rmSync(p.path, { recursive: true });
  const result = await removeProject(p.id, true);
  assert.deepEqual(result.left, []); assert.equal(getProject(p.id), null);
  assert.equal(existsSync(log), false); assert.equal(existsRow('runs', 'task_id', t.id), false);
});

test('shared CLI conversations and branches recorded by another project survive', async () => {
  const repo = join(root, 'shared'); mkdirSync(repo);
  await gitOk(repo, 'init', '-b', 'main');
  await gitOk(repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'initial');
  const secondCheckout = join(root, 'shared-other');
  await addWorktree(repo, secondCheckout, { detachAt: 'HEAD' });
  const p = createProject({ path: repo }), q = createProject({ path: secondCheckout });
  const a = addAccount({ id: 'rm-shared', provider: 'claude' });
  const t = task(p.id, 'plexus/shared'), qt = task(q.id, 'plexus/shared');
  await gitOk(repo, 'branch', 'plexus/shared');
  updateTask(t.id, { cliSessionId: 'shared-cli', cliAccountId: a.id });
  updateTask(qt.id, { cliSessionId: 'shared-cli', cliAccountId: a.id });
  usage('shared-cli');
  const transcript = file(join(a.home, 'projects', 'folder', 'shared-cli.jsonl'));
  const result = await removeProject(p.id, true);
  assert.deepEqual(result.left, []);
  assert.ok(existsSync(join(q.path, '.plexus'))); assert.ok(existsSync(transcript));
  assert.ok(existsRow('cli_usage', 'session_id', 'shared-cli'));
  assert.ok(await gitOk(repo, 'rev-parse', 'plexus/shared')); assert.ok(getProject(q.id));
});

test('DELETE endpoint preserves the default scope and accepts the full-deletion flag', async () => {
  const { buildApi } = await import('../src/server/api.ts');
  const app = await buildApi('remove-test');
  try {
    for (const allData of [false, true]) {
      const p = createProject({ path: join(root, `api-${allData}`) });
      const log = file(join(paths.logs, p.id, 'run.log'));
      const response = await app.inject({ method: 'DELETE', url: `/api/projects/${p.id}${allData ? '?allData=true' : ''}`, headers: { 'x-plexus-token': 'remove-test' } });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().ok, true); assert.equal(getProject(p.id), null);
      assert.equal(existsSync(log), !allData);
      assert.equal(existsSync(join(p.path, '.plexus')), !allData);
    }
  } finally { await app.close(); }
});

test('removal aborts and waits for workers and coordinator turns before deleting files', async () => {
  const p = createProject({ path: join(root, 'running'), settings: { coordinatorAccountId: 'rm-mock' } }), t = task(p.id), s = createSession(p.id);
  const controller = new AbortController(); running.set(t.id, controller);
  updateTask(t.id, { status: 'running' });
  const lateFile = join(paths.logs, p.id, 'late-worker.log');
  controller.signal.addEventListener('abort', () => { setTimeout(() => { file(lateFile); running.delete(t.id); }, 100); });
  addAccount({ provider: 'mock', id: 'rm-mock' });
  const adapter = adapterFor('mock'), original = adapter.run;
  let started = false, ended = false;
  adapter.run = async spec => {
    started = true;
    await new Promise<void>(resolve => {
      const end = () => setTimeout(() => { ended = true; resolve(); }, 100);
      if (spec.signal?.aborted) end(); else spec.signal?.addEventListener('abort', end, { once: true });
    });
    return { exitCode: 137, finalText: '', classification: { state: 'task_error', reason: 'aborted', evidence: [] }, quota: null, usage: null, killedReason: 'aborted' };
  };
  try {
    let chatError: unknown;
    const chat = handleChat(p.id, 'hello', s.id).catch(e => { chatError = e; });
    await waitFor(() => started || !!chatError, 5000, 'coordinator started');
    assert.ifError(chatError);
    await orchestrator.holdMain(p.id);
    const queuedMerge = orchestrator.mergeCoordinatorBranch(p, 'plexus/queued', 'queued').catch(e => e as Error);
    const result = await removeProject(p.id, true);
    await chat;
    assert.match(String(await queuedMerge), /being removed/);
    assert.ok(ended); assert.ok(controller.signal.aborted);
    assert.deepEqual(result.left, []); assert.equal(existsSync(lateFile), false); assert.equal(getProject(p.id), null);
  } finally { adapter.run = original; running.delete(t.id); }
});

test('browser cleanup removes project drafts, including orphans, without clearing other projects', async () => {
  const { removeProjectDrafts } = await import('../ui/src/drafts.ts');
  const removed = ['plexus.chat.example-abcd', 'plexus.draft.example-abcd-c123abc', 'plexus.draft.task:example-abcd-T12', 'plexus.draft.recorded-scope'];
  const kept = ['plexus.chat.other-abcd', 'plexus.draft.other-abcd-c123abc', 'plexus.draft.task:other-abcd-T12', 'plexus.appearance.theme', 'plexus.draft.example-abcd-cother-abcd-c123abc'];
  const values = new Map(removed.concat(kept).map(key => [key, 'text']));
  removeProjectDrafts('example-abcd', ['recorded-scope'], {
    get length() { return values.size; }, key: i => [...values.keys()][i] ?? null, removeItem: key => { values.delete(key); },
  });
  assert.deepEqual([...values.keys()], kept);
});
