import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ArrowUp, ArrowUpRight, Check, ChevronDown, ChevronRight, Download, FileText, Paperclip, PanelRightClose, PanelRightOpen, Pencil, Plus, RotateCcw, Square, Trash2, X, type LucideIcon } from 'lucide-react';
import { api, clock, timeAgo, token, sendChatCommand, sendAgentCommand } from '../api.ts';
import type { LiveActivity, ProjectDetail, Plexus } from '../store.ts';
import type { Account, ChatActivity, ChatMessage, ChatStep, ChatSession, Project, Provider, Role, RunTiming, Task, TaskModelInfo, TokenUsage } from '../types.ts';
import { ContextMenu, Dot, Ic, label, Tokens, UsageBreakdown, fmtTokens } from '../ui.tsx';
import { ComposerGrip, useDraft, useStored } from '../layout.tsx';
import { COORDINATOR } from '../network/layout.ts';
import { activityText, waitText } from '../activity-text.ts';
import { taskReportOf } from '../task-report.ts';
import { groupEvents, parsePlan, PlanCard, ToolGroup } from '../activity.tsx';
import { effortsFor, shownModel, useModels } from '../models.tsx';
import { ModelEffort, modelLabel } from '../settings.tsx';
import { Markdown, plain } from '../markdown.tsx';
import { MarkdownEditor, type ComposerBox } from './MarkdownComposer.tsx';
import { SlashMenu, useSlashMenu } from './SlashMenu.tsx';
import { ChoiceList, type Choice } from './ChoiceList.tsx';

interface Props {
  s: Plexus;
  detail: ProjectDetail;
  /** The chat panel is on screen (not hidden): unread marks of the open session are cleared while it is. */
  visible: boolean;
  mode: 'docked' | 'auto' | 'overlay';
  tabs: string[];
  active: string;
  onActivate: (id: string) => void;
  onClose: (id: string) => void;
  onPin: () => void;
  onUnpin: () => void;
  onHide: () => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
  resizer: ReactNode;
}

export function ChatPanel({ s, detail, visible, mode, tabs, active, onActivate, onClose, onPin, onUnpin, onHide, onMouseEnter, onMouseLeave, resizer }: Props) {
  const byId = new Map(detail.tasks.map(t => [t.id, t]));
  const onCoordinator = active === COORDINATOR || !byId.has(active);
  const current = s.sessions.find(x => x.id === s.sessionId);
  // Looking at a session counts as reading it: system/agent notices that arrive meanwhile are acknowledged right away.
  const viewing = visible && onCoordinator;
  useEffect(() => {
    if (viewing && current && current.unread > 0) api('POST', `/api/chat-sessions/${current.id}/read`).then(s.loadSessions).catch(() => {});
  }, [viewing, current?.id, current?.unread]);
  return (
    <aside className={`chat-panel m-${mode} ${visible ? 'shown' : ''}`} aria-hidden={!visible} inert={!visible} onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}>
      {resizer}
      <Conversations project={detail.project} s={s} tabs={tabs} byId={byId} active={onCoordinator ? COORDINATOR : active} viewing={viewing}
        onActivate={onActivate} onClose={onClose}
        tools={<>
          {mode === 'docked' && <button className="icon-btn" title="Hide chat" aria-label="Hide chat" onClick={onUnpin}><Ic i={PanelRightClose} /></button>}
          {mode === 'auto' && <button className="icon-btn" title="Keep chat open" aria-label="Keep chat open" onClick={onPin}><Ic i={PanelRightOpen} /></button>}
          {mode === 'overlay' && <button className="icon-btn" title="Close chat" aria-label="Close chat" onClick={() => { s.leaveSession(); onHide(); }}><Ic i={X} /></button>}
        </>} />
      {onCoordinator
        ? <CoordinatorChat key={s.sessionId ?? ''} project={detail.project} accounts={s.accounts} sessionId={s.sessionId} messages={s.messages} s={s} tasks={detail.tasks} thinking={s.sessionId ? s.thinking[s.sessionId] ?? null : null}
            live={s.sessionId ? s.live[s.sessionId] ?? null : null} onActivate={onActivate} onError={s.setError} reload={s.loadDetail} />
        : byId.get(active)!.kind === 'coordinator'
          ? <CoordinatorRecord key={active} task={byId.get(active)!} />
          : <AgentChat key={active} task={byId.get(active)!} info={detail.models?.[active]} accounts={s.accounts} logTick={s.logTick} s={s} tasks={detail.tasks} onActivate={onActivate} onError={s.setError} reload={s.loadDetail} />}
    </aside>
  );
}

/**
 * Every conversation of the project as one toggle list: the coordinator's chat sessions, then the agents opened from
 * the network. Collapsed it is one row naming the open conversation; expanded it lists them all.
 */
function Conversations({ project, s, tabs, byId, active, viewing, onActivate, onClose, tools }: {
  project: Project; s: Plexus; tabs: string[]; byId: Map<string, Task>; active: string; viewing: boolean;
  onActivate: (id: string) => void; onClose: (id: string) => void; tools: ReactNode;
}) {
  const [open, setOpen] = useStored('plexus.chat.list', false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; c: ChatSession } | null>(null);
  const onError = s.setError;
  // Choosing a conversation folds the list back to the one row naming it.
  const pick = (id: string) => { setDeleting(null); s.setSessionId(id); onActivate(COORDINATOR); setOpen(false); };
  const pickAgent = (id: string) => { onActivate(id); setOpen(false); };
  const create = () => s.createSession().then(c => pick(c.id)).catch(e => onError(e.message));
  const rename = (id: string, v: string) => {
    setRenaming(null);
    const t = v.trim();
    if (t) api('PATCH', `/api/chat-sessions/${id}`, { title: t }).then(s.loadSessions).catch(e => onError(e.message));
  };
  const remove = (id: string) => { setDeleting(null); api('DELETE', `/api/chat-sessions/${id}`).then(s.loadSessions).catch(e => onError(e.message)); };
  const menuAt = (e: React.KeyboardEvent<HTMLElement>, c: ChatSession) => { const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left + 16, y: r.bottom, c }); };

  const onCoord = active === COORDINATOR;
  const current = s.sessions.find(x => x.id === s.sessionId);
  const task = onCoord ? undefined : byId.get(active);
  const unread = s.sessions.reduce((n, x) => n + (viewing && x.id === s.sessionId ? 0 : x.unread), 0);
  const busy = Object.keys(s.thinking).length > 0;
  const openTasks = tabs.map(id => byId.get(id)).filter((t): t is Task => !!t);
  const total = s.sessions.length + openTasks.length;
  const back = task ? s.sessions.find(x => x.id === task.originSessionId) ?? current : undefined;

  return (
    <div className={`convs ${open ? 'open' : ''}`}>
      <div className="convs-head">
        {back ? (
          // On an agent the row names the coordinator chat it came from (else the current one); clicking it goes back there.
          <div className="convs-toggle convs-split">
            <button className="convs-chev-btn" aria-expanded={open} aria-label={open ? 'Hide conversations' : 'Show all conversations'} title={open ? 'Hide conversations' : 'Show all conversations'} onClick={() => setOpen(o => !o)}>
              <span className="convs-chev"><Ic i={ChevronRight} size={14} /></span>
            </button>
            <button className="convs-back" title="Back to this chat" onClick={() => pick(back.id)}>
              <Dot state={s.thinking[back.id] ? 'running' : 'idle'} /><span className="convs-id">Coordinator</span><span className="convs-title">{back.title || 'New chat'}</span>
              {!open && unread > 0 && <span className="unread-dot" title={`${unread} unread`}>{unread > 9 ? '9+' : unread}</span>}
              {!open && total > 1 && <span className="convs-count num" title="Conversations">{total}</span>}
            </button>
          </div>
        ) : (
          <button className="convs-toggle" aria-expanded={open} onClick={() => setOpen(o => !o)} title={open ? 'Hide conversations' : 'Show all conversations'}>
            <span className="convs-chev"><Ic i={ChevronRight} size={14} /></span>
            <Dot state={busy ? 'running' : 'idle'} /><span className="convs-id">Coordinator</span><span className="convs-title">{current?.title || 'New chat'}</span>
            {!open && unread > 0 && <span className="unread-dot" title={`${unread} unread`}>{unread > 9 ? '9+' : unread}</span>}
            {!open && total > 1 && <span className="convs-count num" title="Conversations">{total}</span>}
          </button>
        )}
        {tools}
      </div>
      {open && (
        <div className="convs-list" role="listbox" aria-label="Conversations">
          <div className="convs-group"><span>Coordinator</span><button className="icon-btn" title="New chat" aria-label="New chat" onClick={create}><Ic i={Plus} size={14} /></button></div>
          {s.sessions.map(x => {
            const on = onCoord && x.id === s.sessionId;
            if (renaming === x.id) return (
              <div key={x.id} className="conv editing">
                <input autoFocus defaultValue={x.title} aria-label="Chat name" onFocus={e => e.currentTarget.select()} onBlur={e => rename(x.id, e.currentTarget.value)}
                  onKeyDown={e => { if (e.key === 'Enter') e.currentTarget.blur(); if (e.key === 'Escape') setRenaming(null); }} />
              </div>
            );
            return (
              <div key={x.id} role="option" aria-selected={on} tabIndex={0} className={`conv ${on ? 'active' : ''} ${menu?.c.id === x.id ? 'menu-open' : ''}`} title={x.title || 'New chat'}
                onClick={() => pick(x.id)} onDoubleClick={() => setRenaming(x.id)}
                onContextMenu={e => { e.preventDefault(); setMenu({ x: e.clientX, y: e.clientY, c: x }); }}
                onKeyDown={e => {
                  if (e.target !== e.currentTarget) return;
                  if (e.key === 'Enter') pick(x.id);
                  if (e.key === 'F2') setRenaming(x.id);
                  if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); menuAt(e, x); }
                }}>
                <span className="conv-title">{x.title || 'New chat'}</span>
                {s.thinking[x.id] && <span className="typing live" title="Coordinator is answering"><span /><span /><span /></span>}
                {deleting === x.id ? (
                  <>
                    <span className="conv-ask">Delete?</span>
                    <button className="conv-btn danger" title="Delete this chat and its messages" onClick={e => { e.stopPropagation(); remove(x.id); }}><Ic i={Check} size={14} /></button>
                    <button className="conv-btn" title="Keep" onClick={e => { e.stopPropagation(); setDeleting(null); }}><Ic i={X} size={14} /></button>
                  </>
                ) : (
                  <>
                    {x.unread > 0 && !on && <span className="unread-dot" title={`${x.unread} unread`}>{x.unread > 9 ? '9+' : x.unread}</span>}
                    <span className="conv-meta num">{timeAgo(x.updatedAt)}</span>
                    <button className="conv-btn hover" title="Rename (F2)" onClick={e => { e.stopPropagation(); setRenaming(x.id); }}><Ic i={Pencil} size={14} /></button>
                    {s.sessions.length > 1 && <button className="conv-btn hover" title="Delete chat" onClick={e => { e.stopPropagation(); setDeleting(x.id); }}><Ic i={Trash2} size={14} /></button>}
                  </>
                )}
              </div>
            );
          })}
          {openTasks.length > 0 && <div className="convs-group"><span>Agents</span></div>}
          {openTasks.map(t => (
            <div key={t.id} role="option" aria-selected={active === t.id} tabIndex={0} className={`conv ${active === t.id ? 'active' : ''}`} title={t.title}
              onClick={() => pickAgent(t.id)} onAuxClick={e => { if (e.button === 1) onClose(t.id); }}
              onKeyDown={e => { if (e.target !== e.currentTarget) return; if (e.key === 'Enter') pickAgent(t.id); if (e.key === 'Delete') onClose(t.id); }}>
              <Dot state={t.status} /><span className="num conv-seq">T{t.seq}</span>
              <span className="conv-title">{t.title}</span>
              <span className="conv-meta">{t.role}</span>
              <button className="conv-btn" title="Close" onClick={e => { e.stopPropagation(); onClose(t.id); }}><Ic i={X} size={14} /></button>
            </div>
          ))}
        </div>
      )}
      {menu && <ContextMenu x={menu.x} y={menu.y} onClose={() => setMenu(null)} items={[
        { label: 'Rename', icon: Pencil, onSelect: () => setRenaming(menu.c.id) },
        { label: 'Delete chat', icon: Trash2, danger: true, disabled: s.sessions.length < 2, onSelect: () => setDeleting(menu.c.id) },
      ]} />}
    </div>
  );
}

// ---------------------------------------------------------------- coordinator

/**
 * Keeps a stream scrolled to its end while the reader is there. `dep` changes when something new arrives; `scope`
 * names the conversation (a new one starts at its end). Sizes also change without anything new arriving: a long reply
 * lays out its code blocks, a font loads, the plan dock or the prompt toggle appears. Following only on `dep` left the
 * view parked at the top of a long reply, its heading at the bottom edge and the rest below it, until a reload
 * scrolled it to the end. A ResizeObserver on the box and on every item keeps the end in view through all of these.
 * `below` is set when something new arrives while the reader is scrolled up, so the stream can say so.
 */
function useFollow(dep: unknown, scope: unknown) {
  const ref = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  const [below, setBelow] = useState(false);
  const toEnd = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    stick.current = true;
    setBelow(false);
    el.scrollTop = el.scrollHeight;
  }, []);
  // A new conversation opens at its end.
  useLayoutEffect(() => { stick.current = true; setBelow(false); }, [scope]);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (stick.current) el.scrollTop = el.scrollHeight;
    else if (el.scrollHeight - el.scrollTop - el.clientHeight > 48) setBelow(true);
  }, [dep, scope]);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const pin = () => { if (stick.current) el.scrollTop = el.scrollHeight; };
    const ro = new ResizeObserver(pin);
    const watch = () => { ro.disconnect(); ro.observe(el); for (const c of el.children) ro.observe(c); };
    const mo = new MutationObserver(watch);
    watch();
    mo.observe(el, { childList: true });
    return () => { ro.disconnect(); mo.disconnect(); };
  }, []);
  const onScroll = () => {
    const el = ref.current;
    if (!el) return;
    stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    if (stick.current) setBelow(false);
  };
  return { ref, onScroll, below, toEnd };
}

/** Shown at the bottom of a stream when something new arrived below the part the reader is looking at. */
const JumpToEnd = ({ follow }: { follow: ReturnType<typeof useFollow> }) =>
  follow.below ? <button className="stream-jump" onClick={follow.toEnd}><Ic i={ChevronDown} size={14} />New messages below</button> : null;

const AUTHOR: Record<ChatMessage['author'], string> = { user: 'You', coordinator: 'Coordinator', agent: 'Agent', system: 'Plexus' };

const PROVIDER_NAME: Record<Provider, string> = { claude: 'Claude', codex: 'Codex', mock: 'Mock' };

/**
 * Account, model and effort the coordinator answers with, stored in the project settings.
 * Folded it is one chip naming the current choice; the chip opens a panel above the message box.
 */
/** "Claude opus", but "Claude Opus 5" stays as is instead of becoming "Claude Claude Opus 5". */
const withProvider = (provider: string, model: string) => (model.toLowerCase().startsWith(provider.toLowerCase()) ? model : `${provider} ${model}`);

function useCoordinatorOptions(project: Project, accounts: Account[], sessionId: string | null, onError: (e: string) => void, reload: () => void, tick = 0) {
  const [coordRole, setCoordRole] = useState<Role | null>(null);
  useEffect(() => { api<Role[]>('GET', '/api/roles').then(r => setCoordRole(r.find(x => x.name === 'coordinator') ?? null)).catch(() => {}); }, []);
  const roleModels = coordRole?.models ?? {}, roleEfforts = coordRole?.efforts ?? {};
  const catalog = useModels();
  const projModels = project.settings.coordinatorModels ?? {};
  const projEfforts = project.settings.coordinatorEfforts ?? {};
  const projPinId = project.settings.coordinatorAccountId ?? null;

  // The account, model and effort this chat answers its next message with (its stored choice, or a new pick when that
  // account cannot run). Re-asked whenever the settings, the accounts' states, the session or the conversation change.
  type Target = { accountId: string | null; provider: Provider | null; model: string | null; effort: string | null; fallback: boolean;
    stored?: boolean; auto?: boolean; defaultModel?: string | null; defaultEffort?: string | null };
  const [target, setTarget] = useState<Target | null>(null);
  const [saves, setSaves] = useState(0);
  const accountsKey = accounts.map(a => `${a.id}:${a.enabled}:${a.state}:${a.cooldownUntil ?? ''}`).join('|');
  const settingsKey = JSON.stringify([projPinId, projModels, projEfforts]);
  // Switching chat drops the old chat's values at once rather than showing them until the new ones arrive.
  useEffect(() => setTarget(null), [project.id, sessionId]);
  useEffect(() => {
    let live = true;
    api<Target>('GET', `/api/projects/${project.id}/coordinator-target${sessionId ? `?session=${encodeURIComponent(sessionId)}` : ''}`)
      .then(t => { if (live) setTarget(t); }).catch(() => {});
    return () => { live = false; };
  }, [project.id, sessionId, accountsKey, settingsKey, tick, saves]);
  const answering = target?.accountId ? accounts.find(a => a.id === target.accountId) : undefined;

  // In a chat, the picker edits that chat's own choice (PATCH .../coordinator): project settings stay the default for
  // new chats. Without a chat it edits the project settings.
  const inSession = !!sessionId;
  const own = inSession && !!target?.stored;
  // The account the picker shows as chosen: this chat's own (Automatic when it was picked automatically), else the project's.
  const pinnedId = own ? (target!.auto ? null : target!.accountId) : projPinId;
  const pinned = pinnedId ? accounts.find(a => a.id === pinnedId) : undefined;
  const sessionProvider = inSession ? target?.provider ?? null : null;
  const activeProvider = target?.provider ?? pinned?.provider;
  const providers = [...new Set([...(activeProvider ? [activeProvider] : []), ...accounts.filter(a => a.enabled).map(a => a.provider)])];
  const done = () => { setSaves(n => n + 1); reload(); };
  const fail = (e: Error) => onError(e.message);
  const patchSession = (b: Record<string, string | null>) => api('PATCH', `/api/chat-sessions/${sessionId}/coordinator`, b).then(done).catch(fail);
  const patchProject = (settings: Partial<Project['settings']>) => api('PATCH', `/api/projects/${project.id}`, { settings }).then(done).catch(fail);
  const setAccount = (id: string | null) => inSession ? patchSession({ accountId: id }) : patchProject({ coordinatorAccountId: id });
  const setModel = (p: Provider, m: string | undefined) => inSession ? patchSession({ model: m ?? null }) : patchProject({ coordinatorModels: { ...projModels, [p]: m } });
  const setEffort = (p: Provider, v: string | undefined) => inSession ? patchSession({ effort: v ?? null }) : patchProject({ coordinatorEfforts: { ...projEfforts, [p]: v } });
  // What the model/effort controls show per provider: in a chat, the values it answers with ("Default" = the role's own).
  const valuesFor = (p: Provider) => sessionProvider === p && target
    ? { model: target.model && target.model !== target.defaultModel ? target.model : undefined,
        effort: target.effort && target.effort !== target.defaultEffort ? target.effort : undefined,
        inherited: { model: target.defaultModel ?? undefined, effort: target.defaultEffort ?? undefined } }
    : { model: projModels[p], effort: projEfforts[p], inherited: { model: roleModels[p], effort: roleEfforts[p] } };

  // What the chip shows: the account, then the model and effort of the provider that will actually answer.
  const p = target ? target.provider ?? undefined : pinned?.provider ?? providers[0];
  const model = target?.accountId ? target.model ?? undefined : p ? projModels[p] || roleModels[p] : undefined;
  const effort = target?.accountId && target.effort ? target.effort : p ? projEfforts[p] || roleEfforts[p] || effortsFor(catalog, p, model).defaultEffort || undefined : undefined;
  const answeringName = answering ? answering.label || answering.id : target?.accountId ?? null;
  const fallback = !!pinnedId && !!target?.accountId && target.accountId !== pinnedId;
  const summary = {
    account: pinned && !fallback ? pinned.label || pinned.id
      : pinnedId ? `${pinned ? pinned.label || pinned.id : `${pinnedId} (missing)`}${answeringName ? ` → ${answeringName}` : ''}`
      : answeringName ? `Automatic · ${answeringName}` : 'Automatic',
    model: p ? withProvider(PROVIDER_NAME[p], modelLabel(catalog, p, model)) : 'No account',
    effort,
    state: pinned ? (pinned.enabled ? pinned.state : 'disabled') : null,
  };
  return { catalog, pinnedId, providers, activeProvider, sessionProvider, inSession, setAccount, setModel, setEffort, valuesFor, summary };
}

function AccountChoice({ accounts, pinnedId, onChoose }: {
  accounts: Account[]; pinnedId?: string | null; onChoose: (id: string | null) => void;
}) {
  const choices: (Choice & { id: string | null })[] = [
    { id: null, label: 'Automatic', title: 'Plexus picks an account with quota left' },
    ...accounts.filter(a => a.enabled || a.id === pinnedId).sort((a, b) => a.provider.localeCompare(b.provider)).map(a => {
      const state = a.enabled ? a.state : 'disabled';
      return { id: a.id, label: a.label || a.id, group: PROVIDER_NAME[a.provider], icon: <Dot state={state} />, title: `${a.id} · ${label(state)}` };
    }),
  ];
  if (pinnedId && !choices.some(c => c.id === pinnedId)) choices.push({ id: pinnedId, label: pinnedId, title: 'Account unavailable' });
  return <div className="me-row"><span className="me-label">Account</span>
    <ChoiceList label="Account" choices={choices} selected={choices.findIndex(c => c.id === (pinnedId ?? null))}
      onChoose={i => onChoose(choices[i].id)} /></div>;
}

function ProviderControls({ active, sessionReadOnly, ...props }: React.ComponentProps<typeof ModelEffort> & {
  active: boolean; sessionReadOnly?: boolean;
}) {
  const controls = <ModelEffort {...props} disabled={sessionReadOnly} className="coord-me" />;
  if (active && !sessionReadOnly) return <div className="coord-provider">{controls}</div>;
  const { catalog, provider, inherited } = props;
  const model = props.model || inherited?.model || catalog[provider]?.find(m => m.isDefault)?.id;
  const effort = props.effort || inherited?.effort || effortsFor(catalog, provider, model).defaultEffort;
  return <details className="coord-provider" open={active || undefined}>
    <summary>On {PROVIDER_NAME[provider]}: {modelLabel(catalog, provider, model)} · {effort || 'default effort'}</summary>
    {sessionReadOnly ? <fieldset disabled><legend>Choose a {PROVIDER_NAME[provider]} account to edit this chat</legend>{controls}</fieldset> : controls}
  </details>;
}

function CoordinatorPicker({ o, accounts, onClose }: { o: ReturnType<typeof useCoordinatorOptions>; accounts: Account[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const out = (e: MouseEvent) => { const t = e.target as HTMLElement; if (!ref.current?.contains(t) && !t.closest('.coord-chip, .node-model')) onClose(); };
    addEventListener('mousedown', out);
    return () => removeEventListener('mousedown', out);
  }, [onClose]);
  return (
    <div ref={ref} className="coord-panel" role="dialog" aria-label="Coordinator model" onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>
      <div className="coord-panel-head">
        <span>Coordinator answers with</span>
        <button className="icon-btn" title="Close" aria-label="Close" onClick={onClose}><Ic i={X} size={14} /></button>
      </div>
      <div className="me coord-me">
        <AccountChoice accounts={accounts} pinnedId={o.pinnedId} onChoose={o.setAccount} />
      </div>
      {o.providers.map(p => {
        const v = o.valuesFor(p);
        return (
            <ProviderControls key={p} active={p === o.activeProvider} sessionReadOnly={o.inSession && p !== o.sessionProvider}
              provider={p} catalog={o.catalog} {...v}
              onModel={m => void o.setModel(p, m)} onEffort={e => void o.setEffort(p, e)} />
        );
      })}
      {!o.providers.length && <div className="sub coord-empty">Enable an account in Settings to choose a model</div>}
    </div>
  );
}

const toolLines = (tools: string[]) => tools.map(text => ({ kind: 'tool', text }));

/** The coordinator's steps as the chat shows them: its words in full, each run of tool calls folded into one grey line. */
function Steps({ steps, live }: { steps: ChatStep[]; live?: boolean }) {
  const items = groupEvents(steps);
  return <>{items.map((it, i) => it.type === 'group'
    ? <ToolGroup key={i} lines={it.lines} live={live && i === items.length - 1} />
    : <Markdown key={i} className="msg-text step-text" text={it.e.text} />)}</>;
}

/** What the coordinator is doing right now, from its last step: thinking, or the tool it runs. */
function nowDoing(steps: ChatStep[]): string {
  const last = steps.at(-1);
  if (last?.kind !== 'tool') return 'Thinking';
  const name = last.text.trim().split(/\s+/)[0].replace(/^mcp__\w+?__/, '');
  return `Running ${name}`;
}

/** Time since `since`, ticking while shown: "45s", "2m 05s". */
function Elapsed({ since }: { since: number }) {
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick(x => x + 1), 1000); return () => clearInterval(t); }, []);
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000));
  return <span className="num">{s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`}</span>;
}

/** Skip Plexus's checks (running, or their failures being fixed) and merge the agent's work as it is. */
function ForceMergeButton({ taskId, onError }: { taskId: string; onError: (e: string) => void }) {
  const [busy, setBusy] = useState(false);
  const go = () => { setBusy(true); api('POST', `/api/tasks/${taskId}/force-merge`).catch(e => { setBusy(false); onError(e.message); }); };
  return <button className="force-merge" disabled={busy} title="Stop the checks and the agent's fixes, and merge everything it has now" onClick={go}>{busy ? 'Merging…' : 'Skip & force merge'}</button>;
}

function CoordinatorChat({ project, accounts, sessionId, messages, s, tasks, thinking, live, onActivate, onError, reload }: { project: Project; accounts: Account[]; sessionId: string | null; messages: ChatMessage[]; s: Plexus; tasks: Task[]; thinking: string | null; live: LiveActivity | null; onActivate: (id: string) => void; onError: (e: string) => void; reload: () => void }) {
  const [text, setText] = useDraft(sessionId);
  const box = useRef<ComposerBox>(null);
  const area = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploads = useUploads(sessionId, onError);
  const [picking, setPicking] = useState(false);
  const closePicker = useCallback(() => setPicking(false), []);
  const opts = useCoordinatorOptions(project, accounts, sessionId, onError, reload, messages.length);
  const follow = useFollow(`${messages.length}:${thinking}:${live?.steps.length}`, sessionId);
  const slash = useSlashMenu(project.id, 'coordinator', text, setText, box, [...tasks.map(t => ({ id: `T${t.seq}`, label: t.title, kind: 'task' as const })), ...s.requests.map(r => ({ id: `R${r.seq}`, label: r.title, kind: 'request' as const }))]);
  // The checklist of the turn in progress, else of the last answer to your last message.
  const lastUser = messages.findLastIndex(m => m.author === 'user');
  const answered = messages.slice(lastUser + 1).find(m => m.author === 'coordinator')?.meta?.activity as ChatActivity | undefined;
  const plan = thinking ? live?.plan ?? null : answered?.plan ?? null;
  const send = async () => {
    const chip = slash.chip;
    const t = text.trim();
    if ((!t && !uploads.items.length && !chip) || uploads.busy || (chip && chip.kind !== 'ui' && !sessionId)) return;
    if (chip && uploads.items.length) { onError('Send attached files as a regular message.'); return; }
    try {
      follow.toEnd();
      if (chip?.kind === 'ui') {
        if (chip.name === 'new') { const c = await s.createSession(); s.setSessionId(c.id); }
        if (chip.name === 'model') setPicking(true);
        if (chip.name === 'attach') fileInput.current?.click();
        if (chip.name === 'help') slash.showHelp();
      } else if (chip) await sendChatCommand(project.id, sessionId!, { name: chip.name, args: t }, t);
      else await api('POST', `/api/projects/${project.id}/messages`, { text: t, sessionId, attachments: uploads.ids });
      setText(''); slash.setChip(null); if (!chip) uploads.sent();
    }
    catch (e: any) { onError(e.message); }
  };
  const decide = (id: number, approve: boolean) => api('POST', `/api/messages/${id}/proposal`, { approve }).catch(e => onError(e.message));
  return (
    <div className="chat">
      <div className="stream" ref={follow.ref} onScroll={follow.onScroll}>
        {!messages.length && <div className="stream-empty">Ask the coordinator about progress, or give Plexus a direction</div>}
        {messages.map(m => {
          const prop = m.meta?.proposal as any;
          const level = (m.meta?.level as string) ?? '';
          const report = taskReportOf(m, tasks);
          if (report) return (
            <div key={m.id} className="task-report">
              <div className="task-report-head"><span className="num">{report.task}</span><span className={`task-report-status ${report.status}`}>{label(report.status)}</span>{tasks.some(t => t.id === m.meta?.taskId) && <button className="icon-btn" title="Open task" aria-label="Open task" onClick={() => onActivate(m.meta!.taskId as string)}><Ic i={ArrowUpRight} size={14} /></button>}<span className="msg-meta num">{clock(m.createdAt)}</span></div>
              <div className="task-report-title">{report.title}</div>
              {report.summary && <Markdown className="msg-text" text={report.summary} />}
              {report.issues.length > 0 && <details className="fold"><summary><Ic i={ChevronRight} size={14} />Open issues ({report.issues.length})</summary><ul className="fold-list">{report.issues.map((issue, i) => <li key={i}>{issue}</li>)}</ul></details>}
              {report.followUps.length > 0 && <details className="fold"><summary><Ic i={ChevronRight} size={14} />Suggested follow-ups ({report.followUps.length})</summary><ul className="fold-list">{report.followUps.map((followUp, i) => <li key={i}>{followUp}</li>)}</ul></details>}
            </div>
          );
          // Your message, and under it the prompt Plexus turned it into (when that turn's log exists).
          if (m.author === 'user' && typeof m.meta?.promptChars === 'number') return (
            <div key={m.id} className="ask">
              <div className="msg m-user">{!!m.meta?.command && <span className="message-command">/{(m.meta.command as { name: string }).name}</span>}{m.text && <Markdown className="msg-text" text={m.text} />}<MessageAttachments message={m} /></div>
              <PromptToggle url={`/api/messages/${m.id}/prompt`} chars={m.meta.promptChars as number} note={m.meta.promptResumed ? 'resumed' : 'new conversation'} />
            </div>
          );
          if (m.meta?.kind === 'summary') return <div key={m.id} className="chat-summary">Đã tóm tắt{typeof m.meta.tokensBefore === 'number' && typeof m.meta.tokensAfter === 'number' ? ` · ${fmtTokens(m.meta.tokensBefore)} → ${fmtTokens(m.meta.tokensAfter)} tokens` : ''}</div>;
          return (
            <div key={m.id} className={`msg m-${m.author} ${level}`}>
              <div className="msg-head">{m.meta?.account || m.meta?.model || m.meta?.tokens
                ? <span className="msg-who who-hover" tabIndex={0}>{AUTHOR[m.author]}
                    <span className="who-pop num" role="tooltip">
                      {m.meta?.account ? <span>Account: {String(m.meta.account)}</span> : null}
                      {m.meta?.model ? <span>Model: {String(m.meta.model)}</span> : null}
                      {m.meta?.tokens ? <span>Tokens: <Tokens u={m.meta.tokens as TokenUsage} unit /></span> : null}
                    </span>
                  </span>
                : <span className="msg-who">{AUTHOR[m.author]}</span>}{!!m.meta?.command && <span className="message-command">/{(m.meta.command as { name: string }).name}</span>}<span className="msg-meta num">{clock(m.createdAt)}</span></div>
              {(() => {
                const a = m.meta?.activity as ChatActivity | undefined;
                return a?.steps?.length ? <Steps steps={a.steps} /> : a?.tools.length ? <ToolGroup lines={toolLines(a.tools)} /> : null;
              })()}
              {m.author === 'coordinator' || m.author === 'agent' || m.author === 'user' ? <Markdown className="msg-text" text={m.text} /> : <div className="msg-text">{m.text}</div>}
              {m.author === 'user' && <MessageAttachments message={m} />}
              {(() => {
                const ck = m.meta?.checks as { open?: boolean; forced?: boolean } | undefined;
                if (!ck) return null;
                if (ck.forced) return <div className="msg-meta">Skipped: merged as it is</div>;
                return ck.open && s.detail?.verifying?.includes(m.meta!.taskId as string) ? <div className="row"><ForceMergeButton taskId={m.meta!.taskId as string} onError={onError} /></div> : null;
              })()}
              {Array.isArray(m.meta?.applied) && (m.meta!.applied as string[]).length > 0 && <div className="msg-applied">Applied: {(m.meta!.applied as string[]).join(', ')}</div>}
              {prop && (
                <div className="proposal">
                  <div className="proposal-title">Proposal</div>
                  <div>{prop.summary}</div>
                  <ul>{prop.actions.map((a: any, i: number) => <li key={i}><code>{a.type}</code> {a.title ?? a.task_id ?? a.text ?? a.reason ?? a.goal ?? ''}</li>)}</ul>
                  {prop.status === 'pending'
                    ? <div className="row"><button className="primary" onClick={() => decide(m.id, true)}>Approve</button><button onClick={() => decide(m.id, false)}>Reject</button></div>
                    : <div className="msg-meta">{label(prop.status)}</div>}
                </div>
              )}
            </div>
          );
        })}
        {thinking && (
          <div className="msg m-coordinator working" aria-live="polite">
            <div className="msg-head">
              <span className="msg-who">Coordinator</span>
              <span className="msg-meta">{nowDoing(live?.steps ?? [])}{live && <> · <Elapsed since={live.since} /></>} · {thinking}</span>
            </div>
            {live?.steps.length ? <Steps steps={live.steps} live /> : null}
            <div className="typing live"><span /><span /><span /></div>
          </div>
        )}
        <JumpToEnd follow={follow} />
      </div>
      {plan &&<div className="agent-dock"><PlanCard items={plan} live={!!thinking} /></div>}
      <div className="composer" onDragOver={e => { if (e.dataTransfer.types.includes('Files')) e.preventDefault(); }} onDrop={e => { e.preventDefault(); uploads.add(Array.from(e.dataTransfer.files)); }}>
        {picking && <CoordinatorPicker o={opts} accounts={accounts} onClose={closePicker} />}
        {slash.open && <SlashMenu items={slash.items} selected={slash.selected} choose={slash.choose} />}
        {!!uploads.items.length && <div className="chat-images">{uploads.items.map(x => (
          <div className={`chat-image${x.preview ? '' : ' chat-file'}${x.error ? ' failed' : ''}`} key={x.key} title={x.error ?? `${x.file.name} · ${fmtBytes(x.file.size)}`}>
            {x.preview ? <img src={x.preview} alt={x.file.name} /> : <FileChip name={x.file.name} size={x.file.size} />}
            {x.progress < 1 && !x.error && <div className="upload-progress"><span style={{ width: `${Math.round(x.progress * 100)}%` }} /></div>}
            <button aria-label={`Remove ${x.file.name}`} onClick={() => uploads.remove(x.key)}><Ic i={X} size={14} /></button>
          </div>))}</div>}
        <ComposerGrip box={area} />
        {slash.chip && <button className="slash-chip" onClick={() => { slash.setChip(null); box.current?.focus(); }}>/{slash.chip.name} ×</button>}
        <MarkdownEditor box={box} area={area} value={text} onChange={setText} onSend={() => { void send(); }} placeholder="Message the coordinator"
          onKeyDown={slash.onKeyDown} onCursor={slash.onSelect} onFiles={uploads.add}
          aria={{ role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': slash.open, 'aria-controls': slash.open ? 'slash-commands' : undefined, 'aria-activedescendant': slash.open && slash.items[slash.selected] ? `slash-option-${slash.selected}` : undefined }} />
        <div className="composer-bar">
          <input ref={fileInput} type="file" multiple hidden onChange={e => { uploads.add(Array.from(e.target.files ?? [])); e.target.value = ''; }} />
          <button aria-label="Attach files" title={`Attach files (up to ${MAX_FILES}, ${MAX_FILE_MB} MB each)`} disabled={!sessionId} onClick={() => fileInput.current?.click()}><Ic i={Paperclip} size={16} /></button>
          <button className="coord-chip" aria-expanded={picking} onClick={() => setPicking(v => !v)} title="Choose the account, model and effort the coordinator uses">
            {opts.summary.state && <Dot state={opts.summary.state} />}
            <span className="coord-chip-acct">{opts.summary.account}</span>
            <span className="coord-chip-model">{opts.summary.model}</span>
            {opts.summary.effort && <span className="coord-chip-effort">{opts.summary.effort}</span>}
            <Ic i={ChevronDown} size={14} />
          </button>
          <button className="primary icon-send" disabled={(!text.trim() && !uploads.items.length && !slash.chip) || uploads.busy || !sessionId} onClick={send} title={uploads.busy ? 'Waiting for the files to upload' : 'Send (Enter, or Ctrl + Enter inside a list or code block). Shift + Enter for a new line'}><Ic i={ArrowUp} /></button>
        </div>
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- attachments

const MAX_FILES = 20;
const MAX_FILE_MB = 30;
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

function fmtBytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

interface Upload { key: string; file: File; preview: string | null; progress: number; id?: string; error?: string; xhr?: XMLHttpRequest }

/**
 * Files for the next message: each is uploaded as soon as it is added (with its progress), and the message then only
 * names them. Removing one cancels its upload or deletes it on the server; switching chats drops the unsent ones.
 */
function useUploads(sessionId: string | null, onError: (e: string) => void) {
  const [items, setItems] = useState<Upload[]>([]);
  const live = useRef<Upload[]>([]);
  live.current = items;
  const patch = (key: string, p: Partial<Upload>) => setItems(old => old.map(x => x.key === key ? { ...x, ...p } : x));
  const drop = (x: Upload, sid: string | null) => {
    x.xhr?.abort();
    if (x.preview) URL.revokeObjectURL(x.preview);
    if (x.id && sid) void api('DELETE', `/api/chat-sessions/${sid}/attachments/${x.id}`).catch(() => {});
  };
  useEffect(() => () => { live.current.forEach(x => drop(x, sessionId)); setItems([]); }, [sessionId]);
  const add = (files: File[]) => {
    if (!sessionId || !files.length) return;
    const big = files.filter(f => f.size > MAX_FILE_MB * 1024 * 1024);
    const empty = files.filter(f => f.size === 0);
    if (big.length) onError(`${big.map(f => f.name).join(', ')}: larger than ${MAX_FILE_MB} MB`);
    else if (empty.length) onError(`${empty.map(f => f.name).join(', ')}: empty file`);
    const ok = files.filter(f => f.size > 0 && f.size <= MAX_FILE_MB * 1024 * 1024);
    const room = MAX_FILES - live.current.length;
    if (ok.length > room) onError(`Up to ${MAX_FILES} files per message`);
    const added = ok.slice(0, Math.max(0, room)).map((file): Upload => ({
      key: `${Date.now()}-${Math.random()}`, file, progress: 0,
      preview: IMAGE_TYPES.includes(file.type) && file.size <= 10 * 1024 * 1024 ? URL.createObjectURL(file) : null,
    }));
    for (const u of added) {
      const xhr = new XMLHttpRequest();
      u.xhr = xhr;
      xhr.open('POST', `/api/chat-sessions/${sessionId}/attachments?name=${encodeURIComponent(u.file.name)}&mime=${encodeURIComponent(u.file.type)}`);
      xhr.setRequestHeader('content-type', 'application/octet-stream');
      xhr.setRequestHeader('x-plexus-token', token);
      xhr.upload.onprogress = e => { if (e.lengthComputable) patch(u.key, { progress: Math.min(0.99, e.loaded / e.total) }); };
      xhr.onload = () => {
        let j: any = null;
        try { j = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
        if (xhr.status >= 200 && xhr.status < 300 && j?.id) patch(u.key, { id: j.id, progress: 1, xhr: undefined });
        else { const error = j?.error ?? `upload failed (${xhr.status})`; patch(u.key, { error, xhr: undefined }); onError(`${u.file.name}: ${error}`); }
      };
      xhr.onerror = () => { patch(u.key, { error: 'upload failed', xhr: undefined }); onError(`${u.file.name}: upload failed`); };
      xhr.send(u.file);
    }
    setItems(old => [...old, ...added]);
  };
  const remove = (key: string) => {
    const x = live.current.find(y => y.key === key);
    if (x) drop(x, sessionId);
    setItems(old => old.filter(y => y.key !== key));
  };
  /** The message holding them was sent: forget them here (the server keeps them). */
  const sent = () => { live.current.forEach(x => { if (x.preview) URL.revokeObjectURL(x.preview); }); setItems([]); };
  const busy = items.some(x => !x.id && !x.error);
  const ids = items.filter(x => x.id).map(x => x.id!);
  // A failed upload stays shown (with its error) until removed, but is not sent.
  return { items, add, remove, sent, busy, ids };
}

function FileChip({ name, size }: { name: string; size?: number }) {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 && name.length - dot <= 6 ? name.slice(dot + 1).toUpperCase() : '';
  return (
    <span className="file-chip">
      <Ic i={FileText} size={18} />
      <span className="file-chip-text"><span className="file-chip-name">{name}</span><span className="file-chip-meta num">{[ext, size != null ? fmtBytes(size) : ''].filter(Boolean).join(' · ')}</span></span>
    </span>
  );
}

/** A sent message's files: images as thumbnails (open full size), other files as chips that download. */
function MessageAttachments({ message }: { message: ChatMessage }) {
  const list = (message.meta?.attachments ?? message.meta?.images) as { id: string; name: string; kind?: string; size?: number }[] | undefined;
  if (!list?.length) return null;
  const url = (id: string, download = false) => `/api/messages/${message.id}/attachments/${id}?token=${encodeURIComponent(token)}${download ? '&download=1' : ''}`;
  return (
    <div className="chat-images">{list.map(x => (x.kind ?? 'image') === 'image'
      ? <a key={x.id} href={url(x.id)} target="_blank" rel="noreferrer" title={x.name}><img src={url(x.id)} alt={x.name} /></a>
      : <a key={x.id} className="chat-file" href={url(x.id, true)} download={x.name} title={`Download ${x.name}`}><FileChip name={x.name} size={x.size} /><Ic i={Download} size={14} /></a>)}
    </div>
  );
}

// ---------------------------------------------------------------- sub-agent


/** First line of a text, cut to a short summary. */
const brief = (s: string, n = 140) => { const l = plain(s).trim().split('\n').find(x => x.trim())?.trim() ?? ''; return l.length > n ? `${l.slice(0, n - 1)}…` : l; };

/** An icon button whose label shows as a tooltip on hover or keyboard focus. */
const TipButton = ({ icon, label: text, onClick, danger }: { icon: LucideIcon; label: string; onClick: () => void; danger?: boolean }) => (
  <button className={`icon-btn tip ${danger ? 'danger' : ''}`} aria-label={text} data-tip={text} onClick={onClick}><Ic i={icon} /></button>
);

/** The total of a task's runs; where it went (and how large the context got) shows on hover. */
function TokenStat({ total, runs, run }: { total: TokenUsage; runs: number; run?: TokenUsage | null }) {
  return (
    <span className="tok-hover" tabIndex={0} aria-label={`${fmtTokens(total.total)} tokens, details on hover`}>
      <span className="num">{total.partial ? '≥' : ''}{fmtTokens(total.total)} tokens</span>
      <span className="tok-pop" role="tooltip">
        <span className="tok-pop-head">{runs === 1 ? '1 run' : `${runs} runs`}</span>
        <UsageBreakdown u={total} />
        {run?.calls ? <span className="tok-pop-ctx num">Last run: {run.calls} calls · first {fmtTokens(run.firstCtx ?? 0)} · largest {fmtTokens(run.maxCtx ?? 0)} tokens of context</span> : null}
      </span>
    </span>
  );
}

const FROM: Record<TaskModelInfo['modelFrom'], string> = { task: 'set for this task', rating: 'rating of this task', coordinator: 'coordinator setting', role: 'role default', plexus: 'default rating of the role', default: 'CLI default' };

/** How a task was rated, for people: "advanced · thorough" (an axis that was not rated follows the role). */
const ratingText = (t: Task) => [t.intelligence ? `${t.intelligence} intelligence` : '', t.thoroughness ? `${t.thoroughness} work` : ''].filter(Boolean).join(' · ');

/** Account, model and effort for one task: what its next run (or its continuation) uses. Disabled while it runs. */
export function AgentPicker({ task, info, accounts, catalog, onError, reload, onClose }: {
  task: Task; info: TaskModelInfo; accounts: Account[]; catalog: ReturnType<typeof useModels>; onError: (e: string) => void; reload: () => void; onClose: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const out = (e: MouseEvent) => { const t = e.target as HTMLElement; if (!ref.current?.contains(t) && !t.closest('.coord-chip, .node-model')) onClose(); };
    addEventListener('mousedown', out);
    return () => removeEventListener('mousedown', out);
  }, [onClose]);
  const patch = (body: Record<string, unknown>) => api('PATCH', `/api/tasks/${task.id}`, body).then(reload).catch(e => onError(e.message));
  const only = task.requestedProvider;
  const allProviders = [...new Set(accounts.filter(a => a.enabled).map(a => a.provider))];
  const pinned = task.pinnedAccountId ? accounts.find(a => a.id === task.pinnedAccountId) : undefined;
  const activeProvider = only ?? pinned?.provider ?? info.provider;
  const providers = [...new Set([activeProvider, ...allProviders])];
  const finished = ['done', 'failed', 'cancelled'].includes(task.status);
  return (
    <div ref={ref} className="coord-panel" role="dialog" aria-label={`T${task.seq} model`} onKeyDown={e => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } }}>
      <div className="coord-panel-head">
        <span>{finished ? 'Used when you continue this agent' : 'Used from its next run'}</span>
        <button className="icon-btn" title="Close" aria-label="Close" onClick={onClose}><Ic i={X} size={14} /></button>
      </div>
      <div className="me coord-me">
        {(info.notes ?? []).map(n => <div key={n} className="me-row"><span className="me-label" /><span className="sub">{n}</span></div>)}
        {(allProviders.length > 1 || only) && (
          <div className="me-row">
            <span className="me-label">Runs on</span>
            <div className="seg" role="radiogroup" aria-label="Provider">
              <button role="radio" aria-checked={!only} title="Plexus picks the provider" onClick={() => void patch({ requestedProvider: null })}>Any</button>
              {[...new Set([...allProviders, ...(only ? [only] : [])])].map(p => (
                <button key={p} role="radio" aria-checked={only === p} title={`Only on ${PROVIDER_NAME[p]}: the task waits while no ${PROVIDER_NAME[p]} account can run`}
                  onClick={() => void patch({ requestedProvider: p })}>{PROVIDER_NAME[p]}</button>
              ))}
            </div>
          </div>
        )}
        <AccountChoice accounts={accounts.filter(a => !only || a.provider === only)} pinnedId={task.pinnedAccountId}
          onChoose={pinnedAccountId => void patch({ pinnedAccountId })} />
      </div>
      {providers.map(p => (
          <ProviderControls key={p} active={p === activeProvider} provider={p} catalog={catalog} model={task.models?.[p]} effort={task.efforts?.[p]}
            inherited={p === info.provider ? { model: info.modelFrom !== 'task' ? info.model ?? undefined : undefined, effort: info.effortFrom !== 'task' ? info.effort ?? undefined : undefined } : undefined}
            onModel={m => void patch({ models: { ...task.models, [p]: m } })}
            onEffort={v => void patch({ efforts: { ...task.efforts, [p]: v } })} />
      ))}
    </div>
  );
}

/**
 * The exact prompt a message became, under that message. Loaded when opened (prompts run to tens of thousands of
 * characters, so the chat does not carry them).
 */
function PromptToggle({ url, chars, note }: { url: string; chars: number; note?: string }) {
  const [text, setText] = useState<string | null>(null);
  return (
    <details className="ptog" onToggle={e => {
      if (!e.currentTarget.open || text !== null) return;
      api<{ prompt: string }>('GET', url).then(r => setText(r.prompt || '(empty)')).catch(() => setText('(the prompt could not be loaded)'));
    }}>
      <summary><Ic i={ChevronRight} size={14} /><span>Full prompt</span><span className="ptog-meta num">{(chars / 1000).toFixed(1)}k chars · ≈{fmtTokens(Math.round(chars / 3.5))} tokens{note ? ` · ${note}` : ''}</span></summary>
      <pre className="pre">{text ?? 'Loading'}</pre>
    </details>
  );
}

interface TurnRow { kind?: 'checkpoint' | 'fork' | null; resuming: string | null; at: string | null; promptChars: number; messages: string[]; events: { kind: string; text: string }[] }
interface RunTurns { id: number; accountId: string; startedAt: string; endedAt: string | null; outcome: string | null; usage?: TokenUsage | null; model: string | null; effort: string | null; reason: string | null; timing?: RunTiming | null; turns: TurnRow[] }

/** What a turn asked the agent, in words: the task, the messages delivered with it, or why it ran again. */
function askOf(task: Task, run: RunTurns, ri: number, x: TurnRow, ti: number): string {
  if (x.kind === 'checkpoint') return 'Context budget spent (compacted too often): commit, note what is left and report';
  if (ri === 0 && ti === 0) return task.description || task.title;
  if (x.messages.length) return x.messages.join('\n');
  if (ti > 0) return 'The earlier conversation could not be resumed: starting a new one';
  return x.resuming ? `Retry on ${run.accountId}, continuing the same conversation` : `Attempt ${ri + 1} on ${run.accountId}`;
}

/** Work the coordinator did itself: its commit message and the files it changed. There is no agent run to show. */
function CoordinatorRecord({ task }: { task: Task }) {
  const body = task.description.split(/\r?\n/).slice(1).join('\n').trim();
  return (
    <div className="chat agent">
      <header className="agent-head">
        <div className="agent-title"><Dot state={task.status} /><span className="num">T{task.seq}</span><span className="agent-name" title={task.title}>{task.title}</span></div>
        <div className="agent-meta">
          <span>Coordinator edit</span><span>{timeAgo(task.updatedAt)}</span>
        </div>
      </header>
      <div className="stream record">
        {body && <Markdown className="record-body" text={body} />}
        {task.result?.summary && <Markdown className="record-sum" text={task.result.summary} />}
        <ul className="record-files mono">{task.paths.map(f => <li key={f}>{f}</li>)}</ul>
      </div>
    </div>
  );
}

/**
 * When this page first saw each task running. Module-level, so it outlives the task view: switching chat or project
 * unmounts AgentChat, and a timer started at mount would count from 0 again.
 */
const runningSeen = new Map<string, number>();
function seenRunning(id: string): number {
  let at = runningSeen.get(id);
  if (at === undefined) { at = Date.now(); runningSeen.set(id, at); }
  return at;
}

function AgentChat({ task, info, accounts, logTick, s, tasks, onActivate, onError, reload }: { task: Task; info: TaskModelInfo | undefined; accounts: Account[]; logTick: number; s: Plexus; tasks: Task[]; onActivate: (id: string) => void; onError: (e: string) => void; reload: () => void }) {
  const [runs, setRuns] = useState<RunTurns[] | null>(null);
  const [text, setText] = useDraft(`task:${task.id}`);
  const box = useRef<ComposerBox>(null);
  const area = useRef<HTMLDivElement>(null);
  const slash = useSlashMenu(task.projectId, 'agent', text, setText, box, tasks.map(t => ({ id: `T${t.seq}`, label: t.title, kind: 'task' as const })));
  const fileInput = useRef<HTMLInputElement>(null);
  const [picking, setPicking] = useState(false);
  const closePicker = useCallback(() => setPicking(false), []);
  const catalog = useModels();
  const isRunning = task.status === 'running';
  const last = useRef(0);
  useEffect(() => { if (!isRunning) runningSeen.delete(task.id); }, [task.id, isRunning]);

  useEffect(() => {
    // While the agent streams, refresh at most every 1.5 s; otherwise load once.
    const wait = Math.max(0, 1500 - (Date.now() - last.current));
    const h = setTimeout(() => {
      last.current = Date.now();
      api<{ runs: RunTurns[] }>('GET', `/api/tasks/${task.id}/turns`).then(d => setRuns(d.runs)).catch(() => {});
    }, isRunning && last.current ? wait : 0);
    return () => clearTimeout(h);
  }, [task.id, isRunning ? logTick : 0, task.status, task.attempts]);

  const follow = useFollow(`${runs?.length}:${runs?.at(-1)?.turns.reduce((n, x) => n + x.events.length, 0)}`, task.id);
  const act = (a: string) => api('POST', `/api/tasks/${task.id}/${a}`).then(reload).catch(e => onError(e.message));
  // Finished: more work for this same agent (its conversation and worktree). Otherwise: a message for its next run.
  const finished = ['done', 'failed', 'cancelled'].includes(task.status);
  const send = () => {
    const t = text.trim();
    if (!t && !slash.chip) return;
    setText('');
    follow.toEnd();
    if (slash.chip?.kind === 'ui') {
      if (slash.chip.name === 'new') void s.createSession().then(c => { s.setSessionId(c.id); onActivate(COORDINATOR); }).catch(e => onError(e.message));
      if (slash.chip.name === 'model') setPicking(true);
      if (slash.chip.name === 'help') slash.showHelp();
      if (slash.chip.name === 'attach') fileInput.current?.click();
      slash.setChip(null); return;
    }
    const req = slash.chip ? sendAgentCommand(task.id, { name: slash.chip.name, args: t }, t)
      : finished ? api('POST', `/api/tasks/${task.id}/continue`, { instructions: t }) : api('POST', `/api/tasks/${task.id}/message`, { text: t });
    const oldChip = slash.chip; slash.setChip(null);
    req.then(reload).catch(e => { setText(t); slash.setChip(oldChip); onError(e.message); });
  };
  const lastRun = runs?.at(-1);
  const acct = accounts.find(a => a.id === (lastRun?.accountId ?? task.accountId ?? task.lastAccountId));
  const total = sumUsage((runs ?? []).map(r => r.usage));
  const canRetry = ['failed', 'cancelled', 'interrupted', 'blocked'].includes(task.status);
  const canCancel = !['done', 'cancelled'].includes(task.status);

  // The chip: the account and model in use (running) or for the next run.
  const pinned = task.pinnedAccountId ? accounts.find(a => a.id === task.pinnedAccountId) : undefined;
  const chipAcct = isRunning && acct ? acct.label || acct.id : pinned ? pinned.label || pinned.id : acct ? acct.label || acct.id : 'Automatic';
  const sm = shownModel(info);
  const chipModel = info ? withProvider(PROVIDER_NAME[info.provider], modelLabel(catalog, info.provider, sm.model)) : 'Model';
  const chipTitle = !info ? 'Model and effort' : !info.editable ? 'Running: the model and effort of a run cannot change while it runs'
    : `Model: ${FROM[info.modelFrom]} · effort: ${FROM[info.effortFrom]}${ratingText(task) ? ` · rated ${ratingText(task)}` : ''}${task.requestedProvider ? ` · only on ${PROVIDER_NAME[task.requestedProvider]}, as requested` : ''}. Click to change`;

  // Last error, or the result, folded above the message box.
  const failedNow = !!task.error && task.status !== 'done';
  const r = task.result;
  const report = failedNow ? { kind: 'err', label: 'Error', short: brief(task.error!) }
    : r ? { kind: r.status === 'done' ? 'ok' : 'warn', label: `Result · ${r.status}`, short: brief(r.summary || '(no summary)') } : null;
  const failing = r?.evaluation?.criteria.filter(c => c.pass !== true) ?? [];
  // The checklist: the last one the agent reported, in any run.
  const planText = runs?.flatMap(x => x.turns.flatMap(t => t.events)).filter(e => e.kind === 'plan').at(-1)?.text;
  const plan = planText ? parsePlan(planText) : null;

  return (
    <div className="chat agent">
      <header className="agent-head">
        <div className="agent-title">
          <Dot state={task.status} /><span className="num">T{task.seq}</span><span className="agent-name" title={task.title}>{task.title}</span>
          {canRetry && <TipButton icon={RotateCcw} label="Retry" onClick={() => void act('retry')} />}
          {canCancel && <TipButton icon={Square} label="Cancel task" danger onClick={() => void act('cancel')} />}
        </div>
        <div className="agent-meta">
          <span>{task.role}</span>
          {total && <span><TokenStat total={total} runs={(runs ?? []).filter(x => x.usage).length} run={lastRun?.usage} /></span>}
        </div>
      </header>

      <div className="stream" ref={follow.ref} onScroll={follow.onScroll}>
        {!runs && <div className="stream-empty">Loading</div>}
        {runs && !runs.length && (
          <>
            <div className="msg m-user"><div className="msg-text">{task.description || task.title}</div></div>
            {task.status === 'pending' ? <div className="task-now" aria-live="polite"><span className="task-now-text">{waitText(s.waits[task.id])}</span></div> : <div className="stream-empty">Not run yet</div>}
          </>
        )}
        {runs?.map((run, ri) => (
          <div key={run.id} className="run">
            {run.turns.map((x, ti) => (
              <div key={ti} className="turn">
                <div className="ask">
                  <div className="msg m-user"><div className="msg-text">{askOf(task, run, ri, x, ti)}</div></div>
                  {x.promptChars > 0 && <PromptToggle url={`/api/tasks/${task.id}/prompt?run=${run.id}&turn=${ti}`} chars={x.promptChars}
                    note={x.kind === 'fork' ? "continues the coordinator's conversation" : x.resuming ? 'resumed' : 'new conversation'} />}
                </div>
                {(() => {
                  // The agent's words in full; everything it ran between them folds into one grey line.
                  const items = groupEvents(x.events);
                  const lastTurn = ri === runs.length - 1 && ti === run.turns.length - 1 && !run.endedAt;
                  let named = false;
                  return items.map((it, i) => {
                    if (it.type === 'group') return <ToolGroup key={i} lines={it.lines} live={isRunning && lastTurn && i === items.length - 1} />;
                    const head = !named; named = true;
                    return (
                      <div key={i} className="msg m-agent">
                        {head && <div className="msg-head"><span className="msg-who">{label(task.role)}</span></div>}
                        <Markdown className="msg-text" text={it.e.text} />
                      </div>
                    );
                  });
                })()}
              </div>
            ))}
            {run.endedAt && <RunEnd run={run} />}
          </div>
        ))}
        {isRunning && (
          <div className="task-now" aria-live="polite">
            <div className="typing live"><span /><span /><span /></div>
            <span className="task-now-text">{activityText(s.steps[task.id]?.text, s.lastLine[task.id])}</span>
            <Elapsed since={s.steps[task.id]?.since ?? (lastRun && !lastRun.endedAt ? Date.parse(lastRun.startedAt) : seenRunning(task.id))} />
            {s.detail?.verifying?.includes(task.id) && <ForceMergeButton taskId={task.id} onError={onError} />}
          </div>
        )}
        <JumpToEnd follow={follow} />
      </div>

      {(report || plan) && (
        <div className="agent-dock">
          {plan && <PlanCard items={plan} live={isRunning} />}
          {report && <details className={`fold fold-${report.kind}`}>
            <summary><Ic i={ChevronRight} size={14} /><span className="fold-label">{report.label}</span><span className="fold-sum">{report.short}</span></summary>
            <div className="fold-body">
              {failedNow ? <pre className="pre">{task.error}</pre> : <Markdown className="msg-text" text={r!.summary} />}
              {failedNow && lastRun?.reason && lastRun.reason !== task.error && <div className="fold-line">Run: {lastRun.reason}</div>}
              {!failedNow && r!.issues.length > 0 && <><div className="io-label">Open issues</div><ul className="fold-list">{r!.issues.map((x, i) => <li key={i}>{x}</li>)}</ul></>}
              {!failedNow && failing.length > 0 && <><div className="io-label">Criteria not met</div><ul className="fold-list">{failing.map(c => <li key={c.id}><span className="num">{c.id}</span> {c.pass === 'blocked' ? 'cannot be checked here' : 'fails'}: {c.evidence}</li>)}</ul></>}
              {!failedNow && r!.review && <div className="review"><b>Review: {r!.review.verdict.replace('_', ' ')}</b>{r!.review.comments.map((c, i) => <Markdown key={i} text={c} />)}</div>}
              {(task.branch || task.paths.length > 0) && <div className="fold-line mono">{[task.branch, ...task.paths].filter(Boolean).join('  ')}</div>}
            </div>
          </details>}
        </div>
      )}

      <div className="composer">
        {picking && info && <AgentPicker task={task} info={info} accounts={accounts} catalog={catalog} onError={onError} reload={reload} onClose={closePicker} />}
        {slash.open && <SlashMenu items={slash.items} selected={slash.selected} choose={slash.choose} />}
        <ComposerGrip box={area} />
        <input ref={fileInput} type="file" hidden onChange={e => { if (e.target.files?.length) onError('File attachments are not supported in agent chat yet.'); e.target.value = ''; }} />
        {slash.chip && <button className="slash-chip" onClick={() => { slash.setChip(null); box.current?.focus(); }}>/{slash.chip.name} ×</button>}
        <MarkdownEditor box={box} area={area} value={text} onChange={setText} onSend={send}
          placeholder={finished ? 'More work or a question for this agent (it continues its own conversation)' : task.status === 'blocked' ? 'Answer the agent, it waits for this' : 'Message for this agent, delivered with its next run'}
          onKeyDown={slash.onKeyDown} onCursor={slash.onSelect}
          aria={{ role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': slash.open, 'aria-controls': slash.open ? 'slash-commands' : undefined, 'aria-activedescendant': slash.open && slash.items[slash.selected] ? `slash-option-${slash.selected}` : undefined }} />
        <div className="composer-bar">
          <button className="coord-chip" aria-expanded={picking} disabled={!info?.editable} onClick={() => setPicking(v => !v)} title={chipTitle}>
            <span className="coord-chip-acct">{chipAcct}</span>
            <span className="coord-chip-model">{chipModel}</span>
            {sm.effort && <span className="coord-chip-effort">{sm.effort}</span>}
            <Ic i={ChevronDown} size={14} />
          </button>
          <button className="primary icon-send" disabled={!text.trim() && !slash.chip} onClick={send}
            title={finished ? 'Continue this agent (Enter, or Ctrl + Enter inside a list or code block). Shift + Enter for a new line' : 'Send (Enter, or Ctrl + Enter inside a list or code block). Shift + Enter for a new line'}><Ic i={ArrowUp} /></button>
        </div>
      </div>
    </div>
  );
}

const dur = (ms: number) => {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m ${s % 60}s` : `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
};

/** The end of a run as one grey line (how it ended, how long, tokens), opening to the account, model and where the time went. */
function RunEnd({ run }: { run: RunTurns }) {
  const [open, setOpen] = useState(false);
  const ok = run.outcome === 'success';
  const ms = run.endedAt ? Date.parse(run.endedAt) - Date.parse(run.startedAt) : 0;
  const head = [ok ? 'Run finished' : `Run ${label(run.outcome ?? 'ended').toLowerCase()}`, ms > 0 ? dur(ms) : '', run.usage ? `${fmtTokens(run.usage.total)} tokens` : ''].filter(Boolean).join(' · ');
  return (
    <div className={`tgroup run-fold ${open ? 'open' : ''} ${ok ? '' : 'bad'}`}>
      <button className="tgroup-head" aria-expanded={open} onClick={() => setOpen(o => !o)}>
        <span className="tgroup-sum num">{head}</span>
        <Ic i={ChevronRight} size={14} />
      </button>
      {!ok && run.reason && !open && <div className="tgroup-now">{brief(run.reason)}</div>}
      {open && (
        <div className="run-fold-body">
          <div className="evt k-status"><span className="evt-kind">run</span><span className="evt-text">{[run.outcome ?? 'ended', run.accountId, run.model, run.effort, run.outcome !== 'success' ? run.reason : ''].filter(Boolean).join(' · ')}</span></div>
          {run.timing && <RunTimeBar t={run.timing} />}
        </div>
      )}
    </div>
  );
}

/** Where a run's time went: one bar (startup, model, tools, compaction) and the numbers, plus how long it waited to start. */
function RunTimeBar({ t }: { t: RunTiming }) {
  const parts = [
    { k: 'startup', v: t.startupMs, label: 'startup' },
    { k: 'model', v: t.modelMs, label: 'model' },
    { k: 'tools', v: t.toolMs, label: `tools (${t.toolCalls})` },
    { k: 'compact', v: t.compactMs, label: `compaction (${t.compactions}×)` },
  ].filter(p => p.v > 0 || (p.k === 'compact' && t.compactions > 0));
  const total = Math.max(1, t.totalMs);
  const text = [`${dur(t.totalMs)}`, ...parts.map(p => `${p.label} ${dur(p.v)}`), t.waitMs >= 1000 ? `waited ${dur(t.waitMs)} before start` : ''].filter(Boolean).join(' · ');
  return (
    <div className="evt k-status run-time" title="Where this run's time went. Model = the model reading and writing (thinking included); tools = commands and file operations; waited = time the task waited for this run (dependencies, a free account, approval)">
      <span className="evt-kind">time</span>
      <span className="evt-text">
        <span className="tbar">{parts.map(p => <span key={p.k} className={`tbar-${p.k}`} style={{ width: `${(p.v / total) * 100}%` }} />)}</span>
        {text}
      </span>
    </div>
  );
}

/** Sum of run totals, done here so the panel needs nothing beyond its runs. */
function sumUsage(list: (TokenUsage | null | undefined)[]): TokenUsage | null {
  const xs = list.filter((u): u is TokenUsage => !!u);
  if (!xs.length) return null;
  const add = (k: 'input' | 'cacheRead' | 'cacheWrite' | 'output' | 'reasoning' | 'total') => xs.reduce((a, u) => a + u[k], 0);
  const costs = xs.map(u => u.costUsd).filter((v): v is number => v != null);
  const byModel: TokenUsage['byModel'] = {};
  for (const u of xs) for (const [m, t] of Object.entries(u.byModel)) {
    const p = byModel[m];
    byModel[m] = p ? {
      input: p.input + t.input, cacheRead: p.cacheRead + t.cacheRead, cacheWrite: p.cacheWrite + t.cacheWrite, output: p.output + t.output, reasoning: p.reasoning + t.reasoning,
      costUsd: p.costUsd == null && t.costUsd == null ? null : (p.costUsd ?? 0) + (t.costUsd ?? 0),
    } : t;
  }
  return {
    input: add('input'), cacheRead: add('cacheRead'), cacheWrite: add('cacheWrite'), output: add('output'), reasoning: add('reasoning'), total: add('total'),
    costUsd: costs.length ? costs.reduce((a, b) => a + b, 0) : null, byModel, ...(xs.some(u => u.partial) ? { partial: true } : {}),
  };
}
