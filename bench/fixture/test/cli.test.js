import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run } from '../src/cli.js';

test('the command line keeps the cart in a file', () => {
  const file = join(mkdtempSync(join(tmpdir(), 'cart-')), 'cart.json');
  const out = [];
  const say = s => out.push(s);
  run(['add', 'A', '2.50', '2', '--file', file], say);
  run(['code', 'SAVE10', '--file', file], say);
  run(['total', '--file', file], say);
  assert.equal(out.at(-1), '$4.86');
  run(['report', '--file', file], say);
  assert.match(out.at(-1), /Total\s+\$4\.86/);
});
