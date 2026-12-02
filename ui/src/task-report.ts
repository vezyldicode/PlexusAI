import type { ChatMessage, Task, TaskReportSnapshot } from './types.ts';

const FINISHED = /^(T\d+) "([\s\S]*?)" finished(?:\.$| \((done|partial|blocked|failed)\): ([\s\S]*)$)/;
const HINT = /\nTo give this agent more work in the same context: continue_task T\d+\.$/;
const FOLLOW_UPS = /\nSuggested follow-ups \(not started\): ([^\n]*)$/;

/** The report of a completion notice. Notices older than meta.report are read back from their text. */
export function taskReportOf(m: ChatMessage, tasks: Task[]): TaskReportSnapshot | null {
  if (m.author !== 'agent') return null;
  if (m.meta?.report) return m.meta.report as TaskReportSnapshot;
  const x = m.meta?.level === 'done' ? FINISHED.exec(m.text) : null;
  if (!x) return null;
  let summary = (x[4] ?? '').replace(HINT, '');
  const followUps = FOLLOW_UPS.exec(summary)?.[1].split('; ') ?? [];
  summary = summary.replace(FOLLOW_UPS, '').trim();
  if (summary === '(no summary given)') summary = '';
  // The text has no issues: take the task's, unless it was continued since and now holds another result.
  const r = tasks.find(t => t.id === m.meta?.taskId)?.result;
  return { task: x[1], title: x[2], status: (x[3] ?? 'done') as TaskReportSnapshot['status'], summary,
    issues: r && r.summary.trim() === summary ? r.issues : [], followUps };
}
