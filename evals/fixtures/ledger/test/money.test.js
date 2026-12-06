import { test } from "node:test";
import assert from "node:assert/strict";
import { add, formatCents, splitEvenly } from "../src/money.js";

test("add sums cents", () => {
  assert.equal(add(150, 250), 400);
});

test("formatCents formats dollars and cents", () => {
  assert.equal(formatCents(1234), "$12.34");
  assert.equal(formatCents(5), "$0.05");
  assert.equal(formatCents(-250), "-$2.50");
});

test("splitEvenly splits an even total", () => {
  assert.deepEqual(splitEvenly(900, 3), [300, 300, 300]);
});
