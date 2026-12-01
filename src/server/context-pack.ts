// Context pack (docs/11-token-and-time-waste-audit.md, level 2): the code a coordinator found relevant, read by Plexus
// into the agent's first prompt. Without it an agent either explored the code again (18 calls before its first edit,
// cold) or forked the coordinator's whole chat, which every later call re-read (46–110k tokens instead of ~15k).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

/** Lines of a file read when no range is given. */
const WHOLE_FILE_LINES = 400;

export interface PackRef { path: string; start: number | null; end: number | null }

/** `src/a.ts`, `src/a.ts:120` (80 lines from there) or `src/a.ts:10-80`; null when the path leaves the folder. */
export function parseRef(ref: string, dir: string): PackRef | null {
  const m = String(ref).trim().replace(/\\/g, '/').match(/^(.+?)(?::(\d+)(?:-(\d+))?)?$/);
  if (!m) return null;
  const path = m[1].replace(/^\.\//, '');
  const full = resolve(dir, path);
  const rel = relative(resolve(dir), full);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  const start = m[2] ? Math.max(1, Number(m[2])) : null;
  const end = m[3] ? Math.max(start ?? 1, Number(m[3])) : start !== null ? start + 80 : null;
  return { path: rel.replace(/\\/g, '/'), start, end };
}

/** The listed code as numbered sections, at most `maxChars`; what does not fit is listed for the agent to read itself. */
export function codePack(dir: string, refs: string[], maxChars: number): string {
  if (!refs.length || maxChars <= 0) return '';
  const parts: string[] = [];
  const left: string[] = [];
  let used = 0;
  for (const raw of refs) {
    const ref = parseRef(raw, dir);
    if (!ref) continue;
    const file = join(dir, ref.path);
    if (!existsSync(file) || !statSync(file).isFile() || statSync(file).size > 2_000_000) { left.push(`${raw} (not found)`); continue; }
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    const from = ref.start ?? 1;
    const to = Math.min(lines.length, ref.end ?? WHOLE_FILE_LINES);
    const body = lines.slice(from - 1, to).map((l, i) => `${from + i}\t${l}`).join('\n');
    const more = !ref.start && lines.length > to ? ` (first ${to} of ${lines.length} lines)` : ref.start ? ` (lines ${from}-${to} of ${lines.length})` : '';
    const section = `## ${ref.path}${more}\n\`\`\`\n${body}\n\`\`\``;
    if (used + section.length > maxChars) { left.push(raw); continue; }
    parts.push(section);
    used += section.length;
  }
  if (left.length) parts.push(`Also relevant (not included here; read them if you need them): ${left.join(', ')}`);
  return parts.join('\n\n');
}
