import assert from "node:assert/strict";
import test from "node:test";
// @ts-ignore Build-only JavaScript helper.
import { verifyReleaseReceipt } from "../../scripts/release/release-receipt.mjs";
import { verifyDisabledTelemetryRelease } from "../../src/platform/telemetry/diagnostics-verification.ts";

const filename = "pi-webapp-0.1.31.tgz";
const digest = "a".repeat(64);
const disabled = {
  filename,
  sha256: digest,
  telemetryMode: "disabled-by-default",
  nodeDisabled: true,
  browserDisabled: true,
};

test("disabled release entry verifies logged-out defaults independently of process env", async () => {
  assert.equal((await verifyDisabledTelemetryRelease()).browser.enabled, false);
});

test("disabled receipt is explicit, hash-bound and rejects unknown modes or fabricated event IDs", () => {
  assert.doesNotThrow(() => verifyReleaseReceipt(disabled, filename, digest));
  for (const change of [
    { filename: "other.tgz" },
    { sha256: "b".repeat(64) },
    { nodeDisabled: false },
    { browserDisabled: undefined },
    { telemetryMode: undefined },
    { telemetryMode: "skip" },
    { telemetryMode: "sentry-live" },
    { nodeEventId: "1".repeat(32) },
    { browserEventId: "2".repeat(32) },
  ]) {
    assert.throws(() => verifyReleaseReceipt({ ...disabled, ...change }, filename, digest));
  }
});
