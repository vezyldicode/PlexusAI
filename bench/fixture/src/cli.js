#!/usr/bin/env node
// Command-line interface: node src/cli.js <command> [args] [--file cart.json]
import { formatMoney, parseMoney } from './money.js';
import { renderReport } from './report.js';
import { loadCart, saveCart } from './store.js';

const USAGE = `usage:
  add <sku> <price> [qty]   add an item
  remove <sku> [qty]        remove some or all of an item
  code <CODE>               apply a discount code
  report                    print the cart as a table
  total                     print the total
options: --file <path> (default cart.json)`;

export function parseArgs(argv) {
  const args = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags[a.slice(2)] = next; i++; }
      else flags[a.slice(2)] = true;
    } else args.push(a);
  }
  return { command: args[0], args: args.slice(1), flags };
}

const positiveInt = (s, what) => {
  const n = Number(s);
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${what} must be a positive integer: ${s}`);
  return n;
};

export function run(argv, print = console.log) {
  const { command, args, flags } = parseArgs(argv);
  const file = typeof flags.file === 'string' ? flags.file : 'cart.json';
  const cart = loadCart(file);
  switch (command) {
    case 'add':
      if (args.length < 2) throw new Error(USAGE);
      cart.add(args[0], parseMoney(args[1]), args[2] === undefined ? 1 : positiveInt(args[2], 'qty'));
      saveCart(file, cart);
      print(`added ${args[0]}`);
      break;
    case 'remove':
      if (!args.length) throw new Error(USAGE);
      cart.remove(args[0], args[1] === undefined ? undefined : positiveInt(args[1], 'qty'));
      saveCart(file, cart);
      print(`removed ${args[0]}`);
      break;
    case 'code':
      if (!args.length) throw new Error(USAGE);
      cart.applyCode(args[0]);
      saveCart(file, cart);
      print(`code ${cart.code} applied`);
      break;
    case 'report':
      print(renderReport(cart));
      break;
    case 'total':
      print(formatMoney(cart.total()));
      break;
    default:
      throw new Error(USAGE);
  }
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop())) {
  try {
    run(process.argv.slice(2));
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
}
