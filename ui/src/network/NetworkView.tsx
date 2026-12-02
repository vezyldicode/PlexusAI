import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight, CircleCheck, Eye, EyeOff, Maximize2, MessageSquare, MessageSquarePlus, Minus, Plus, ShieldCheck, Target } from 'lucide-react';
import { api, markRequestDone, timeAgo, verifyRequest } from '../api.ts';
import type { LogLine, ProjectDetail } from '../store.ts';
import type { Account, ChatSession, Provider, Request, Role, Task } from '../types.ts';
import { Dot, Ic, label, Tokens } from '../ui.tsx';
import { COORD_H, COORD_W, COORDINATOR, layout, NODE_H, NODE_W, originOf, type NodeBox } from './layout.ts';
import { EffortSelect, ModelDatalist, shownModel, useModels } from '../models.tsx';
import { modelLabel } from '../settings.tsx';
import { requestDrop } from './drop.ts';
import { CharterPanel } from './CharterPanel.tsx';
import { acceptanceActions } from './acceptance.ts';
import { placeCard } from './hover.ts';

interface Props {
  detail: ProjectDetail;
  requests: Request[];
  sessions: ChatSession[];
  onSession: (id: string) => void;
  createSession: (requestId: string) => Promise<ChatSession>;
  accounts: Account[];
  lastLine: Record<string, LogLine>;
  thinking: string | null;
  active: string;
  onOpen: (id: string) => void;
  onError: (e: string) => void;
  reload: () => void;
}

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function NetworkView({ detail, requests, sessions, onSession, createSession, accounts, lastLine, thinking, active, onOpen, onError, reload }: Props) {
  const [showFinished, setShowFinished] = useState(() => localStorage.getItem('plexus.net.finished') !== '0');
  const [collapsedRequests, setCollapsedRequests] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [fontsReady, setFontsReady] = useState(false);
  useEffect(() => { let live = true; void document.fonts.ready.then(() => { if (live) setFontsReady(true); }); return () => { live = false; }; }, []);
  const measureTitle = useMemo(() => {
    const ctx = document.createElement('canvas').getContext('2d');
    if (ctx) ctx.font = `400 12px ${getComputedStyle(document.body).fontFamily}`;
    return (title: string) => ctx?.measureText(title).width ?? [...title].length * 8;
  }, [fontsReady]);
  const [dragged, setDragged] = useState<string | null>(null);
  // "From chat" shows while a task with a Request is dragged, as the place to clear it.
  const clearing = !!dragged && !!detail.tasks.find(t => t.id === dragged)?.requestId;
  const g = useMemo(() => layout(detail.tasks, showFinished, requests, collapsedRequests, measureTitle, clearing), [detail.tasks, showFinished, requests, collapsedRequests, measureTitle, clearing]);
  const [sessionMenu, setSessionMenu] = useState<string | null>(null);
  const [creatingChat, setCreatingChat] = useState<string | null>(null);
  const openSession = (id: string) => { setSessionMenu(null); onSession(id); onOpen(COORDINATOR); };
  const newChat = async (requestId: string) => {
    if (creatingChat) return;
    setCreatingChat(requestId);
    try {
      const session = await createSession(requestId);
      openSession(session.id);
    } catch (e: any) { onError(e.message); }
    finally { setCreatingChat(null); }
  };
  const [acting, setActing] = useState<string | null>(null);
  const requestAction = (requestId: string, action: () => Promise<unknown>) => {
    setActing(requestId);
    action().then(reload).catch(e => onError(e.message)).finally(() => setActing(null));
  };
  const [overLane, setOverLane] = useState<string | null>(null);
  const dropTarget = (laneRequestId?: string | null) => {
    const task = detail.tasks.find(t => t.id === dragged);
    return task?.adhoc ? requestDrop(task.requestId, laneRequestId) : undefined;
  };
  const laneDrag = (laneId: string, laneRequestId?: string) => ({
    onDragOver: (e: React.DragEvent) => { if (dropTarget(laneId === 'chat' ? null : laneRequestId) !== undefined) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; setOverLane(laneId); } },
    onDragLeave: (e: React.DragEvent) => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setOverLane(null); },
    onDrop: (e: React.DragEvent) => {
      const destination = dropTarget(laneId === 'chat' ? null : laneRequestId);
      if (destination === undefined || !dragged) return;
      e.preventDefault();
      setOverLane(null); setDragged(null);
      api('PATCH', `/api/tasks/${dragged}`, { requestId: destination }).then(reload).catch(err => onError(err.message));
    },
  });
  const [roles, setRoles] = useState<Role[]>([]);
  useEffect(() => { api<Role[]>('GET', '/api/roles').then(setRoles).catch(() => {}); }, []);
  const roleOf = (t: Task) => roles.find(r => r.name === t.role);
  const accountOf = (t: Task) => accounts.find(a => a.id === (t.accountId ?? t.lastAccountId));
  // Not started yet: the role's first preferred provider that has a usable account, else any enabled account's provider.
  const providerOf = (t: Task): Provider => {
    const a = accountOf(t);
    if (a) return a.provider;
    const usable = new Set(accounts.filter(x => x.enabled).map(x => x.provider));
    return roleOf(t)?.providers.find(p => usable.has(p)) ?? accounts.find(x => x.enabled)?.provider ?? roleOf(t)?.providers[0] ?? 'claude';
  };
  const catalog = useModels();
  // What the daemon says the task runs with (its override, the coordinator's for single-agent work, the role's, or what the CLI reported).
  const modelOf = (t: Task) => { const info = detail.models?.[t.id]; const m = shownModel(info).model; return m ? modelLabel(catalog, info!.provider, m) : ''; };
  const effortOf = (t: Task) => shownModel(detail.models?.[t.id]).effort ?? '';

  // ---- pan & zoom
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState({ x: 24, y: 24, k: 1 });
  const fitted = useRef<string | null>(null);
  const fit = () => {
    const el = box.current;
    if (!el) return;
    const pad = 48;
    const w = g.width + pad * 2, h = g.height + pad * 2;
    // Fit when the graph is small enough to stay readable; otherwise keep 60 % and anchor to the top left.
    const k = Math.min(1, Math.max(0.8, Math.min(el.clientWidth / w, el.clientHeight / h)));
    const fitsX = g.width * k + pad * 2 <= el.clientWidth, fitsY = g.height * k + pad * 2 <= el.clientHeight;
    setView({ k, x: fitsX ? (el.clientWidth - g.width * k) / 2 : pad, y: fitsY ? (el.clientHeight - g.height * k) / 2 : pad });
  };
  useEffect(() => {
    // Fit once per project; resizing below preserves the user's pan and zoom.
    const key = detail.project.id;
    if (fitted.current !== key) { fitted.current = key; fit(); }
  }, [detail.project.id, g.width, g.height]);

  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    let width = el.clientWidth, height = el.clientHeight;
    const observer = new ResizeObserver(() => {
      const dx = (el.clientWidth - width) / 2, dy = (el.clientHeight - height) / 2;
      width = el.clientWidth; height = el.clientHeight;
      // Keep the same graph point at the viewport center when either side panel changes size.
      if (dx || dy) setView(v => ({ ...v, x: v.x + dx, y: v.y + dy }));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      if (e.target instanceof Element && e.target.closest('.lane-charter')) return;
      e.preventDefault();
      const r = el.getBoundingClientRect();
      const px = e.clientX - r.left, py = e.clientY - r.top;
      setView(v => {
        const k = Math.min(1.6, Math.max(0.3, v.k * Math.exp(-e.deltaY * 0.0015)));
        return { k, x: px - ((px - v.x) * k) / v.k, y: py - ((py - v.y) * k) / v.k };
      });
    };
    el.addEventListener('wheel', wheel, { passive: false });
    return () => el.removeEventListener('wheel', wheel);
  }, []);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);
  const zoomBy = (f: number) => {
    const el = box.current!;
    const cx = el.clientWidth / 2, cy = el.clientHeight / 2;
    setView(v => { const k = Math.min(1.6, Math.max(0.3, v.k * f)); return { k, x: cx - ((cx - v.x) * k) / v.k, y: cy - ((cy - v.y) * k) / v.k }; });
  };

  // ---- hover card & model popover
  const [hover, setHover] = useState<NodeBox | null>(null);
  const [edit, setEdit] = useState<{ n: NodeBox; provider: Provider; model: string; effort: string } | null>(null);
  const editFor = (n: NodeBox, provider: Provider) => ({ n, provider, model: n.task.models?.[provider] ?? '', effort: n.task.efforts?.[provider] ?? '' });
  /** What an empty field means: what the task resolves to on its own provider, else the role's setting. */
  const inheritedOf = (e: { n: NodeBox; provider: Provider }): { model?: string; effort?: string } => {
    const info = detail.models?.[e.n.task.id], role = roleOf(e.n.task);
    if (info?.provider !== e.provider) return { model: role?.models[e.provider], effort: role?.efforts?.[e.provider] };
    return { model: (info.modelFrom !== 'task' && info.model) || undefined, effort: (info.effortFrom !== 'task' && info.effort) || undefined };
  };
  const saveModel = () => {
    if (!edit) return;
    const t = edit.n.task;
    const models = { ...t.models, [edit.provider]: edit.model.trim() || undefined };
    const efforts = { ...t.efforts, [edit.provider]: edit.effort || undefined };
    api('PATCH', `/api/tasks/${t.id}`, { models, efforts }).then(() => { setEdit(null); reload(); }).catch(e => onError(e.message));
  };
  const screen = (x: number, y: number) => ({ left: view.x + x * view.k, top: view.y + y * view.k });
  // The hover card is measured once rendered, then put on the side of the node with the most room.
  const card = useRef<HTMLDivElement>(null);
  const [hoverPos, setHoverPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = card.current, net = box.current;
    if (!hover || !el || !net) { setHoverPos(null); return; }
    const p = screen(hover.x, hover.y);
    const { left, top } = placeCard({ x: p.left, y: p.top, w: NODE_W * view.k, h: NODE_H * view.k }, { w: el.offsetWidth, h: el.offsetHeight },
      { w: net.clientWidth, h: net.clientHeight });
    setHoverPos(pos => pos?.left === left && pos.top === top ? pos : { left, top });
  }, [hover, view, edit, lastLine]);

  const animate = !reducedMotion();
  const running = detail.tasks.filter(t => t.status === 'running').length;
  const coordState = thinking ? 'running' : detail.project.status === 'running' ? 'ok' : 'idle';

  return (
    <div className="net" ref={box}
      onPointerDown={e => {
        if ((e.target as HTMLElement).closest('.node, .lane-title, .lane-charter, .net-tools, .popover')) return;
        setSessionMenu(null);
        drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y };
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        setEdit(null);
      }}
      onPointerMove={e => { const d = drag.current; if (d) setView(v => ({ ...v, x: d.vx + e.clientX - d.x, y: d.vy + e.clientY - d.y })); }}
      onPointerUp={() => { drag.current = null; }}>

      <div className="net-world" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
        <svg className="net-edges" width={g.width + 64} height={g.height + 64} aria-hidden>
          {g.lanes.map(l => <rect key={l.id} className={`lane-bg ${l.running ? 'live' : ''}`} x={l.x - 12} y={l.y - 4} width={l.w + 24} height={l.h + 16} rx={14} />)}
          {g.edges.map(e => (
            <g key={e.id} className={`edge e-${e.kind} ${e.live ? 'live' : ''} ${active === e.to || active === e.from ? 'sel' : ''}`}>
              <path d={e.d} />
              {e.live && animate && (
                <circle r={3} className="signal">
                  <animateMotion dur="1.8s" repeatCount="indefinite" path={e.d} keyPoints="0;1" keyTimes="0;1" calcMode="linear" />
                </circle>
              )}
            </g>
          ))}
        </svg>

        {g.lanes.map(l => <div key={l.id} className={`lane-drop ${overLane === l.id ? 'target' : ''}`}
          style={{ left: l.x - 12, top: l.y - 4, width: l.w + 24, height: l.h + 16, pointerEvents: dragged ? 'auto' : 'none' }} {...laneDrag(l.id, l.requestId)} />)}

        {g.lanes.map(l => (
          <div key={l.id} className={`lane-title ${sessionMenu === l.id || sessionMenu === `charter:${l.id}` ? 'menu-open' : ''} ${overLane === l.id ? 'target' : ''}`} style={{ left: l.x, top: l.y, width: l.w }} {...laneDrag(l.id, l.requestId)}
            onBlur={e => { if (!e.currentTarget.contains(e.relatedTarget as Node) && !(e.relatedTarget as Element | null)?.closest('.lane-charter')) setSessionMenu(null); }}
            onKeyDown={e => { if (e.key === 'Escape') { setSessionMenu(null); e.currentTarget.querySelector<HTMLButtonElement>('.lane-chats-toggle')?.focus(); } }}>
            {l.requestId ? <button className="lane-name lane-toggle" title={l.title} aria-expanded={!l.collapsed} onClick={() => setCollapsedRequests(prev => {
              const next = new Map(prev);
              next.set(l.requestId!, !l.collapsed);
              return next;
            })}><Ic i={ChevronRight} size={14} />{l.stage && <span className={`dot stage-dot st-${l.stage.key}`} role="img" aria-label={l.stage.label} title={l.stage.label} />}<span>{l.title}</span></button> : <><span className="lane-name">{l.title}</span><span className="lane-meta num">{l.done}/{l.total}</span></>}
            {l.requestId && (() => {
              const r = requests.find(x => x.id === l.requestId);
              const can = r && acceptanceActions(r);
              return <>
              <span className="lane-actions">
                {/* Charter, Verify and Done only on an expanded Request. */}
                {!l.collapsed && r && <>
                  <button className={`icon-btn ${r.objective ? '' : 'faint'}`} title="Request charter: objective and instructions" aria-label={`Charter of ${l.title}`}
                    aria-expanded={sessionMenu === `charter:${l.id}`} aria-controls={`charter-${l.id}`}
                    onClick={() => setSessionMenu(id => id === `charter:${l.id}` ? null : `charter:${l.id}`)}><Ic i={Target} size={14} /></button>
                  {can?.verify && <button className={`icon-btn ${can.verifying ? 'busy' : ''}`} title={can.verifying ? 'Verifying…' : 'Verify this Request against its charter'}
                    aria-label={can.verifying ? `Verifying ${l.title}` : `Verify ${l.title}`} disabled={can.verifying || acting === r.id}
                    onClick={() => requestAction(r.id, () => verifyRequest(r.id))}><Ic i={ShieldCheck} size={14} /></button>}
                  {can?.done && <button className="icon-btn" title="Mark done: accept this Request without verification" aria-label={`Mark ${l.title} done`} disabled={acting === r.id}
                    onClick={() => requestAction(r.id, () => markRequestDone(r.id))}><Ic i={CircleCheck} size={14} /></button>}
                </>}
                <button className="icon-btn lane-chats-toggle" title="Chats for this Request" aria-label={`Chats for ${l.title}`} aria-expanded={sessionMenu === l.id} aria-controls={`chats-${l.id}`}
                  onClick={() => setSessionMenu(id => id === l.id ? null : l.id)}><Ic i={MessageSquare} size={14} /></button>
                <button className="icon-btn" title="New chat for this Request" aria-label={`New chat for ${l.title}`} disabled={!!creatingChat}
                  onClick={() => void newChat(l.requestId!)}><Ic i={MessageSquarePlus} size={14} /></button>
              </span>
              {sessionMenu === l.id && <div className="lane-session-menu" id={`chats-${l.id}`}>
                {(() => {
                  const related = sessions.filter(s => s.requestId === l.requestId || detail.tasks.some(t => t.requestId === l.requestId && t.originSessionId === s.id));
                  return related.length ? related.map(s => <button key={s.id} title={s.title || 'New chat'} onClick={() => openSession(s.id)}>{s.title || 'New chat'}</button>) : <span>No chats yet</span>;
                })()}
              </div>}
            </>;
            })()}
          </div>
        ))}

        <button className={`node coord ${active === COORDINATOR ? 'sel' : ''} s-${coordState}`} style={{ left: g.coord.x, top: g.coord.y, width: COORD_W, height: COORD_H }}
          onClick={() => onOpen(COORDINATOR)}>
          <div className="node-top"><Dot state={coordState} /><span className="node-id">Coordinator</span><span className="node-role">main agent</span></div>
          <div className="node-title">{thinking ? `Thinking on ${thinking}` : `${running} agent${running === 1 ? '' : 's'} running`}</div>
          <div className="node-meta">{label(detail.project.status)} · {detail.project.phase}</div>
        </button>

        {g.nodes.map(n => {
          const t = n.task;
          const acct = accountOf(t);
          const model = modelOf(t);
          const from = originOf(t);
          return (
            <div key={n.id} role="button" tabIndex={0} draggable={t.adhoc} onDragStart={e => { if (!t.adhoc) { e.preventDefault(); return; } e.dataTransfer.setData('text/plain', t.id); e.dataTransfer.effectAllowed = 'move'; setDragged(t.id); setHover(null); }} onDragEnd={() => { setDragged(null); setOverLane(null); }} className={`node s-${t.status} o-${from} ${active === t.id ? 'sel' : ''}`} style={{ left: n.x, top: n.y, width: NODE_W, height: NODE_H }}
              onClick={() => onOpen(t.id)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen(t.id); } }}
              onMouseEnter={() => setHover(n)} onMouseLeave={() => setHover(h => (h?.id === n.id ? null : h))}>
              <div className="node-top">
                <Dot state={t.status} />
                <span className="node-id num">T{t.seq}</span>
                <span className="node-role">{from === 'coordinator' ? 'coordinator edit' : t.role}</span>
                {from === 'chat' && <span className="tag" title="Asked for in the coordinator chat">chat</span>}
                <Tokens u={detail.usage.tasks[t.id]} className="node-tok" />
                {t.attempts > 1 && <span className="node-att num" title="Attempts">×{t.attempts}</span>}
              </div>
              <div className="node-title">{t.title}</div>
              {from === 'coordinator' ? (
                <div className="node-meta"><span className="node-acct mono">{t.paths.length === 1 ? t.paths[0] : `${t.paths.length} files`}</span><span className="node-acct">{timeAgo(t.updatedAt)}</span></div>
              ) : <div className="node-meta">
                <span className="node-acct">{acct?.label ?? (t.status === 'pending' ? 'queued' : '—')}</span>
                <button className="chip" title="Model and effort for this task (applies from the next attempt)"
                  onClick={e => { e.stopPropagation(); setHover(null); setEdit(editFor(n, providerOf(t))); }}>
                  {model || 'default'}{effortOf(t) ? ` · ${effortOf(t)}` : ''}
                </button>
              </div>}
            </div>
          );
        })}
      </div>

      {!detail.tasks.length && <div className="net-hint">Agents appear here once Plexus starts</div>}

      {/* The charter sits outside the zoomed world, so it keeps its size at any zoom; it hangs under its lane title. */}
      {g.lanes.map(l => {
        if (l.collapsed || sessionMenu !== `charter:${l.id}`) return null;
        const r = requests.find(x => x.id === l.requestId);
        if (!r) return null;
        const at = screen(l.x + l.w, l.y + 24);
        return <CharterPanel key={`${l.id}:${r.charterAt ?? 'none'}`} request={r} id={`charter-${l.id}`} anchor={{ right: at.left, top: at.top + 4 }} bounds={{ w: box.current?.clientWidth ?? 1200, h: box.current?.clientHeight ?? 800 }}
          onClose={() => setSessionMenu(null)} onError={onError} onSaved={() => { setSessionMenu(null); reload(); }} />;
      })}

      {hover && !edit && (() => {
        const t = hover.task;
        const line = lastLine[t.id];
        return (
          <div className="hovercard" ref={card} style={hoverPos ?? { left: 0, top: 0, visibility: 'hidden' }}>
            <div className="hc-title">T{t.seq} {t.title}</div>
            <dl className="hc-grid">
              <dt>Status</dt><dd>{label(t.status)}</dd>
              {originOf(t) === 'coordinator' ? <><dt>By</dt><dd>The coordinator, itself</dd></> : <>
                <dt>Role</dt><dd>{t.role} · {t.kind}</dd>
                <dt>Account</dt><dd>{accountOf(t)?.label ?? '—'}</dd>
                <dt>Model</dt><dd>{modelOf(t) || 'CLI default'}{effortOf(t) ? ` · ${effortOf(t)} effort` : ''}</dd>
                {(t.intelligence || t.thoroughness) && <><dt>Rated</dt><dd>{[t.intelligence, t.thoroughness].filter(Boolean).join(' · ')}{t.ratingReason ? `: ${t.ratingReason}` : ''}</dd></>}
                {t.requestedProvider && <><dt>Provider</dt><dd>Only {t.requestedProvider === 'codex' ? 'Codex' : t.requestedProvider === 'claude' ? 'Claude' : 'Mock'}, as requested</dd></>}
              </>}
              {originOf(t) !== 'plan' && <><dt>From</dt><dd>{t.originSessionId ? 'Coordinator chat' : 'Coordinator'}</dd></>}
              {t.paths.length > 0 && <><dt>Files</dt><dd className="mono">{t.paths.join(', ')}</dd></>}
              <dt>Updated</dt><dd>{timeAgo(t.updatedAt)}</dd>
            </dl>
            {line && t.status === 'running' && <div className="hc-line mono">{line.text.slice(0, 220)}</div>}
            {t.error && t.status !== 'done' && <div className="hc-line err">{t.error.slice(0, 220)}</div>}
            {originOf(t) === 'coordinator' && t.result?.summary && <div className="hc-line">{t.result.summary}</div>}
          </div>
        );
      })()}

      {edit && (
        <div className="popover" style={screen(edit.n.x, edit.n.y + NODE_H + 8)} onKeyDown={e => { if (e.key === 'Escape') setEdit(null); if (e.key === 'Enter') saveModel(); }}>
          <div className="pop-title">Model and effort for T{edit.n.task.seq}</div>
          <div className="pop-row">
            <select value={edit.provider} onChange={e => setEdit(editFor(edit.n, e.target.value as Provider))}>
              <option value="claude">Claude</option><option value="codex">Codex</option><option value="mock">Mock</option>
            </select>
            <input autoFocus list="model-hints" value={edit.model} placeholder={inheritedOf(edit).model || 'CLI default'} onChange={e => setEdit({ ...edit, model: e.target.value })} />
            <ModelDatalist id="model-hints" provider={edit.provider} catalog={catalog} />
          </div>
          <div className="pop-row">
            <EffortSelect catalog={catalog} provider={edit.provider} model={edit.model.trim() || inheritedOf(edit).model} value={edit.effort}
              fallbackLabel={inheritedOf(edit).effort ? `Effort: ${inheritedOf(edit).effort} (default)` : undefined}
              onChange={v => setEdit({ ...edit, effort: v })} />
          </div>
          <div className="pop-note">{edit.n.task.status === 'running' ? 'Applies from the next attempt' : 'Empty uses the rating of the task or its role'}</div>
          <div className="pop-actions"><button onClick={() => setEdit(null)}>Cancel</button><button className="primary" onClick={saveModel}>Save</button></div>
        </div>
      )}

      <div className="net-tools">
        {g.hiddenLanes > 0 && !showFinished && <span className="tool-note num">{g.hiddenLanes} finished hidden</span>}
        <button className="icon-btn" title={showFinished ? 'Hide finished lanes' : 'Show finished lanes'}
          onClick={() => { const v = !showFinished; setShowFinished(v); try { localStorage.setItem('plexus.net.finished', v ? '1' : '0'); } catch { /* ignore */ } }}>
          <Ic i={showFinished ? Eye : EyeOff} />
        </button>
        <span className="tool-sep" />
        <button className="icon-btn" title="Zoom out" onClick={() => zoomBy(1 / 1.2)}><Ic i={Minus} /></button>
        <span className="tool-zoom num">{Math.round(view.k * 100)}%</span>
        <button className="icon-btn" title="Zoom in" onClick={() => zoomBy(1.2)}><Ic i={Plus} /></button>
        <button className="icon-btn" title="Fit to screen" onClick={fit}><Ic i={Maximize2} /></button>
      </div>

      <div className="net-legend">
        <span><Dot state="running" /> Running</span><span><Dot state="pending" /> Queued</span><span><Dot state="in_review" /> In review</span>
        <span><Dot state="done" /> Done</span><span><Dot state="blocked" /> Blocked</span><span><Dot state="failed" /> Failed</span>      </div>
    </div>
  );
}

