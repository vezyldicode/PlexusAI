import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Editor } from '../ui/node_modules/@tiptap/core/dist/index.js';
import { composerExtensions, handleEnter } from '../ui/src/components/composer-extensions.ts';
import { docToMarkdown, enterAction, FENCE, markdownToDoc, type DocNode } from '../ui/src/components/markdown-doc.ts';

const round = (md: string) => docToMarkdown(markdownToDoc(md));

/** A headless composer: type text through the input rules, press Enter keys, read the Markdown back. */
function composer(md = '') {
  const editor = new Editor({ element: null, extensions: composerExtensions(() => ''), content: markdownToDoc(md) });
  if (md) editor.commands.focus('end');
  const plugins = editor.extensionManager.plugins;
  let sent = 0;
  const key = (keys: Partial<KeyboardEvent>) => handleEnter(editor, { key: 'Enter', ...keys } as KeyboardEvent, { send: () => { sent++; } });
  return {
    editor,
    sent: () => sent,
    md: () => docToMarkdown(editor.getJSON()),
    types: () => editor.getJSON().content!.map(n => n.type),
    lines: () => (editor.getJSON() as DocNode).content!.map(n => [n.type, n.content?.[0].text]),
    shiftEnter: () => key({ shiftKey: true }),
    enter: () => key({}),
    type(text: string) {
      for (const char of text) {
        const { from, to } = editor.state.selection;
        const insert = () => editor.state.tr.insertText(char, from, to);
        if (!plugins.some(plugin => plugin.props.handleTextInput?.call(plugin, editor.view, from, to, char, insert))) editor.view.dispatch(insert());
      }
    },
    paste(text: string) {
      const parser = plugins.map(p => p.props.clipboardTextParser).find(Boolean)!;
      const slice = parser.call(plugins[0], text, editor.state.selection.$from, true, editor.view);
      editor.view.dispatch(editor.state.tr.replaceSelection(slice));
    },
  };
}

test('Shift+Enter starts a new block, so heading, quote and code fence syntax work on the new line', () => {
  for (let level = 1; level <= 6; level++) {
    const c = composer();
    c.type('abc'); c.shiftEnter(); c.type(`${'#'.repeat(level)} Title`);
    assert.deepEqual(c.types(), ['paragraph', 'heading'], `h${level}`);
    assert.equal(c.md(), `abc\n\n${'#'.repeat(level)} Title`);
    c.editor.destroy();
  }
  const quote = composer();
  quote.type('abc'); quote.shiftEnter(); quote.type('> quoted');
  assert.equal(quote.md(), 'abc\n\n> quoted');
  // An empty line in the quote leaves it.
  quote.shiftEnter(); quote.shiftEnter(); quote.type('after');
  assert.deepEqual(quote.types(), ['paragraph', 'blockquote', 'paragraph']);
  assert.equal(quote.md(), 'abc\n\n> quoted\n\nafter');
  const code = composer();
  code.type('abc'); code.shiftEnter(); code.type('```ts'); code.enter();
  assert.deepEqual(code.types(), ['paragraph', 'codeBlock']);
  code.type('let a'); code.shiftEnter(); code.type('let b');
  assert.equal(code.sent(), 0);
  assert.equal(code.md(), 'abc\n\n```ts\nlet a\nlet b\n```');
});

test('Shift+Enter in a heading: the next line is a paragraph', () => {
  const end = composer();
  end.type('# Title'); end.shiftEnter(); end.type('body');
  assert.deepEqual(end.types(), ['heading', 'paragraph']);
  assert.equal(end.md(), '# Title\n\nbody');
  // In the middle the rest of the heading goes down as a paragraph; at its start an empty line goes above it.
  const middle = composer('## Title rest');
  middle.editor.commands.setTextSelection(1 + 'Title'.length);
  middle.shiftEnter();
  assert.deepEqual(middle.lines(), [['heading', 'Title'], ['paragraph', ' rest']]);
  const start = composer('## Title');
  start.editor.commands.setTextSelection(1);
  start.shiftEnter(); start.type('x');
  assert.deepEqual(start.lines(), [['paragraph', undefined], ['heading', 'xTitle']]);
});

test('lines and blank lines: one Shift+Enter is a line break, two are a paragraph break, and both come back', () => {
  const c = composer();
  c.type('one'); c.shiftEnter(); c.type('two'); c.shiftEnter(); c.shiftEnter(); c.type('three');
  assert.equal(c.md(), 'one\ntwo\n\nthree');
  assert.equal(c.sent(), 0);
  c.enter();
  assert.equal(c.sent(), 1);
  // A draft loads back into the same lines: every line a paragraph, blank lines as empty paragraphs.
  assert.deepEqual(markdownToDoc('one\ntwo\n\nthree').content!.map(n => n.content?.[0].text), ['one', 'two', undefined, 'three']);
  for (const md of ['one\ntwo\n\nthree', 'a\n\n\n\nb', '# T\nbody', '# T\n\n\nbody', '- a\n\n\nb', '> a\n>\n> b', '- a\n\n  b']) {
    assert.equal(round(md), md.replace('# T\nbody', '# T\n\nbody'), md);
  }
  // Empty lines at the start and the end are not sent.
  const blank = composer();
  blank.shiftEnter(); blank.type('x'); blank.shiftEnter(); blank.shiftEnter();
  assert.equal(blank.md(), 'x');
});

// (Backspace right after an input rule runs Tiptap's undoInputRule; a headless editor has no plugin state to test it.)
test('Backspace at the start of a line joins it to the line above', () => {
  const join = composer();
  join.type('ab'); join.shiftEnter(); join.type('cd');
  join.editor.commands.setTextSelection(join.editor.state.doc.content.size - 3);
  join.editor.commands.joinBackward();
  assert.equal(join.md(), 'abcd');
});

test('a list item with a second line keeps it', () => {
  assert.equal(round('- a\n  b\n- c'), '- a\n  b\n- c');
});

test('backslash escapes stay as typed', () => {
  assert.equal(round('a \\*not italic\\* b'), 'a \\*not italic\\* b');
});

test('pasted plain text is read as Markdown, blank lines included', () => {
  const c = composer();
  c.type('see: ');
  c.paste('# Plan\r\n\r\n- **one**\r\n- two\r\n\r\npara 1\r\nline 2\r\n\r\n```\r\ncode\r\n\r\nmore\r\n```');
  assert.equal(c.md(), 'see: \n\n# Plan\n\n- **one**\n- two\n\npara 1\nline 2\n\n```\ncode\n\nmore\n```');
  // One line pastes into the current line.
  const one = composer();
  one.type('a '); one.paste('**b** c');
  assert.equal(one.md(), 'a **b** c');
});

test('typing a marker immediately after Shift+Enter starts a list', () => {
  for (const [typed, expected] of [
    ['1. x', 'abc\n\n1. x'], ['27. x', 'abc\n\n27. x'],
    ['- x', 'abc\n\n- x'], ['* x', 'abc\n\n- x'], ['+ x', 'abc\n\n- x'],
    ['- [ ] x', 'abc\n\n- [ ] x'], ['- [x] x', 'abc\n\n- [x] x'],
    ['text 1. x', 'abc\ntext 1. x'],
  ]) {
    const editor = new Editor({ element: null, extensions: composerExtensions(() => ''), content: markdownToDoc('') });
    const plugins = editor.extensionManager.plugins;
    const shiftEnter = () => handleEnter(editor, { key: 'Enter', shiftKey: true } as KeyboardEvent, { send: assert.fail });
    const type = (text: string) => {
      for (const char of text) {
        const { from, to } = editor.state.selection;
        const insert = () => editor.state.tr.insertText(char, from, to);
        if (!plugins.some(plugin => plugin.props.handleTextInput?.call(plugin, editor.view, from, to, char, insert))) {
          editor.view.dispatch(insert());
        }
      }
    };
    type('abc');
    shiftEnter();
    type(typed);
    assert.equal(docToMarkdown(editor.getJSON()), expected, typed);
    if (typed === '27. x') {
      shiftEnter();
      type('y');
      assert.equal(docToMarkdown(editor.getJSON()), expected + '\n28. y');
    }
    editor.destroy();
  }
});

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
  assert.equal(enterAction({ shift: true }, {}), 'newLine');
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
