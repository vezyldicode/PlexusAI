import { useEffect, useImperativeHandle, useRef, type RefObject } from 'react';
import { EditorContent, useEditor, type Editor } from '@tiptap/react';
import { composerExtensions, handleEnter } from './composer-extensions.ts';
import { docToMarkdown, markdownToDoc, type DocNode } from './markdown-doc.ts';

/** What the slash menu and the chat panel need from the composer. Text and caret are in plain-text characters. */
export interface ComposerBox {
  focus(): void;
  /** Focus with the caret at the end. */
  focusEnd(): void;
  /** Caret offset in the plain text of the message (blocks joined by "\n"). */
  cursor(): number;
}

interface Props {
  box: RefObject<ComposerBox | null>;
  /** The scrolling box: the composer grip sets its height. */
  area: RefObject<HTMLDivElement | null>;
  /** The message as Markdown; edits come back through onChange, also as Markdown. */
  value: string;
  onChange: (markdown: string) => void;
  onSend: () => void;
  placeholder?: string;
  /** Keys go here first (the slash menu); return true when handled. */
  onKeyDown?: (event: KeyboardEvent) => boolean;
  onCursor?: () => void;
  /** Files pasted into the message. */
  onFiles?: (files: File[]) => void;
  aria?: Record<string, string | boolean | undefined>;
}

/**
 * The chat message editor: Tiptap with Markdown input rules and shortcuts. Formatting shows as formatting, never as
 * Markdown marks; the message is stored, drafted and sent as Markdown.
 */
export function MarkdownEditor({ box, area, value, onChange, onSend, placeholder, onKeyDown, onCursor, onFiles, aria }: Props) {
  // The editor is created once; its handlers read the latest props through this ref.
  const live = useRef({ onChange, onSend, onKeyDown, onCursor, onFiles, placeholder });
  live.current = { onChange, onSend, onKeyDown, onCursor, onFiles, placeholder };
  const emitted = useRef(value);
  const editorRef = useRef<Editor | null>(null);

  const editor = useEditor({
    extensions: composerExtensions(() => live.current.placeholder ?? ''),
    content: markdownToDoc(value) as object,
    immediatelyRender: true,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { class: 'composer-editor', spellcheck: 'false', autocorrect: 'off', autocapitalize: 'off', 'aria-multiline': 'true' },
      handleKeyDown: (_view, event): boolean => {
        if (live.current.onKeyDown?.(event) || event.defaultPrevented) return true;
        return editorRef.current ? handleEnter(editorRef.current, event, { send: () => live.current.onSend() }) : false;
      },
      handlePaste: (_view, event) => {
        const files = Array.from(event.clipboardData?.files ?? []);
        if (!files.length || !live.current.onFiles) return false;
        live.current.onFiles(files);
        return true;
      },
      // Dropped files belong to the composer (it uploads them); the editor must not insert anything for them.
      handleDrop: (_view, event) => !!(event as DragEvent).dataTransfer?.files.length,
    },
    onUpdate: ({ editor }) => {
      const md = docToMarkdown(editor.getJSON() as DocNode);
      emitted.current = md;
      live.current.onChange(md);
      live.current.onCursor?.();
    },
    onSelectionUpdate: () => live.current.onCursor?.(),
  });
  editorRef.current = editor;

  // Text set from outside (send clears it, the slash menu rewrites it, a draft loads): load it into the editor.
  useEffect(() => {
    if (!editor || value === emitted.current) return;
    emitted.current = value;
    editor.commands.setContent(markdownToDoc(value) as object, { emitUpdate: false });
    live.current.onCursor?.();
  }, [editor, value]);

  useEffect(() => {
    const dom = editor?.view.dom;
    if (!dom) return;
    for (const [k, v] of Object.entries(aria ?? {})) {
      if (v === undefined) dom.removeAttribute(k);
      else dom.setAttribute(k, String(v));
    }
  });

  useImperativeHandle(box, () => ({
    focus: () => { editor?.commands.focus(); },
    focusEnd: () => { editor?.commands.focus('end'); },
    cursor: () => editor ? editor.state.doc.textBetween(0, editor.state.selection.from, '\n').length : 0,
  }), [editor]);

  return <div className="composer-area" ref={area} onClick={e => { if (e.target === e.currentTarget) editor?.commands.focus('end'); }}>
    <EditorContent editor={editor} />
  </div>;
}
