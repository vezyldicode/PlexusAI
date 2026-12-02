import type { Request, RequestReview } from './types.ts';

declare const __DEV_TOKEN__: string;
declare global { interface Window { PLEXUS_TOKEN?: string } }

export const token: string = window.PLEXUS_TOKEN || __DEV_TOKEN__ || new URLSearchParams(location.search).get('token') || '';

export async function api<T = any>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-plexus-token': token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(j.error ?? `HTTP ${r.status}`), j);
  return j as T;
}

export const projectRequests = (projectId: string) => api<Request[]>('GET', `/api/projects/${projectId}/requests`);
export interface ChatCommandInput { name: string; args?: string }
export interface ChatCommand { name: string; kind: 'ui' | 'control' | 'context' | 'skill' | 'template'; description: string; argHint: string; args?: 'task' | 'request' | 'text' }
export const chatCommands = (project: string, scope: 'coordinator' | 'agent' = 'coordinator') => api<ChatCommand[]>('GET', `/api/chat-commands?scope=${scope}&project=${encodeURIComponent(project)}`);
export const sendChatCommand = (projectId: string, sessionId: string, command: ChatCommandInput, text = '') => api('POST', `/api/projects/${projectId}/messages`, { sessionId, text, command });
export const sendAgentCommand = (taskId: string, command: ChatCommandInput, text = '') => api('POST', `/api/tasks/${taskId}/message`, { text, command });
export const requestReviews = (id: string) => api<RequestReview[]>('GET', `/api/requests/${id}/reviews`);
export const verifyRequest = (id: string) => api<Request>('POST', `/api/requests/${id}/verify`);
export const markRequestDone = (id: string) => api<Request>('POST', `/api/requests/${id}/done`);
export const acceptRequest =(id: string) => api<Request>('PATCH', `/api/requests/${id}`, { stage: 'accepted' });
export const rejectRequest = (id: string, feedback: string) => api<Request>('PATCH', `/api/requests/${id}`, { verdict: 'rejected', feedback });

export interface PlexusEvent { id: number; projectId: string | null; type: string; data: any; createdAt: string }

/** WebSocket with automatic reconnect. */
export function connectEvents(onEvent: (e: PlexusEvent) => void, onStatus: (connected: boolean) => void): () => void {
  let ws: WebSocket | null = null;
  let closed = false;
  let retry: number | undefined;
  const open = () => {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/api/ws?token=${encodeURIComponent(token)}`);
    ws.onopen = () => onStatus(true);
    ws.onmessage = m => { try { onEvent(JSON.parse(m.data)); } catch { /* ignore */ } };
    ws.onclose = () => { onStatus(false); if (!closed) retry = window.setTimeout(open, 2000); };
  };
  open();
  return () => { closed = true; clearTimeout(retry); ws?.close(); };
}

export const timeAgo = (iso?: string | null) => {
  if (!iso) return '';
  const s = Math.round((Date.now() - Date.parse(iso)) / 1000);
  if (s < 0) { const f = -s; return f < 3600 ? `in ${Math.round(f / 60)}m` : `in ${(f / 3600).toFixed(1)}h`; }
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
};

export const clock = (iso?: string | null) => (iso ? new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '');
