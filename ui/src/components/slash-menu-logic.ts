import type { ChatCommand } from '../api.ts';

const kinds: ChatCommand['kind'][] = ['ui', 'control', 'context', 'skill', 'template'];

export function matches(commands: ChatCommand[], query: string, recent: string[]): ChatCommand[] {
  const q = query.toLowerCase();
  const fuzzy = (value: string) => { let i = 0; for (const ch of value.toLowerCase()) if (ch === q[i]) i++; return i === q.length; };
  return commands.filter(c => fuzzy(`${c.name} ${c.description}`))
    .sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind) || (recent.indexOf(a.name) < 0 ? Infinity : recent.indexOf(a.name)) - (recent.indexOf(b.name) < 0 ? Infinity : recent.indexOf(b.name)) || a.name.localeCompare(b.name));
}

export function slashQuery(text: string, cursor: number): string | null {
  const first = text.match(/^\/([^\s]*)/);
  return first && cursor <= first[0].length ? first[1] : null;
}

export function splitCommand(text: string): string {
  return text.replace(/^\/[^\s]*/, '').trimStart();
}

export function nextSelection(current: number, length: number, direction: 1 | -1): number {
  return (current + direction + Math.max(length, 1)) % Math.max(length, 1);
}

export function argumentSuggestions(ids: { id: string; label: string; kind: 'task' | 'request' }[], kind: 'task' | 'request', text: string, dismissed = false) {
  const query = text.toLowerCase();
  if (dismissed || text.includes(' ') || ids.some(x => x.kind === kind && x.id.toLowerCase() === query)) return [];
  return ids.filter(x => x.kind === kind && `${x.id} ${x.label}`.toLowerCase().includes(query)).slice(0, 8);
}
