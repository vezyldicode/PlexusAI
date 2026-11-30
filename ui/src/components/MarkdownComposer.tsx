import { useRef, useState, type KeyboardEvent, type RefObject } from 'react';
import { formatEdit, inCodeFence, indentEdit, listEdit, type Edit } from './markdown-edit.ts';

/** Shared keyboard editing for both controlled chat textareas. A future command menu can handle keys first. */
export function useMarkdownComposer(box: RefObject<HTMLTextAreaElement | null>, setText: (text: string) => void, send: () => void,
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement>) => boolean) {
  const [preview, setPreview] = useState(false);
  const leaveOnTab = useRef(false);

  const apply = (area: HTMLTextAreaElement, change: Edit) => {
    area.setSelectionRange(change.start, change.end);
    // insertText participates in the browser's undo stack and fires an input event.
    if (!document.execCommand('insertText', false, change.text)) {
      area.setRangeText(change.text, change.start, change.end, 'end');
      area.dispatchEvent(new Event('input', { bubbles: true }));
    }
    setText(area.value);
    area.setSelectionRange(change.selectStart, change.selectEnd);
  };

  const handleKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.key === 'Process') return;
    if (onKeyDown?.(e) || e.defaultPrevented) return;
    const area = e.currentTarget;
    const { value, selectionStart: start, selectionEnd: end } = area;
    if (e.key === 'Escape') { leaveOnTab.current = true; return; }
    if (e.key === 'Tab') {
      if (leaveOnTab.current) { leaveOnTab.current = false; return; }
      e.preventDefault();
      apply(area, indentEdit(value, start, end, e.shiftKey));
      return;
    }
    leaveOnTab.current = false;
    if ((e.ctrlKey || e.metaKey) && !e.altKey && ['b', 'i', 'e', 'k'].includes(e.key.toLowerCase())) {
      e.preventDefault();
      apply(area, formatEdit(value, start, end, e.key.toLowerCase() as 'b' | 'i' | 'e' | 'k'));
      return;
    }
    if (e.key !== 'Enter') return;
    if (e.shiftKey) {
      const change = listEdit(value, start);
      if (change) { e.preventDefault(); apply(area, change); }
    } else if (!inCodeFence(value, start)) {
      e.preventDefault();
      send();
    }
  };

  return { preview, setPreview, handleKeyDown };
}
