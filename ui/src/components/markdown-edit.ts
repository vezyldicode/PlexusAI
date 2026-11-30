export interface Edit {
  start: number;
  end: number;
  text: string;
  selectStart: number;
  selectEnd: number;
}

const edit = (start: number, end: number, text: string, selectStart = start + text.length, selectEnd = selectStart): Edit =>
  ({ start, end, text, selectStart, selectEnd });

export function formatEdit(value: string, start: number, end: number, key: 'b' | 'i' | 'e' | 'k'): Edit {
  const selected = value.slice(start, end);
  if (key === 'k') {
    const wrapped = selected.match(/^\[([^\]]+)\]\([^)]*\)$/);
    if (wrapped) return edit(start, end, wrapped[1], start, start + wrapped[1].length);
    const after = value.slice(end).match(/^\]\(([^)]*)\)/);
    if (value[start - 1] === '[' && after) return edit(start - 1, end + after[0].length, selected, start - 1, start - 1 + selected.length);
    const label = selected || 'text';
    const text = `[${label}](url)`;
    const urlStart = start + label.length + 3;
    return edit(start, end, text, urlStart, urlStart + 3);
  }
  const mark = key === 'b' ? '**' : key === 'i' ? '_' : '`';
  if (value.slice(start - mark.length, start) === mark && value.slice(end, end + mark.length) === mark)
    return edit(start - mark.length, end + mark.length, selected, start - mark.length, end - mark.length);
  if (selected.startsWith(mark) && selected.endsWith(mark) && selected.length >= mark.length * 2) {
    const inner = selected.slice(mark.length, -mark.length);
    return edit(start, end, inner, start, start + inner.length);
  }
  const text = mark + selected + mark;
  return edit(start, end, text, start + mark.length, end + mark.length);
}

export function indentEdit(value: string, start: number, end: number, outdent: boolean): Edit {
  const first = value.lastIndexOf('\n', start - 1) + 1;
  // A selection ending at the start of a line does not include that line.
  const last = end > start && value[end - 1] === '\n' ? end - 1 : end;
  const stop = value.indexOf('\n', last);
  const finish = stop < 0 ? value.length : stop;
  const lines = value.slice(first, finish).split('\n');
  let firstDelta = 0;
  let totalDelta = 0;
  const changed = lines.map((line, i) => {
    const remove = outdent ? Math.min(2, line.match(/^ */)?.[0].length ?? 0) : 0;
    const delta = outdent ? -remove : 2;
    if (i === 0) firstDelta = delta;
    totalDelta += delta;
    return outdent ? line.slice(remove) : `  ${line}`;
  }).join('\n');
  return edit(first, finish, changed, Math.max(first, start + firstDelta), Math.max(first, end + totalDelta));
}

export function listEdit(value: string, start: number): Edit | null {
  const lineStart = value.lastIndexOf('\n', start - 1) + 1;
  const lineEnd = value.indexOf('\n', start);
  const line = value.slice(lineStart, lineEnd < 0 ? value.length : lineEnd);
  const prefix = line.match(/^(\s*)(- \[ \] |[-*] |(\d+)\. )/);
  if (!prefix) return null;
  if (!line.slice(prefix[0].length).trim()) return edit(lineStart, lineStart + prefix[0].length, '', lineStart, lineStart);
  const marker = prefix[3] ? `${Number(prefix[3]) + 1}. ` : prefix[2];
  return edit(start, start, `\n${prefix[1]}${marker}`);
}

export function inCodeFence(value: string, start: number): boolean {
  const before = value.slice(0, start);
  const lines = before.split('\n');
  let open = false;
  for (const line of lines) if (/^\s{0,3}```/.test(line)) open = !open;
  return open;
}
