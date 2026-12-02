// The lean CLI profile and the token-saving contract (docs/11-token-and-time-waste-audit.md, level 1).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { AGENT_TOOLS, LEAN_ENV, LEAN_SETTINGS, leanArgs } from '../src/server/adapters/claude.ts';
import { mcpConfigJson } from '../src/server/adapters/mcp-config.ts';
import { agentMcp, plexusMcp } from '../src/server/mcp/spec.ts';
import { appRoot } from '../src/server/paths.ts';

test('every run gets the same short tool list; read-only runs only read', () => {
  const args = leanArgs({ readOnly: false });
  assert.deepEqual(args.slice(0, 2), ['--tools', 'Bash,Read,Edit,Write,Glob,Grep,Agent']);
  assert.ok(args.includes('--disable-slash-commands'));
  assert.deepEqual(leanArgs({ readOnly: true }).slice(0, 2), ['--tools', 'Read,Glob,Grep']);
  for (const t of ['PowerShell', 'Monitor', 'ScheduleWakeup', 'WebSearch', 'Skill', 'ToolSearch']) assert.ok(!AGENT_TOOLS.includes(t as any), t);
});

test('the settings keep attribution off and turn off claude.ai connectors and auto-memory; the env silences reminders', () => {
  const s = JSON.parse(leanArgs({ readOnly: false }).at(-1)!);
  assert.deepEqual(s, LEAN_SETTINGS);
  assert.equal(s.includeCoAuthoredBy, false);
  assert.equal(s.disableClaudeAiConnectors, true);
  assert.equal(s.autoMemoryEnabled, false);
  assert.equal(LEAN_ENV.ENABLE_CLAUDEAI_MCP_SERVERS, 'false');
  assert.match(LEAN_ENV.CLAUDE_CODE_SILENT_TURN_REMINDER_TEXT, /continue without writing one/);
});

test('the plexus MCP server is always loaded (no ToolSearch round trip)', () => {
  const cfg = JSON.parse(mcpConfigJson({ mcp: plexusMcp({}) })!);
  assert.equal(cfg.mcpServers.plexus.alwaysLoad, true);
  assert.equal(mcpConfigJson({}), null);
});

/** tools/list and one tools/call of the plexus MCP server started with the given spec. */
function mcpSession(spec: ReturnType<typeof plexusMcp>, call: string): Promise<{ names: string[]; callText: string; isError: boolean }> {
  return new Promise((resolve, reject) => {
    const p = spawn(spec.command, spec.args, { env: { ...process.env, ...spec.env }, stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    const got: Record<number, any> = {};
    p.stdout.setEncoding('utf8');
    p.stdout.on('data', d => {
      buf += d;
      for (const line of buf.split('\n').slice(0, -1)) { const m = JSON.parse(line); got[m.id] = m; }
      buf = buf.slice(buf.lastIndexOf('\n') + 1);
      if (got[2] && got[3]) {
        p.kill();
        resolve({ names: got[2].result.tools.map((t: any) => t.name), callText: got[3].result.content[0].text, isError: !!got[3].result.isError });
      }
    });
    p.on('error', reject);
    const send = (m: unknown) => p.stdin.write(JSON.stringify(m) + '\n');
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: call, arguments: call === 'plexus_plan' ? { items: [{ step: 'a', status: 'in_progress' }] } : {} } });
  });
}

test('a task agent sees the coordinator\'s tool list (same cached prefix) but can call only plexus_plan', async () => {
  const coordinator = await mcpSession(plexusMcp({}), 'plexus_plan');
  const agent = await mcpSession(agentMcp(), 'plexus_status');
  assert.deepEqual(agent.names, coordinator.names);
  assert.ok(agent.isError);
  assert.match(agent.callText, /can use only plexus_plan/);
  const plan = await mcpSession(agentMcp(), 'plexus_plan');
  assert.ok(!plan.isError);
});

test('the rules ask for targeted reads, batched steps and no bookkeeping steps; the result travels in the reply', async () => {
  const base = readFileSync(join(appRoot, 'defaults', 'base.md'), 'utf8');
  assert.match(base, /Find before you read/);
  assert.match(base, /never as a step of its own/);
  assert.doesNotMatch(base, /Read a whole file you\s+will change/);
  assert.match(base, /do\s+not reinstall/);
  const { buildResultPrompt, contractText } = await import('../src/server/prompts.ts');
  const t = { kind: 'build', requestId: null, seq: 3, projectId: 'p', role: 'implementer' } as any;
  const contract = contractText(t);
  assert.match(contract, /end your final reply with this JSON object/);
  assert.doesNotMatch(contract, /write this JSON object to/);
  assert.match(buildResultPrompt(t, { name: 'implementer' } as any), /RESULT MISSING[\s\S]*task_id: T3/);
});
