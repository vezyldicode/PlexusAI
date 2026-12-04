import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelChoices } from '../ui/src/components/model-choices.ts';
import { effortChange, effortNotches, dropdownPosition, keyNotch, notchAt, notchValue } from '../ui/src/components/picker-logic.ts';

const catalog = [{ id: 'opus', label: 'Opus' }, { id: 'sonnet', label: 'Sonnet' }];

test('select the inherited model case-insensitively and clear its override when chosen', () => {
  const { choices, selected } = modelChoices(catalog, 'OPUS');
  assert.equal(choices.length, 2);
  assert.equal(choices[selected].label, 'Opus');
  assert.equal(choices[selected].isDefault, true);
  assert.equal(choices[selected].value, undefined);
  assert.equal(choices[1].value, 'sonnet');
  assert.equal(modelChoices(catalog, 'OPUS', 'SONNET').selected, 1);
});

test('preserve unknown inherited and stored ids, deduplicating case variants', () => {
  const { choices, selected } = modelChoices([], 'Private', 'Custom');
  assert.deepEqual(choices.map(c => c.label), ['Private', 'Custom']);
  assert.equal(choices[0].isDefault, true);
  assert.equal(choices[selected].value, 'Custom');
  assert.equal(modelChoices([], 'Private', 'PRIVATE').choices.length, 1);
});

test('offer plain Default when the inherited model is unknown', () => {
  const { choices, selected } = modelChoices([]);
  assert.equal(choices[selected].label, 'Default');
  assert.equal(choices[selected].isDefault, false);
  assert.equal(choices[selected].value, undefined);
});

test('effort notches follow the model, mark its default and flag a stored effort it does not take', () => {
  const r = effortNotches(['low', 'medium', 'high'], 'medium', undefined, true)!;
  assert.deepEqual(r.notches.map(n => n.label), ['low', 'medium', 'high']);
  assert.equal(r.index, 1);
  assert.equal(notchValue(r.notches[1]), undefined);
  assert.equal(notchValue(r.notches[2]), 'high');
  const odd = effortNotches(['low', 'high'], 'high', 'max', true)!;
  assert.deepEqual(odd.notches.map(n => n.label), ['low', 'high']);
  assert.equal(odd.unsupported, 'max');
  assert.equal(odd.index, 1);
  assert.equal(effortNotches([], null, 'high', true), null);
  const noDefault = effortNotches(['low', 'high'], null, 'high', true)!;
  assert.deepEqual(noDefault.notches.map(n => n.label), ['Default', 'low', 'high']);
  assert.equal(noDefault.index, 2);
  const unknown = effortNotches(['low', 'high'], null, undefined, false)!;
  assert.deepEqual(unknown.notches.map(n => n.label), ['Default', 'low', 'high']);
  assert.equal(unknown.index, 0);
  assert.equal(effortNotches([], null, undefined, true), null);
});

test('pointer maps to the nearest column notch, clamped to the track', () => {
  assert.equal(notchAt(0, 0, 300, 3), 0);
  assert.equal(notchAt(150, 0, 300, 3), 1);
  assert.equal(notchAt(400, 0, 300, 3), 2);
  assert.equal(notchAt(-20, 0, 300, 3), 0);
});

test('dropdown opens under its button, stays on screen and opens upward only when that has more room', () => {
  const base = { left: 900, top: 280, bottom: 308, buttonWidth: 200, width: 240, vw: 1280, vh: 800 };
  assert.deepEqual(dropdownPosition({ ...base, height: 200 }), { left: 900, top: 312, width: 240, maxHeight: 480 });
  assert.equal(dropdownPosition({ ...base, buttonWidth: 300, height: 200 }).width, 300);
  assert.equal(dropdownPosition({ ...base, left: 1200, height: 200 }).left, 1032);
  const low = { ...base, top: 700, bottom: 728 };
  assert.deepEqual(dropdownPosition({ ...low, height: 200 }), { left: 900, top: 496, width: 240, maxHeight: 688 });
  assert.equal(dropdownPosition({ ...low, height: 40 }).top, 732);
});

test('the default notch clears an explicit override equal to the default; disabled sliders never save', () => {
  const { notches } = effortNotches(['low', 'medium', 'high'], 'medium', 'medium', true)!;
  assert.deepEqual(effortChange(notches[1], 'medium'), { value: undefined });
  assert.equal(effortChange(notches[1], undefined), null);
  assert.deepEqual(effortChange(notches[2], undefined), { value: 'high' });
  assert.equal(effortChange(notches[2], 'high'), null);
  assert.deepEqual(effortChange(notches[1], 'max'), { value: undefined });
  for (const key of ['ArrowRight', 'ArrowLeft', 'Home', 'End']) {
    assert.equal(effortChange(notches[keyNotch(key, 1, 3)!], 'medium', true), null);
  }
  assert.equal(effortChange(notches[notchAt(250, 0, 300, 3)], 'medium', true), null);
});

test('slider keys move one notch and clamp at the ends', () => {
  assert.equal(keyNotch('ArrowRight', 2, 3), 2);
  assert.equal(keyNotch('ArrowLeft', 1, 3), 0);
  assert.equal(keyNotch('Home', 2, 3), 0);
  assert.equal(keyNotch('End', 0, 3), 2);
  assert.equal(keyNotch('a', 0, 3), null);
});
