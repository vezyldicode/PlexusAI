import test from 'node:test';
import assert from 'node:assert/strict';
import { taskReportOf } from '../ui/src/task-report.ts';

const msg = (text: string, meta: Record<string, unknown> = { taskId: 'p-T7', level: 'done' }) => ({ author: 'agent', text, meta }) as any;

test('a completion notice without meta.report is read from its text', () => {
  const text = 'T7 "Fix the "x" button" finished (partial): Fixed it.\n\nTwo tests fail.\nSuggested follow-ups (not started): A; B\nTo give this agent more work in the same context: continue_task T7.';
  const want = { task: 'T7', title: 'Fix the "x" button', status: 'partial', summary: 'Fixed it.\n\nTwo tests fail.', issues: [], followUps: ['A', 'B'] };
  assert.deepEqual(taskReportOf(msg(text), []), want);
  assert.deepEqual(taskReportOf(msg(text), [{ id: 'p-T7', result: { summary: want.summary, issues: ['i'] } }] as any), { ...want, issues: ['i'] });
  assert.deepEqual(taskReportOf(msg(text), [{ id: 'p-T7', result: { summary: 'later work', issues: ['i'] } }] as any), want);
  assert.equal(taskReportOf(msg('T7 "x" finished.'), [])!.status, 'done');
});

test('other agent messages are not reports', () => {
  assert.equal(taskReportOf(msg('T7 suggests follow-ups (not started): A', { taskId: 'p-T7' }), []), null);
  assert.equal(taskReportOf(msg('R1 lead: T7 "x" finished.'), []), null);
});
