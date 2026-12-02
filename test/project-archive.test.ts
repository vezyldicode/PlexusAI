import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync, symlinkSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
process.env.PLEXUS_HOME = mkdtempSync(join(runtime, 'archive-'));
const { closeDb, getDb } = await import('../src/server/db.ts');
const { createProject, getProject, listProjects, listMessages, postMessage, updateProject, setProjectStatus } = await import('../src/server/projects.ts');
const { createTask, getTask, updateTask } = await import('../src/server/tasks.ts');
const { buildApi } = await import('../src/server/api.ts');
const { setProjectArchived } = await import('../src/server/project-archive.ts');
const { orchestrator } = await import('../src/server/orchestrator.ts');
const { running } = await import('../src/server/worker.ts');
const { removingProjects, assertProjectAvailable } = await import('../src/server/project-lifecycle.ts');
const { handleChat, applyActions, sweepCoordinatorWorkspaces } = await import('../src/server/coordinator.ts');
const { createSession } = await import('../src/server/chat.ts');
const { addAccount, updateAccount } = await import('../src/server/accounts.ts');
const { adapterFor } = await import('../src/server/adapters/index.ts');
const { seedRoles } = await import('../src/server/roles.ts');
const { paths } = await import('../src/server/paths.ts');
const { createOrRestoreProject } = await import('../src/server/project-creation.ts');
const { createRequest } = await import('../src/server/requests.ts');
const { gitOk } = await import('../src/server/util/git.ts');
const { syncBranch, startBranchWatch, stopBranchWatch } = await import('../src/server/branch.ts');
const { waitFor } = await import('./helpers.ts');
seedRoles();
const headers = { 'x-plexus-token': 'archive-test-token' };

test('archiving persists without removing project work, and restoring clears it', () => {
  const project = createProject({ path: join(process.env.PLEXUS_HOME!, 'project') });
  const task = createTask(project.id, { title: 'Keep working', role: 'implementer', kind: 'build' });
  const message = postMessage(project.id, 'user', 'Keep this conversation');

  assert.equal(project.archived, false);
  assert.equal(updateProject(project.id, { archived: true }).archived, true);
  closeDb();
  assert.equal(getProject(project.id)?.archived, true);
  assert.ok(listProjects().some(p => p.id === project.id && p.archived));
  assert.deepEqual(getTask(task.id), task);
  assert.ok(listMessages(project.id).some(m => m.id === message.id));
  assert.equal(updateProject(project.id, { name: 'Renamed' }).archived, true);
  assert.equal(updateProject(project.id, { archived: false }).archived, false);
  closeDb();
  assert.equal(getProject(project.id)?.archived, false);
});

test('project patch rejects a non-boolean archived value', async () => {
  const project = createProject({ path: join(process.env.PLEXUS_HOME!, 'api-project') });
  const app = await buildApi('archive-test-token');
  try {
    const response = await app.inject({ method: 'PATCH', url: `/api/projects/${project.id}`, headers: { 'x-plexus-token': 'archive-test-token' }, payload: { archived: 'true' } });
    assert.equal(response.statusCode, 400);
    assert.match(response.body, /archived must be a boolean/);
    assert.equal(getProject(project.id)?.archived, false);
  } finally {
    await app.close();
  }
});

test('archive saves every prior status across a restart and restores without reanalysis', async () => {
  for (const status of ['running', 'paused', 'idle', 'completed', 'stopped'] as const) {
    const p = createProject({ path: join(process.env.PLEXUS_HOME!, `status-${status}`) });
    setProjectStatus(p.id, status);
    updateProject(p.id, { phase: 'build' });
    const task = createTask(p.id, { title: 'Resume later', role: 'implementer', kind: 'build' });
    await setProjectArchived(p.id, true);
    closeDb();
    assert.equal(getProject(p.id)?.archived, true);
    assert.throws(() => assertProjectAvailable(p.id), /archived/);
    const restored = await setProjectArchived(p.id, false);
    assert.equal(restored.status, status);
    assert.equal(restored.phase, 'build');
    assert.equal(getTask(task.id)?.status, 'pending');
    assert.equal(getDb().prepare('SELECT count(*) AS n FROM tasks WHERE project_id = ?').get(p.id)?.n, 1);
    // Keep this test's running project from scheduling during later mock-account tests.
    await setProjectArchived(p.id, true);
  }
});

test('archive aborts workers and queued chats, waits, and blocks every new work surface', async () => {
  const p = createProject({ path: join(process.env.PLEXUS_HOME!, 'busy'), settings: { coordinatorAccountId: 'archive-mock' } });
  setProjectStatus(p.id, 'paused');
  const t = createTask(p.id, { title: 'Running', role: 'implementer', kind: 'custom' });
  const session = createSession(p.id);
  const request = createRequest(p.id, { title: 'Archived request' });
  const controller = new AbortController(); running.set(t.id, controller);
  updateTask(t.id, { status: 'running' });
  let workerEnded = false, started = false, chatEnded = false;
  controller.signal.addEventListener('abort', () => { setTimeout(() => { workerEnded = true; running.delete(t.id); }, 80); });
  addAccount({ provider: 'mock', id: 'archive-mock' });
  const adapter = adapterFor('mock'), original = adapter.run;
  adapter.run = async spec => {
    started = true;
    await new Promise<void>(resolve => {
      const end = () => setTimeout(() => { chatEnded = true; resolve(); }, 80);
      if (spec.signal?.aborted) end(); else spec.signal?.addEventListener('abort', end, { once: true });
    });
    return { exitCode: 137, finalText: '', classification: { state: 'task_error', reason: 'aborted', evidence: [] }, quota: null, usage: null, killedReason: 'aborted' };
  };
  const app = await buildApi('archive-test-token');
  try {
    let chatError: unknown;
    const chat = handleChat(p.id, 'hello', session.id).catch(e => { chatError = e; });
    await waitFor(() => started || !!chatError, 5000, 'chat starts');
    assert.ifError(chatError);
    const queued = handleChat(p.id, 'queued', session.id).catch(e => e as Error);
    const archiving = setProjectArchived(p.id, true);
    assert.ok(removingProjects.has(p.id));
    assert.throws(() => orchestrator.retryTask(t.id), /stopping/);
    await archiving; await chat;
    assert.match(String(await queued), /stopping|archived/);
    assert.ok(workerEnded && chatEnded && controller.signal.aborted);
    assert.equal(getTask(t.id)?.status, 'interrupted');
    assert.equal(existsSync(join(p.path, '.plexus')), true);
    assert.ok(listMessages(p.id, 300, session.id).some(m => m.text === 'hello'));
    assert.throws(() => orchestrator.sendMessage(t.id, 'more'), /archived/);
    assert.throws(() => orchestrator.continueTask(t.id, 'more'), /archived/);
    assert.throws(() => applyActions(p.id, []), /archived/);
    const urls = [
      `/api/projects/${p.id}/start`, `/api/projects/${p.id}/resume`, `/api/projects/${p.id}/actions`,
      `/api/projects/${p.id}/messages`, `/api/projects/${p.id}/main/begin`, `/api/projects/${p.id}/coordinator-workspace/merge`,
      `/api/tasks/${t.id}/retry`, `/api/tasks/${t.id}/continue`,
      `/api/requests/${request.id}/verify`,
    ];
    for (const url of urls) {
      const response = await app.inject({ method: 'POST', url, headers, payload: {} });
      assert.equal(response.statusCode, 400, `${url}: ${response.body}`);
      assert.match(response.body, /archived/);
    }
    const restored = await setProjectArchived(p.id, false);
    assert.equal(restored.status, 'paused');
    assertProjectAvailable(p.id);
    assert.equal(getTask(t.id)?.status, 'interrupted');
  } finally { adapter.run = original; updateAccount('archive-mock', { enabled: false }); await app.close(); }
});

test('archived projects skip scheduler, startup cleanup, branch watching and list probes', async () => {
  const p = createProject({ path: join(process.env.PLEXUS_HOME!, 'skip') });
  await gitOk(p.path, 'init', '-b', 'main');
  await gitOk(p.path, '-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'Initial');
  const t = createTask(p.id, { title: 'Do not run', role: 'implementer', kind: 'build', adhoc: true });
  setProjectStatus(p.id, 'running');
  await setProjectArchived(p.id, true);
  await gitOk(p.path, 'switch', '-c', 'changed-while-archived');
  syncBranch(p.id); startBranchWatch();
  await orchestrator.tick(); await sweepCoordinatorWorkspaces();
  const app = await buildApi('archive-test-token');
  try {
    const all = (await app.inject({ method: 'GET', url: '/api/projects', headers })).json();
    const archived = all.find((x: any) => x.id === p.id);
    assert.equal(archived.counts, undefined); assert.equal(archived.folderMissing, undefined);
    assert.equal(getProject(p.id)?.mainBranch, p.mainBranch);
    assert.equal(getTask(t.id)?.status, 'pending');
    await setProjectArchived(p.id, false);
    assert.equal(getProject(p.id)?.mainBranch, 'changed-while-archived');
  } finally { stopBranchWatch(); await app.close(); await setProjectArchived(p.id, true); }
});

test('a stop timeout keeps the project recoverable and replacement keeps the archived project', async () => {
  const p = createProject({ path: join(process.env.PLEXUS_HOME!, 'timeout') });
  setProjectStatus(p.id, 'running');
  const t = createTask(p.id, { title: 'Stuck process', role: 'implementer', kind: 'custom' });
  updateTask(t.id, { status: 'running' });
  const controller = new AbortController(); running.set(t.id, controller);
  const realNow = Date.now, base = realNow();
  let calls = 0;
  Date.now = () => base + (calls++ ? 20_000 : 0);
  try {
    await assert.rejects(setProjectArchived(p.id, true), /15 seconds/);
    assert.equal(getProject(p.id)?.archived, false);
    assert.equal(getProject(p.id)?.status, 'stopped');
    assert.equal(removingProjects.has(p.id), false);
    assert.equal(controller.signal.aborted, true);
    assert.equal(existsSync(join(p.path, '.plexus')), true);
    // An already archived project is retained if replacement cannot stop legacy work.
    updateProject(p.id, { archived: true }); calls = 0;
    await assert.rejects(createOrRestoreProject({ path: p.path, archiveAction: 'replace', archivedProjectId: p.id }), /15 seconds/);
    assert.equal(getProject(p.id)?.archived, true);
  } finally { Date.now = realNow; running.delete(t.id); }
});

test('legacy archives restore their status and interrupted tasks, including a missing folder', async () => {
  const p = createProject({ path: join(process.env.PLEXUS_HOME!, 'legacy') });
  const t = createTask(p.id, { title: 'Legacy running', role: 'implementer', kind: 'custom' });
  setProjectStatus(p.id, 'paused'); updateTask(t.id, { status: 'running' });
  updateProject(p.id, { archived: true });
  // Only test-created memory is removed, within the test home.
  assert.ok(p.path.startsWith(process.env.PLEXUS_HOME!));
  rmSync(p.path, { recursive: true });
  const restored = await setProjectArchived(p.id, false);
  assert.equal(restored.status, 'paused'); assert.equal(restored.archived, false);
  assert.equal(getTask(t.id)?.status, 'interrupted');
});

test('archived path conflict has no side effects; restore ignores the new form', async () => {
  const p = createProject({ path: join(process.env.PLEXUS_HOME!, 'duplicate'), name: 'Old name', goal: 'Old goal' });
  setProjectStatus(p.id, 'completed');
  await setProjectArchived(p.id, true);
  const memory = join(p.path, '.plexus', 'memory', 'goal.md'), before = readFileSync(memory, 'utf8');
  const app = await buildApi('archive-test-token');
  const path = `${process.platform === 'win32' ? p.path.toUpperCase() : p.path}/`;
  try {
    const response = await app.inject({ method: 'POST', url: '/api/projects', headers, payload: { path, goal: 'New goal' } });
    assert.equal(response.statusCode, 409);
    assert.deepEqual(response.json().project, { id: p.id, name: p.name });
    assert.equal(response.json().code, 'PROJECT_ARCHIVED');
    assert.equal(readFileSync(memory, 'utf8'), before);
    assert.equal(getProject(p.id)?.archived, true);
    const restored = await app.inject({ method: 'POST', url: '/api/projects', headers, payload: { path, archivedProjectId: p.id, archiveAction: 'restore', name: 'New name', goal: 'New goal', start: true } });
    assert.equal(restored.statusCode, 200);
    assert.equal(restored.json().id, p.id); assert.equal(restored.json().name, 'Old name');
    assert.equal(restored.json().status, 'completed'); assert.equal(restored.json().goal, 'Old goal');
  } finally { await app.close(); }
});

test('Create new validates first, rechecks identity, clears old data and applies the form', async () => {
  const p = createProject({ path: join(process.env.PLEXUS_HOME!, 'replace'), goal: 'Old' });
  const t = createTask(p.id, { title: 'Old task', role: 'implementer', kind: 'custom' });
  const s = createSession(p.id);
  postMessage(p.id, 'user', 'Old chat');
  writeFileSync(join(p.path, 'own.txt'), 'user file');
  mkdirSync(join(paths.logs, p.id), { recursive: true });
  writeFileSync(join(paths.logs, p.id, 'old.log'), 'old');
  writeFileSync(join(p.path, '.plexus', 'memory', 'old.md'), 'old');
  await setProjectArchived(p.id, true);
  const input = { path: p.path, archivedProjectId: p.id, archiveAction: 'replace', start: false, name: 'Replacement', goal: 'New goal', settings: { maxParallel: 2 } };
  await assert.rejects(createOrRestoreProject({ ...input, goal: 3 }), /goal must/);
  await assert.rejects(createOrRestoreProject({ ...input, archivedProjectId: 'wrong' }), /no longer matches/);
  assert.equal(getProject(p.id)?.archived, true); assert.ok(getTask(t.id));
  const created = await createOrRestoreProject(input);
  assert.notEqual(created.id, p.id); assert.equal(created.name, 'Replacement');
  assert.equal(created.goal, 'New goal'); assert.equal(created.settings.maxParallel, 2);
  assert.equal(created.archived, false); assert.equal(created.status, 'idle');
  assert.equal(getProject(p.id), null); assert.equal(getTask(t.id), null);
  assert.deepEqual(listMessages(created.id), []);
  assert.equal(existsSync(join(paths.logs, p.id)), false);
  assert.equal(existsSync(join(p.path, '.plexus', 'memory', 'old.md')), false);
  assert.equal(readFileSync(join(p.path, 'own.txt'), 'utf8'), 'user file');
  assert.ok('drafts' in created && Array.isArray(created.drafts) && created.drafts.includes(s.id));
});

test('replacement refuses to reuse leftover memory behind an unsafe parent link', async () => {
  const target = join(process.env.PLEXUS_HOME!, 'link-target'), link = join(process.env.PLEXUS_HOME!, 'link-folder');
  mkdirSync(target);
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const p = createProject({ path: link });
  await setProjectArchived(p.id, true);
  await assert.rejects(createOrRestoreProject({ path: link, archiveAction: 'replace', archivedProjectId: p.id, start: false }), (e: any) => {
    assert.equal(e.code, 'PROJECT_CLEANUP_INCOMPLETE'); assert.ok(e.left.length); return true;
  });
  assert.equal(listProjects().some(x => x.path === link), false);
  assert.equal(existsSync(join(target, '.plexus')), true);
  rmSync(link); // Unlink the junction only.
});

test('Create new applies the start choice to the replacement project', async () => {
  const p = createProject({ path: join(process.env.PLEXUS_HOME!, 'replace-and-start') });
  await setProjectArchived(p.id, true);
  const replacement = await createOrRestoreProject({
    path: p.path, archiveAction: 'replace', archivedProjectId: p.id, start: true,
    goal: 'Build a local project manager with a sidebar, task list and chat history. Users can add projects, track coding tasks, and review completed work. Preserve existing project files and test the important workflows.',
  });
  assert.notEqual(replacement.id, p.id);
  assert.equal(replacement.status, 'running'); assert.equal(replacement.phase, 'ingest');
  assert.ok(getDb().prepare("SELECT 1 FROM tasks WHERE project_id = ? AND kind = 'ingest'").get(replacement.id));
  await setProjectArchived(replacement.id, true);
});

test('a replacement startup failure reports the created project and browser cleanup keys', async () => {
  const p = createProject({ path: join(process.env.PLEXUS_HOME!, 'replacement-start-fails') });
  const session = createSession(p.id);
  await setProjectArchived(p.id, true);
  const start = orchestrator.startProject;
  orchestrator.startProject = async () => { throw new Error('Cannot start'); };
  try {
    await assert.rejects(createOrRestoreProject({ path: p.path, archiveAction: 'replace', archivedProjectId: p.id, start: true }), (e: any) => {
      assert.equal(e.code, 'PROJECT_CREATION_FAILED');
      assert.equal(e.removedProjectId, p.id); assert.ok(e.drafts.includes(session.id));
      assert.ok(getProject(e.createdProjectId)); assert.equal(getProject(p.id), null);
      return true;
    });
  } finally { orchestrator.startProject = start; }
});
