import { test } from "node:test";
import assert from "node:assert/strict";
import { formatCents } from "../src/money.js";

test("hidden: thousands separators", () => {
  assert.equal(formatCents(123456789), "$1,234,567.89");
  assert.equal(formatCents(-100000), "-$1,000.00");
  assert.equal(formatCents(99999), "$999.99");
});

test("hidden: small amounts unchanged", () => {
  assert.equal(formatCents(1234), "$12.34");
  assert.equal(formatCents(5), "$0.05");
  assert.equal(formatCents(0), "$0.00");
});

test("hidden: bad input throws TypeError", () => {
  assert.throws(() => formatCents(1.5), TypeError);
  assert.throws(() => formatCents("100"), TypeError);
  assert.throws(() => formatCents(NaN), TypeError);
});
