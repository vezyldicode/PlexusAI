import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { placeCard } from '../ui/src/network/hover.ts';

const card = { w: 288, h: 200 };
const view = { w: 1200, h: 800 };
const node = (x: number, y: number) => ({ x, y, w: 220, h: 72 });

test('the hover card goes to the side with the most room that holds it whole', () => {
  assert.equal(placeCard(node(40, 300), card, view).side, 'right');
  assert.equal(placeCard(node(900, 300), card, view).side, 'left');
  assert.equal(placeCard(node(500, 20), card, { w: 1000, h: 800 }).side, 'bottom');
  assert.equal(placeCard(node(400, 700), card, { w: 1000, h: 800 }).side, 'top');
});

test('the hover card stays inside the view', () => {
  for (const n of [node(-100, -50), node(1100, 760), node(500, 390), node(10, 790)]) {
    const p = placeCard(n, card, view);
    assert.ok(p.left >= 8 && p.left + card.w <= view.w - 8, `x ${p.left}`);
    assert.ok(p.top >= 8 && p.top + card.h <= view.h - 8, `y ${p.top}`);
  }
  // A side the card does not fit on is avoided even when it has room for most of it.
  const small = { w: 600, h: 400 };
  const p = placeCard({ x: 250, y: 150, w: 100, h: 60 }, { w: 240, h: 120 }, small);
  assert.ok(['right', 'left', 'top', 'bottom'].includes(p.side));
  assert.ok(p.left + 240 <= small.w - 8 && p.top + 120 <= small.h - 8);
});
