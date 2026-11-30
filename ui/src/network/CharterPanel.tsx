import { useState } from 'react';
import { api } from '../api.ts';
import type { Request } from '../types.ts';
import { AcceptanceSection } from './AcceptanceSection.tsx';

/** View and edit a Request's charter: what every agent of the Request reads as its end goal. */
export function CharterPanel({ request, id, onSaved, onError }: { request: Request; id: string; onSaved: () => void; onError: (e: string) => void }) {
  const [objective, setObjective] = useState(request.objective);
  const [brief, setBrief] = useState(request.brief);
  const [doneWhen, setDoneWhen] = useState(request.doneWhen.join('\n'));
  const [saving, setSaving] = useState(false);
  const changed = objective !== request.objective || brief !== request.brief || doneWhen !== request.doneWhen.join('\n');
  const save = async () => {
    setSaving(true);
    try {
      await api('PATCH', `/api/requests/${request.id}`, { objective, brief, doneWhen: doneWhen.split('\n').map(s => s.trim()).filter(Boolean) });
      onSaved();
    } catch (e: any) { onError(e.message); }
    finally { setSaving(false); }
  };
  return (
    <div className="lane-charter" id={id}>
      <div className="lane-charter-head">
        <span>R{request.seq} charter</span>
        <span className="muted">{request.charterBy ? `by ${request.charterBy === 'user' ? 'you' : 'coordinator'}` : 'not written yet'}</span>
      </div>
      <label>Objective<textarea rows={2} value={objective} onChange={e => setObjective(e.target.value)} placeholder="The end result this Request must reach" /></label>
      <label>Instructions<textarea rows={3} value={brief} onChange={e => setBrief(e.target.value)} placeholder="Scope, constraints, how it fits the project" /></label>
      <label>Done when (one per line)<textarea rows={3} value={doneWhen} onChange={e => setDoneWhen(e.target.value)} /></label>
      <div className="lane-charter-foot">
        <button className="primary" disabled={!changed || saving} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</button>
      </div>
      <AcceptanceSection request={request} onError={onError} />
    </div>
  );
}
