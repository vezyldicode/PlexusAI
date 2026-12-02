// A cart as a text table: one row per item, then subtotal, discount, tax and total. Amount columns are right-aligned.
import { formatMoney } from './money.js';

const pad = (s, n) => String(s).padEnd(n);
const padLeft = (s, n) => String(s).padStart(n);

export function renderReport(cart) {
  const lines = cart.lines();
  const sub = cart.calcSubtotal();
  const discount = cart.discount(sub);
  const tax = cart.tax(sub - discount);
  const total = cart.total();
  const rows = lines.map(l => [l.sku, String(l.qty), formatMoney(l.price), formatMoney(l.amount)]);
  const skuWidth = Math.max(4, ...rows.map(r => r[0].length));
  const moneyWidth = Math.max(8, ...rows.map(r => Math.max(r[2].length, r[3].length)), formatMoney(total).length);
  const out = [];
  out.push(`${pad('SKU', skuWidth)}  ${padLeft('QTY', 4)}  ${padLeft('PRICE', moneyWidth)}  ${padLeft('AMOUNT', moneyWidth)}`);
  for (const r of rows) out.push(`${pad(r[0], skuWidth)}  ${padLeft(r[1], 4)}  ${padLeft(r[2], moneyWidth)}  ${padLeft(r[3], moneyWidth)}`);
  const label = skuWidth + 2 + 4 + 2 + moneyWidth;
  out.push(`${pad('Subtotal', label)}  ${padLeft(formatMoney(sub), moneyWidth)}`);
  if (discount) out.push(`${pad(`Discount (${cart.code})`, label)}  ${padLeft(formatMoney(-discount), moneyWidth)}`);
  out.push(`${pad('Tax', label)}  ${padLeft(formatMoney(tax), moneyWidth)}`);
  out.push(`${pad('Total', label)}  ${padLeft(formatMoney(total), moneyWidth)}`);
  return out.join('\n');
}
