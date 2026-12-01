// Money helpers. Amounts are integer cents everywhere in this library.

/** Parse "2.50", "$2.50", "-3" or "0.5" into cents. Throws on anything else. */
export function parseMoney(text) {
  const m = String(text).trim().match(/^(-)?\$?(\d+)(?:\.(\d{1,2}))?$/);
  if (!m) throw new Error(`Invalid amount: ${text}`);
  const cents = Number(m[2]) * 100 + Number((m[3] ?? '0').padEnd(2, '0'));
  return m[1] ? -cents : cents;
}

/** Format cents as dollars: 250 → "$2.50". */
export function formatMoney(cents) {
  if (!Number.isInteger(cents)) throw new Error(`Not an amount in cents: ${cents}`);
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `$${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/** Round a computed amount (for example a percentage of an amount) to whole cents. */
export function roundCents(x) {
  return Math.round(x);
}

/** Sum of a list of amounts. */
export function sumCents(list) {
  let total = 0;
  for (const x of list) {
    if (!Number.isInteger(x)) throw new Error(`Not an amount in cents: ${x}`);
    total += x;
  }
  return total;
}

/** A percentage of an amount, rounded to cents: percentOf(1999, 10) → 200. */
export function percentOf(cents, percent) {
  return roundCents((cents * percent) / 100);
}
