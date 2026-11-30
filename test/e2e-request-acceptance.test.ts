import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { startTestDaemon } from './helpers.ts';

test('Request verification fixes once, reports remaining gaps, and returns rejected work for a director verdict', { timeout: 120_000 }, async t => {
  const runtime = resolve('.plexus-task/test-runtime');
  mkdirSync(runtime, { recursive: true });
  const root = mkdtempSync(join(runtime, 'acceptance-'));
  process.env.PLEXUS_HOME = join(root, 'home');
  const d = await startTestDaemon();
  t.after(() => d.shutdown());
  const call = d.call;
  for (const id of ['author', 'inspector']) {
    const account = await call('POST', '/api/accounts', { id, provider: 'mock', maxConcurrency: 2 });
    writeFileSync(join(account.home, 'mock.json'), JSON.stringify({ delayMs: 5, steps: 1 }));
  }
  const folder = join(root, 'project');
  const p = await call('POST', '/api/projects', { path: folder, goal: 'Deliver the requested files.' });
  const project = `/api/projects/${p.id}`;
  const session = await call('POST', `${project}/chat-sessions`, { title: 'Director' });
  const memory = join(folder, '.plexus', 'memory');
  writeFileSync(join(memory, 'acceptance.json'), JSON.stringify([{ id: 'AC1', criterion: 'project criterion', pass: null, verify: '' }]));
  const original = '# Project acceptance\n\nDirector notes must survive verification.\n';
  writeFileSync(join(memory, 'acceptance.md'), original);
  const waitStage = (stage: string) => d.waitFor(async () => {
    const [r] = await call('GET', `${project}/requests`);
    return r?.stage === stage && r;
  }, 45_000, `Request stage ${stage}`);

  const doneWhen = ['first.txt exists', 'requested.txt exists', 'remaining.txt exists'];
  await call('POST', `${project}/messages`, { sessionId: session.id, text: `action: ${JSON.stringify({
    type: 'solo_task', title: 'Deliver files', description: 'FILE: first.txt', account: 'author',
    charter: { objective: 'Deliver the requested files.', done_when: doneWhen },
  })}` });
  const ready = await waitStage('ready');
  const request = `/api/requests/${ready.id}`;
  const tasks = async () => (await call('GET', project)).tasks as any[];
  const attention = async () => (await call('GET', `${project}/messages?session=${session.id}`))
    .filter((m: any) => m.meta?.level === 'attention');
  assert.deepEqual((await tasks()).map(t => [t.kind, t.status]), [['solo', 'done']]);
  assert.equal((await attention()).filter((m: any) => /verif/i.test(m.text)).length, 1);

  await call('POST', `${request}/verify`, {});
  await waitStage('awaiting');
  let history = await call('GET', `${request}/reviews`);
  assert.deepEqual(history.map((r: any) => r.round), [1, 2]);
  assert.deepEqual(history[0].criteria.map((c: any) => [c.id, c.text, c.pass]), [
    ['D1', doneWhen[0], true], ['D2', doneWhen[1], false], ['D3', doneWhen[2], false],
  ]);
  assert.equal(history[1].criteria[2].pass, false);
  assert.equal((await tasks()).filter(t => t.kind === 'solo').length, 2, 'only one automatic fix for failing criteria');
  assert.ok((await attention()).some((m: any) => m.text.includes('only file presence was checked')));

  const feedback = 'Please also supply\nFILE: requested.txt';
  assert.equal((await call('PATCH', request, { verdict: 'rejected', feedback })).stage, 'rework');
  await waitStage('awaiting');
  const work = await tasks();
  assert.deepEqual(work.map(t => t.kind), ['solo', 'evaluate', 'solo', 'evaluate', 'solo', 'evaluate']);
  assert.ok(work.every(t => t.requestId === ready.id && t.adhoc && t.status === 'done'));
  assert.ok(work.filter(t => t.kind === 'evaluate').every(t => t.lastAccountId === 'inspector'));
  assert.ok(work[4].description.includes(feedback));
  const accepted = await call('PATCH', request, { stage: 'accepted' });
  assert.deepEqual([accepted.stage, accepted.status], ['accepted', 'closed']);
  history = await call('GET', `${request}/reviews`);
  assert.deepEqual(history.map((r: any) => [r.round, r.verdict]), [[1, null], [2, 'rejected'], [3, 'accepted']]);
  assert.equal(history[1].feedback, feedback);
  assert.deepEqual(history[2].criteria.map((c: any) => c.pass), [true, true, false]);
  assert.equal(readFileSync(join(memory, 'acceptance.md'), 'utf8'), original);
  const { project: final } = await call('GET', project);
  assert.deepEqual([final.phase, final.evalRounds, final.status], [p.phase, p.evalRounds, p.status]);
});
