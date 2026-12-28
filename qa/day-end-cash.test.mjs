import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";
import test from "node:test";
import assert from "node:assert/strict";

const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
const match = html.match(/function calculateDayEndCash\(\{[\s\S]*?\n      \}\n/);
assert.ok(match, "Day-End cash calculation helper must exist in the app");
const calculateDayEndCash = runInNewContext("(" + match[0].trim() + ")");
 
test("cash in hand deducts UPI from remaining balance", () => {
  assert.deepEqual(
    { ...calculateDayEndCash({ opening: 63220, totalCollected: 19500, totalUpi: 7800, paymentsGiven: 9800, expenses: 90 }) },
    { remaining: 72830, cashInHand: 65030 }
  );
});

test("cash in hand equals remaining when UPI collection is zero", () => {
  assert.deepEqual(
    { ...calculateDayEndCash({ opening: 1000, totalCollected: 500, totalUpi: 0, paymentsGiven: 200, expenses: 50 }) },
    { remaining: 1250, cashInHand: 1250 }
  );
});

test("negative cash balances remain visible instead of being hidden", () => {
  assert.deepEqual(
    { ...calculateDayEndCash({ opening: 100, totalCollected: 20, totalUpi: 50, paymentsGiven: 100, expenses: 10 }) },
    { remaining: 10, cashInHand: -40 }
  );
});

test("missing or invalid amounts are treated as zero", () => {
  assert.deepEqual(
    { ...calculateDayEndCash({ opening: "bad", totalCollected: 100, totalUpi: null, paymentsGiven: undefined, expenses: 10 }) },
    { remaining: 90, cashInHand: 90 }
  );
});

test("the Day-End screen renders the separate Cash in Hand amount", () => {
  assert.match(html, /id="de-cash-in-hand"/);
  assert.match(html, /After UPI deduction/);
});
