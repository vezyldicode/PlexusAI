import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startTestDaemon } from './helpers.ts';

test('Request lead plans, resumes to adjust after a merge, holds escalations, and leaves the project phase alone', { timeout: 120_000 }, async t => {
  const runtime = resolve('.plexus-task/test-runtime');
  mkdirSync(runtime, { recursive: true });
  const root = mkdtempSync(join(runtime, 'lead-e2e-'));
  process.env.PLEXUS_HOME = join(root, 'home');
  const d = await startTestDaemon();
  t.after(() => d.shutdown());
  const call = d.call;
  const account = await call('POST', '/api/accounts', { id: 'worker', provider: 'mock', maxConcurrency: 2 });
  const config = (leadEscalate: boolean) => writeFileSync(join(account.home, 'mock.json'), JSON.stringify({ steps: 1, delayMs: 5, leadEscalate }));
  const p = await call('POST', '/api/projects', { path: join(root, 'project'), goal: 'Deliver the requested files.', settings: { reviewPolicy: 'never' } });
  const url = `/api/projects/${p.id}`;
  const session = await call('POST', `${url}/chat-sessions`, { title: 'Director' });
  const action = (action: object) => call('POST', `${url}/messages`, { sessionId: session.id, text: `action: ${JSON.stringify(action)}` });
  const snapshot = () => call('GET', url);
  const { createRequest, setCharter } = await import('../src/server/requests.ts');
  for (const escalate of [false, true]) {
    config(escalate);
    const request = createRequest(p.id, { title: escalate ? 'Needs director' : 'Two parts' });
    setCharter(request.id, { objective: 'Deliver alpha and beta', doneWhen: ['alpha.txt exists', 'beta.txt exists'] }, 'user');
    await action({ type: 'plan_request', request: request.id });
    const state = await d.waitFor(async () => {
      const s = await snapshot();
      assert.equal(s.project.phase, p.phase);
      const work = s.tasks.filter((x: any) => x.requestId === request.id);
      const checkpoint = work.find((x: any) => x.kind === 'checkpoint' && x.status === 'done');
      return checkpoint && { work, checkpoint };
    }, 45_000, 'lead checkpoint');
    const plan = state.work.find((x: any) => x.kind === 'plan');
    const builds = state.work.filter((x: any) => x.kind === 'build');
    assert.equal(builds.length, 2);
    assert.ok(state.work.every((x: any) => x.adhoc && x.originSessionId === session.id));
    assert.deepEqual(builds[1].deps, [builds[0].id]);
    assert.equal(state.checkpoint.laneFrom, plan.id);
    assert.equal(state.checkpoint.cliSessionId, plan.cliSessionId);
    assert.match(state.checkpoint.result.summary, new RegExp(`resumed ${plan.cliSessionId}`));
    assert.match(state.checkpoint.description, /alpha\.txt\s+\|/);
    if (escalate) {
      assert.equal(builds[1].status, 'pending');
      // Repeated scheduler passes retain the hold, including after state is reloaded from SQLite.
      const { orchestrator } = await import('../src/server/orchestrator.ts');
      for (let i = 0; i < 3; i++) await orchestrator.tick();
      const held = (await snapshot()).tasks.find((x: any) => x.id === builds[1].id);
      assert.equal(held.status, 'pending');
      const messages = await call('GET', `${url}/messages?session=${session.id}`);
      assert.ok(messages.some((m: any) => m.meta?.level === 'attention' && /lead: escalated/.test(m.text)));
      await action({ type: 'resume_request', request: request.id });
    }
    await d.waitFor(async () => {
      const requests = await call('GET', `${url}/requests`);
      const s = await snapshot();
      assert.equal(s.project.phase, p.phase);
      return requests.find((r: any) => r.id === request.id)?.stage === 'ready' && s;
    }, 45_000, 'Request ready after final merge');
    const final = await snapshot();
    const work = final.tasks.filter((x: any) => x.requestId === request.id);
    assert.equal(work.filter((x: any) => x.kind === 'checkpoint').length, 1);
    assert.ok(work.every((x: any) => x.status === 'done'));
    const messages = await call('GET', `${url}/messages?session=${session.id}`);
    assert.equal(messages.filter((m: any) => m.meta?.taskId === state.checkpoint.id).length, 1, 'one chat line per checkpoint');
    if (!escalate) {
      assert.equal(work.find((x: any) => x.id === builds[1].id).description, 'FILE: adjusted.txt');
      assert.match(readFileSync(join(p.path, 'adjusted.txt'), 'utf8'), /written by mock/);
    }
    assert.deepEqual([final.project.phase, final.project.status, final.project.evalRounds], [p.phase, p.status, p.evalRounds]);
  }
});
