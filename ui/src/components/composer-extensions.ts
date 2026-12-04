import { Extension, InputRule, type Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Placeholder } from '@tiptap/extensions';
import { Slice } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { enterAction, FENCE, markdownToDoc } from './markdown-doc.ts';

export interface EnterHooks { send: () => void }

/** Where the caret is, as enterAction needs it. */
function caret(view: EditorView) {
  const { $from } = view.state.selection;
  const codeBlock = $from.parent.type.name === 'codeBlock';
  // The innermost list item around the caret, if any.
  let item: string | null = null;
  for (let d = $from.depth; d > 0; d--) if (['listItem', 'taskItem'].includes($from.node(d).type.name)) { item = $from.node(d).type.name; break; }
  const fence = !codeBlock && $from.parent.type.name === 'paragraph' ? $from.parent.textContent.match(FENCE) : null;
  return { codeBlock, item, fence };
}

/**
 * Turns the current ``` paragraph into an empty code block. A list item must start with a paragraph, so ``` as the
 * item's first line leaves the list first; failing all else the block goes after the paragraph.
 */
function fenceToCodeBlock(editor: Editor, language: string) {
  // An empty language leaves the attribute at its default (none).
  const attrs = language ? { language } : undefined;
  if (!editor.can().setCodeBlock(attrs)) {
    const $from = editor.state.selection.$from;
    const item = $from.depth > 1 ? $from.node(-1).type.name : '';
    if (item === 'listItem' || item === 'taskItem') editor.commands.liftListItem(item);
  }
  const { $from } = editor.state.selection;
  const range = { from: $from.start(), to: $from.end() };
  if (editor.can().setCodeBlock(attrs)) editor.chain().deleteRange(range).setCodeBlock(attrs).run();
  else editor.chain().deleteRange(range).insertContent({ type: 'codeBlock', ...(attrs ? { attrs } : {}) }).run();
}

/**
 * Shift+Enter outside lists and code: a new line is a new paragraph, so every start-of-line Markdown rule works on it.
 * The line after a heading is a paragraph; at the start of a heading the empty line goes above it. An empty line in a
 * quote leaves the quote, as an empty list item leaves its list.
 */
function newLine(editor: Editor) {
  const { $from, empty } = editor.state.selection;
  const block = $from.parent;
  if (empty && block.type.name === 'paragraph' && !block.content.size && $from.depth > 1 && $from.node(-1).type.name === 'blockquote') {
    editor.commands.lift('blockquote');
    return;
  }
  if (empty && block.type.name === 'heading' && $from.parentOffset === 0 && block.content.size) {
    editor.chain().insertContentAt($from.before(), { type: 'paragraph' }, { updateSelection: false }).scrollIntoView().run();
    return;
  }
  editor.chain().splitBlock().scrollIntoView().run();
  if (editor.state.selection.$from.parent.type.name === 'heading') editor.commands.setParagraph();
}

/**
 * Enter for the chat composer. Runs from the editor's handleKeyDown so it comes after the slash menu and before the
 * editor keymaps; returns true when it handled the key.
 */
export function handleEnter(editor: Editor, event: KeyboardEvent, hooks: EnterHooks): boolean {
  if (event.key !== 'Enter' || event.altKey || event.isComposing) return false;
  const at = caret(editor.view);
  const action = enterAction({ shift: event.shiftKey, mod: event.ctrlKey || event.metaKey }, { codeBlock: at.codeBlock, listItem: !!at.item, fence: !!at.fence });
  switch (action) {
    case 'editor': return false;
    case 'send': hooks.send(); return true;
    case 'newLine': newLine(editor); return true;
    // Next item, numbered on; an empty item leaves the list. A new task item starts unchecked.
    // splitListItem declines an empty item at the top level, so that one is lifted out of the list instead.
    case 'listItem':
      if (!editor.commands.splitListItem(at.item!, at.item === 'taskItem' ? { checked: false } : {})) editor.commands.liftListItem(at.item!);
      return true;
    case 'codeLine': editor.view.dispatch(editor.state.tr.insertText('\n').scrollIntoView()); return true;
    case 'codeBlock': fenceToCodeBlock(editor, at.fence![1]); return true;
  }
}

/** Ctrl/Cmd+K: remove a link, link the selection, or insert a link at the caret. */
const LinkKey = Extension.create({
  name: 'composerLinkKey',
  addKeyboardShortcuts() {
    return {
      'Mod-k': ({ editor }) => {
        if (editor.isActive('link')) return editor.chain().extendMarkRange('link').unsetLink().run();
        const { from, to } = editor.state.selection;
        const selected = editor.state.doc.textBetween(from, to);
        const href = /^(https?:\/\/|mailto:)\S+$/.test(selected) ? selected : globalThis.prompt?.('Link URL', 'https://')?.trim();
        if (!href) return true;
        if (from === to) return editor.chain().insertContent({ type: 'text', text: href, marks: [{ type: 'link', attrs: { href } }] }).run();
        return editor.chain().setLink({ href }).run();
      },
    };
  },
});

/**
 * Pasted plain text is Markdown (the message is sent as Markdown): headings, lists, code and blank lines arrive as
 * blocks instead of one paragraph per line. Inside a code block ProseMirror pastes the text as is before asking here.
 */
const MarkdownPaste = Extension.create({
  name: 'composerMarkdownPaste',
  addProseMirrorPlugins() {
    return [new Plugin({
      key: new PluginKey('composerMarkdownPaste'),
      props: {
        // A pasted line joins the line at the caret; a pasted heading, list, quote or code block stays a block of its own.
        clipboardTextParser: (text, _$context, _plain, view) => {
          const content = view.state.schema.nodeFromJSON(markdownToDoc(text.replace(/\r\n?/g, '\n'))).content;
          const open = Slice.maxOpen(content);
          const line = (node: typeof content.firstChild) => node?.type.name === 'paragraph';
          return new Slice(content, line(content.firstChild) ? open.openStart : 0, line(content.lastChild) ? open.openEnd : 0);
        },
      },
    })];
  },
});

/** "- [ ] " and "- [x] ": the "- " already made a bullet item, so "[ ] " turns that item into a task item. */
const TaskFromBullet = Extension.create({
  name: 'composerTaskFromBullet',
  priority: 200,
  addInputRules() {
    return [new InputRule({
      find: /^\[([ xX]?)\]\s$/,
      handler: ({ state, range, match, chain }) => {
        const $from = state.doc.resolve(range.from);
        if ($from.depth < 2 || $from.node(-1).type.name !== 'listItem') return null;
        chain().deleteRange(range).clearNodes().wrapInList('taskList').updateAttributes('taskItem', { checked: match[1].toLowerCase() === 'x' }).run();
      },
    })];
  },
});

export const composerExtensions = (placeholder: () => string) => [
  StarterKit.configure({
    heading: { levels: [1, 2, 3, 4, 5, 6] },
    link: { openOnClick: false, autolink: true, linkOnPaste: true },
    underline: false,
    dropcursor: false,
  }),
  TaskList,
  TaskItem.configure({ nested: true }),
  MarkdownPaste,
  TaskFromBullet,
  LinkKey,
  Placeholder.configure({ placeholder: () => placeholder() }),
];
