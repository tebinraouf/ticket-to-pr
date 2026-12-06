/**
 * Money helpers. All amounts are integer cents.
 */

export function add(a, b) {
  return a + b;
}

export function formatCents(cents) {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100);
  const rest = String(abs % 100).padStart(2, "0");
  return `${sign}$${dollars}.${rest}`;
}

/**
 * Splits a total into `parts` shares.
 */
export function splitEvenly(total, parts) {
  const share = Math.floor(total / parts);
  return Array.from({ length: parts }, () => share);
}
