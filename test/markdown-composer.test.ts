import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatEdit, inCodeFence, indentEdit, listEdit, type Edit } from '../ui/src/components/markdown-edit.ts';

const apply = (value: string, change: Edit) => value.slice(0, change.start) + change.text + value.slice(change.end);

test('format shortcuts wrap and unwrap selected text', () => {
  for (const [key, mark] of [['b', '**'], ['i', '_'], ['e', '`']] as const) {
    const wrapped = apply('hello', formatEdit('hello', 0, 5, key));
    assert.equal(wrapped, `${mark}hello${mark}`);
    assert.equal(apply(wrapped, formatEdit(wrapped, mark.length, mark.length + 5, key)), 'hello');
    assert.equal(apply(wrapped, formatEdit(wrapped, 0, wrapped.length, key)), 'hello');
  }
  const link = formatEdit('hello', 0, 5, 'k');
  assert.equal(apply('hello', link), '[hello](url)');
  assert.equal('[hello](url)'.slice(link.selectStart, link.selectEnd), 'url');
  assert.equal(apply('[hello](url)', formatEdit('[hello](url)', 1, 6, 'k')), 'hello');
});

test('indent and outdent selected lines', () => {
  const value = 'a\nb\nc';
  assert.equal(apply(value, indentEdit(value, 0, 4, false)), '  a\n  b\nc');
  assert.equal(apply('  a\n b', indentEdit('  a\n b', 0, 6, true)), 'a\nb');
});

test('continue list markers, advance numbers, and exit an empty item', () => {
  for (const [input, output] of [['- item', '- item\n- '], ['* item', '* item\n* '], ['1. item', '1. item\n2. '], ['- [ ] item', '- [ ] item\n- [ ] '], ['- ', '']]) {
    const change = listEdit(input, input.length);
    assert.ok(change);
    assert.equal(apply(input, change), output);
  }
});

test('unclosed backtick fences keep Enter in the composer', () => {
  assert.equal(inCodeFence('```ts\nconst x = 1', 17), true);
  assert.equal(inCodeFence('```ts\nconst x = 1\n```\nafter', 27), false);
});
