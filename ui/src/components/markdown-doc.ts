import { Lexer, type Token, type Tokens } from 'marked';

/** A Tiptap/ProseMirror document as JSON (the shape editor.getJSON() returns and setContent() accepts). */
export interface DocNode {
  type: string;
  attrs?: Record<string, unknown>;
  content?: DocNode[];
  text?: string;
  marks?: { type: string; attrs?: Record<string, unknown> }[];
}
type Mark = NonNullable<DocNode['marks']>[number];

// ---------- markdown -> document ----------

const text = (value: string, marks: Mark[]): DocNode[] => {
  // A line break inside a paragraph is a hard break in the editor, as it was a plain newline in the old textarea.
  const out: DocNode[] = [];
  value.split('\n').forEach((part, i) => {
    if (i > 0) out.push({ type: 'hardBreak' });
    if (part) out.push(marks.length ? { type: 'text', text: part, marks } : { type: 'text', text: part });
  });
  return out;
};

function inline(tokens: Token[] | undefined, marks: Mark[] = []): DocNode[] {
  const out: DocNode[] = [];
  for (const t of tokens ?? []) {
    const add = (mark: Mark) => out.push(...inline((t as Tokens.Generic).tokens, [...marks, mark]));
    switch (t.type) {
      case 'strong': add({ type: 'bold' }); break;
      case 'em': add({ type: 'italic' }); break;
      case 'del': add({ type: 'strike' }); break;
      case 'link': add({ type: 'link', attrs: { href: (t as Tokens.Link).href } }); break;
      case 'codespan': out.push(...text(unescapeCode((t as Tokens.Codespan).text), [...marks, { type: 'code' }])); break;
      case 'br': out.push({ type: 'hardBreak' }); break;
      case 'text': (t as Tokens.Text).tokens?.length ? out.push(...inline((t as Tokens.Text).tokens, marks)) : out.push(...text((t as Tokens.Text).text, marks)); break;
      // An escape keeps its backslash: the serializer does not escape, so "\*" must stay "\*" to come back the same.
      case 'escape': out.push(...text(t.raw, marks)); break;
      default: out.push(...text(t.raw, marks));
    }
  }
  return out;
}

// marked HTML-escapes code span text; the editor wants the characters.
const unescapeCode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');

/**
 * A Markdown paragraph as editor lines. In the editor every line is its own paragraph (Shift+Enter splits the block,
 * so "# ", "> ", "- " and ``` work on any line); a line break inside a Markdown paragraph is therefore a new paragraph.
 */
const paragraph = (tokens: Token[] | undefined): DocNode[] => {
  const lines: DocNode[][] = [[]];
  for (const node of inline(tokens)) {
    if (node.type === 'hardBreak') lines.push([]);
    else lines[lines.length - 1].push(node);
  }
  return lines.map(content => (content.length ? { type: 'paragraph', content } : { type: 'paragraph' }));
};

const newlines = (s: string) => s.match(/\n/g)?.length ?? 0;
const trailingNewlines = (s: string) => s.match(/\n*$/)![0].length;

function block(t: Token): DocNode[] {
  switch (t.type) {
    case 'paragraph': return paragraph((t as Tokens.Paragraph).tokens);
    // A list item's loose text arrives as a block-level text token.
    case 'text': return paragraph((t as Tokens.Text).tokens ?? [{ type: 'text', raw: t.raw, text: (t as Tokens.Text).text } as Tokens.Text]);
    case 'heading': { const h = t as Tokens.Heading; return [{ type: 'heading', attrs: { level: h.depth }, content: inline(h.tokens) }]; }
    case 'code': { const c = t as Tokens.Code; return [{ type: 'codeBlock', attrs: { language: c.lang || null }, ...(c.text ? { content: [{ type: 'text', text: c.text }] } : {}) }]; }
    case 'blockquote': return [{ type: 'blockquote', content: orEmpty(blocks((t as Tokens.Blockquote).tokens)) }];
    case 'hr': return [{ type: 'horizontalRule' }];
    case 'list': return [list(t as Tokens.List)];
    default: return paragraph([{ type: 'text', raw: t.raw.replace(/\n+$/, ''), text: t.raw.replace(/\n+$/, '') } as Tokens.Text]);
  }
}

/** Blocks, with the blank lines the serializer writes for empty lines (see docBlocks) turned back into empty paragraphs. */
function blocks(tokens: Token[]): DocNode[] {
  const out: DocNode[] = [];
  let gap = 0;
  for (const t of tokens) {
    if (t.type === 'space') { gap += newlines(t.raw); continue; }
    if (t.type === 'def') continue;
    const nodes = block(t);
    if (out.length && nodes.length) {
      const lines = out[out.length - 1].type === 'paragraph' && nodes[0].type === 'paragraph';
      for (let i = gap - (lines ? 1 : 2); i > 0; i--) out.push({ type: 'paragraph' });
    }
    out.push(...nodes);
    gap = trailingNewlines(t.raw);
  }
  return out;
}

const orEmpty = (content: DocNode[]) => content.length ? content : [{ type: 'paragraph' }];

function list(t: Tokens.List): DocNode {
  if (t.items.some(i => i.task)) return {
    type: 'taskList',
    content: t.items.map(i => ({ type: 'taskItem', attrs: { checked: !!i.checked }, content: orEmpty(blocks(i.tokens.filter(x => x.type !== 'checkbox'))) })),
  };
  return {
    type: t.ordered ? 'orderedList' : 'bulletList',
    ...(t.ordered ? { attrs: { start: typeof t.start === 'number' ? t.start : 1 } } : {}),
    content: t.items.map(i => ({ type: 'listItem', content: orEmpty(blocks(i.tokens)) })),
  };
}

export function markdownToDoc(markdown: string): DocNode {
  const content = blocks(Lexer.lex(markdown, { gfm: true }));
  return { type: 'doc', content: orEmpty(content) };
}

// ---------- document -> markdown ----------

const ORDER = ['link', 'bold', 'italic', 'strike', 'code'];
const OPEN: Record<string, (m: Mark) => string> = { link: () => '[', bold: () => '**', italic: () => '_', strike: () => '~~', code: () => '`' };
const CLOSE: Record<string, (m: Mark) => string> = { link: m => `](${String(m.attrs?.href ?? '')})`, bold: () => '**', italic: () => '_', strike: () => '~~', code: () => '`' };
const same = (a: Mark, b: Mark) => a.type === b.type && (a.type !== 'link' || a.attrs?.href === b.attrs?.href);

/** Inline content with marks opened and closed around runs, so adjacent nodes sharing a mark share its delimiters. */
function inlineMd(nodes: DocNode[] = []): string {
  let out = '';
  const open: Mark[] = [];
  const closeTo = (n: number) => { while (open.length > n) { const m = open.pop()!; out += CLOSE[m.type](m); } };
  for (const node of nodes) {
    if (node.type === 'hardBreak') { closeTo(0); out += '\n'; continue; }
    const marks = (node.marks ?? []).filter(m => ORDER.includes(m.type)).sort((a, b) => ORDER.indexOf(a.type) - ORDER.indexOf(b.type));
    let keep = 0;
    while (keep < open.length && keep < marks.length && same(open[keep], marks[keep])) keep++;
    closeTo(keep);
    for (const m of marks.slice(keep)) { out += OPEN[m.type](m); open.push(m); }
    out += node.text ?? '';
  }
  closeTo(0);
  return out;
}

const indent = (s: string, pad: string) => s.split('\n').map((l, i) => (i && l ? pad + l : l)).join('\n');

function item(node: DocNode, marker: string): string {
  const body = (node.content ?? []).map(blockMd).join('\n');
  return marker + indent(body, ' '.repeat(marker.length));
}

function blockMd(node: DocNode): string {
  switch (node.type) {
    case 'paragraph': return inlineMd(node.content);
    case 'heading': return `${'#'.repeat(Number(node.attrs?.level ?? 1))} ${inlineMd(node.content)}`;
    case 'codeBlock': {
      const code = (node.content ?? []).map(n => n.text ?? '').join('');
      const fence = '`'.repeat(Math.max(3, ...(code.match(/`+/g) ?? []).map(x => x.length + 1)));
      return `${fence}${node.attrs?.language ?? ''}\n${code}\n${fence}`;
    }
    case 'blockquote': return docBlocks(node.content).split('\n').map(l => (l ? `> ${l}` : '>')).join('\n');
    case 'horizontalRule': return '---';
    case 'bulletList': return (node.content ?? []).map(i => item(i, '- ')).join('\n');
    case 'orderedList': { const start = Number(node.attrs?.start ?? 1); return (node.content ?? []).map((i, n) => item(i, `${start + n}. `)).join('\n'); }
    case 'taskList': return (node.content ?? []).map(i => item(i, i.attrs?.checked ? '- [x] ' : '- [ ] ')).join('\n');
    default: return inlineMd(node.content);
  }
}

/**
 * Blocks as Markdown, one editor line per Markdown line: two paragraphs (lines) are joined by a single line break, so
 * Shift+Enter gives the line break the user typed, and an empty paragraph adds a blank line (two Shift+Enter make a
 * paragraph break). Other blocks are set apart by a blank line, as Markdown needs after a list or quote. Empty lines
 * at the start and end are dropped.
 */
function docBlocks(nodes: DocNode[] = []): string {
  let out = '';
  let prev: DocNode | null = null;
  let empty = 0;
  for (const node of nodes) {
    const md = blockMd(node);
    if (node.type === 'paragraph' && !md.trim()) { if (prev) empty++; continue; }
    if (prev) out += '\n'.repeat((prev.type === 'paragraph' && node.type === 'paragraph' ? 1 : 2) + empty);
    out += md;
    prev = node;
    empty = 0;
  }
  return out;
}

export function docToMarkdown(doc: DocNode): string {
  return docBlocks(doc.content).replace(/\s+$/, '');
}

// ---------- Enter ----------

/** A paragraph holding only a code fence opener (```, ```ts): Enter turns it into a code block. */
export const FENCE = /^\s*```([\w+#.-]*)\s*$/;

/**
 * What Enter does in the composer. Enter sends and Shift+Enter starts a new line, also in a list, where the new line is
 * the next item (`listItem`: split the item, or leave the list when the item is empty). `editor` leaves it to the
 * editor's own keymap; `codeLine` is a new line inside a code block; `codeBlock` turns a ``` paragraph into a code
 * block; `newLine` splits the block, so the new line is a paragraph of its own where "# ", "> ", "- " and ``` work.
 */
export function enterAction(keys: { shift?: boolean; mod?: boolean }, at: { codeBlock?: boolean; listItem?: boolean; fence?: boolean }):
  'send' | 'newLine' | 'listItem' | 'editor' | 'codeLine' | 'codeBlock' {
  if (keys.mod) return 'send';
  if (at.codeBlock) return keys.shift ? 'codeLine' : 'editor';
  if (at.fence) return 'codeBlock';
  if (keys.shift) return at.listItem ? 'listItem' : 'newLine';
  return 'send';
}
