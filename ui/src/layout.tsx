// Shell plumbing: state kept across reloads, media queries, and the drag handle that resizes the side panels.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { readDraft, saveDraft } from './drafts.ts';

const read = (k: string) => { try { return localStorage.getItem(k); } catch { return null; } };
const write = (k: string, v: string) => { try { localStorage.setItem(k, v); } catch { /* ignore */ } };

/** useState that survives a reload. Values are JSON. */
export function useStored<T>(key: string, init: T): [T, (v: T | ((p: T) => T)) => void] {
  const [v, setV] = useState<T>(() => {
    const raw = read(key);
    if (raw == null) return init;
    try { return JSON.parse(raw) as T; } catch { return init; }
  });
  useEffect(() => { write(key, JSON.stringify(v)); }, [key, v]);
  return [v, setV];
}

/** Text state for a chat composer that starts from the saved draft and keeps it up to date. Remount per scope. */
export function useDraft(scope: string | null): [string, (text: string) => void] {
  const [text, setText] = useState(() => readDraft(scope));
  useEffect(() => saveDraft(scope, text), [scope, text]);
  return [text, setText];
}

export function useMedia(query: string): boolean {
  const [m, setM] = useState(() => matchMedia(query).matches);
  useEffect(() => {
    const mq = matchMedia(query);
    const on = () => setM(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return m;
}

export const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/**
 * Vertical drag handle on the edge of a side panel. `side` is the edge the handle sits on:
 * a left sidebar has its handle on the right edge and grows when dragged right, a right panel the opposite.
 * Double-click resets to the default width.
 */
export function Resizer({ side, width, min, max, onWidth, onReset, label }: {
  side: 'left' | 'right'; width: number; min: number; max: number; onWidth: (w: number) => void; onReset: () => void; label: string;
}) {
  const start = useRef<{ x: number; w: number } | null>(null);
  const [drag, setDrag] = useState(false);
  const move = useCallback((e: PointerEvent) => {
    if (!start.current) return;
    const dx = e.clientX - start.current.x;
    onWidth(clamp(Math.round(start.current.w + (side === 'right' ? dx : -dx)), min, max));
  }, [side, min, max, onWidth]);
  const up = useCallback(() => {
    start.current = null; setDrag(false);
    document.body.classList.remove('resizing');
    removeEventListener('pointermove', move); removeEventListener('pointerup', up);
  }, [move]);
  useEffect(() => up, [up]);
  return (
    <div className={`resizer on-${side} ${drag ? 'drag' : ''}`} role="separator" aria-orientation="vertical" aria-label={label}
      aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} tabIndex={0} title={`${label}. Double-click to reset`}
      onPointerDown={e => {
        e.preventDefault();
        // Start from the width on screen, which can be less than the stored one in a small window.
        const shown = e.currentTarget.parentElement?.getBoundingClientRect().width;
        start.current = { x: e.clientX, w: Math.round(shown ?? width) }; setDrag(true);
        document.body.classList.add('resizing');
        addEventListener('pointermove', move); addEventListener('pointerup', up);
      }}
      onDoubleClick={onReset}
      onKeyDown={e => {
        const step = e.shiftKey ? 48 : 16;
        const grow = side === 'right' ? 'ArrowRight' : 'ArrowLeft', shrink = side === 'right' ? 'ArrowLeft' : 'ArrowRight';
        if (e.key === grow) { e.preventDefault(); onWidth(clamp(width + step, min, max)); }
        if (e.key === shrink) { e.preventDefault(); onWidth(clamp(width - step, min, max)); }
      }} />
  );
}

export const COMPOSER_MIN = 56;
/** The composer may take at most 480px or 60% of the window, whichever is smaller. */
export const composerMax = (viewport: number) => Math.max(COMPOSER_MIN, Math.min(480, Math.round(viewport * 0.6)));

/**
 * Horizontal handle on the top edge of a chat composer: dragging up makes the message box taller.
 * The height is shared by every chat and kept across reloads; double-click returns to the default.
 */
export function ComposerGrip({ box }: { box: RefObject<HTMLElement | null> }) {
  const [height, setHeight] = useStored<number | null>('plexus.composer.h', null);
  const start = useRef<{ y: number; h: number } | null>(null);
  const [drag, setDrag] = useState(false);
  const set = useCallback((h: number) => setHeight(clamp(Math.round(h), COMPOSER_MIN, composerMax(innerHeight))), [setHeight]);
  // Apply the stored height, clamped again in case the window is now smaller.
  useEffect(() => {
    const el = box.current;
    // The box grows with its content up to its CSS max-height; a dragged height fixes both.
    const px = height == null ? '' : `${clamp(height, COMPOSER_MIN, composerMax(innerHeight))}px`;
    if (el) { el.style.height = px; el.style.maxHeight = px; }
  }, [box, height]);
  const move = useCallback((e: PointerEvent) => { if (start.current) set(start.current.h + start.current.y - e.clientY); }, [set]);
  const up = useCallback(() => {
    start.current = null; setDrag(false);
    document.body.classList.remove('resizing-rows');
    removeEventListener('pointermove', move); removeEventListener('pointerup', up);
  }, [move]);
  useEffect(() => up, [up]);
  const now = () => box.current?.getBoundingClientRect().height ?? height ?? COMPOSER_MIN;
  return (
    <div className={`composer-grip ${drag ? 'drag' : ''}`} role="separator" aria-orientation="horizontal" aria-label="Message box height"
      aria-valuemin={COMPOSER_MIN} aria-valuemax={composerMax(innerHeight)} aria-valuenow={Math.round(now())} tabIndex={0} title="Drag to resize. Double-click to reset"
      onPointerDown={e => {
        e.preventDefault();
        start.current = { y: e.clientY, h: now() }; setDrag(true);
        document.body.classList.add('resizing-rows');
        addEventListener('pointermove', move); addEventListener('pointerup', up);
      }}
      onDoubleClick={() => setHeight(null)}
      onKeyDown={e => {
        const step = e.shiftKey ? 48 : 16;
        if (e.key === 'ArrowUp') { e.preventDefault(); set(now() + step); }
        if (e.key === 'ArrowDown') { e.preventDefault(); set(now() - step); }
      }} />
  );
}
