import type { Account } from '../../shared/types.ts';
import { resolveCli, runStreaming } from '../util/proc.ts';
import { gitIdentityEnv } from '../util/git.ts';
import { classifyClaudeRun, claudeQuota, parseEvents } from './claude-limits.ts';
import { readClaudeStatus } from './claude-control.ts';
import { invocationUsage } from '../usage.ts';
import { writeMcpConfig } from './mcp-config.ts';
import type { ProviderAdapter, RunOutcome, RunSpec } from './types.ts';
import { attachmentsPrompt } from './types.ts';
import { appConfig } from '../config.ts';
import { createRunTimer } from './timing.ts';
import { PLAN_TOOL, planEvent, planItems, type StreamEvent } from './plan.ts';

/**
 * Everything one line of Claude Code's stream says, in order. An assistant message can hold words and several tool
 * calls: each becomes its own event, so neither the words before a call nor the calls after the first are lost.
 */
export function describeClaudeEvents(line: string, resultReady?: () => void): StreamEvent[] {
  let e: any;
  try { e = JSON.parse(line); } catch { return [{ kind: 'raw', text: line.slice(0, 500) }]; }
  if (e.type === 'assistant') {
    const out: StreamEvent[] = [];
    let words: string[] = [];
    const flush = () => { if (words.length) out.push({ kind: 'text', text: words.join('\n') }); words = []; };
    for (const c of e.message?.content ?? []) {
      if (c.type === 'text' && c.text?.trim()) words.push(c.text.trim());
      if (c.type === 'tool_use') {
        flush();
        // The checklist: Plexus's plexus_plan tool (mcp__plexus__plexus_plan) or Claude Code's own TodoWrite.
        const plan = c.name === 'TodoWrite' ? planItems(c.input?.todos) : String(c.name).endsWith(PLAN_TOOL) ? planItems(c.input?.items) : null;
        out.push(plan ? planEvent(plan) : { kind: 'tool', text: `${c.name} ${summarizeInput(c.input)}` });
      }
    }
    flush();
    return out;
  }
  if (e.type === 'result') {
    if (e.subtype === 'success' && !e.is_error && !e.parent_tool_use_id && typeof e.result === 'string' && e.result.trim()) resultReady?.();
    return [{ kind: 'status', text: `result: ${e.subtype}${e.is_error ? ' (error)' : ''}` }];
  }
  if (e.type === 'rate_limit_event') {
    const w = e.rate_limit_info?.unifiedWindows;
    const pct = (x: any) => (typeof x?.utilization === 'number' ? Math.round(x.utilization * 100) + '%' : '?');
    return [{ kind: 'status', text: `quota ${e.rate_limit_info?.status}: 5h ${pct(w?.five_hour)} · week ${pct(w?.seven_day)}` }];
  }
  return [];
}

/** The first event of a line (tests and callers that look at one event). */
export function describeClaudeEvent(line: string): StreamEvent | null {
  return describeClaudeEvents(line)[0] ?? null;
}

/** The conversation id Claude Code reports in its stream (system init / result events). */
export function claudeSessionId(stdout: string): string | undefined {
  for (const e of parseEvents(stdout)) if (typeof e.session_id === 'string' && e.session_id) return e.session_id;
  return undefined;
}

function summarizeInput(input: any): string {
  if (!input || typeof input !== 'object') return '';
  const v = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.description ?? '';
  return String(v).slice(0, 200);
}

/**
 * Rules and role in the system prompt (identical across tasks of a role: cached), without the per-worktree sections
 * (cwd, git status) that would make every worktree's system prompt different. A resume does not keep it: it is sent
 * again when asked (systemOnResume: the coordinator's instructions every turn, the same text so it stays cached).
 */
export function systemArgs(spec: Pick<RunSpec, 'system' | 'resumeId' | 'systemOnResume'>): string[] {
  return spec.system && (!spec.resumeId || spec.systemOnResume) ? ['--append-system-prompt', spec.system, '--exclude-dynamic-system-prompt-sections'] : [];
}

/**
 * Claude Code adds a `Co-Authored-By: Claude …` trailer to the commits it makes (and a "Generated with Claude Code" line
 * to PRs), which GitHub shows as a second author. Commits made through Plexus carry only Plexus's identity
 * (gitIdentityEnv), so both are turned off: `attribution` on current CLIs, `includeCoAuthoredBy` on older ones.
 */
export const NO_ATTRIBUTION = { attribution: { commit: '', pr: '' }, includeCoAuthoredBy: false } as const;

/**
 * The built-in tools an agent needs. Every tool's schema rides in every model call, and Claude Code offers ~15 by default
 * (PowerShell, Monitor, ScheduleWakeup, ReportFindings, ListAgents, Skill, ToolSearch, WebSearch…: ~37k characters, or
 * ~10k tokens per call), which agents almost never use (docs/11-token-and-time-waste-audit.md). `Agent`: sub-agents for
 * wide explorations. One list for every run, coordinator included: the tool schemas head every request, so a
 * conversation resumed or forked with a different list (a forked solo task, its checkpoint, a fix in the author's
 * conversation) would be re-cached whole.
 */
export const AGENT_TOOLS = ['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'Agent'] as const;
export const READ_ONLY_TOOLS = ['Read', 'Glob', 'Grep'] as const;

/**
 * What else Claude Code adds to every call of a headless agent and nobody uses: the 30-skill listing (Plexus puts a
 * required skill's text in the prompt and points at optional ones), claude.ai connectors (not blocked by
 * --strict-mcp-config), auto-memory instructions, and the "the user hasn't heard from you" reminders that make the
 * model write status sentences no one reads.
 */
export const LEAN_SETTINGS = { ...NO_ATTRIBUTION, disableClaudeAiConnectors: true, autoMemoryEnabled: false } as const;
export const LEAN_ENV: Record<string, string> = {
  ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  // Not empty: on Windows an empty variable is the same as an unset one, and the default text asks for a status line.
  CLAUDE_CODE_SILENT_TURN_REMINDER_TEXT: 'No one reads progress messages in this run: continue without writing one.',
};

/** The tool and settings arguments of a run (the lean profile). */
export function leanArgs(spec: Pick<RunSpec, 'readOnly' | 'tools'>): string[] {
  const tools = spec.readOnly ? READ_ONLY_TOOLS : spec.tools ?? AGENT_TOOLS;
  return ['--tools', tools.join(','), '--disable-slash-commands', '--settings', JSON.stringify(LEAN_SETTINGS)];
}

export const claudeAdapter: ProviderAdapter = {
  provider: 'claude',

  accountEnv(account: Account) {
    return { CLAUDE_CONFIG_DIR: account.home };
  },

  async run(spec: RunSpec): Promise<RunOutcome> {
    const { cmd, prefixArgs } = resolveCli('claude');
    const args = [...prefixArgs, '-p', '--output-format', 'stream-json', '--verbose'];
    if (spec.resumeId) args.push('--resume', spec.resumeId);
    if (spec.resumeId && spec.forkSession) args.push('--fork-session');
    if (spec.model) args.push('--model', spec.model);
    if (spec.effort) args.push('--effort', spec.effort);
    args.push(...leanArgs(spec));
    args.push(...systemArgs(spec));
    // Only Plexus's own MCP server (if any): the user's MCP servers would add their tool schemas to every call.
    const mcp = writeMcpConfig(spec);
    if (mcp) args.push('--mcp-config', mcp);
    args.push('--strict-mcp-config');
    if (spec.autocompact && spec.autocompact >= 100_000) args.push('--autocompact', String(spec.autocompact));
    args.push('--dangerously-skip-permissions');
    const timer = createRunTimer('claude');
    const r = await runStreaming({
      cmd, args, cwd: spec.cwd, stdin: spec.prompt + attachmentsPrompt(spec), logPath: spec.logPath,
      env: { ...process.env, ...gitIdentityEnv(), ...LEAN_ENV, ...this.accountEnv(spec.account) },
      timeoutMs: spec.timeoutMs, idleTimeoutMs: spec.idleTimeoutMs, signal: spec.signal,
      onLine: (line, resultReady) => { timer.line(line); for (const d of describeClaudeEvents(line, resultReady)) spec.onEvent?.(d); },
      stopWhen: () => !!spec.maxCompactions && timer.compactions >= spec.maxCompactions,
    });
    const timing = timer.finish();
    const a = classifyClaudeRun({ stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode });
    const sessionId = claudeSessionId(r.stdout);
    return {
      exitCode: r.exitCode, finalText: a.finalText, killedReason: r.killedReason, sessionId, timing,
      usage: invocationUsage('claude', r.stdout, { resumeId: spec.resumeId, sessionId }),
      classification: { state: a.state, reason: a.reason, limitedWindow: a.limitedWindow, resetsAt: a.resetsAt, cooldownUntil: a.cooldownUntil, evidence: a.evidence },
      quota: claudeQuota(a.windows, 'cli-event'),
    };
  },

  async probe(account: Account) {
    // Free path first: login state and live quota through the control protocol (no model call).
    const st = await readClaudeStatus(account).catch(() => null);
    if (st?.loggedIn === false) return { classification: { state: 'needs_login' as const, reason: 'not_logged_in', evidence: ['initialize: no credentials'] }, quota: null };
    if (st?.classification) return { classification: st.classification, quota: st.quota };
    // Fallback: one tiny Haiku call, which reports the rate limits in its stream (costs a little quota).
    const { cmd, prefixArgs } = resolveCli('claude');
    const r = await runStreaming({
      cmd, args: [...prefixArgs, '-p', 'ok', '--model', appConfig().probeModel || 'haiku', '--output-format', 'stream-json', '--verbose', '--max-turns', '1', '--tools', ''],
      cwd: account.home, env: { ...process.env, ...this.accountEnv(account) }, timeoutMs: 90_000,
    });
    const a = classifyClaudeRun({ stdout: r.stdout, stderr: r.stderr, exitCode: r.exitCode });
    return {
      classification: { state: a.state, reason: a.reason, limitedWindow: a.limitedWindow, resetsAt: a.resetsAt, cooldownUntil: a.cooldownUntil, evidence: a.evidence },
      quota: claudeQuota(a.windows, 'probe'),
    };
  },

  async listModels(account: Account) {
    return (await readClaudeStatus(account)).models;
  },

  loginCommand(account: Account) {
    const { cmd, prefixArgs } = resolveCli('claude');
    return { cmd, args: [...prefixArgs, 'auth', 'login'], env: this.accountEnv(account) };
  },
};
