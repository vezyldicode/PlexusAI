import { useEffect, useState, type KeyboardEvent, type RefObject } from 'react';
import { chatCommands, type ChatCommand } from '../api.ts';
import { argumentSuggestions, matches, slashQuery, splitCommand, nextSelection } from './slash-menu-logic.ts';

const recentKey = 'plexus.chat.commands';

export function useSlashMenu(projectId: string, scope: 'coordinator' | 'agent', text: string, setText: (s: string) => void,
  box: RefObject<HTMLTextAreaElement | null>, ids: { id: string; label: string; kind: 'task' | 'request' }[]) {
  const [commands, setCommands] = useState<ChatCommand[]>([]);
  const [chip, setChip] = useState<ChatCommand | null>(null);
  const [cursor, setCursor] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [help, setHelp] = useState(false);
  const [selected, setSelected] = useState(0);
  const [recent, setRecent] = useState<string[]>(() => { try { const xs = JSON.parse(localStorage.getItem(recentKey) || '[]'); return Array.isArray(xs) ? xs.filter(x => typeof x === 'string') : []; } catch { return []; } });
  useEffect(() => { let alive = true; chatCommands(projectId, scope).then(xs => { if (alive) setCommands(xs); }).catch(() => {}); return () => { alive = false; }; }, [projectId, scope]);
  useEffect(() => setDismissed(false), [text]);
  const query = chip || dismissed || help ? null : slashQuery(text, cursor);
  const candidates = query !== null ? matches(commands, query, recent) : [];
  const args = chip && (chip.args === 'task' || chip.args === 'request') ? argumentSuggestions(ids, chip.args, text, dismissed) : [];
  const items = help ? matches(commands, '', recent).map(c => ({ id: c.name, label: `/${c.name}`, hint: c.argHint, description: c.description, kind: c.kind }))
    : query !== null ? candidates.map(c => ({ id: c.name, label: `/${c.name}`, hint: c.argHint, description: c.description, kind: c.kind }))
      : chip && args.length ? args.map(x => ({ id: x.id, label: x.id, hint: '', description: x.label, kind: chip.args! })) : [];
  const open = help || query !== null || !!(chip && args.length && cursor <= text.length);
  useEffect(() => setSelected(0), [query, chip?.name, text, help]);
  const remember = (name: string) => {
    const next = [name, ...recent.filter(x => x !== name)].slice(0, 10);
    setRecent(next); try { localStorage.setItem(recentKey, JSON.stringify(next)); } catch { /* private storage */ }
  };
  const choose = (index = selected) => {
    if (help || query !== null) {
      const command = commands.find(c => c.name === items[index]?.id);
      if (!command) return;
      setChip(command); setText(help ? '' : splitCommand(text)); setHelp(false); setDismissed(false); remember(command.name);
    } else if (items[index]) setText(items[index].id + ' ');
    requestAnimationFrame(() => { box.current?.focus(); box.current?.setSelectionRange(box.current.value.length, box.current.value.length); });
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); setSelected(i => nextSelection(i, items.length, e.key === 'ArrowDown' ? 1 : -1)); return true; }
      if (e.key === 'Escape') { e.preventDefault(); setHelp(false); setDismissed(true); return true; }
      if (e.key === 'Enter' && (!items.length || (chip && !text)) && !help) return false;
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); if (items.length) choose(); return true; }
    }
    if (chip && e.key === 'Backspace' && !text && e.currentTarget.selectionStart === 0) { e.preventDefault(); setChip(null); return true; }
    return false;
  };
  return { chip, setChip, commands, open, items, selected, choose, onKeyDown, onSelect: () => setCursor(box.current?.selectionStart ?? 0), showHelp: () => { setHelp(true); setDismissed(false); }, remember };
}

export function SlashMenu({ items, selected, choose }: { items: ReturnType<typeof useSlashMenu>['items']; selected: number; choose: (index: number) => void }) {
  return <div id="slash-commands" className="slash-menu" role="listbox" aria-label="Chat commands">
    {items.length ? items.map((item, i) => <div key={`${item.kind}-${item.id}`}>
      {(i === 0 || items[i - 1].kind !== item.kind) && <div className="slash-kind">{item.kind}</div>}
      <div id={`slash-option-${i}`} role="option" aria-selected={i === selected}
      className="slash-option" onMouseDown={e => e.preventDefault()} onClick={() => choose(i)}>
      <span className="slash-name">{item.label}</span><span className="slash-hint">{item.hint}</span><span className="slash-description">{item.description}</span>
      </div></div>) : <div className="slash-empty">No matching commands</div>}
  </div>;
}
