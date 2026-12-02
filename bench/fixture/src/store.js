// Load and save a cart file (JSON).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Cart } from './cart.js';

export function loadCart(file) {
  if (!existsSync(file)) return new Cart();
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new Error(`${file} is not a valid cart file`);
  }
  return Cart.fromJSON(data);
}

export function saveCart(file, cart) {
  writeFileSync(file, JSON.stringify(cart, null, 2) + '\n');
}
