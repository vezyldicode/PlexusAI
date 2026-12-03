import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { activityText } from '../ui/src/activity-text.ts';

test('a Plexus step wins over the agent event', () => {
  assert.equal(activityText('Installing dependencies', { kind: 'tool', text: 'Bash ls' }), 'Installing dependencies');
  assert.equal(activityText('Running checks', { kind: 'status', text: 'result: success' }), 'Running checks');
});

test('a final CLI status shows Finishing while the run is still open', () => {
  for (const text of ['result: success', 'result: error_during_execution (error)', 'turn completed']) {
    assert.equal(activityText(null, { kind: 'status', text }), 'Finishing');
  }
  assert.equal(activityText(null, { kind: 'text', text: 'result: success' }), 'Thinking');
  assert.equal(activityText(null, { kind: 'status', text: 'quota allowed' }), 'Thinking');
});

test('show the last tool name or Thinking while waiting for the agent', () => {
  assert.equal(activityText(null, { kind: 'tool', text: 'mcp__plexus__plexus_status {}' }), 'Running plexus_status');
  assert.equal(activityText(undefined, { kind: 'tool', text: 'Bash npm test' }), 'Running Bash');
  assert.equal(activityText(null, { kind: 'text', text: 'hi' }), 'Thinking');
  assert.equal(activityText(null, undefined), 'Thinking');
});
