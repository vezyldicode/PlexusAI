# shop-cart

A small shopping cart library: items, discount codes, tax, stock reservations and a text report, with a command-line
interface that keeps the cart in a JSON file.

Amounts are integer cents everywhere. `parseMoney('2.50')` gives `250`; `formatMoney(250)` gives `$2.50`.

## Modules

- `src/money.js` parses, formats and sums amounts.
- `src/cart.js` holds the cart: items, discount codes, tax and the total.
- `src/inventory.js` tracks stock and reservations.
- `src/report.js` renders a cart as a text table.
- `src/store.js` loads and saves a cart file.
- `src/cli.js` is the command-line interface.

## Command line

```
node src/cli.js add <sku> <price> [qty]     add an item (price like 2.50)
node src/cli.js remove <sku> [qty]          remove some or all of an item
node src/cli.js code <CODE>                 apply a discount code
node src/cli.js report                      print the cart as a table
node src/cli.js total                       print the total
```

The cart is kept in `cart.json` in the current folder (`--file <path>` to use another file). You will recieve an error
message when a command is not valid.

## Tests

```
npm test
```
