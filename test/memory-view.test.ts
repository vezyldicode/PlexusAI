import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('Memory uses the shared prose renderer and keeps long previews inside the pane', () => {
  const views = readFileSync(new URL('../ui/src/views.tsx', import.meta.url), 'utf8');
  const memory = views.slice(views.indexOf('export function MemoryView'), views.indexOf('export function ReportView'));
  assert.match(memory, /<Markdown className="prose" text=\{content\}/);
  assert.match(memory, /className="mempreview"/);
  const styles = readFileSync(new URL('../ui/src/styles.css', import.meta.url), 'utf8');
  assert.match(styles, /\.mempreview\s*\{[^}]*overflow:\s*auto/);
});
