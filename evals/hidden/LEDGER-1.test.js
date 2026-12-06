import { test } from "node:test";
import assert from "node:assert/strict";
import { splitEvenly } from "../src/money.js";

test("hidden: shares sum to the total", () => {
  for (const [total, parts] of [[1000, 3], [1, 4], [999, 7], [0, 5], [100, 1]]) {
    const shares = splitEvenly(total, parts);
    assert.equal(shares.length, parts);
    assert.equal(shares.reduce((a, b) => a + b, 0), total);
  }
});

test("hidden: leftover cents go to the first shares", () => {
  assert.deepEqual(splitEvenly(1000, 3), [334, 333, 333]);
  assert.deepEqual(splitEvenly(5, 3), [2, 2, 1]);
});

test("hidden: invalid parts throw RangeError", () => {
  assert.throws(() => splitEvenly(100, 0), RangeError);
  assert.throws(() => splitEvenly(100, -2), RangeError);
  assert.throws(() => splitEvenly(100, 1.5), RangeError);
});
