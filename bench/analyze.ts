// Detailed analysis of a benchmark run (bench/run.ts results file): for every run, the Claude Code transcripts it
// produced (found by working directory: the run's folder for Claude Code and coordinator chats, the bench daemon's
// worktrees for Plexus agents), analysed with src/server/audit.ts, then per-mode totals of where the tokens went.
//   node bench/analyze.ts <results.json> <account home> [<plexus home of mode>=<path> ...]
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { analyzeClaudeSession, type ClaudeSessionStats } from '../src/server/audit.ts';
import type { Outcome } from './run.ts';

const [resultsFile, accountHome, ...homeArgs] = process.argv.slice(2);
const homes = Object.fromEntries(homeArgs.map(s => s.split('=') as [string, string]));
const { results } = JSON.parse(readFileSync(resultsFile, 'utf8')) as { results: Outcome[] };
const projectsDir = join(accountHome, 'projects');
const mangle = (p: string) => p.replace(/[^a-zA-Z0-9]/g, '-');
const readJsonl = (f: string) => readFileSync(f, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const dirs = readdirSync(projectsDir);

/** Transcripts of a run: those whose folder is the run's folder, or a bench worktree, started within the run's time. */
function sessions(o: Outcome): ClaudeSessionStats[] {
  const own = mangle(o.dir);
  const home = homes[o.mode];
  const wt = home ? mangle(join(home, 'worktrees')) : null;
  const out: ClaudeSessionStats[] = [];
  for (const d of dirs) {
    const mine = d === own || d.startsWith(own) || (wt && d.startsWith(wt));
    if (!mine) continue;
    for (const f of readdirSync(join(projectsDir, d)).filter(x => x.endsWith('.jsonl'))) {
      const file = join(projectsDir, d, f);
      const mtime = statSync(file).mtimeMs;
      if (mtime < Date.parse(o.startedAt) - 5000) continue;
      const s = analyzeClaudeSession(readJsonl(file), d === own ? (o.mode === 'cc' ? 'task' : 'chat') : 'task', `${d}/${f}`);
      if (!s.startedAt || s.startedAt < new Date(Date.parse(o.startedAt) - 5000).toISOString() || s.startedAt > o.endedAt) continue;
      out.push(s);
    }
  }
  return out;
}

const k = (x: number) => `${(x / 1000).toFixed(1)}k`;
const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);
const median = (xs: number[]) => { const a = [...xs].sort((x, y) => x - y); return a.length ? (a.length % 2 ? a[a.length >> 1] : (a[a.length / 2 - 1] + a[a.length / 2]) / 2) : 0; };

interface Row { o: Outcome; s: ClaudeSessionStats[] }
const rows: Row[] = results.map(o => ({ o, s: sessions(o) }));

console.log('PER RUN (transcripts found / their W vs the recorded W)');
for (const { o, s } of rows) {
  const W = sum(s, x => x.W);
  const tools = [...new Set(s.flatMap(x => x.toolNames))].length;
  console.log(`${o.task.padEnd(20)} ${o.mode.padEnd(4)} ${o.pass ? 'PASS' : 'fail'} recorded ${k(o.W).padEnd(8)} transcripts ${s.length} W ${k(W).padEnd(8)} calls ${sum(s, x => x.calls)} firstCtx ${s.map(x => k(x.firstCtx)).join('/')} tools ${tools} bookkeeping ${sum(s, x => x.bookkeepingCalls)} toolsearch ${sum(s, x => x.toolSearchCalls)} reminders ${sum(s, x => x.attachments.silent_turn_reminder ?? 0)} skills ${sum(s, x => x.attachments.skill_listing ?? 0)}`);
}

console.log('\nPER MODE');
for (const mode of [...new Set(results.map(r => r.mode))]) {
  const rs = rows.filter(r => r.o.mode === mode);
  const S = rs.flatMap(r => r.s);
  const W = sum(S, x => x.W);
  const tax = sum(S, x => sum(Object.values(x.tools), t => t.tax));
  const out = sum(S, x => x.output);
  console.log(`\n== ${mode}: runs ${rs.length}, pass ${rs.filter(r => r.o.pass).length}, recorded W ${k(sum(rs, r => r.o.W))} (median ${k(median(rs.map(r => r.o.W)))}), transcript W ${k(W)}, sessions ${S.length}, calls ${sum(S, x => x.calls)}`);
  console.log(`  first-call context median ${k(median(S.map(x => x.firstCtx)))}, cache written at start median ${k(median(S.map(x => x.firstWrite)))}, tool schemas median ${median(S.map(x => x.toolSchemaChars))} chars`);
  console.log(`  output ${k(out)} (${(100 * 5 * out / W).toFixed(0)}% of W), thinking ${k(sum(S, x => x.thinking))}; cache read ${k(sum(S, x => x.cacheRead))}, cache write ${k(sum(S, x => x.cacheWrite))}`);
  console.log(`  re-read tax of tool results ${k(tax)} (${(100 * tax / W).toFixed(0)}%); bookkeeping-only calls ${sum(S, x => x.bookkeepingCalls)} (${k(sum(S, x => x.bookkeepingW))}); ToolSearch ${sum(S, x => x.toolSearchCalls)}; reminders ${sum(S, x => x.attachments.silent_turn_reminder ?? 0)}; skill listings ${sum(S, x => x.attachments.skill_listing ?? 0)}`);
  const sh: Record<string, { n: number; ms: number; tax: number }> = {};
  for (const x of S) for (const [c, v] of Object.entries(x.shell)) { const o = sh[c] ??= { n: 0, ms: 0, tax: 0 }; o.n += v.n; o.ms += v.ms; o.tax += v.tax; }
  console.log(`  shell: ${Object.entries(sh).sort((a, b) => b[1].tax - a[1].tax).map(([c, v]) => `${c} ${v.n}× ${Math.round(v.ms / 1000)}s ${k(v.tax)}`).join(' · ')}`);
  const err: Record<string, number> = {};
  for (const x of S) for (const [e, n] of Object.entries(x.errors)) err[e] = (err[e] ?? 0) + n;
  console.log(`  failed tool calls: ${Object.entries(err).map(([e, n]) => `${e} ${n}`).join(', ') || 'none'}; compactions ${sum(S, x => x.compactions.length)}`);
  const models: Record<string, number> = {};
  for (const x of S) for (const [m, v] of Object.entries(x.byModel)) models[m] = (models[m] ?? 0) + v.W;
  console.log(`  by model: ${Object.entries(models).map(([m, v]) => `${m} ${k(v)}`).join(' · ')}`);
  if (mode !== 'cc') {
    const chat = S.filter(x => x.kind === 'chat'), agents = S.filter(x => x.kind === 'task');
    console.log(`  coordinator chat ${k(sum(chat, x => x.W))} in ${chat.length} sessions (${sum(chat, x => x.calls)} calls); agents ${k(sum(agents, x => x.W))} in ${agents.length} sessions (${sum(agents, x => x.calls)} calls)`);
    console.log(`  task kinds: ${rs.flatMap(r => r.o.taskKinds ?? []).join(', ') || '(coordinator did it itself)'}`);
  }
}
