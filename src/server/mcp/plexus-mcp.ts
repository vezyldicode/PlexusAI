// The coordinator's `plexus` tools: a minimal MCP server (JSON-RPC 2.0, one message per line on stdio) that the
// coordinator's CLI starts (claude --mcp-config / codex -c mcp_servers.plexus...). Each tool calls the daemon's API.
// Environment: PLEXUS_API (http://127.0.0.1:<port>), PLEXUS_TOKEN, PLEXUS_PROJECT, PLEXUS_SESSION; PLEXUS_TOOLS (comma
// separated) limits the tools offered: task agents get only plexus_plan, which needs none of the others.
import { createInterface } from 'node:readline';

const API = process.env.PLEXUS_API ?? '';
const TOKEN = process.env.PLEXUS_TOKEN ?? '';
const PROJECT = process.env.PLEXUS_PROJECT ?? '';
const SESSION = process.env.PLEXUS_SESSION ?? '';

interface Tool { name: string; description: string; inputSchema: Record<string, unknown>; call: (a: any) => Promise<string> }

async function api(method: string, path: string, body?: unknown): Promise<any> {
  const r = await fetch(`${API}${path}`, {
    method, headers: { 'content-type': 'application/json', 'x-plexus-token': TOKEN }, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error ?? `HTTP ${r.status}`);
  return j;
}

const obj = (props: Record<string, unknown> = {}, required: string[] = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const str = (description: string) => ({ type: 'string', description });
const FOLLOWS = { type: 'array', items: { type: 'string' }, description: 'earlier tasks this edit fixes or changes (e.g. ["T15"]): it joins their Request, or groups standalone ones with it into a new Request' };
const P = encodeURIComponent(PROJECT);

const STEP_STATUS = ['pending', 'in_progress', 'completed'];

const all: Tool[] = [
  {
    // The call itself is the record: Plexus reads the list from the agent's stream and shows it as a checklist.
    name: 'plexus_plan',
    description: 'Your checklist for this work, shown to the user. Send the whole list each time: once when you have a plan of several steps, then again whenever a step starts or finishes. Exactly one step is in_progress while you work.',
    inputSchema: obj({
      items: {
        type: 'array', minItems: 1, description: 'Every step, in order',
        items: obj({ step: str('what the step does, a short imperative phrase'), status: { type: 'string', enum: STEP_STATUS } }, ['step', 'status']),
      },
    }, ['items']),
    call: async a => {
      const items: any[] = Array.isArray(a.items) ? a.items : [];
      return `Plan noted: ${items.filter(x => x?.status === 'completed').length} of ${items.length} steps done.`;
    },
  },
  {
    name: 'plexus_status', description: 'Project status: phase, tasks (status, account, paths, errors), accounts and quota, recent events.',
    inputSchema: obj(), call: async () => (await api('GET', `/api/projects/${P}/status-digest${SESSION ? `?session=${encodeURIComponent(SESSION)}` : ''}`)).text,
  },
  {
    name: 'plexus_task', description: 'One task: description, result (summary, evaluation, issues), error, runs with tokens and log paths, worktree, branch, lane.',
    inputSchema: obj({ id: str('task id, e.g. T5') }, ['id']),
    call: async a => JSON.stringify(await api('GET', `/api/projects/${P}/tasks/${encodeURIComponent(a.id)}`), null, 2),
  },
  {
    name: 'plexus_task_log', description: 'What the agent of a task did (its messages, tool calls, status lines), newest last. Use grep to filter.',
    inputSchema: obj({ id: str('task id, e.g. T5'), tail: { type: 'number', description: 'last N lines (default 120)' }, grep: str('only lines containing this text (case-insensitive)'), run: { type: 'number', description: 'run id (default: the last run)' } }, ['id']),
    call: async a => {
      const q = new URLSearchParams({ tail: String(a.tail ?? 120), ...(a.grep ? { grep: a.grep } : {}), ...(a.run ? { run: String(a.run) } : {}) });
      const j = await api('GET', `/api/projects/${P}/tasks/${encodeURIComponent(a.id)}/events?${q}`);
      return `${j.header}\n${j.lines.join('\n') || '(no lines)'}`;
    },
  },
  {
    name: 'plexus_action', description: 'Apply one Plexus action from the OUTPUT action list, including task work and close_request, reopen_request, move_task, set_session_request.',
    inputSchema: obj({ action: { type: 'object', description: 'e.g. {"type":"continue_task","task_id":"T5","instructions":"..."}' } }, ['action']),
    call: async a => (await api('POST', `/api/projects/${P}/actions`, { actions: [a.action], sessionId: SESSION, by: 'coordinator' })).applied.join('\n'),
  },
  {
    name: 'plexus_main_begin', description: 'Before editing files in the main checkout: holds merges back until plexus_main_commit (10 minutes at most). One chat at a time: if another chat is editing the folder, it says so and you use plexus_workspace instead.',
    inputSchema: obj(), call: async () => (await api('POST', `/api/projects/${P}/main/begin`, { sessionId: SESSION })).text,
  },
  {
    name: 'plexus_main_commit', description: 'Finish your edits in the main checkout and let merges continue. The edits stay uncommitted for the user to review (Plexus commits them only when auto-commit is on in Settings).',
    inputSchema: obj({ message: str('what you changed (used as the commit message only with auto-commit on)'), follows: FOLLOWS }, ['message']),
    call: async a => (await api('POST', `/api/projects/${P}/main/commit`, { message: a.message, follows: a.follows, sessionId: SESSION })).text,
  },
  {
    name: 'plexus_workspace', description: 'Your own git worktree (an internal branch of this chat only) for larger changes; returns its path.',
    inputSchema: obj(), call: async () => (await api('POST', `/api/projects/${P}/coordinator-workspace`, { sessionId: SESSION })).text,
  },
  {
    name: 'plexus_workspace_merge', description: 'Merge your worktree through the merge queue; the result reaches the project folder as uncommitted changes (committed on the branch only with auto-commit on).',
    inputSchema: obj({ message: str('what the change does'), follows: FOLLOWS }, ['message']),
    call: async a => (await api('POST', `/api/projects/${P}/coordinator-workspace/merge`, { message: a.message, follows: a.follows, sessionId: SESSION })).text,
  },
];

const list = (v: string | undefined) => (v ?? '').split(',').map(x => x.trim()).filter(Boolean);
const only = list(process.env.PLEXUS_TOOLS);
const tools = only.length ? all.filter(t => only.includes(t.name)) : all;
// PLEXUS_CALLABLE: the tools that may be called (the rest is listed only, see forkedTaskMcp in spec.ts).
const callable = list(process.env.PLEXUS_CALLABLE);

const send = (msg: unknown) => process.stdout.write(JSON.stringify(msg) + '\n');
const reply = (id: unknown, result: unknown) => send({ jsonrpc: '2.0', id, result });
const fail = (id: unknown, code: number, message: string) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function handle(m: any) {
  const { id, method, params } = m ?? {};
  if (id === undefined || id === null) return; // notifications (initialized, cancelled)
  switch (method) {
    case 'initialize':
      return reply(id, { protocolVersion: params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'plexus', version: '1.0.0' } });
    case 'ping': return reply(id, {});
    case 'tools/list': return reply(id, { tools: tools.map(({ call: _c, ...t }) => t) });
    case 'tools/call': {
      const t = tools.find(x => x.name === params?.name);
      if (!t) return fail(id, -32602, `unknown tool ${params?.name}`);
      if (callable.length && !callable.includes(t.name)) {
        return reply(id, { content: [{ type: 'text', text: `${t.name} is the coordinator's tool; as an agent you can use only ${callable.join(', ')}.` }], isError: true });
      }
      try { return reply(id, { content: [{ type: 'text', text: await t.call(params?.arguments ?? {}) }] }); }
      catch (e: any) { return reply(id, { content: [{ type: 'text', text: `Error: ${e?.message ?? e}` }], isError: true }); }
    }
    default: return fail(id, -32601, `method not found: ${method}`);
  }
}

createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return;
  let m: any;
  try { m = JSON.parse(line); } catch { return fail(null, -32700, 'parse error'); }
  void handle(m);
});
