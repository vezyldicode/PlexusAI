import assert from 'node:assert/strict';
import { test } from 'node:test';
import { docToMarkdown, enterAction, FENCE, markdownToDoc } from '../ui/src/components/markdown-doc.ts';

const round = (md: string) => docToMarkdown(markdownToDoc(md));

test('bold, italic, code and links round-trip', () => {
  for (const md of ['**bold** and _it_ and `x < y`', 'see [docs](https://example.com) **now**', '**bold _both_**', '~~gone~~']) assert.equal(round(md), md);
  assert.deepEqual(markdownToDoc('a **b**').content![0], { type: 'paragraph', content: [{ type: 'text', text: 'a ' }, { type: 'text', text: 'b', marks: [{ type: 'bold' }] }] });
});

test('a code block keeps its language and its text exactly, marks included', () => {
  const md = '```ts\nconst a = **b**;\n  - not a list\n```';
  assert.equal(round(md), md);
  assert.deepEqual(markdownToDoc(md).content![0], { type: 'codeBlock', attrs: { language: 'ts' }, content: [{ type: 'text', text: 'const a = **b**;\n  - not a list' }] });
  // Backticks inside the code get a longer fence.
  assert.equal(docToMarkdown({ type: 'doc', content: [{ type: 'codeBlock', attrs: { language: null }, content: [{ type: 'text', text: 'a ``` b' }] }] }), '````\na ``` b\n````');
});

test('numbered lists keep their start; bullet lists round-trip', () => {
  assert.equal(round('1. one\n2. two\n3. three'), '1. one\n2. two\n3. three');
  assert.deepEqual(markdownToDoc('3. a\n4. b').content![0].attrs, { start: 3 });
  assert.equal(round('3. a\n4. b'), '3. a\n4. b');
  assert.equal(round('- a\n- **b**\n  - nested'), '- a\n- **b**\n  - nested');
  assert.equal(markdownToDoc('- a').content![0].type, 'bulletList');
});

test('checkboxes become a task list and come back', () => {
  const md = '- [ ] todo\n- [x] done';
  assert.equal(round(md), md);
  const list = markdownToDoc(md).content![0];
  assert.equal(list.type, 'taskList');
  assert.deepEqual(list.content!.map(i => [i.type, i.attrs?.checked]), [['taskItem', false], ['taskItem', true]]);
});

test('paragraphs, line breaks, headings and quotes', () => {
  for (const md of ['one\ntwo', 'a\n\nb', '# Title\n\ntext', '> quoted\n> more']) assert.equal(round(md), md);
  assert.deepEqual(markdownToDoc('').content, [{ type: 'paragraph' }]);
  assert.equal(docToMarkdown(markdownToDoc('')), '');
});

test('Enter: Enter and Ctrl/Cmd send; Shift+Enter continues a list; code blocks keep lines; ``` opens a block', () => {
  assert.equal(enterAction({ mod: true }, { listItem: true }), 'send');
  assert.equal(enterAction({ mod: true }, { codeBlock: true }), 'send');
  assert.equal(enterAction({}, {}), 'send');
  assert.equal(enterAction({ shift: true }, {}), 'hardBreak');
  // In a list Enter sends too; Shift+Enter splits the item, or leaves the list when the item is empty.
  assert.equal(enterAction({}, { listItem: true }), 'send');
  assert.equal(enterAction({ shift: true }, { listItem: true }), 'listItem');
  assert.equal(enterAction({}, { codeBlock: true }), 'editor');
  assert.equal(enterAction({ shift: true }, { codeBlock: true }), 'codeLine');
  // The old bug: "- ```" continued the list and "text ```" sent. A fence line now always opens a code block.
  assert.equal(enterAction({}, { fence: true }), 'codeBlock');
  assert.equal(enterAction({}, { fence: true, listItem: true }), 'codeBlock');
  assert.equal(enterAction({ shift: true }, { fence: true }), 'codeBlock');
});

test('fence detection', () => {
  assert.equal('```'.match(FENCE)?.[1], '');
  assert.equal('```ts'.match(FENCE)?.[1], 'ts');
  assert.equal('  ```c++ '.match(FENCE)?.[1], 'c++');
  assert.equal('text ```'.match(FENCE), null);
});
