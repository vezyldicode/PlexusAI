import { useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { api } from '../api.ts';
import type { Project } from '../types.ts';
import { removeProjectDrafts } from '../drafts.ts';
import { Ic } from '../ui.tsx';

export function RemoveProjectDialog({ project, onClose, onRemoved }: { project: Project; onClose: () => void; onRemoved: () => void }) {
  const [allData, setAllData] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [left, setLeft] = useState<string[] | null>(null);
  const close = () => { if (!busy) { if (left) onRemoved(); onClose(); } };
  const remove = async () => {
    setBusy(true); setError('');
    try {
      const result = await api<{ drafts: string[]; left: { path: string; error: string }[] }>('DELETE', `/api/projects/${project.id}${allData ? '?allData=true' : ''}`);
      if (allData) removeProjectDrafts(project.id, result.drafts);
      if (result.left.length) setLeft(result.left.map(x => `${x.path}: ${x.error}`));
      else { onRemoved(); onClose(); }
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  };
  return createPortal(<div className="backdrop" onClick={close}>
    <div className="dialog" role="dialog" aria-modal="true" aria-label="Remove project" aria-busy={busy} style={{ maxHeight: '85vh', overflowY: 'auto' }}
      onClick={e => e.stopPropagation()} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); close(); } }}>
      <div className="dialog-head">
        <h2>{left ? `${project.name} was removed` : `Remove ${project.name}`}</h2>
        <button className="icon-btn" disabled={busy} onClick={close} title="Close"><Ic i={X} /></button>
      </div>
      {left ? <>
        <p className="removal-note">Some Plexus data could not be deleted</p>
        <ul className="removal-left">{left.map(path => <li key={path} className="mono">{path}</li>)}</ul>
        <div className="row end"><button autoFocus onClick={close}>Close</button></div>
      </> : <>
        <p className="removal-note">Your own files stay in <span className="mono">{project.path}</span></p>
        <div className="removal-options" role="radiogroup" aria-label="What to delete">
          <label className={`removal-option ${allData ? '' : 'on'}`}>
            <input type="radio" name="removal" checked={!allData} onChange={() => setAllData(false)} disabled={busy} autoFocus aria-describedby="removal-basic" />
            <span>
              <span className="removal-title">Remove from Plexus</span>
              <span className="removal-desc" id="removal-basic">Deletes chats, tasks, history and attached files. Logs, worktrees, .plexus memory and Plexus branches stay on disk.</span>
            </span>
          </label>
          <label className={`removal-option danger ${allData ? 'on' : ''}`}>
            <input type="radio" name="removal" checked={allData} onChange={() => setAllData(true)} disabled={busy} aria-describedby="removal-all" />
            <span>
              <span className="removal-title">Remove and delete all Plexus data</span>
              <span className="removal-desc" id="removal-all">Also deletes logs, worktrees, .plexus and .swarm memory, CLI conversations, drafts and Plexus branches. A branch that is checked out is kept.</span>
            </span>
          </label>
        </div>
        {allData && <div className="callout warn" role="note">Agent work that is not merged yet is lost for good.</div>}
        {error && <div className="callout warn" role="alert">{error}</div>}
        <div className="row end">
          <button disabled={busy} onClick={close}>Cancel</button>
          <button className={allData ? 'danger' : 'primary'} disabled={busy} onClick={() => void remove()}>{busy ? 'Removing…' : allData ? 'Delete all data' : 'Remove'}</button>
        </div>
      </>}
    </div>
  </div>, document.body);
}
