import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { effortChange, keyNotch, trackFraction, type EffortNotch } from './picker-logic.ts';

/**
 * Effort as a stepless track: the thumb follows the pointer freely and one label shows the effort nearest to it; on
 * release it settles on that effort. The default effort clears the override. `stored` is the explicit value saved
 * now (undefined when inherited); `unsupported` is a stored value the model does not take.
 */
export function EffortSlider({ notches, index, stored, unsupported, disabled, onEffort }: {
  notches: EffortNotch[]; index: number; stored: string | undefined; unsupported?: string | null; disabled?: boolean;
  onEffort: (e: string | undefined) => void;
}) {
  const track = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<number | null>(null);
  // The effort just chosen, shown until the saved value comes back as `index`, so the thumb never slides back first.
  const [pending, setPending] = useState<number | null>(null);
  useEffect(() => setPending(null), [index]);
  const n = notches.length;
  const steps = Math.max(n - 1, 1);
  const settled = pending ?? index;
  const pos = drag ?? settled / steps;
  const shown = Math.round(pos * steps);
  const current = notches[shown];
  const commit = (i: number) => {
    const c = effortChange(notches[i], stored, disabled);
    if (c) { setPending(i); onEffort(c.value); } else setPending(null);
  };
  const at = (x: number) => { const r = track.current!.getBoundingClientRect(); return trackFraction(x, r.left, r.width); };
  const warn = unsupported ? `${unsupported} is not available for this model and is ignored` : undefined;
  return (
    <div className={`effort${unsupported ? ' warn' : ''}${drag !== null ? ' dragging' : ''}`} style={{ '--p': pos } as CSSProperties}
      role="slider" tabIndex={disabled ? -1 : 0} aria-disabled={disabled || undefined} aria-label="Reasoning effort"
      aria-valuemin={0} aria-valuemax={n - 1} aria-valuenow={shown}
      aria-valuetext={`${current?.label}${current?.isDefault ? ' (default)' : ''}${warn ? ` (${warn})` : ''}`} title={warn}
      onPointerDown={e => { if (disabled || e.button !== 0) return; e.currentTarget.setPointerCapture(e.pointerId); setDrag(at(e.clientX)); }}
      onPointerMove={e => { if (drag !== null) setDrag(at(e.clientX)); }}
      onPointerUp={e => { if (drag === null) return; const i = Math.round(at(e.clientX) * steps); commit(i); setDrag(null); }}
      onPointerCancel={() => setDrag(null)}
      onKeyDown={e => {
        const next = disabled ? null : keyNotch(e.key, settled, n);
        if (next === null) return;
        e.preventDefault();
        commit(next);
      }}>
      <div ref={track} className="effort-track" aria-hidden>
        <span className="effort-fill" />
        <span className="effort-thumb" />
      </div>
      <span className="effort-value" aria-hidden title={current?.isDefault ? 'Default for this model' : undefined}>
        {current?.label}{current?.isDefault && <span className="me-default">default</span>}
      </span>
    </div>
  );
}
