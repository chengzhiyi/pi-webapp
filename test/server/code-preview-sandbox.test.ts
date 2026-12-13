import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { terminalHost } from "../helpers/terminal-host.ts";
import {
  buildHtmlSandboxDocument,
  HTML_SANDBOX_PATH,
  MERMAID_RENDERER_PATH,
} from "../../src/server/transport/code-preview-sandbox.ts";

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

test("code-preview sandbox routes serve isolated CSPs while keeping parent CSP unchanged", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-code-preview-sandbox-"));
  const { host } = terminalHost(root);
  const bridge = await startBridge(
    host,
    webRoot,
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    { pluginSettingsFile: join(root, "preferences.json") },
  );
  t.after(async () => {
    await bridge.close();
    await rm(root, { recursive: true, force: true });
  });

  const origin = new URL(bridge.url).origin;

  // Parent CSP stays strict and unmodified.
  const parent = await fetch(origin);
  assert.equal(parent.status, 200);
  const parentCsp = parent.headers.get("Content-Security-Policy") ?? "";
  assert.match(parentCsp, /script-src 'self'/);
  assert.doesNotMatch(parentCsp, /script-src[^;]*'unsafe-inline'/);
  assert.match(parentCsp, /frame-ancestors 'none'/);

  // HTML sandbox route carries isolated opaque-origin CSP with zero network access.
  const htmlSandbox = await fetch(`${origin}${HTML_SANDBOX_PATH}`);
  assert.equal(htmlSandbox.status, 200);
  assert.match(htmlSandbox.headers.get("Content-Type") ?? "", /^text\/html/);
  assert.equal(htmlSandbox.headers.get("X-Content-Type-Options"), "nosniff");
  assert.equal(htmlSandbox.headers.get("Referrer-Policy"), "no-referrer");
  const htmlCsp = htmlSandbox.headers.get("Content-Security-Policy") ?? "";
  assert.match(htmlCsp, /sandbox allow-scripts/);
  assert.doesNotMatch(htmlCsp, /allow-same-origin/);
  assert.match(htmlCsp, /connect-src 'none'/);
  assert.match(htmlCsp, /form-action 'none'/);
  assert.match(htmlCsp, /frame-ancestors 'self'/);

  // Mermaid renderer route pins script-src to the local origin without unsafe-inline scripts.
  const mermaidRenderer = await fetch(`${origin}${MERMAID_RENDERER_PATH}`);
  assert.equal(mermaidRenderer.status, 200);
  const mermaidCsp = mermaidRenderer.headers.get("Content-Security-Policy") ?? "";
  assert.match(mermaidCsp, /sandbox allow-scripts/);
  assert.doesNotMatch(mermaidCsp, /allow-same-origin/);
  assert.match(mermaidCsp, new RegExp(`script-src ${origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.doesNotMatch(mermaidCsp, /script-src[^;]*'unsafe-inline'/);
  assert.match(mermaidCsp, /connect-src 'none'/);
  assert.match(mermaidCsp, /frame-ancestors 'self'/);

  // Static Mermaid asset allows opaque-origin sandbox fetch (`Origin: null`), not third-party origins.
  const nullOriginAsset = await fetch(`${origin}/assets/mermaid-renderer.js`, { headers: { Origin: "null" } });
  assert.equal(nullOriginAsset.status, 200);
  assert.equal(nullOriginAsset.headers.get("Access-Control-Allow-Origin"), "null");

  const thirdPartyAsset = await fetch(`${origin}/assets/mermaid-renderer.js`, { headers: { Origin: "https://evil.invalid" } });
  assert.equal(thirdPartyAsset.status, 200);
  assert.equal(thirdPartyAsset.headers.get("Access-Control-Allow-Origin"), null);
});

test("buildHtmlSandboxDocument wraps fragments, injects into full documents, and escapes channel literals", () => {
  const fragment = buildHtmlSandboxDocument("<button>Hi</button>", "ch-1", true);
  assert.match(fragment, /^<!doctype html><html><head>/i);
  assert.match(fragment, /color-scheme:dark/);
  assert.match(fragment, /<body><button>Hi<\/button><\/body>/);
  assert.match(fragment, /pi-html-sandbox:resize/);

  const fullDoc = buildHtmlSandboxDocument("<!doctype html><html><head><title>T</title></head><body><p>Body</p></body></html>", "ch-2", false);
  assert.match(fullDoc, /<head><script>[\s\S]*<\/script><title>T<\/title><\/head>/);
  assert.match(fullDoc, /<body><p>Body<\/p><\/body>/);

  const escaped = buildHtmlSandboxDocument("<div>ok</div>", "</script><script>evil()", false);
  assert.doesNotMatch(escaped, /<\/script><script>evil\(\)/);
});
