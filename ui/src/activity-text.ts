/** What a running task is doing, in a few words: the step Plexus itself runs wins over the agent's last event. */
export function activityText(step: string | null | undefined, last: { kind: string; text: string } | undefined): string {
  if (step) return step;
  if (last?.kind === 'status' && (last.text.startsWith('result: ') || last.text === 'turn completed')) return 'Finishing';
  if (last?.kind !== 'tool') return 'Thinking';
  const name = last.text.trim().split(/\s+/)[0].replace(/^mcp__\w+?__/, '');
  return name ? `Running ${name}` : 'Thinking';
}

const WAIT_FALLBACK = 'Waiting for an account and its dependencies';

/** Why a task waits, on one line: the server's reason with its reset time in local time (the day too when it is not today). */
export function waitText(reason: { text: string; until?: string } | null | undefined, at = new Date()): string {
  if (!reason) return WAIT_FALLBACK;
  const d = reason.until ? new Date(reason.until) : null;
  if (!d || Number.isNaN(d.getTime())) return reason.text;
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const day = d.toDateString() === at.toDateString() ? '' : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} `;
  return `${reason.text} · resets ${day}${time}`;
}
