import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzeClaudeSession, analyzeCodexSession, claudeW, isBookkeeping, shellClass, toolError } from '../src/server/audit.ts';

const ts = (s: number) => new Date(Date.UTC(2026, 11, 1, 10, 0, s)).toISOString();
const usage = (read: number, write: number, out: number) => ({ input_tokens: 0, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: out });
const call = (id: string, s: number, u: any, content: any[]) => ({ type: 'assistant', timestamp: ts(s), message: { id, model: 'claude-opus-5-5', usage: u, content } });
const result = (s: number, id: string, text: string, is_error = false) => ({ type: 'user', timestamp: ts(s), message: { content: [{ type: 'tool_result', tool_use_id: id, content: text, is_error }] } });

test('W weighs cache reads, cache writes and output by their price ratios', () => {
  assert.equal(claudeW(usage(1000, 100, 10)), 100 + 125 + 50);
});

test('a session: calls, re-read tax of a large result, bookkeeping calls, reminders and errors', () => {
  const big = 'x'.repeat(3600 * 2); // 2000 tokens
  const s = analyzeClaudeSession([
    { type: 'api-request-shape', shape: { system: [{ text: 'abc' }], tools: [{ name: 'Bash' }, { name: 'PowerShell' }] } },
    { type: 'attachment', timestamp: ts(0), attachment: { type: 'skill_listing' } },
    call('m1', 1, usage(10_000, 20_000, 100), [{ type: 'tool_use', id: 'u1', name: 'Bash', input: { command: 'cat src/a.ts' } }]),
    result(2, 'u1', big),
    { type: 'attachment', timestamp: ts(2), attachment: { type: 'silent_turn_reminder' } },
    call('m2', 3, usage(30_000, 2_000, 200), [{ type: 'tool_use', id: 'u2', name: 'Write', input: { file_path: 'C:/wt/T1/.plexus-task/progress.md' } }]),
    result(4, 'u2', 'ok'),
    call('m3', 5, usage(32_000, 500, 50), [{ type: 'tool_use', id: 'u3', name: 'Bash', input: { command: 'npx tsc -p .' } }]),
    result(6, 'u3', "'tsc' is not recognized as an internal or external command"),
    call('m4', 7, usage(33_000, 100, 300), [{ type: 'text', text: 'done' }]),
  ], 'task');
  assert.equal(s.calls, 4);
  assert.equal(s.firstCtx, 30_000);
  assert.equal(s.firstWrite, 20_000);
  assert.deepEqual(s.toolNames, ['Bash', 'PowerShell']);
  assert.equal(s.attachments.skill_listing, 1);
  // 2000 tokens written once (1.25) and read by the 3 later calls (0.1 each)
  assert.equal(Math.round(s.shell['read-file'].tax), 2000 * 1.25 + 2000 * 0.1 * 3);
  assert.equal(s.bookkeepingCalls, 1);
  assert.equal(s.reminderOutput, 200);
  assert.equal(s.errors['command missing'], 1);
  assert.equal(s.W, [usage(10_000, 20_000, 100), usage(30_000, 2_000, 200), usage(32_000, 500, 50), usage(33_000, 100, 300)].reduce((a, u) => a + claudeW(u), 0));
});

test('a large cache write after a compaction or a long pause is attributed to it', () => {
  const s = analyzeClaudeSession([
    call('a', 0, usage(0, 30_000, 10), []),
    { type: 'system', subtype: 'compact_boundary', timestamp: ts(5), compactMetadata: { preTokens: 118_000, postTokens: 12_000, durationMs: 40_000 } },
    call('b', 10, usage(0, 25_000, 10), []),
    { type: 'assistant', timestamp: new Date(Date.parse(ts(10)) + 2 * 3_600_000).toISOString(), message: { id: 'c', usage: usage(0, 40_000, 10), content: [] } },
  ], 'chat');
  assert.deepEqual(s.busts.map(b => b.cause), ['after compaction', 'idle over 1 h (cache TTL)']);
  assert.equal(s.compactions[0].pre, 118_000);
});

test('sidechain (sub-agent) entries are not counted as the session\'s calls', () => {
  const s = analyzeClaudeSession([call('a', 0, usage(100, 0, 1), []), { ...call('b', 1, usage(100, 0, 1), []), isSidechain: true }], 'task');
  assert.equal(s.calls, 1);
});

test('shell commands, errors and bookkeeping are classified', () => {
  assert.equal(shellClass('npm ci --no-audit && npm test'), 'install');
  assert.equal(shellClass('node --test test/a.test.ts'), 'test');
  assert.equal(shellClass('sed -n 1,80p src/x.ts'), 'read-file');
  assert.equal(shellClass('git diff main...HEAD'), 'git');
  assert.equal(shellClass('cat test/a.test.ts'), 'read-file');
  assert.equal(toolError('all good', false), null);
  assert.equal(toolError("bash: line 3: unexpected EOF while looking for matching `''", true), 'shell quoting');
  assert.equal(toolError('src/a.ts(3,1): error TS2304: x', false), 'type error');
  assert.ok(isBookkeeping('mcp__plexus__plexus_plan', {}));
  assert.ok(isBookkeeping('Bash', { command: "cat > .plexus-task/result.json <<'EOF'" }));
  assert.ok(!isBookkeeping('Write', { file_path: 'src/result.json' }));
});

test('a Codex rollout: calls, cache, tool tax and quota movement', () => {
  const tc = (s: number, input: number, cached: number, out: number, used: number) => ({ type: 'event_msg', timestamp: ts(s), payload: { type: 'token_count', info: { last_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: out } }, rate_limits: { primary: { used_percent: used } } } });
  const s = analyzeCodexSession([
    { type: 'session_meta', timestamp: ts(0), payload: { base_instructions: { text: 'base' } } },
    tc(1, 18_000, 12_000, 50, 10),
    { type: 'response_item', timestamp: ts(2), payload: { type: 'function_call', name: 'exec', call_id: 'c1', arguments: '{"cmd":"Get-Content src/a.ts"}' } },
    { type: 'response_item', timestamp: ts(4), payload: { type: 'function_call_output', call_id: 'c1', output: 'y'.repeat(3600) } },
    tc(5, 20_000, 18_000, 80, 12),
  ]);
  assert.equal(s.calls, 2);
  assert.equal(s.firstCtx, 18_000);
  assert.equal(s.quotaDelta, 2);
  assert.equal(s.shell['read-file'].n, 1);
  assert.equal(s.W, 6000 + 1200 + 250 + 2000 + 1800 + 400);
});
