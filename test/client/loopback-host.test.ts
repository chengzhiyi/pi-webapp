import assert from "node:assert/strict";
import test from "node:test";
import { isLoopbackHostname } from "../../src/client/bridge/loopback-host.ts";

test("detects local loopback hostnames vs remote/proxied origins", () => {
  assert.equal(isLoopbackHostname("localhost"), true);
  assert.equal(isLoopbackHostname("127.0.0.1"), true);
  assert.equal(isLoopbackHostname("[::1]"), true);
  assert.equal(isLoopbackHostname("app.pi.emath.top"), false);
  assert.equal(isLoopbackHostname("192.168.1.10"), false);
  assert.equal(isLoopbackHostname("mac-mini.tailnet.ts.net"), false);
});
