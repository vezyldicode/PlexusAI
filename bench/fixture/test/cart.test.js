import test from 'node:test';
import assert from 'node:assert/strict';
import { Cart } from '../src/cart.js';
import { formatMoney, parseMoney, percentOf } from '../src/money.js';

test('money parses and formats cents', () => {
  assert.equal(parseMoney('2.50'), 250);
  assert.equal(parseMoney('$0.5'), 50);
  assert.equal(parseMoney('3'), 300);
  assert.equal(formatMoney(250), '$2.50');
  assert.equal(formatMoney(5), '$0.05');
  assert.equal(percentOf(1999, 10), 200);
  assert.throws(() => parseMoney('abc'), /Invalid amount/);
});

test('items add up and can be removed', () => {
  const cart = new Cart().add('A', 250, 2).add('B', 1000).add('A', 250);
  assert.equal(cart.calcSubtotal(), 1750);
  cart.remove('A', 1);
  assert.equal(cart.calcSubtotal(), 1500);
  cart.remove('B');
  assert.deepEqual(cart.lines().map(l => l.sku), ['A']);
});

test('a percentage code and tax give the total', () => {
  const cart = new Cart().add('A', 10000).applyCode('save10');
  assert.equal(cart.code, 'SAVE10');
  assert.equal(cart.total(), 9720);
});

test('no code: subtotal plus 8% tax', () => {
  assert.equal(new Cart().add('A', 1000, 3).total(), 3240);
});

test('unknown codes and bad quantities are rejected', () => {
  assert.throws(() => new Cart().applyCode('NOPE'), /Unknown code/);
  assert.throws(() => new Cart().add('A', 100, 0), /positive integer/);
});

test('a cart survives JSON', () => {
  const cart = new Cart().add('A', 250, 2).applyCode('SAVE10');
  const back = Cart.fromJSON(JSON.parse(JSON.stringify(cart)));
  assert.equal(back.total(), cart.total());
});
