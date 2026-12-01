// The cart: items, one discount code, tax and the total.
import { percentOf, roundCents, sumCents } from './money.js';

/** Sales tax applied to the discounted subtotal. */
export const DEFAULT_TAX_RATE = 0.08;

/** Discount codes: a percentage of the subtotal, or a fixed amount in cents. */
export const DEFAULT_CODES = {
  SAVE10: { type: 'percent', value: 10 },
  FIVEOFF: { type: 'fixed', value: 500 },
  HALF: { type: 'percent', value: 50 },
};

export class Cart {
  constructor({ taxRate = DEFAULT_TAX_RATE, codes = DEFAULT_CODES } = {}) {
    this.items = new Map(); // sku → { sku, price, qty }
    this.taxRate = taxRate;
    this.codes = codes;
    this.code = null;
  }

  /** Add qty of an item at a unit price (cents). Adding a known sku again adds to its quantity. */
  add(sku, price, qty = 1) {
    if (!sku || typeof sku !== 'string') throw new Error('An item needs a sku');
    if (!Number.isInteger(price) || price < 0) throw new Error(`Price must be a non-negative amount in cents: ${price}`);
    if (!Number.isInteger(qty) || qty <= 0) throw new Error(`Quanity must be a positive integer: ${qty}`);
    const item = this.items.get(sku);
    if (item && item.price !== price) throw new Error(`${sku} is already in the cart at another price`);
    if (item) item.qty += qty;
    else this.items.set(sku, { sku, price, qty });
    return this;
  }

  /** Remove qty of an item, or all of it when qty is omitted. */
  remove(sku, qty) {
    const item = this.items.get(sku);
    if (!item) throw new Error(`${sku} is not in the cart`);
    if (qty === undefined || qty >= item.qty) this.items.delete(sku);
    else if (!Number.isInteger(qty) || qty <= 0) throw new Error(`Quanity must be a positive integer: ${qty}`);
    else item.qty -= qty;
    return this;
  }

  /** Use a discount code (one per cart; a new code replaces the previous one). */
  applyCode(code) {
    const c = this.codes[String(code).toUpperCase()];
    if (!c) throw new Error(`Unknown code: ${code}`);
    this.code = String(code).toUpperCase();
    return this;
  }

  clearCode() {
    this.code = null;
    return this;
  }

  /** Sum of price × quantity of every item. */
  calcSubtotal() {
    return sumCents([...this.items.values()].map(i => i.price * i.qty));
  }

  /** The discount the current code gives on an amount (never more than the amount). */
  discount(amount) {
    if (!this.code) return 0;
    const c = this.codes[this.code];
    const d = c.type === 'percent' ? percentOf(amount, c.value) : c.value;
    return Math.min(d, amount);
  }

  /** Tax on an amount. */
  tax(amount) {
    return roundCents(amount * this.taxRate);
  }

  /** What the customer pays: the subtotal minus the discount, plus tax on that. */
  total() {
    const sub = this.calcSubtotal();
    const withTax = sub + this.tax(sub);
    return withTax - this.discount(withTax);
  }

  /** The cart's lines, in the order the items were added. */
  lines() {
    return [...this.items.values()].map(i => ({ ...i, amount: i.price * i.qty }));
  }

  toJSON() {
    return { items: this.lines().map(({ sku, price, qty }) => ({ sku, price, qty })), code: this.code, taxRate: this.taxRate };
  }

  static fromJSON(data, options = {}) {
    const cart = new Cart({ taxRate: data?.taxRate ?? DEFAULT_TAX_RATE, ...options });
    for (const i of data?.items ?? []) cart.add(i.sku, i.price, i.qty);
    if (data?.code) cart.applyCode(data.code);
    return cart;
  }
}
