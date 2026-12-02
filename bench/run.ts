// Token benchmark: the same tasks on a fresh copy of bench/fixture, done by Claude Code directly (`claude -p`, the
// account's own defaults, as a person typing the request would) and through one or more Plexus daemons (chat →
// coordinator → agents). Every task has a hidden acceptance check (bench/check.mjs). Reports W (weighted tokens, see
// src/server/audit.ts), model calls, output, time, the 5-hour quota the account moved and pass/fail.
//
//   node bench/run.ts --self-test        checks fail on the fixture and pass on the reference solutions (no AI)
//   node bench/run.ts --home <account home> --modes cc,new,old \
//        --plexus new=<plexus home>@<port> --plexus old=<plexus home>@<port> [--account bench-claude]
//        [--tasks t01-typo,t03-negative-money] [--repeat 1] [--timeout 30] [--pause-above 88] [--label name]
//   node bench/run.ts --compare bench/results/a.json
//
// Modes run interleaved per task (task 1 in every mode, then task 2...), so they meet the same conditions. Before each
// run, when the account's 5-hour window is above --pause-above percent, the runner waits for its reset: no run is cut
// off by the quota. Each Plexus target is its own daemon and data folder whose only account is the one under test, so
// every token it spends is on that account. Results are saved after every run.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { claudeW, usageW } from '../src/server/audit.ts';
import { resolveCli, runStreaming } from '../src/server/util/proc.ts';
import { readClaudeStatus } from '../src/server/adapters/claude-control.ts';
import type { Account } from '../src/shared/types.ts';

const here = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const flag = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : 'true') : undefined; };
const flags = (name: string) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? [argv[i + 1]] : []));

interface Task { id: string; size: string; prompt: string }
export interface Outcome {
  task: string; size: string; mode: string; pass: boolean; detail: string; W: number; calls: number; output: number;
  seconds: number; quotaBefore: number | null; quotaAfter: number | null; models: string[]; dir: string; startedAt: string; endedAt: string;
  answer: string; runs?: number; coordinatorW?: number; coordinatorTurns?: number; taskKinds?: string[]; byModel?: Record<string, number>; label?: string;
}
interface Target { name: string; home: string; port: number; account: string }

const tasks: Task[] = JSON.parse(readFileSync(join(here, 'tasks.json'), 'utf8'));
const log = (s: string) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${s}`);

/** A fresh git repository with the fixture in it (the mode in its name, so transcripts can be told apart later). */
function prepare(id: string, mode = 'x'): string {
  const dir = mkdtempSync(join(tmpdir(), `plexus-bench-${mode}-${id}-`));
  cpSync(join(here, 'fixture'), dir, { recursive: true });
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, stdio: 'ignore' });
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', 'add', '-A');
  git('-c', 'user.name=bench', '-c', 'user.email=bench@example.invalid', 'commit', '-qm', 'fixture');
  return dir;
}

function check(id: string, dir: string, answer = ''): { pass: boolean; detail: string } {
  const r = spawnSync(process.execPath, [join(here, 'check.mjs'), id, dir], { encoding: 'utf8', env: { ...process.env, BENCH_ANSWER: answer }, timeout: 180_000 });
  return { pass: r.status === 0, detail: (r.stdout + r.stderr).trim().split('\n').at(-1) ?? '' };
}

async function selfTest() {
  const { solutions, answers } = await import('./solutions.mjs') as any;
  let ok = true;
  for (const t of tasks) {
    const dir = prepare(t.id, 'selftest');
    const before = check(t.id, dir);
    solutions[t.id](dir);
    const after = check(t.id, dir, answers[t.id] ?? '');
    const good = !before.pass && after.pass;
    ok &&= good;
    console.log(`${good ? 'ok  ' : 'BAD '} ${t.id.padEnd(20)} fixture: ${before.pass ? 'PASS (should fail)' : 'fail'}  solution: ${after.detail}`);
  }
  if (!ok) process.exit(1);
}

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

async function quota(a: Account): Promise<{ used: number | null; resetsAt: string | null }> {
  for (let i = 0; i < 3; i++) {
    try { const q = (await readClaudeStatus(a)).quota?.primary; return { used: q?.usedPercent ?? null, resetsAt: q?.resetsAt ?? null }; } catch { await sleep(5000); }
  }
  return { used: null, resetsAt: null };
}

/** Wait for the 5-hour window to reset when it is above the threshold (so no run is cut off by the quota). */
async function waitForQuota(a: Account, above: number): Promise<number | null> {
  for (;;) {
    const q = await quota(a);
    if (q.used === null || q.used < above) return q.used;
    const until = q.resetsAt ? Date.parse(q.resetsAt) + 60_000 : Date.now() + 15 * 60_000;
    log(`quota at ${q.used}% (≥ ${above}%): waiting for the reset at ${new Date(until).toISOString()}`);
    await sleep(Math.max(60_000, until - Date.now()));
  }
}

/** Claude Code directly: one `claude -p` run with the account's defaults. */
async function runCc(t: Task, a: Account, dir: string, timeoutMin: number, model?: string) {
  const { cmd, prefixArgs } = resolveCli('claude');
  const args = [...prefixArgs, '-p', '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', ...(model ? ['--model', model] : [])];
  const r = await runStreaming({ cmd, args, cwd: dir, stdin: t.prompt, env: { ...process.env, CLAUDE_CONFIG_DIR: a.home }, timeoutMs: timeoutMin * 60_000, idleTimeoutMs: 15 * 60_000, logPath: join(dir, '..', `${dir.split(/[\\/]/).pop()}.cc.log`) });
  const calls = new Map<string, { u: any; model: string }>();
  let answer = '';
  for (const line of r.stdout.split('\n')) {
    let e: any; try { e = JSON.parse(line); } catch { continue; }
    if (e.type === 'assistant' && e.message?.usage) calls.set(e.message.id, { u: e.message.usage, model: String(e.message.model) });
    if (e.type === 'result') answer = String(e.result ?? '');
  }
  const list = [...calls.values()];
  const byModel: Record<string, number> = {};
  for (const c of list) byModel[c.model] = (byModel[c.model] ?? 0) + claudeW(c.u);
  return {
    W: list.reduce((x, c) => x + claudeW(c.u), 0), calls: list.length, output: list.reduce((x, c) => x + (c.u.output_tokens ?? 0), 0),
    models: Object.keys(byModel), byModel, answer: answer || (r.killedReason ? `(killed: ${r.killedReason})` : ''),
  };
}

const dbOf = (home: string) => ['plexus.db', 'swarm.db'].map(f => join(home, f)).find(existsSync) ?? join(home, 'plexus.db');
async function api(tg: Target, method: string, path: string, body?: unknown): Promise<any> {
  const token = readFileSync(join(tg.home, 'api-token'), 'utf8').trim();
  const r = await fetch(`http://127.0.0.1:${tg.port}${path}`, { method, headers: { 'content-type': 'application/json', 'x-plexus-token': token }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${tg.name} ${method} ${path}: ${r.status} ${j.error ?? ''}`);
  return j;
}
const ACTIVE = new Set(['pending', 'running', 'interrupted', 'in_review']);

/** Through Plexus: a project on the copy, the request in its chat; wait until the coordinator answered and no task is left. */
async function runPlexus(t: Task, tg: Target, dir: string, timeoutMin: number, viaTask = false) {
  const started = Date.now();
  const p = await api(tg, 'POST', '/api/projects', { path: dir, name: `bench ${t.id}`, goal: 'Maintain the shop-cart library described in README.md.' });
  await api(tg, 'PATCH', `/api/projects/${p.id}`, { settings: { coordinatorAccountId: tg.account } });
  // viaTask: the /task chat command creates an implementer task directly (no coordinator turn): the agent path.
  await api(tg, 'POST', `/api/projects/${p.id}/messages`, viaTask ? { text: t.prompt, command: { name: 'task', args: t.prompt } } : { text: t.prompt });
  let answer = '', quiet = 0;
  while (Date.now() - started < timeoutMin * 60_000) {
    await sleep(5000);
    const msgs: any[] = await api(tg, 'GET', `/api/projects/${p.id}/messages`);
    for (const m of msgs) if (m.author === 'coordinator' && m.meta?.proposal?.status === 'pending') await api(tg, 'POST', `/api/messages/${m.id}/proposal`, { approve: true });
    const reply = msgs.filter(m => m.author === 'coordinator').at(-1);
    if (reply) answer = reply.text;
    const failed = msgs.some(m => m.author === 'system' && /Chat failed|No account is available/.test(m.text));
    const d = await api(tg, 'GET', `/api/projects/${p.id}`);
    const active = d.tasks.some((x: any) => ACTIVE.has(x.status));
    const thinking = msgs.at(-1)?.author === 'user';
    const started_ = viaTask ? d.tasks.length > 0 : !!reply;
    quiet = started_ && !active && !thinking ? quiet + 1 : 0;
    if (quiet >= 3 || failed) break; // settled: a merge writes into the folder right after a task ends
  }
  const db = new DatabaseSync(dbOf(tg.home), { readOnly: true });
  try {
    const runs = db.prepare('SELECT r.usage, t.kind FROM runs r JOIN tasks t ON t.id = r.task_id WHERE t.project_id = ? AND r.usage IS NOT NULL').all(p.id) as any[];
    const turns = db.prepare(`SELECT meta FROM messages WHERE project_id = ? AND author = 'coordinator'`).all(p.id) as any[];
    const us = runs.map(r => ({ u: JSON.parse(r.usage), kind: r.kind })).filter(x => x.u);
    const ts = turns.map(m => JSON.parse(m.meta ?? '{}')?.tokens).filter(Boolean);
    const all = [...us.map(x => x.u), ...ts];
    const byModel: Record<string, number> = {};
    for (const u of all) for (const [m, v] of Object.entries<any>(u.byModel ?? {})) byModel[m] = (byModel[m] ?? 0) + usageW(v);
    const coordinatorW = ts.reduce((x, u) => x + usageW(u), 0);
    return {
      W: all.reduce((x, u) => x + usageW(u), 0), coordinatorW, coordinatorTurns: ts.length, runs: us.length, taskKinds: us.map(x => x.kind),
      calls: all.reduce((x, u) => x + (u.calls ?? 0), 0), output: all.reduce((x, u) => x + (u.output ?? 0), 0),
      models: Object.keys(byModel), byModel, answer,
    };
  } finally { db.close(); }
}

const median = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y); return a.length ? (a.length % 2 ? a[a.length >> 1] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : 0; };
const k = (x: number) => `${(x / 1000).toFixed(1)}k`;

export function summary(results: Outcome[]): string {
  const out = ['task                  mode   pass  W         calls  output   time   quota  models'];
  for (const r of results) out.push(`${r.task.padEnd(21)} ${r.mode.padEnd(6)} ${(r.pass ? 'PASS' : 'fail').padEnd(5)} ${k(r.W).padEnd(9)} ${String(r.calls).padEnd(6)} ${k(r.output).padEnd(8)} ${String(r.seconds).padStart(4)}s  ${r.quotaBefore ?? '?'}→${r.quotaAfter ?? '?'}  ${r.models.join('+')}${r.pass ? '' : `  ${r.detail.slice(0, 80)}`}`);
  for (const mode of [...new Set(results.map(r => r.mode))]) {
    const rs = results.filter(r => r.mode === mode);
    out.push(`${mode}: pass ${rs.filter(r => r.pass).length}/${rs.length}, W total ${k(rs.reduce((x, r) => x + r.W, 0))}, median ${k(median(rs.map(r => r.W)))}, calls median ${median(rs.map(r => r.calls))}, time median ${median(rs.map(r => r.seconds))}s`);
  }
  return out.join('\n');
}

if (flag('self-test')) await selfTest();
else if (flag('compare')) {
  const results = (JSON.parse(readFileSync(resolve(flag('compare')!), 'utf8')).results as Outcome[]);
  console.log(summary(results));
} else {
  const home = flag('home');
  if (!home) { console.error('--home <claude account home> is required'); process.exit(2); }
  const a = { id: 'bench', provider: 'claude', label: 'bench', home } as Account;
  const targets = new Map<string, Target>(flags('plexus').map(s => {
    const m = s.match(/^(\w+)=(.+)@(\d+)$/);
    if (!m) throw new Error(`--plexus name=<home>@<port>, got ${s}`);
    return [m[1], { name: m[1], home: m[2], port: Number(m[3]), account: flag('account') ?? 'bench-claude' }];
  }));
  const modes = (flag('modes') ?? 'cc').split(',');
  // A mode is cc, cc:<model> (Claude Code on that model), <target> or <target>:task (through /task: an implementer agent).
  const parse = (m: string) => { const [name, opt] = m.split(':'); return { name, opt }; };
  for (const m of modes) { const { name } = parse(m); if (name !== 'cc' && !targets.has(name)) throw new Error(`no --plexus ${name}=<home>@<port>`); }
  const wanted = flag('tasks')?.split(',');
  const list = tasks.filter(t => !wanted || wanted.includes(t.id));
  const repeat = Number(flag('repeat') ?? 1), timeoutMin = Number(flag('timeout') ?? 30), pauseAbove = Number(flag('pause-above') ?? 88), label = flag('label');
  const outDir = join(here, 'results');
  mkdirSync(outDir, { recursive: true });
  const file = join(outDir, `${new Date().toISOString().replace(/[:.]/g, '-')}-${modes.join("-").replace(/:/g, "_")}${label ? `-${label}` : ''}.json`);
  const results: Outcome[] = [];
  for (let n = 0; n < repeat; n++) for (const t of list) for (const mode of modes) {
    const before = await waitForQuota(a, pauseAbove);
    const dir = prepare(t.id, mode.replace(/:/g, '_'));
    const startedAt = new Date().toISOString();
    log(`${t.id} ${mode}: start (quota ${before ?? '?'}%) in ${dir}`);
    let r: Awaited<ReturnType<typeof runCc>> & Partial<Awaited<ReturnType<typeof runPlexus>>>;
    try {
      const { name, opt } = parse(mode);
      r = name === 'cc' ? await runCc(t, a, dir, timeoutMin, opt) : await runPlexus(t, targets.get(name)!, dir, timeoutMin, opt === 'task');
    } catch (e: any) {
      r = { W: 0, calls: 0, output: 0, models: [], byModel: {}, answer: `(runner error: ${e?.message ?? e})` };
    }
    const endedAt = new Date().toISOString();
    const after = (await quota(a)).used;
    const c = check(t.id, dir, r.answer);
    const o: Outcome = {
      task: t.id, size: t.size, mode, pass: c.pass, detail: c.detail, W: Math.round(r.W), calls: r.calls, output: r.output,
      seconds: Math.round((Date.parse(endedAt) - Date.parse(startedAt)) / 1000), quotaBefore: before, quotaAfter: after, models: r.models,
      dir, startedAt, endedAt, answer: r.answer.slice(0, 2000), byModel: r.byModel,
      ...(r.runs !== undefined ? { runs: r.runs, coordinatorW: Math.round(r.coordinatorW ?? 0), coordinatorTurns: r.coordinatorTurns, taskKinds: r.taskKinds } : {}),
      ...(label ? { label } : {}),
    };
    results.push(o);
    writeFileSync(file, JSON.stringify({ modes, home, label: label ?? null, results }, null, 2));
    log(`${o.task} ${o.mode}: ${o.pass ? 'PASS' : 'fail'} W ${k(o.W)} calls ${o.calls} ${o.seconds}s quota ${before ?? '?'}→${after ?? '?'}% ${o.pass ? '' : o.detail}`);
  }
  console.log(`\n${summary(results)}\n\nsaved ${file}`);
}
