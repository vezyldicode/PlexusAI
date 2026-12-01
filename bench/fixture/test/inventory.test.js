import test from 'node:test';
import assert from 'node:assert/strict';
import { Inventory } from '../src/inventory.js';
import { Cart } from '../src/cart.js';

test('reserve, release and sell', () => {
  const inv = new Inventory({ A: 5 });
  inv.reserve('A', 3);
  assert.equal(inv.available('A'), 2);
  inv.release('A', 1);
  assert.equal(inv.available('A'), 3);
  inv.sell('A', 2);
  assert.equal(inv.onHand('A'), 3);
  assert.equal(inv.reservedOf('A'), 0);
});

test('cannot reserve more than is available', () => {
  assert.throws(() => new Inventory({ A: 1 }).reserve('A', 2), RangeError);
});

test('a cart is reserved whole or not at all', () => {
  const inv = new Inventory({ A: 5, B: 1 });
  assert.throws(() => inv.reserveCart(new Cart().add('A', 100, 2).add('B', 100, 2)), RangeError);
  assert.equal(inv.reservedOf('A'), 0);
});
