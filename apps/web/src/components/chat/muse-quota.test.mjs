import assert from "node:assert/strict";
import test from "node:test";
import { formatMuseRemaining, museRemainingPct } from "./muse-quota.ts";

test("Muse labels show the same remaining percentage as the bar", () => {
  assert.equal(formatMuseRemaining(museRemainingPct(78)), "22% còn");
  assert.equal(formatMuseRemaining(museRemainingPct(0)), "100% còn");
  assert.equal(formatMuseRemaining(museRemainingPct(100)), "0% còn");
});

test("Muse topup keeps only the remaining token count", () => {
  assert.equal(formatMuseRemaining(100, "0% used (1B tokens left)"), "100% còn (1B tokens left)");
  assert.equal(formatMuseRemaining(22, "78% used (78% used)"), "22% còn");
  assert.equal(formatMuseRemaining(22, null), "22% còn");
});
