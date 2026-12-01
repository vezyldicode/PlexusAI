// Token and time audit of what Plexus ran (`plexus audit`). Reads the provider CLIs' own records, which are more
// detailed than Plexus's logs: Claude Code transcripts (<account home>/projects/<cwd>/<session>.jsonl, one entry per
// message with timestamps, per-call usage, the request shape and the attachments the CLI adds) and Codex rollouts
// (<account home>/sessions/**/rollout-*.jsonl); and Plexus's database (runs, chat turns) and run logs (quota events).
//
// W ("weighted tokens") puts the token kinds on one scale with the API price ratios: input 1, cache read 0.1, cache
// write 1.25, output 5. Within one model it tracks the subscription quota well (docs/11-token-and-time-waste-audit.md);
// across models the quota differs several times, so W is reported per model too.
//
// Re-read tax: every model call re-sends the whole context, so a tool result of r tokens costs r·1.25 when it is first
// cached plus r·0.1 for every later call of the session (an upper bound: a compaction drops it earlier).
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const WEIGHTS = { input: 1, cacheRead: 0.1, cacheWrite: 1.25, output: 5 } as const;

/** W of one Claude API usage object. */
export function claudeW(u: any): number {
  if (!u) return 0;
  return (u.input_tokens ?? 0) * WEIGHTS.input + (u.cache_read_input_tokens ?? 0) * WEIGHTS.cacheRead
    + (u.cache_creation_input_tokens ?? 0) * WEIGHTS.cacheWrite + (u.output_tokens ?? 0) * WEIGHTS.output;
}

/** W of one Plexus TokenUsage (runs.usage, chat message meta.tokens). */
export function usageW(u: any): number {
  if (!u) return 0;
  return (u.input ?? 0) + (u.cacheRead ?? 0) * WEIGHTS.cacheRead + (u.cacheWrite ?? 0) * WEIGHTS.cacheWrite + (u.output ?? 0) * WEIGHTS.output;
}

/** Characters to tokens for mixed code and prose (only used for tool results, whose token counts are not reported). */
export const charsToTokens = (chars: number) => Math.ceil(chars / 3.6);

export type ShellClass = 'install' | 'wait' | 'test' | 'build' | 'server' | 'git' | 'read-file' | 'search' | 'http' | 'script' | 'other';

export function shellClass(cmd: string): ShellClass {
  const c = String(cmd ?? '');
  if (/\b(npm|pnpm|yarn|bun)\s+(i|install|ci|add)\b|pip install|playwright install|uv (sync|pip)|python -m venv/.test(c)) return 'install';
  if (/\b(npm|pnpm|yarn)\s+(run\s+)?(test|t)\b|node --test|vitest|jest|pytest|playwright test|cargo test|go test/.test(c)) return 'test';
  if (/\b(tsc|typecheck|vite build|cargo build|eslint)\b|npm run (build|ui:build|lint)/.test(c)) return 'build';
  if (/(^|[;&|]\s*)(sleep|Start-Sleep|until)\b|wait-on/.test(c)) return 'wait';
  if (/npm (start|run dev)|nohup|http-server|\bserve\b/.test(c)) return 'server';
  if (/(^|[;&|(]\s*)git\b/.test(c)) return 'git';
  if (/\b(cat|head|tail|sed -n|Get-Content|type)\b/.test(c)) return 'read-file';
  if (/\b(grep|rg|find|ls|dir|Get-ChildItem|Select-String|wc)\b/.test(c)) return 'search';
  if (/curl|Invoke-WebRequest/.test(c)) return 'http';
  if (/\b(node|python|npx)\b/.test(c)) return 'script';
  return 'other';
}

export type ErrorClass = 'command missing' | 'shell quoting' | 'wrong path' | 'type error' | 'test failure' | 'edit mismatch' | 'timeout' | 'file lock' | 'npm' | 'git' | 'non-zero exit';

/** The error class of a failed tool result, or null when it did not fail. */
export function toolError(text: string, isError: boolean): ErrorClass | null {
  const t = text.slice(0, 3000);
  const failed = isError || /Exit code [1-9]|exit code [1-9]|error TS\d|npm ERR!|npm error|is not recognized|ParserError|command not found/.test(t);
  if (!failed) return null;
  if (/is not recognized|CommandNotFound|command not found/i.test(t)) return 'command missing';
  if (/ParserError|unexpected EOF|unexpected token|syntax error|unterminated/i.test(t)) return 'shell quoting';
  if (/No such file|ENOENT|does not exist|Cannot find path/i.test(t)) return 'wrong path';
  if (/error TS\d+/.test(t)) return 'type error';
  if (/String to replace not found|File has not been read|modified since/i.test(t)) return 'edit mismatch';
  if (/(✖|not ok \d|AssertionError|tests? failed|# fail [1-9])/.test(t)) return 'test failure';
  if (/timed out|Command timed out/i.test(t)) return 'timeout';
  if (/EPERM|EBUSY|Access is denied|used by another process/i.test(t)) return 'file lock';
  if (/npm ERR!|npm error/i.test(t)) return 'npm';
  if (/fatal:|error: pathspec|not a git repository/i.test(t)) return 'git';
  return 'non-zero exit';
}

/** A tool call whose only purpose is Plexus bookkeeping (result file, progress notes, checklist). */
export function isBookkeeping(name: string, input: any): boolean {
  if (/plexus_plan$|^TodoWrite$/.test(name)) return true;
  return /\.(plexus|swarm)-task[\\/](result\.json|progress\.md)/.test(String(input?.file_path ?? input?.command ?? ''));
}

export interface ToolStat { n: number; ms: number; maxMs: number; resultTokens: number; tax: number; errors: number }
const toolStat = (): ToolStat => ({ n: 0, ms: 0, maxMs: 0, resultTokens: 0, tax: 0, errors: 0 });
const addTool = (m: Record<string, ToolStat>, k: string, ms: number, tokens: number, tax: number, err: boolean) => {
  const x = m[k] ??= toolStat();
  x.n++; x.ms += ms; x.maxMs = Math.max(x.maxMs, ms); x.resultTokens += tokens; x.tax += tax; if (err) x.errors++;
};

export interface ClaudeSessionStats {
  file: string; kind: 'task' | 'chat'; startedAt: string | null;
  calls: number; W: number; input: number; cacheRead: number; cacheWrite: number; output: number; thinking: number;
  byModel: Record<string, { calls: number; W: number }>;
  firstCtx: number; firstWrite: number; maxCtx: number;
  toolSchemaChars: number; systemChars: number; toolNames: string[];
  attachments: Record<string, number>;
  tools: Record<string, ToolStat>; shell: Record<string, ToolStat>;
  errors: Record<string, number>; errorSamples: string[];
  bookkeepingCalls: number; bookkeepingW: number; toolSearchCalls: number; toolSearchW: number;
  reminderOutput: number; multiToolCalls: number;
  busts: { cause: string; tokens: number }[];
  compactions: { pre: number; post: number; ms: number }[];
  apiMs: number; toolMs: number; wallMs: number;
  longCommands: { ms: number; cls: ShellClass; cmd: string }[];
}

/** One Claude Code transcript (already parsed, one object per line). Sub-agent (sidechain) entries are left out. */
export function analyzeClaudeSession(entries: any[], kind: 'task' | 'chat', file = ''): ClaudeSessionStats {
  const s: ClaudeSessionStats = {
    file, kind, startedAt: null, calls: 0, W: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, thinking: 0, byModel: {},
    firstCtx: 0, firstWrite: 0, maxCtx: 0, toolSchemaChars: 0, systemChars: 0, toolNames: [], attachments: {},
    tools: {}, shell: {}, errors: {}, errorSamples: [], bookkeepingCalls: 0, bookkeepingW: 0, toolSearchCalls: 0, toolSearchW: 0,
    reminderOutput: 0, multiToolCalls: 0, busts: [], compactions: [], apiMs: 0, toolMs: 0, wallMs: 0, longCommands: [],
  };
  interface Call { id: string; u: any; model: string; ts: number; tools: any[]; before: string[]; reminder: boolean }
  const calls: Call[] = [];
  const byId = new Map<string, Call>();
  const uses = new Map<string, { name: string; input: any; ts: number; call: number }>();
  const results: { use: string; ts: number; text: string; isError: boolean }[] = [];
  let pending: string[] = [];
  let reminder = false;
  for (const e of entries) {
    if (!e || e.isSidechain) continue;
    if (!s.startedAt && typeof e.timestamp === 'string') s.startedAt = e.timestamp;
    if (e.type === 'api-request-shape' && e.shape && !s.toolSchemaChars) {
      s.toolSchemaChars = JSON.stringify(e.shape.tools ?? []).length;
      s.systemChars = (e.shape.system ?? []).reduce((a: number, b: any) => a + String(b?.text ?? '').length, 0);
      s.toolNames = (e.shape.tools ?? []).map((t: any) => String(t?.name));
    }
    if (e.type === 'attachment') {
      const t = String(e.attachment?.type ?? '?');
      s.attachments[t] = (s.attachments[t] ?? 0) + 1;
      pending.push(t);
      if (t === 'silent_turn_reminder') reminder = true;
    }
    if (e.type === 'system' && e.subtype === 'compact_boundary') {
      const m = e.compactMetadata ?? {};
      s.compactions.push({ pre: m.preTokens ?? 0, post: m.postTokens ?? 0, ms: m.durationMs ?? 0 });
      pending.push('compaction');
    }
    if (e.type === 'cost-state') { s.apiMs = e.totalAPIDuration ?? s.apiMs; s.toolMs = e.totalToolDuration ?? s.toolMs; s.wallMs = e.totalDuration ?? s.wallMs; }
    if (e.type === 'user') {
      const content = e.message?.content;
      if (typeof content === 'string') pending.push('user-turn');
      for (const b of Array.isArray(content) ? content : []) {
        if (b?.type !== 'tool_result') continue;
        const text = typeof b.content === 'string' ? b.content
          : Array.isArray(b.content) ? b.content.map((x: any) => x?.text ?? (x?.type === 'image' ? ' '.repeat(5000) : '')).join('') : '';
        results.push({ use: b.tool_use_id, ts: Date.parse(e.timestamp), text, isError: !!b.is_error });
      }
    }
    if (e.type === 'assistant' && e.message?.usage) {
      const id = String(e.message.id ?? `${calls.length}`);
      let c = byId.get(id);
      if (!c) {
        c = { id, u: e.message.usage, model: String(e.message.model ?? '?'), ts: Date.parse(e.timestamp), tools: [], before: pending, reminder };
        pending = []; reminder = false;
        byId.set(id, c); calls.push(c);
      }
      c.u = e.message.usage;
      for (const b of e.message.content ?? []) if (b?.type === 'tool_use') {
        c.tools.push(b);
        uses.set(b.id, { name: String(b.name), input: b.input, ts: Date.parse(e.timestamp), call: calls.length - 1 });
      }
    }
  }
  const n = calls.length;
  calls.forEach((c, i) => {
    const u = c.u, w = claudeW(u);
    const ctx = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    s.calls++; s.W += w;
    s.input += u.input_tokens ?? 0; s.cacheRead += u.cache_read_input_tokens ?? 0; s.cacheWrite += u.cache_creation_input_tokens ?? 0;
    s.output += u.output_tokens ?? 0; s.thinking += u.output_tokens_details?.thinking_tokens ?? 0;
    const bm = s.byModel[c.model] ??= { calls: 0, W: 0 }; bm.calls++; bm.W += w;
    s.maxCtx = Math.max(s.maxCtx, ctx);
    if (i === 0) { s.firstCtx = ctx; s.firstWrite = u.cache_creation_input_tokens ?? 0; }
    if (c.tools.length > 1) s.multiToolCalls++;
    if (c.reminder) s.reminderOutput += u.output_tokens ?? 0;
    if (c.tools.length && c.tools.every(t => isBookkeeping(t.name, t.input))) { s.bookkeepingCalls++; s.bookkeepingW += w; }
    if (c.tools.some(t => t.name === 'ToolSearch')) { s.toolSearchCalls++; s.toolSearchW += w; }
    if (i > 0 && (u.cache_creation_input_tokens ?? 0) > 15_000) {
      const gap = c.ts - calls[i - 1].ts;
      const cause = c.before.includes('compaction') ? 'after compaction' : gap > 3_600_000 ? 'idle over 1 h (cache TTL)'
        : c.before.includes('user-turn') ? 'new turn of a resumed conversation' : c.before.includes('thinking_drop') ? 'thinking dropped (prefix mismatch)'
        : c.before.some(x => /deferred_tools|mcp_instructions|skill_listing|agent_listing/.test(x)) ? 'tool or skill list changed'
        : calls[i - 1].tools.some(t => /ToolSearch|Skill/.test(t.name)) ? 'after ToolSearch / Skill' : 'large new tool output';
      s.busts.push({ cause, tokens: u.cache_creation_input_tokens });
    }
  });
  for (const r of results) {
    const use = uses.get(r.use);
    if (!use) continue;
    const tokens = charsToTokens(r.text.length);
    const later = Math.max(0, n - 1 - use.call);
    const tax = tokens * (WEIGHTS.cacheWrite + WEIGHTS.cacheRead * later);
    const ms = Math.max(0, r.ts - use.ts);
    const err = toolError(r.text, r.isError);
    const name = use.name.replace(/^mcp__.+?__/, 'mcp:');
    addTool(s.tools, name, ms, tokens, tax, !!err);
    if (err) {
      s.errors[err] = (s.errors[err] ?? 0) + 1;
      if (s.errorSamples.length < 5) s.errorSamples.push(`${err}: ${String(use.input?.command ?? use.input?.file_path ?? '').slice(0, 100)}`);
    }
    if (use.name === 'Bash' || use.name === 'PowerShell') {
      const cls = shellClass(use.input?.command);
      addTool(s.shell, cls, ms, tokens, tax, !!err);
      if (ms > 120_000 || cls === 'install' || cls === 'wait') s.longCommands.push({ ms, cls, cmd: String(use.input?.command ?? '').replace(/\s+/g, ' ').slice(0, 140) });
    }
  }
  return s;
}

export interface CodexSessionStats {
  file: string; startedAt: string | null; calls: number; W: number; uncached: number; cached: number; output: number; reasoning: number;
  firstCtx: number; instructionChars: number; tools: Record<string, ToolStat>; shell: Record<string, ToolStat>; quotaDelta: number | null;
}

/** One Codex rollout (parsed lines). */
export function analyzeCodexSession(entries: any[], file = ''): CodexSessionStats {
  const s: CodexSessionStats = { file, startedAt: null, calls: 0, W: 0, uncached: 0, cached: 0, output: 0, reasoning: 0, firstCtx: 0, instructionChars: 0, tools: {}, shell: {}, quotaDelta: null };
  const meta = entries.find(e => e?.type === 'session_meta');
  s.startedAt = meta?.timestamp ?? null;
  s.instructionChars = String(meta?.payload?.base_instructions?.text ?? '').length
    + entries.filter(e => e?.type === 'response_item' && e.payload?.type === 'message' && e.payload.role === 'developer').reduce((a, e) => a + JSON.stringify(e.payload.content ?? '').length, 0);
  const counts = entries.filter(e => e?.payload?.type === 'token_count' && e.payload.info?.last_token_usage);
  const quota: number[] = counts.map(e => e.payload.rate_limits?.primary?.used_percent).filter((x: any) => typeof x === 'number');
  if (quota.length > 1) s.quotaDelta = quota[quota.length - 1] - quota[0];
  counts.forEach((e, i) => {
    const u = e.payload.info.last_token_usage;
    const unc = Math.max(0, (u.input_tokens ?? 0) - (u.cached_input_tokens ?? 0));
    s.calls++; s.uncached += unc; s.cached += u.cached_input_tokens ?? 0; s.output += u.output_tokens ?? 0; s.reasoning += u.reasoning_output_tokens ?? 0;
    s.W += unc + WEIGHTS.cacheRead * (u.cached_input_tokens ?? 0) + WEIGHTS.output * (u.output_tokens ?? 0);
    if (i === 0) s.firstCtx = u.input_tokens ?? 0;
  });
  const calls = new Map<string, { name: string; input: string; ts: number; at: number }>();
  let at = 0;
  for (const e of entries) {
    if (e?.payload?.type === 'token_count') at++;
    if (e?.type !== 'response_item') continue;
    const t = String(e.payload?.type ?? '');
    if (/call$/.test(t)) calls.set(e.payload.call_id, { name: String(e.payload.name ?? t), input: String(e.payload.input ?? e.payload.arguments ?? ''), ts: Date.parse(e.timestamp), at });
    if (/call_output$/.test(t)) {
      const c = calls.get(e.payload.call_id);
      if (!c) continue;
      const out = typeof e.payload.output === 'string' ? e.payload.output : JSON.stringify(e.payload.output ?? '');
      const tokens = charsToTokens(out.length);
      const tax = tokens * (1 + WEIGHTS.cacheRead * Math.max(0, s.calls - c.at));
      const ms = Math.max(0, Date.parse(e.timestamp) - c.ts);
      const err = toolError(out, false);
      addTool(s.tools, c.name, ms, tokens, tax, !!err);
      if (c.name === 'exec' || c.name === 'shell' || c.name === 'exec_command') addTool(s.shell, shellClass(c.input), ms, tokens, tax, !!err);
    }
  }
  return s;
}

const readJsonl = (f: string): any[] => readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);

function walk(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) walk(p, out); else if (f.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

export interface RunStats {
  runs: number; W: number;
  byKind: Record<string, { runs: number; W: number }>;
  wasted: Record<string, { runs: number; W: number }>;
  /** W per 1 % of the 5-hour window, per model, from runs that saw the window move. */
  wPerQuotaPercent: Record<string, number[]>;
  chatTurns: number; chatW: number;
  requests: { task: string; title: string; coordinatorW: number; agentW: number }[];
}

/** Plexus's database: tokens per run kind, runs that produced nothing usable, quota per W, end-to-end cost of chat requests. */
export function analyzeRuns(db: DatabaseSync, since: string | null): RunStats {
  const s: RunStats = { runs: 0, W: 0, byKind: {}, wasted: {}, wPerQuotaPercent: {}, chatTurns: 0, chatW: 0, requests: [] };
  const rows = db.prepare(`SELECT r.task_id, r.outcome, r.classification, r.usage, r.log_path, t.kind FROM runs r JOIN tasks t ON t.id = r.task_id
                           WHERE r.usage IS NOT NULL AND (? IS NULL OR r.started_at >= ?)`).all(since, since) as any[];
  const byTask = new Map<string, number>();
  for (const r of rows) {
    const u = JSON.parse(r.usage ?? 'null');
    if (!u) continue;
    const w = usageW(u);
    s.runs++; s.W += w;
    byTask.set(r.task_id, (byTask.get(r.task_id) ?? 0) + w);
    const k = s.byKind[r.kind] ??= { runs: 0, W: 0 }; k.runs++; k.W += w;
    if (r.outcome !== 'success') {
      const reason = String(JSON.parse(r.classification ?? '{}')?.reason ?? r.outcome ?? '?');
      const why = /limited|usage limit|rate_limit/.test(reason) ? 'quota exhausted mid-run' : /no result produced/.test(reason) ? 'no usable result'
        : /stopped by user/.test(reason) ? 'stopped by user' : /^blocked/.test(reason) ? 'blocked' : /killed|timeout|idle/.test(reason) ? 'killed (timeout / idle)' : `${r.outcome}`;
      const x = s.wasted[why] ??= { runs: 0, W: 0 }; x.runs++; x.W += w;
    }
    if (r.log_path && existsSync(r.log_path)) {
      const text = readFileSync(r.log_path, 'utf8');
      const util = [...text.matchAll(/"five_hour":\{[^}]*?"utilization":([0-9.]+)/g)].map(m => Number(m[1]));
      const models = Object.keys(u.byModel ?? {});
      if (util.length > 1 && models.length === 1) {
        const d = (util.at(-1)! - util[0]) * 100;
        if (d >= 2) (s.wPerQuotaPercent[models[0]] ??= []).push(w / d);
      }
    }
  }
  const msgs = db.prepare(`SELECT session_id, meta, created_at FROM messages WHERE author = 'coordinator' AND meta LIKE '%"tokens"%' AND (? IS NULL OR created_at >= ?) ORDER BY id`).all(since, since) as any[];
  const turns = msgs.map(m => ({ session: m.session_id, at: m.created_at as string, W: usageW(JSON.parse(m.meta)?.tokens) }));
  for (const t of turns) { s.chatTurns++; s.chatW += t.W; }
  const tasks = db.prepare(`SELECT id, seq, title, parent_id, origin_session_id, created_at FROM tasks WHERE adhoc = 1 AND (? IS NULL OR created_at >= ?)`).all(since, since) as any[];
  const all = db.prepare('SELECT id, parent_id FROM tasks').all() as any[];
  const kids = (id: string): string[] => all.filter(x => x.parent_id === id).flatMap(x => [x.id, ...kids(x.id)]);
  for (const t of tasks.filter(x => !x.parent_id && x.origin_session_id)) {
    const limit = new Date(Date.parse(t.created_at) + 5000).toISOString();
    const turn = turns.filter(x => x.session === t.origin_session_id && x.at <= limit).at(-1);
    const agentW = [t.id, ...kids(t.id)].reduce((a, id) => a + (byTask.get(id) ?? 0), 0);
    s.requests.push({ task: `T${t.seq}`, title: String(t.title).slice(0, 60), coordinatorW: turn?.W ?? 0, agentW });
  }
  return s;
}

export interface AuditReport {
  since: string | null;
  claude: ClaudeSessionStats[];
  codex: CodexSessionStats[];
  runs: RunStats | null;
}

/** Collect everything under a Plexus home: account transcripts/rollouts and the database. */
export function collectAudit(home: string, since: string | null = null): AuditReport {
  const accounts = join(home, 'accounts');
  const claude: ClaudeSessionStats[] = [];
  const codex: CodexSessionStats[] = [];
  for (const a of existsSync(accounts) ? readdirSync(accounts) : []) {
    const projects = join(accounts, a, 'projects');
    if (existsSync(projects)) for (const d of readdirSync(projects)) {
      const dir = join(projects, d);
      if (!statSync(dir).isDirectory()) continue;
      for (const f of readdirSync(dir).filter(x => x.endsWith('.jsonl'))) {
        const s = analyzeClaudeSession(readJsonl(join(dir, f)), /worktrees/.test(d) ? 'task' : 'chat', join(d, f));
        if (s.calls && (!since || (s.startedAt ?? '') >= since)) claude.push(s);
      }
    }
    for (const f of walk(join(accounts, a, 'sessions'))) {
      if (!basename(f).startsWith('rollout-')) continue;
      const s = analyzeCodexSession(readJsonl(f), f);
      if (s.calls && (!since || (s.startedAt ?? '') >= since)) codex.push(s);
    }
  }
  const dbFile = ['plexus.db', 'swarm.db'].map(f => join(home, f)).find(existsSync);
  let runs: RunStats | null = null;
  if (dbFile) {
    const db = new DatabaseSync(dbFile, { readOnly: true });
    try { runs = analyzeRuns(db, since); } finally { db.close(); }
  }
  return { since, claude, codex, runs };
}

// ---------------- report ----------------

const k = (x: number) => `${(x / 1000).toFixed(x >= 10_000 ? 0 : 1)}k`;
const pct = (a: number, b: number) => (b ? `${(100 * a / b).toFixed(1)}%` : '-');
const min = (ms: number) => `${(ms / 60000).toFixed(1)} min`;
const median = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y); return a.length ? a[a.length >> 1] : 0; };
const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);

function mergeTools(list: Record<string, ToolStat>[]): Record<string, ToolStat> {
  const out: Record<string, ToolStat> = {};
  for (const m of list) for (const [name, x] of Object.entries(m)) {
    const o = out[name] ??= toolStat();
    o.n += x.n; o.ms += x.ms; o.maxMs = Math.max(o.maxMs, x.maxMs); o.resultTokens += x.resultTokens; o.tax += x.tax; o.errors += x.errors;
  }
  return out;
}

function toolTable(m: Record<string, ToolStat>, total: number, limit = 14): string {
  const rows = Object.entries(m).sort((a, b) => b[1].tax - a[1].tax).slice(0, limit);
  return rows.map(([name, x]) => `  ${name.padEnd(26)} ${String(x.n).padStart(5)}  ${min(x.ms).padStart(10)}  max ${String(Math.round(x.maxMs / 1000)).padStart(4)}s  result ${k(x.resultTokens).padStart(6)}  re-read ${k(x.tax).padStart(7)} (${pct(x.tax, total)})  errors ${x.errors}`).join('\n');
}

export function formatAudit(r: AuditReport): string {
  const out: string[] = [];
  const C = r.claude, X = r.codex;
  out.push(`PLEXUS AUDIT${r.since ? ` since ${r.since}` : ''}  (W = input + 0.1·cache read + 1.25·cache write + 5·output)`);
  if (C.length) {
    const W = sum(C, s => s.W), calls = sum(C, s => s.calls);
    const tasks = C.filter(s => s.kind === 'task');
    out.push(`\n== Claude Code: ${C.length} sessions (${tasks.length} task, ${C.length - tasks.length} chat), ${calls} model calls, W ${k(W)}`);
    out.push(`  output ${k(sum(C, s => s.output))} (thinking ${k(sum(C, s => s.thinking))}) = ${pct(5 * sum(C, s => s.output), W)} of W; cache read ${k(sum(C, s => s.cacheRead))}; cache write ${k(sum(C, s => s.cacheWrite))}`);
    const models: Record<string, { calls: number; W: number }> = {};
    for (const s of C) for (const [m, v] of Object.entries(s.byModel)) { const o = models[m] ??= { calls: 0, W: 0 }; o.calls += v.calls; o.W += v.W; }
    out.push(`  by model: ${Object.entries(models).sort((a, b) => b[1].W - a[1].W).map(([m, v]) => `${m} ${k(v.W)} (${v.calls} calls)`).join(' · ')}`);
    out.push(`  time: API ${min(sum(C, s => s.apiMs))}, tools ${min(sum(C, s => s.toolMs))}, wall ${min(sum(C, s => s.wallMs))}`);
    out.push(`\n-- Fixed context (every call carries it)`);
    out.push(`  first call: median context ${k(median(C.map(s => s.firstCtx)))}, median written to cache ${k(median(C.map(s => s.firstWrite)))}`);
    out.push(`  tool schemas: median ${median(C.map(s => s.toolSchemaChars).filter(Boolean))} chars; system prompt median ${median(C.map(s => s.systemChars).filter(Boolean))} chars`);
    const names: Record<string, number> = {};
    for (const s of C) for (const t of s.toolNames) names[t] = (names[t] ?? 0) + 1;
    out.push(`  tools offered (sessions): ${Object.entries(names).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${t} ${n}`).join(', ') || '(no request shapes recorded)'}`);
    const att: Record<string, number> = {};
    for (const s of C) for (const [a, n] of Object.entries(s.attachments)) att[a] = (att[a] ?? 0) + n;
    out.push(`  attachments added by the CLI: ${Object.entries(att).sort((a, b) => b[1] - a[1]).map(([a, n]) => `${a} ${n}`).join(', ')}`);
    out.push(`\n-- Re-read tax of tool results: ${k(sum(C, s => sum(Object.values(s.tools), t => t.tax)))} (${pct(sum(C, s => sum(Object.values(s.tools), t => t.tax)), W)} of W)`);
    out.push(`  tool                       calls        time               result      re-read tax          errors`);
    out.push(toolTable(mergeTools(C.map(s => s.tools)), W));
    out.push(`  shell commands by class:`);
    out.push(toolTable(mergeTools(C.map(s => s.shell)), W));
    out.push(`\n-- Calls that only served bookkeeping or tooling`);
    out.push(`  bookkeeping only (result.json / progress.md / checklist): ${sum(C, s => s.bookkeepingCalls)} calls, W ${k(sum(C, s => s.bookkeepingW))} (${pct(sum(C, s => s.bookkeepingW), W)})`);
    out.push(`  ToolSearch (loading deferred tools): ${sum(C, s => s.toolSearchCalls)} calls, W ${k(sum(C, s => s.toolSearchW))}`);
    out.push(`  silent-turn reminders: ${att.silent_turn_reminder ?? 0}, output after them ${k(sum(C, s => s.reminderOutput))}`);
    out.push(`  calls with several tools at once: ${pct(sum(C, s => s.multiToolCalls), calls)}`);
    const errs: Record<string, number> = {};
    for (const s of C) for (const [e, n] of Object.entries(s.errors)) errs[e] = (errs[e] ?? 0) + n;
    out.push(`  failed tool calls: ${Object.entries(errs).sort((a, b) => b[1] - a[1]).map(([e, n]) => `${e} ${n}`).join(', ') || 'none'}`);
    const busts: Record<string, { n: number; t: number }> = {};
    for (const s of C) for (const b of s.busts) { const o = busts[b.cause] ??= { n: 0, t: 0 }; o.n++; o.t += b.tokens; }
    out.push(`\n-- Cache rewritten mid-session (>15k): ${Object.entries(busts).sort((a, b) => b[1].t - a[1].t).map(([c, v]) => `${c} ${v.n}× ${k(v.t)}`).join('; ') || 'none'}`);
    const comps = C.flatMap(s => s.compactions);
    out.push(`  compactions: ${comps.length}${comps.length ? `, at median ${k(median(comps.map(c => c.pre)))}, ${min(sum(comps, c => c.ms))} in total` : ''}`);
    const long = C.flatMap(s => s.longCommands).sort((a, b) => b.ms - a.ms);
    out.push(`\n-- Slow, waiting and install commands: ${long.length}, ${min(sum(long, l => l.ms))}`);
    for (const l of long.slice(0, 8)) out.push(`  ${String(Math.round(l.ms / 1000)).padStart(4)}s ${l.cls.padEnd(9)} ${l.cmd}`);
  }
  if (X.length) {
    const W = sum(X, s => s.W);
    out.push(`\n== Codex: ${X.length} sessions, ${sum(X, s => s.calls)} calls, W ${k(W)}; cache hit ${pct(sum(X, s => s.cached), sum(X, s => s.cached + s.uncached))}; output ${k(sum(X, s => s.output))}`);
    out.push(`  first call median ${k(median(X.map(s => s.firstCtx)))}; instructions median ${median(X.map(s => s.instructionChars))} chars`);
    out.push(`  re-read tax: ${k(sum(X, s => sum(Object.values(s.tools), t => t.tax)))} (${pct(sum(X, s => sum(Object.values(s.tools), t => t.tax)), W)} of W)`);
    out.push(toolTable(mergeTools(X.map(s => s.shell)), W));
  }
  const R = r.runs;
  if (R) {
    out.push(`\n== Plexus runs: ${R.runs}, W ${k(R.W)}; chat turns ${R.chatTurns}, W ${k(R.chatW)} (${pct(R.chatW, R.W + R.chatW)} of all)`);
    out.push(`  by kind: ${Object.entries(R.byKind).sort((a, b) => b[1].W - a[1].W).map(([kind, v]) => `${kind} ${k(v.W)}/${v.runs}`).join(' · ')}`);
    out.push(`  not successful: ${Object.entries(R.wasted).sort((a, b) => b[1].W - a[1].W).map(([w, v]) => `${w} ${v.runs} runs ${k(v.W)} (${pct(v.W, R.W)})`).join('; ') || 'none'}`);
    out.push(`  W per 1% of the 5-hour quota: ${Object.entries(R.wPerQuotaPercent).map(([m, xs]) => `${m} median ${k(median(xs))} (${xs.length} runs)`).join(' · ') || 'no data'}`);
    if (R.requests.length) {
      const tot = R.requests.map(q => q.coordinatorW + q.agentW);
      out.push(`  chat requests: ${R.requests.length}, median ${k(median(tot))} each (coordinator ${pct(sum(R.requests, q => q.coordinatorW), sum(tot, x => x))} of it)`);
    }
  }
  return out.join('\n');
}
