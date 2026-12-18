import test from "node:test";
import assert from "node:assert/strict";
import { formatCurrency, formatDate, parseConfig } from "../src/lib/format.js";
import { average, clamp } from "../src/lib/math.js";

test("formatCurrency uses known symbols and falls back to the upper-cased code", () => {
  assert.equal(formatCurrency(12.5, "usd"), "$12.50");
  assert.equal(formatCurrency(3, "eur"), "€3.00");
  assert.equal(formatCurrency(1, "gbp"), "GBP1.00");
});

test("formatDate accepts strings and Date objects", () => {
  assert.equal(formatDate("2026-12-18T10:00:00Z"), "2026-12-18");
  assert.equal(formatDate(new Date("2026-01-02T00:00:00Z")), "2026-01-02");
});

test("parseConfig parses JSON", () => {
  assert.deepEqual(parseConfig('{"a":1}'), { a: 1 });
});

test("math helpers", () => {
  assert.equal(clamp(5, 0, 3), 3);
  assert.equal(average([2, 4, 6]), 4);
  assert.equal(average([]), 0);
});
