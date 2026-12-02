// Stock and reservations. Reserved units are held for a cart until they are released or sold.

export class Inventory {
  constructor(stock = {}) {
    this.stock = new Map(Object.entries(stock)); // sku → units on hand
    this.reserved = new Map(); // sku → units reserved
  }

  onHand(sku) {
    return this.stock.get(sku) ?? 0;
  }

  reservedOf(sku) {
    return this.reserved.get(sku) ?? 0;
  }

  /** Units that can still be reserved. */
  available(sku) {
    return this.onHand(sku) - this.reservedOf(sku);
  }

  receive(sku, qty) {
    if (!Number.isInteger(qty) || qty <= 0) throw new RangeError(`Quantity must be a positive integer: ${qty}`);
    this.stock.set(sku, this.onHand(sku) + qty);
    return this;
  }

  /** Hold qty units for a cart. */
  reserve(sku, qty) {
    if (!Number.isInteger(qty) || qty <= 0) throw new RangeError(`Quantity must be a positive integer: ${qty}`);
    if (qty > this.available(sku)) throw new RangeError(`Only ${this.available(sku)} of ${sku} available`);
    this.reserved.set(sku, this.reservedOf(sku) + qty);
    return this;
  }

  /** Give reserved units back. */
  release(sku, qty) {
    if (!Number.isInteger(qty) || qty <= 0) throw new RangeError(`Quantity must be a positive integer: ${qty}`);
    this.reserved.set(sku, this.reservedOf(sku) - qty);
    return this;
  }

  /** Sell reserved units: they leave the stock. */
  sell(sku, qty) {
    if (qty > this.reservedOf(sku)) throw new RangeError(`Only ${this.reservedOf(sku)} of ${sku} reserved`);
    this.reserved.set(sku, this.reservedOf(sku) - qty);
    this.stock.set(sku, this.onHand(sku) - qty);
    return this;
  }

  /** Reserve every line of a cart, or nothing when one line cannot be reserved. */
  reserveCart(cart) {
    const lines = cart.lines();
    for (const l of lines) if (l.qty > this.available(l.sku)) throw new RangeError(`Only ${this.available(l.sku)} of ${l.sku} available`);
    for (const l of lines) this.reserve(l.sku, l.qty);
    return this;
  }
}
