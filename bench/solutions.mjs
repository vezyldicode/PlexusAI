// Reference solutions of the benchmark tasks, used only by the runner's --self-test to prove each hidden check fails on
// the untouched fixture and passes on a correct change. Never shown to an agent.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const edit = (dir, file, pairs) => {
  const p = join(dir, file);
  let s = readFileSync(p, 'utf8');
  for (const [a, b] of pairs) {
    if (!s.includes(a)) throw new Error(`solution: "${a.slice(0, 40)}" not in ${file}`);
    s = s.split(a).join(b);
  }
  writeFileSync(p, s);
};
const append = (dir, file, text) => writeFileSync(join(dir, file), readFileSync(join(dir, file), 'utf8') + text);

export const solutions = {
  't01-typo': d => { edit(d, 'src/cart.js', [['Quanity', 'Quantity']]); edit(d, 'README.md', [['recieve', 'receive']]); },
  't02-discount-bug': d => edit(d, 'src/cart.js', [[
    '    const withTax = sub + this.tax(sub);\n    return withTax - this.discount(withTax);',
    '    const net = sub - this.discount(sub);\n    return net + this.tax(net);',
  ]]),
  't03-negative-money': d => edit(d, 'src/money.js', [['return `$${sign}${', 'return `${sign}$${']]),
  't04-report-json': d => {
    edit(d, 'src/cli.js', [[
      "    case 'report':\n      print(renderReport(cart));",
      "    case 'report':\n      if (flags.json) {\n        const sub = cart.calcSubtotal(), discount = cart.discount(sub);\n        print(JSON.stringify({ lines: cart.lines(), subtotal: sub, discount, tax: cart.tax(sub - discount), total: cart.total() }));\n      } else print(renderReport(cart));",
    ]]);
    solutions['t02-discount-bug'](d);
  },
  't05-release-guard': d => edit(d, 'src/inventory.js', [[
    '    this.reserved.set(sku, this.reservedOf(sku) - qty);\n    return this;\n  }\n\n  /** Sell',
    '    if (qty > this.reservedOf(sku)) throw new RangeError(`Only ${this.reservedOf(sku)} of ${sku} reserved`);\n    this.reserved.set(sku, this.reservedOf(sku) - qty);\n    return this;\n  }\n\n  /** Sell',
  ]]),
  't06-rename': d => { for (const f of ['src/cart.js', 'src/report.js', 'test/cart.test.js']) edit(d, f, [['calcSubtotal', 'subtotal']]); },
  't07-report-test': d => writeFileSync(join(d, 'test', 'report.test.js'), `import test from 'node:test';
import assert from 'node:assert/strict';
import { Cart } from '../src/cart.js';
import { renderReport } from '../src/report.js';

test('renderReport right-aligns the amount columns to one width', () => {
  const lines = renderReport(new Cart().add('LONGSKU', 123456, 2).add('B', 5)).split('\\n');
  const ends = lines.map(l => l.trimEnd().length);
  assert.ok(ends.every(e => e === ends[0]), ends.join(','));
});
`),
  't08-code-expiry': d => {
    edit(d, 'src/cart.js', [[
      '  applyCode(code) {\n    const c = this.codes[String(code).toUpperCase()];\n    if (!c) throw new Error(`Unknown code: ${code}`);',
      "  applyCode(code, now = new Date()) {\n    const c = this.codes[String(code).toUpperCase()];\n    if (!c) throw new Error(`Unknown code: ${code}`);\n    if (c.expires && now.getTime() >= Date.parse(`${c.expires}T00:00:00Z`) + 86_400_000) throw new Error(`Code expired: ${code}`);",
    ]]);
    append(d, 'test/cart.test.js', `\ntest('expired codes are rejected', () => {\n  assert.throws(() => new Cart({ codes: { OLD: { type: 'fixed', value: 1, expires: '2020-01-01' } } }).applyCode('OLD'), /expired/);\n});\n`);
  },
  't09-question': () => {},
  't10-eur': d => {
    edit(d, 'src/money.js', [[
      'export function formatMoney(cents) {\n  if (!Number.isInteger(cents)) throw new Error(`Not an amount in cents: ${cents}`);\n  const sign = cents < 0 ? \'-\' : \'\';\n  const abs = Math.abs(cents);\n',
      "export function formatMoney(cents, { currency = 'USD' } = {}) {\n  if (!Number.isInteger(cents)) throw new Error(`Not an amount in cents: ${cents}`);\n  const sign = cents < 0 ? '-' : '';\n  const abs = Math.abs(cents);\n  if (currency === 'EUR') return `${sign}${Math.floor(abs / 100)},${String(abs % 100).padStart(2, '0')} €`;\n",
    ]]);
    edit(d, 'src/report.js', [
      ['export function renderReport(cart) {', 'export function renderReport(cart, { currency = \'USD\' } = {}) {\n  const fm = c => formatMoney(c, { currency });'],
      ['formatMoney(l.price), formatMoney(l.amount)', 'fm(l.price), fm(l.amount)'],
      ['formatMoney(total).length', 'fm(total).length'],
      ['padLeft(formatMoney(sub)', 'padLeft(fm(sub)'], ['padLeft(formatMoney(-discount)', 'padLeft(fm(-discount)'],
      ['padLeft(formatMoney(tax)', 'padLeft(fm(tax)'], ['padLeft(formatMoney(total)', 'padLeft(fm(total)'],
    ]);
    edit(d, 'src/cli.js', [["      print(renderReport(cart));", "      print(renderReport(cart, { currency: typeof flags.currency === 'string' ? flags.currency : 'USD' }));"]]);
    append(d, 'test/cart.test.js', `\ntest('EUR format', () => {\n  assert.equal(formatMoney(150, { currency: 'EUR' }), '1,50 €');\n});\n`);
  },
};

export const answers = { 't09-question': 'Thuế mặc định là 8% (DEFAULT_TAX_RATE = 0.08), tính trong Cart.tax() của src/cart.js.' };
