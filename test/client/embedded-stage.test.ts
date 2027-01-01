import assert from "node:assert/strict";
import test from "node:test";
import {
  EMBEDDED_STAGE_PROTOCOL_VERSION,
  dispatchEmbeddedStageMessage,
  parseChildMessage,
  parseEmbeddedStageConfig,
  parseParentMessage,
  type PiStageParentMessage,
} from "../../src/client/peers/embedded-stage.ts";

test("parseEmbeddedStageConfig parses valid framed loopback embedded URL", () => {
  const config = parseEmbeddedStageConfig(
    "http://127.0.0.1:49000/?embedded=1&parentOrigin=http%3A%2F%2F127.0.0.1%3A4321&workspaceId=ws1&sessionId=s1#tok",
    true,
  );
  assert.deepEqual(config, {
    parentOrigin: "http://127.0.0.1:4321",
    initialWorkspaceId: "ws1",
    initialSessionId: "s1",
  });

  const localhostConfig = parseEmbeddedStageConfig(
    "http://127.0.0.1:49000/?embedded=1&parentOrigin=http%3A%2F%2Flocalhost%3A3000#tok",
    true,
  );
  assert.deepEqual(localhostConfig, {
    parentOrigin: "http://localhost:3000",
  });
});

test("parseEmbeddedStageConfig rejects unframed, non-embedded, and invalid parentOrigin URLs", () => {
  const validHref = "http://127.0.0.1:49000/?embedded=1&parentOrigin=http%3A%2F%2F127.0.0.1%3A4321#tok";
  assert.equal(parseEmbeddedStageConfig(validHref, false), null);
  assert.equal(
    parseEmbeddedStageConfig(
      "http://127.0.0.1:49000/?embedded=0&parentOrigin=http%3A%2F%2F127.0.0.1%3A4321",
      true,
    ),
    null,
  );
  assert.equal(
    parseEmbeddedStageConfig(
      "http://127.0.0.1:49000/?parentOrigin=http%3A%2F%2F127.0.0.1%3A4321",
      true,
    ),
    null,
  );
  assert.equal(
    parseEmbeddedStageConfig("http://127.0.0.1:49000/?embedded=1", true),
    null,
  );
  assert.equal(parseEmbeddedStageConfig("not a url", true), null);

  const invalidOrigins = [
    "https://evil.example",
    "https://evil.example:4321",
    "https://127.0.0.1:4321",
    "http://127.0.0.1",
    "http://localhost",
    "http://127.0.0.1:0",
    "http://127.0.0.1:65536",
    "http://127.0.0.1:80",
    "http://user:pass@127.0.0.1:4321",
    "http://user@127.0.0.1:4321",
    "http://@127.0.0.1:4321",
    "http://127.0.0.1:4321/",
    "http://127.0.0.1:4321/path",
    "http://127.0.0.1:4321?query=1",
    "http://127.0.0.1:4321#frag",
    "http://[::1]:4321",
    "http://192.168.1.2:4321",
  ];
  for (const origin of invalidOrigins) {
    const href = `http://127.0.0.1:49000/?embedded=1&parentOrigin=${encodeURIComponent(origin)}#tok`;
    assert.equal(parseEmbeddedStageConfig(href, true), null, `expected rejection for ${origin}`);
  }
});

test("parseParentMessage accepts valid shapes and rejects malformed or unknown messages", () => {
  assert.deepEqual(
    parseParentMessage({ type: "pi-stage:select-session", workspaceId: "ws1", sessionId: "s1", path: "/tmp/s1.jsonl" }),
    { type: "pi-stage:select-session", workspaceId: "ws1", sessionId: "s1", path: "/tmp/s1.jsonl" },
  );
  assert.deepEqual(
    parseParentMessage({ type: "pi-stage:select-session", workspaceId: "ws1", sessionId: "s1", path: null }),
    { type: "pi-stage:select-session", workspaceId: "ws1", sessionId: "s1", path: null },
  );
  assert.deepEqual(
    parseParentMessage({ type: "pi-stage:new-session", workspaceId: "ws1" }),
    { type: "pi-stage:new-session", workspaceId: "ws1" },
  );
  assert.deepEqual(
    parseParentMessage({ type: "pi-stage:set-theme", theme: "dark" }),
    { type: "pi-stage:set-theme", theme: "dark" },
  );
  assert.deepEqual(
    parseParentMessage({ type: "pi-stage:set-locale", locale: "zh" }),
    { type: "pi-stage:set-locale", locale: "zh" },
  );

  const invalid = [
    null,
    "string",
    [],
    { type: "pi-stage:unknown" },
    { type: "pi-stage:select-session", workspaceId: "", sessionId: "s1", path: null },
    { type: "pi-stage:select-session", workspaceId: "ws1", sessionId: "s1", path: 123 },
    { type: "pi-stage:new-session", workspaceId: "" },
    { type: "pi-stage:set-theme", theme: "system" },
    { type: "pi-stage:set-locale", locale: "fr" },
  ];
  for (const payload of invalid) {
    assert.equal(parseParentMessage(payload), null);
  }
});

test("parseChildMessage accepts valid shapes and rejects non-http(s) open-external URLs", () => {
  assert.equal(EMBEDDED_STAGE_PROTOCOL_VERSION, 1);
  assert.deepEqual(
    parseChildMessage({
      type: "pi-stage:ready",
      protocolVersion: 1,
      sessionId: "s1",
      title: "Demo",
      idle: true,
    }),
    {
      type: "pi-stage:ready",
      protocolVersion: 1,
      sessionId: "s1",
      title: "Demo",
      idle: true,
    },
  );
  assert.deepEqual(
    parseChildMessage({
      type: "pi-stage:state",
      workspaceId: "ws1",
      sessionId: null,
      title: "",
      idle: false,
      pendingApprovalCount: 2,
    }),
    {
      type: "pi-stage:state",
      workspaceId: "ws1",
      sessionId: null,
      title: "",
      idle: false,
      pendingApprovalCount: 2,
    },
  );
  assert.deepEqual(
    parseChildMessage({ type: "pi-stage:open-external", url: "https://example.com/docs" }),
    { type: "pi-stage:open-external", url: "https://example.com/docs" },
  );
  assert.deepEqual(
    parseChildMessage({ type: "pi-stage:open-external", url: "http://127.0.0.1:8080/preview" }),
    { type: "pi-stage:open-external", url: "http://127.0.0.1:8080/preview" },
  );

  const invalid = [
    null,
    { type: "pi-stage:unknown" },
    { type: "pi-stage:ready", protocolVersion: 2, sessionId: null, title: "", idle: true },
    { type: "pi-stage:ready", protocolVersion: 1, sessionId: "", title: "", idle: true },
    { type: "pi-stage:state", workspaceId: "", sessionId: null, title: "", idle: true, pendingApprovalCount: 0 },
    { type: "pi-stage:state", workspaceId: null, sessionId: null, title: "", idle: true, pendingApprovalCount: -1 },
    { type: "pi-stage:state", workspaceId: null, sessionId: null, title: "", idle: true, pendingApprovalCount: 1.5 },
    { type: "pi-stage:open-external", url: "javascript:alert(1)" },
    { type: "pi-stage:open-external", url: "data:text/html,<script>alert(1)</script>" },
    { type: "pi-stage:open-external", url: "file:///etc/passwd" },
    { type: "pi-stage:open-external", url: "not a url" },
  ];
  for (const payload of invalid) {
    assert.equal(parseChildMessage(payload), null);
  }
});

test("dispatchEmbeddedStageMessage drops messages with mismatched origin, source, or payload", () => {
  const received: PiStageParentMessage[] = [];
  const parentSource = { id: "parent" };
  const otherSource = { id: "other" };
  const parentOrigin = "http://127.0.0.1:4321";

  assert.equal(
    dispatchEmbeddedStageMessage(
      { origin: "https://evil.example", source: parentSource, data: { type: "pi-stage:set-theme", theme: "dark" } },
      parentOrigin,
      parentSource,
      (msg) => received.push(msg),
    ),
    false,
  );
  assert.equal(
    dispatchEmbeddedStageMessage(
      { origin: parentOrigin, source: otherSource, data: { type: "pi-stage:set-theme", theme: "dark" } },
      parentOrigin,
      parentSource,
      (msg) => received.push(msg),
    ),
    false,
  );
  assert.equal(
    dispatchEmbeddedStageMessage(
      { origin: parentOrigin, source: parentSource, data: { type: "pi-stage:set-theme", theme: "neon" } },
      parentOrigin,
      parentSource,
      (msg) => received.push(msg),
    ),
    false,
  );
  assert.equal(received.length, 0);

  assert.equal(
    dispatchEmbeddedStageMessage(
      { origin: parentOrigin, source: parentSource, data: { type: "pi-stage:set-locale", locale: "en" } },
      parentOrigin,
      parentSource,
      (msg) => received.push(msg),
    ),
    true,
  );
  assert.deepEqual(received, [{ type: "pi-stage:set-locale", locale: "en" }]);
});
