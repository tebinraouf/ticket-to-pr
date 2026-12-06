import { test } from "node:test";
import assert from "node:assert/strict";
import { applyFee } from "../src/money.js";

test("hidden: basis points fee", () => {
  assert.equal(applyFee(10000, 250), 250);
  assert.equal(applyFee(0, 250), 0);
  assert.equal(applyFee(12345, 0), 0);
});

test("hidden: rounds half up", () => {
  assert.equal(applyFee(101, 50), 1);
  assert.equal(applyFee(99, 50), 0);
  assert.equal(applyFee(100, 50), 1);
});

test("hidden: negative input throws RangeError", () => {
  assert.throws(() => applyFee(-1, 10), RangeError);
  assert.throws(() => applyFee(100, -10), RangeError);
});
