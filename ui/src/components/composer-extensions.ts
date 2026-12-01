import { Extension, InputRule, type Editor } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TaskItem, TaskList } from '@tiptap/extension-list';
import { Placeholder } from '@tiptap/extensions';
import type { EditorView } from '@tiptap/pm/view';
import { enterAction, FENCE } from './markdown-doc.ts';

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
    case 'hardBreak': editor.commands.setHardBreak(); return true;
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
  TaskFromBullet,
  LinkKey,
  Placeholder.configure({ placeholder: () => placeholder() }),
];
