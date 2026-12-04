import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { Ic } from '../ui.tsx';
import { nextSelection } from './slash-menu-logic.ts';
import { dropdownPosition } from './picker-logic.ts';

export interface Choice {
  label: string;
  group?: string;
  icon?: ReactNode;
  isDefault?: boolean;
  title?: string;
}

function content(choice: Choice) {
  return <>{choice.icon}<span>{choice.label}</span>{choice.isDefault && <small className="me-default">default</small>}</>;
}

/**
 * A picker row whose options drop down under its button (fixed, so a scrolling or clipped panel does not cut them),
 * kept inside the viewport.
 */
export function ChoiceList({ label, choices, selected, onChoose }: {
  label: string; choices: Choice[]; selected: number; onChoose: (index: number) => void;
}) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const [place, setPlace] = useState<CSSProperties | null>(null);
  const open = active !== null;
  useLayoutEffect(() => {
    if (!open) { setPlace(null); return; }
    const button = root.current?.querySelector('button'), el = list.current;
    if (!button || !el) return;
    // Follow the button while open: the picker can move under it (the network pans and zooms), and a fixed list
    // would otherwise stay where it first opened.
    const natural = el.offsetWidth;
    let last = '', frame = 0;
    const follow = () => {
      const b = button.getBoundingClientRect();
      const key = `${b.left},${b.top},${b.width},${b.height},${innerWidth},${innerHeight}`;
      if (key !== last) {
        last = key;
        const p = dropdownPosition({
          left: b.left, top: b.top, bottom: b.bottom, buttonWidth: b.width,
          width: natural, height: el.scrollHeight + 2, vw: innerWidth, vh: innerHeight,
        });
        setPlace({ left: p.left, top: p.top, width: p.width, maxHeight: p.maxHeight });
      }
      frame = requestAnimationFrame(follow);
    };
    follow();
    return () => cancelAnimationFrame(frame);
  }, [open, choices.length]);
  useEffect(() => {
    if (!open) return;
    const close = () => setActive(null);
    const outside = (e: PointerEvent) => { if (!root.current?.contains(e.target as Node)) close(); };
    const scrolled = (e: Event) => { if (!list.current?.contains(e.target as Node)) close(); };
    document.addEventListener('pointerdown', outside);
    addEventListener('resize', close);
    addEventListener('scroll', scrolled, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      removeEventListener('resize', close);
      removeEventListener('scroll', scrolled, true);
    };
  }, [open]);
  useEffect(() => {
    // Scroll only the list itself: scrolling the picker behind it would close the list.
    const l = list.current, el = active !== null ? document.getElementById(`${id}-${active}`) : null;
    if (!l || !el) return;
    if (el.offsetTop < l.scrollTop) l.scrollTop = el.offsetTop - 4;
    else if (el.offsetTop + el.offsetHeight > l.scrollTop + l.clientHeight) l.scrollTop = el.offsetTop + el.offsetHeight - l.clientHeight + 4;
  }, [id, active, place]);
  const choose = (index: number) => { setActive(null); onChoose(index); };
  return <div ref={root} className="me-choice">
    <button type="button" role="combobox" aria-label={`${label}: ${choices[selected]?.label ?? ''}`} aria-expanded={open}
      aria-haspopup="listbox" aria-controls={id} aria-activedescendant={open ? `${id}-${active}` : undefined}
      onBlur={() => setActive(null)} onClick={() => setActive(open ? null : Math.max(0, selected))}
      onKeyDown={e => {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          setActive(active === null ? Math.max(0, selected) : nextSelection(active, choices.length, e.key === 'ArrowDown' ? 1 : -1));
        } else if (open && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault(); choose(active);
        } else if (open && e.key === 'Escape') {
          e.preventDefault(); e.stopPropagation(); setActive(null);
        }
      }}>{choices[selected] && content(choices[selected])}<Ic i={ChevronDown} size={14} /></button>
    {open && <div ref={list} id={id} className="me-options" role="listbox" aria-label={label}
      style={place ?? { visibility: 'hidden' }} onMouseDown={e => e.preventDefault()}>
      {choices.map((choice, i) => <div key={i} role="presentation">
        {choice.group && choices[i - 1]?.group !== choice.group && <div aria-hidden className="me-group">{choice.group}</div>}
        <div id={`${id}-${i}`} role="option" aria-selected={selected === i} data-active={active === i}
          aria-label={[choice.group, choice.label, choice.isDefault && 'default', choice.title].filter(Boolean).join(' · ')}
          title={choice.title} onClick={() => choose(i)}>{content(choice)}</div>
      </div>)}
    </div>}
  </div>;
}
