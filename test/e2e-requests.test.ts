import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startTestDaemon } from './helpers.ts';
import { layout } from '../ui/src/network/layout.ts';

const runtime = resolve('.plexus-task/test-runtime');
mkdirSync(runtime, { recursive: true });
const root = mkdtempSync(join(runtime, 'e2e-requests-'));
process.env.PLEXUS_HOME = join(root, 'home');
const d = await startTestDaemon();
after(async () => { await d.shutdown(); });
const call = d.call;

test('two chat sessions share a Request through solo work, continuation and closure', { timeout: 100_000 }, async () => {
  const account = await call('POST', '/api/accounts', { provider: 'mock', id: 'mock-request', maxConcurrency: 2 });
  writeFileSync(join(account.home, 'mock.json'), JSON.stringify({ delayMs: 10, steps: 1 }));
  const folder = join(root, 'project');
  mkdirSync(folder);
  writeFileSync(join(folder, 'README.md'), '# Request E2E\n');
  const project = await call('POST', '/api/projects', { path: folder, goal: 'Request E2E' });
  const a = await call('POST', `/api/projects/${project.id}/chat-sessions`, { title: 'Session A' });
  const b = await call('POST', `/api/projects/${project.id}/chat-sessions`, { title: 'Session B' });
  const tasks = () => call('GET', `/api/projects/${project.id}`).then((s: any) => s.tasks as any[]);
  const requests = () => call('GET', `/api/projects/${project.id}/requests`);
  const send = async (sessionId: string, action: object, count: number) => {
    await call('POST', `/api/projects/${project.id}/messages`, { sessionId, text: `action: ${JSON.stringify(action)}` });
    await d.waitFor(async () => {
      const replies = (await call('GET', `/api/projects/${project.id}/messages?session=${sessionId}`))
        .filter((m: any) => m.author === 'coordinator');
      return replies.length >= count ? replies.at(-1) : null;
    }, 30_000, `coordinator reply ${count}`);
  };
  const done = (count: number) => d.waitFor(async () => {
    const all = await tasks();
    return all.length === count && all[count - 1].status === 'done' ? all : null;
  }, 45_000, `task ${count} done`);

  // One simple pass stays standalone (From chat).
  await send(a.id, { type: 'solo_task', title: 'First request', description: 'FILE: first.txt' }, 1);
  const [first] = await done(1);
  assert.equal(first.requestId, null);
  assert.deepEqual(await requests(), []);

  // A follow-up from another chat groups both into a new Request.
  await send(b.id, { type: 'solo_task', title: 'Join request', description: 'FILE: second.txt', follows: `T${first.seq}` }, 1);
  const [firstAfter, second] = await done(2);
  const [r1] = await requests();
  assert.equal(r1.seq, 1);
  assert.equal(second.requestId, r1.id);
  assert.equal(firstAfter.requestId, r1.id);
  assert.deepEqual(second.follows, [first.id]);

  // The lane's New chat flow creates a session, then PATCHes its default before opening it.
  await call('PATCH', `/api/chat-sessions/${b.id}`, { requestId: r1.id });
  const sessions = await call('GET', `/api/projects/${project.id}/chat-sessions`);
  assert.equal(sessions.find((s: any) => s.id === b.id).requestId, r1.id);

  await send(b.id, { type: 'continue_task', task_id: `T${second.seq}`, instructions: 'Also FILE: third.txt' }, 2);
  const all = await done(3);
  assert.equal(all[2].requestId, r1.id);
  assert.deepEqual(all[2].follows, [second.id]);
  assert.equal((await requests()).length, 1);

  await send(b.id, { type: 'close_request', request: 'R1' }, 3);
  const [closed] = await requests();
  assert.equal(closed.status, 'closed');
  assert.ok(closed.closedAt);
  const graph = layout(await tasks(), true, [closed], new Map([[closed.id, false]]));
  assert.deepEqual(graph.lanes.map(l => l.id), [`request:${closed.id}`], 'an empty From chat lane stays hidden');
  assert.deepEqual(graph.nodes.map(n => n.id).sort(), all.map((t: any) => t.id).sort());
  assert.deepEqual(graph.edges.filter(e => e.kind === 'follows').map(e => [e.from, e.to]),
    [[first.id, second.id], [second.id, all[2].id]]);
  await call('PATCH', `/api/tasks/${second.id}`, { requestId: null });
  const moved = await tasks();
  assert.equal(moved.find(t => t.id === second.id).requestId, null);
  assert.equal(moved.find(t => t.id === first.id).requestId, closed.id);
  assert.equal(moved.find(t => t.id === all[2].id).requestId, closed.id);
  assert.deepEqual(moved.find(t => t.id === second.id).follows, [first.id]);
});
