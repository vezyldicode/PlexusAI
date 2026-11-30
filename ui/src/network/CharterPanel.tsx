import { useState } from 'react';
import { Maximize2, Minimize2 } from 'lucide-react';
import { api } from '../api.ts';
import type { Request } from '../types.ts';
import { Ic } from '../ui.tsx';
import { AcceptanceSection } from './AcceptanceSection.tsx';

const WIDTH = 320, WIDE = 560, MARGIN = 8;

/**
 * View and edit a Request's charter: what every agent of the Request reads as its end goal. Drawn in screen space (not
 * zoomed with the network), its right edge under `anchor.right`, kept inside `bounds` and scrolling inside itself.
 */
export function CharterPanel({ request, id, anchor, bounds, onClose, onSaved, onError }: {
  request: Request; id: string; anchor: { right: number; top: number }; bounds: { w: number; h: number };
  onClose: () => void; onSaved: () => void; onError: (e: string) => void;
}) {
  const [objective, setObjective] = useState(request.objective);
  const [brief, setBrief] = useState(request.brief);
  const [doneWhen, setDoneWhen] = useState(request.doneWhen.join('\n'));
  const [saving, setSaving] = useState(false);
  const [wide, setWide] = useState(false);
  const changed = objective !== request.objective || brief !== request.brief || doneWhen !== request.doneWhen.join('\n');
  const save = async () => {
    setSaving(true);
    try {
      await api('PATCH', `/api/requests/${request.id}`, { objective, brief, doneWhen: doneWhen.split('\n').map(s => s.trim()).filter(Boolean) });
      onSaved();
    } catch (e: any) { onError(e.message); }
    finally { setSaving(false); }
  };
  const width = Math.min(wide ? WIDE : WIDTH, bounds.w - 2 * MARGIN);
  const left = Math.max(MARGIN, Math.min(anchor.right - width, bounds.w - width - MARGIN));
  const top = Math.max(MARGIN, Math.min(anchor.top, bounds.h - 200));
  return (
    <div className="lane-charter" id={id} style={{ left, top, width, maxHeight: bounds.h - top - MARGIN }}
      onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
      <div className="lane-charter-body">
      <div className="lane-charter-head">
        <span>R{request.seq} charter</span>
        <span className="muted">{request.charterBy ? `by ${request.charterBy === 'user' ? 'you' : 'coordinator'}` : 'not written yet'}</span>
      </div>
      <label>Objective<textarea rows={wide ? 3 : 2} value={objective} onChange={e => setObjective(e.target.value)} placeholder="The end result this Request must reach" /></label>
      <label>Instructions<textarea rows={wide ? 6 : 3} value={brief} onChange={e => setBrief(e.target.value)} placeholder="Scope, constraints, how it fits the project" /></label>
      <label>Done when (one per line)<textarea rows={wide ? 6 : 3} value={doneWhen} onChange={e => setDoneWhen(e.target.value)} /></label>
      <div className="lane-charter-foot">
        <button className="primary" disabled={!changed || saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
      <AcceptanceSection request={request} onError={onError} />
      </div>
      <button className="icon-btn lane-charter-size" title={wide ? 'Narrow' : 'Expand'} aria-label={wide ? 'Narrow the charter' : 'Expand the charter'}
        onClick={() => setWide(w => !w)}><Ic i={wide ? Minimize2 : Maximize2} size={13} /></button>
    </div>
  );
}
