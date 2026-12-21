import assert from "node:assert/strict";
import test from "node:test";
import { computeUsageSpeed, formatCompactTokens, formatLatencyMs, formatTokPerSec } from "../../src/client/conversation/message/usage-metrics.ts";
import type { ViewUsage } from "../../src/contracts/bridge-contract.ts";

const baseUsage: ViewUsage = {
  input: 3_200,
  output: 420,
  cacheRead: 14_800,
  cacheWrite: 0,
  totalTokens: 18_420,
  cost: 0.02,
};

test("formats compact token counts, tok/s rates, and latency values cleanly", () => {
  assert.equal(formatCompactTokens(420), "420 tok");
  assert.equal(formatCompactTokens(1_000), "1k tok");
  assert.equal(formatCompactTokens(18_420), "18.4k tok");
  assert.equal(formatCompactTokens(1_250_000), "1.25M tok");

  assert.equal(formatTokPerSec(68.44), "68.4 tok/s");
  assert.equal(formatTokPerSec(142.6), "143 tok/s");
  assert.equal(formatTokPerSec(21_950.2), "21,950 tok/s");

  assert.equal(formatLatencyMs(820), "820 ms");
  assert.equal(formatLatencyMs(3_820), "3.82s");
  assert.equal(formatLatencyMs(72_000), "1m 12s");
});

test("returns null speed summary for historical messages without timing data", () => {
  assert.equal(computeUsageSpeed(baseUsage), null);
});

test("computes decode tok/s, prefill estimate, total model time, and TTFT share", () => {
  const speed = computeUsageSpeed({ ...baseUsage, ttftMs: 820, decodeMs: 6_140 });
  assert.ok(speed);
  assert.ok(speed.decodeTokPerSec !== null && Math.abs(speed.decodeTokPerSec - 68.4039) < 0.05);
  assert.ok(speed.prefillTokPerSec !== null && Math.abs(speed.prefillTokPerSec - 21_951.2) < 5);
  assert.equal(speed.ttftMs, 820);
  assert.equal(speed.decodeMs, 6_140);
  assert.equal(speed.modelTotalMs, 6_960);
  assert.equal(speed.ttftSharePct, 12);
});

test("omits decode tok/s on sub-50ms decode intervals to avoid bogus spikes", () => {
  const speed = computeUsageSpeed({ ...baseUsage, output: 10, ttftMs: 450, decodeMs: 0 });
  assert.ok(speed);
  assert.equal(speed.decodeTokPerSec, null);
  assert.equal(speed.ttftMs, 450);
  assert.equal(speed.modelTotalMs, 450);
});
