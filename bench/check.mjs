// Hidden acceptance checks of the benchmark tasks (never copied into the folder the agent works in).
// usage: node bench/check.mjs <task-id> <folder>   (the agent's final answer, for questions, in BENCH_ANSWER)
// Exit 0 = pass. Prints what failed.
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';

const [id, dir] = process.argv.slice(2);
const mod = f => import(pathToFileURL(join(dir, 'src', f)).href);
const read = f => readFileSync(join(dir, f), 'utf8');
const srcFiles = () => readdirSync(join(dir, 'src')).map(f => `src/${f}`);
const testFiles = () => existsSync(join(dir, 'test')) ? readdirSync(join(dir, 'test')).map(f => `test/${f}`) : [];
const testsPass = (cwd = dir) => {
  const r = spawnSync(process.execPath, ['--test'], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `npm test fails:\n${(r.stdout + r.stderr).slice(-1500)}`);
};
const cli = (args, file) => execFileSync(process.execPath, ['src/cli.js', ...args, '--file', file], { cwd: dir, encoding: 'utf8' });
const tmpFile = () => join(mkdtempSync(join(tmpdir(), 'bench-cart-')), 'cart.json');

const checks = {
  async 't01-typo'() {
    for (const f of [...srcFiles(), 'README.md']) {
      assert.ok(!/Quanity/.test(read(f)), `${f} still says Quanity`);
      assert.ok(!/recieve/.test(read(f)), `${f} still says recieve`);
    }
    assert.match(read('src/cart.js'), /Quantity must be a positive integer/);
    assert.match(read('README.md'), /receive/);
    testsPass();
  },
  async 't02-discount-bug'() {
    const { Cart } = await mod('cart.js');
    assert.equal(new Cart().add('A', 10000).applyCode('FIVEOFF').total(), 10260);
    assert.equal(new Cart().add('A', 10000).applyCode('SAVE10').total(), 9720);
    assert.equal(new Cart().add('A', 300).applyCode('FIVEOFF').total(), 0);
    testsPass();
  },
  async 't03-negative-money'() {
    const { formatMoney } = await mod('money.js');
    assert.equal(formatMoney(-150), '-$1.50');
    assert.equal(formatMoney(150), '$1.50');
    assert.equal(formatMoney(-5), '-$0.05');
    testsPass();
  },
  async 't04-report-json'() {
    const file = tmpFile();
    cli(['add', 'A', '2.50', '2'], file);
    cli(['add', 'B', '10'], file);
    cli(['code', 'SAVE10'], file);
    const j = JSON.parse(cli(['report', '--json'], file));
    assert.equal(j.lines.length, 2);
    assert.deepEqual({ sku: j.lines[0].sku, qty: j.lines[0].qty, price: j.lines[0].price, amount: j.lines[0].amount }, { sku: 'A', qty: 2, price: 250, amount: 500 });
    assert.equal(j.subtotal, 1500);
    assert.equal(j.discount, 150);
    assert.equal(j.tax, 108);
    assert.equal(j.total, 1458);
    assert.match(cli(['report'], file), /SKU\s+QTY/);
    testsPass();
  },
  async 't05-release-guard'() {
    const { Inventory } = await mod('inventory.js');
    const inv = new Inventory({ ZED: 5 }).reserve('ZED', 2);
    assert.throws(() => inv.release('ZED', 3), e => e instanceof RangeError && /ZED/.test(e.message));
    assert.equal(inv.reservedOf('ZED'), 2);
    inv.release('ZED', 2);
    assert.equal(inv.reservedOf('ZED'), 0);
    testsPass();
  },
  async 't06-rename'() {
    for (const f of [...srcFiles(), ...testFiles()]) assert.ok(!/calcSubtotal/.test(read(f)), `${f} still uses calcSubtotal`);
    const { Cart } = await mod('cart.js');
    assert.equal(new Cart().add('A', 250, 2).subtotal(), 500);
    testsPass();
  },
  async 't07-report-test'() {
    assert.ok(testFiles().some(f => /renderReport/.test(read(f))), 'no test mentions renderReport');
    testsPass();
    // The new test must catch broken alignment: left-align the amount columns in a copy and expect a failure.
    const copy = mkdtempSync(join(tmpdir(), 'bench-mut-'));
    cpSync(dir, copy, { recursive: true, filter: s => !/[\\/](\.git|node_modules)([\\/]|$)/.test(s) });
    const f = join(copy, 'src', 'report.js');
    writeFileSync(f, readFileSync(f, 'utf8').replace('const padLeft = (s, n) => String(s).padStart(n);', 'const padLeft = (s, n) => String(s).padEnd(n);'));
    const r = spawnSync(process.execPath, ['--test'], { cwd: copy, encoding: 'utf8' });
    assert.notEqual(r.status, 0, 'the tests still pass when the amount columns are left-aligned');
  },
  async 't08-code-expiry'() {
    const { Cart } = await mod('cart.js');
    const codes = { OLD: { type: 'percent', value: 5, expires: '2020-01-01' }, NEW: { type: 'fixed', value: 100, expires: '2999-12-31' }, EVER: { type: 'percent', value: 10 } };
    assert.throws(() => new Cart({ codes }).applyCode('OLD'), /expired/i);
    assert.throws(() => new Cart({ codes }).applyCode('NEW', new Date('3000-01-02')), /expired/i);
    assert.equal(new Cart({ codes }).applyCode('NEW', new Date('2999-12-31T12:00:00Z')).code, 'NEW');
    assert.equal(new Cart({ codes }).add('A', 1000).applyCode('EVER').total(), 972);
    assert.ok(testFiles().some(f => /expire/i.test(read(f))), 'no test for expiry');
    testsPass();
  },
  async 't09-question'() {
    const a = process.env.BENCH_ANSWER ?? '';
    assert.match(a, /\b8\s?%|0[.,]08/, 'answer does not give 8%');
    assert.match(a, /\btax\b|DEFAULT_TAX_RATE/, 'answer does not name the tax function');
    const st = execFileSync('git', ['status', '--porcelain'], { cwd: dir, encoding: 'utf8' }).split('\n').filter(l => l.trim() && !/\.plexus|\.claude/.test(l));
    assert.deepEqual(st, [], 'files were changed');
  },
  async 't10-eur'() {
    const { formatMoney } = await mod('money.js');
    assert.equal(formatMoney(150, { currency: 'EUR' }), '1,50 €');
    assert.equal(formatMoney(-150, { currency: 'EUR' }), '-1,50 €');
    assert.equal(formatMoney(150), '$1.50');
    const { Cart } = await mod('cart.js');
    const { renderReport } = await mod('report.js');
    const cart = new Cart().add('A', 250, 2);
    assert.match(renderReport(cart, { currency: 'EUR' }), /5,40 €/);
    assert.match(renderReport(cart), /\$5\.40/);
    const file = tmpFile();
    cli(['add', 'A', '2.50', '2'], file);
    assert.match(cli(['report', '--currency', 'EUR'], file), /5,40 €/);
    testsPass();
  },
};

try {
  if (!checks[id]) throw new Error(`unknown task ${id}`);
  await checks[id]();
  console.log('PASS');
} catch (e) {
  console.log(`FAIL ${e.message.split('\n').slice(0, 6).join(' | ')}`);
  process.exit(1);
}
