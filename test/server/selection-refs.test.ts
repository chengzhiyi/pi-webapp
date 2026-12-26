import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import {
  SELECTION_REF_CAPABILITY,
  normalizeWorkspaceRelativePath,
  parseSelectionReference,
  parseSelectionRestoreResult,
  sanitizeSelectionReferenceInput,
  validateOpaqueLocator,
  type SelectionReference,
} from "../../src/contracts/selection-reference.ts";
import { withSelectionReferences } from "../../src/contracts/user-message.ts";
import { SelectionRefService, type SelectionRefPluginPolicy } from "../../src/server/sessions/selection-refs.ts";
import { startBridge, type Bridge } from "../../src/server/transport/bridge.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { HostedDevSources } from "../../src/server/plugins/hosted/lifecycle/dev-plugins.ts";
import { DEFAULT_POLICIES, OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";
import { sha256 } from "../../src/server/plugins/hosted/state/resources.ts";
import { writeWorkspaceFile } from "../../src/plugins/builtin/files/server/workspace-files.ts";
import { terminalHost } from "../helpers/terminal-host.ts";

const VIDEO_PLUGIN = "@test/video-range-plugin";
const DOC_PLUGIN = "@test/doc-paragraph-plugin";
const UNAUTH_PLUGIN = "@test/readonly-unauth-plugin";

test("contract validation enforces workspace-relative paths and opaque JSON locator bounds", () => {
  assert.deepEqual(normalizeWorkspaceRelativePath("media/clips/shot-01.json"), { ok: true, value: "media/clips/shot-01.json" });
  for (const badPath of ["", "../outside.txt", "a/../../outside.txt", "/etc/passwd", "C:\\Windows\\win.ini", "a\\b.txt", "a\0b.txt", ".git/config", "sub/.git/HEAD"]) {
    const res = normalizeWorkspaceRelativePath(badPath);
    assert.equal(res.ok, false, `expected path rejection for ${JSON.stringify(badPath)}`);
    if (!res.ok) assert.equal(res.code, "path_outside_workspace");
  }

  assert.equal(validateOpaqueLocator({ startSec: 1.5, endSec: 4.2, meta: { track: "v1", locked: true } }).ok, true);
  for (const badLocator of [null, undefined, "text", 42, [], {}, { bad: Number.NaN }, { inf: Number.POSITIVE_INFINITY }]) {
    const res = validateOpaqueLocator(badLocator);
    assert.equal(res.ok, false, `expected locator rejection for ${String(badLocator)}`);
    if (!res.ok) assert.equal(res.code, "invalid_selection");
  }
  const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.equal(validateOpaqueLocator(protoPayload).ok, false);
  const deep = { a: { b: { c: { d: { e: { f: { g: { h: { i: { j: 1 } } } } } } } } } };
  assert.equal(validateOpaqueLocator(deep).ok, false);
  const huge = { blob: "x".repeat(5_000) };
  assert.equal(validateOpaqueLocator(huge).ok, false);

  const sanitized = sanitizeSelectionReferenceInput({
    workspacePath: "./docs/story.md",
    resourceVersion: "rev-1",
    selectionId: "para-2",
    locator: { paragraphId: "p2", offset: 12 },
    summary: "Paragraph 2",
    preserve: ["names", "names", "dialogue tone"],
    editScope: "Tighten transition",
  });
  assert.equal(sanitized.ok, true);
  if (sanitized.ok) {
    assert.equal(sanitized.value.workspacePath, "docs/story.md");
    assert.equal(sanitized.value.resourceLabel, "story.md");
    assert.deepEqual(sanitized.value.preserve, ["names", "dialogue tone"]);
  }

  assert.deepEqual(parseSelectionRestoreResult({ ok: true }), { ok: true });
  assert.deepEqual(parseSelectionRestoreResult({ ok: false, code: "version_changed", message: "stale" }), { ok: false, code: "version_changed", message: "stale" });
  assert.equal(parseSelectionRestoreResult("bad").ok, false);
});

test("bridge endpoints enforce version verification, session isolation, path jailing, plugin auth, and anti-forgery", async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-selection-refs-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  const outside = join(root, "outside-secret.txt");
  await mkdir(join(cwd, "media"), { recursive: true });
  await mkdir(join(cwd, "docs"), { recursive: true });
  await writeFile(join(cwd, "media", "clip.json"), JSON.stringify({ duration: 30, version: 1 }));
  await writeFile(join(cwd, "docs", "notes.md"), "# Draft\n\nParagraph 1\n\nParagraph 2\n");
  await writeFile(outside, "TOP_SECRET_OUTSIDE_WORKSPACE");
  await symlink(outside, join(cwd, "docs", "escape-link.md"));

  const policies = new Map<string, SelectionRefPluginPolicy>([
    [VIDEO_PLUGIN, { available: true, authorized: true, name: "Video Fixture", panels: ["workspace"] }],
    [DOC_PLUGIN, { available: true, authorized: true, name: "Doc Fixture", panels: ["workspace", "editor"] }],
    [UNAUTH_PLUGIN, { available: true, authorized: false, name: "Unauth Fixture", panels: ["workspace"] }],
  ]);
  const sentMessages: string[] = [];
  const { host, switchSession } = terminalHost(cwd);
  host.hosted = {
    ...host.hosted!,
    selectionRefPolicy: (pluginId) => policies.get(pluginId) ?? { available: false, authorized: false },
  };
  host.send = (_sessionId, text) => { sentMessages.push(text); };

  const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));
  const bridge: Bridge = await startBridge(host, webRoot, undefined, { pluginSettingsFile: join(root, "plugins.json") });
  t.after(() => bridge.close());

  const url = new URL(bridge.url);
  const headers = {
    Authorization: `Bearer ${url.hash.slice(1)}`,
    Origin: url.origin,
    "Content-Type": "application/json",
  };
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${url.origin}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  // 1. Happy path for two heterogeneous plugins (video-range + document-paragraph)
  const videoPrep = await post("/api/selection-ref/prepare", {
    sessionId: "terminal-a",
    pluginId: VIDEO_PLUGIN,
    panelKind: "workspace",
    contentId: "workspace",
    workspacePath: "media/clip.json",
    resourceVersion: "v1",
    selectionId: "range-b",
    locator: { startSec: 12.0, endSec: 18.0, track: "main" },
    summary: "00:12.0–00:18.0 · Main motion",
    preserve: ["camera framing", "audio track"],
    editScope: "Adjust motion curve only",
  });
  assert.equal(videoPrep.status, 200);
  const videoRef = videoPrep.body.ref as SelectionReference;
  assert.equal(videoRef.pluginId, VIDEO_PLUGIN);
  assert.equal(videoRef.sessionId, "terminal-a");
  assert.equal(videoRef.advisoryOnly, true);
  assert.match(videoRef.resourceDigest, /^sha256:[a-f0-9]{64}$/);
  assert.match(videoRef.hostSeal ?? "", /^[a-f0-9]{64}$/);
  assert.equal(parseSelectionReference(videoRef).ok, true);

  const docPrep = await post("/api/selection-ref/prepare", {
    sessionId: "terminal-a",
    pluginId: DOC_PLUGIN,
    panelKind: "editor",
    contentId: "file:docs/notes.md",
    workspacePath: "docs/notes.md",
    resourceVersion: "rev-1",
    selectionId: "para-2",
    locator: { paragraphId: "p2", startOffset: 0, endOffset: 11 },
    summary: "Paragraph 2",
    preserve: ["terminology"],
  });
  assert.equal(docPrep.status, 200);
  const docRef = docPrep.body.ref as SelectionReference;
  assert.equal(docRef.panelKind, `hosted:${DOC_PLUGIN}:editor`);

  // Verify both valid references
  assert.deepEqual((await post("/api/selection-ref/verify", { sessionId: "terminal-a", ref: videoRef })).body, { ok: true });
  assert.deepEqual((await post("/api/selection-ref/verify", { sessionId: "terminal-a", ref: docRef })).body, { ok: true });

  // Send message with videoRef only (simulating docRef removed before sending)
  const sent1 = await post("/api/message", {
    sessionId: "terminal-a",
    text: "Tighten pacing in this clip",
    attachments: [],
    selectionRefs: [videoRef],
  });
  assert.equal(sent1.status, 202);
  assert.equal(sentMessages.length, 1);
  assert.ok(sentMessages[0]!.includes(videoRef.id));
  assert.ok(!sentMessages[0]!.includes(docRef.id), "removed reference must not appear in sent message");
  assert.ok(sentMessages[0]!.includes("grant no write permission"));

  // Negative Case 3a: Unauthorized plugin (lacks selection.references capability)
  const unauthPrep = await post("/api/selection-ref/prepare", {
    sessionId: "terminal-a",
    pluginId: UNAUTH_PLUGIN,
    workspacePath: "docs/notes.md",
    resourceVersion: "rev-1",
    selectionId: "para-1",
    locator: { paragraphId: "p1" },
    summary: "Unauthorized attempt",
  });
  assert.equal(unauthPrep.status, 403);
  assert.equal(unauthPrep.body.code, "plugin_unauthorized");

  // Negative Case 3b: Plugin impersonation (requesting another plugin's panelKind)
  const imposterPrep = await post("/api/selection-ref/prepare", {
    sessionId: "terminal-a",
    pluginId: VIDEO_PLUGIN,
    panelKind: `hosted:${DOC_PLUGIN}:editor`,
    workspacePath: "media/clip.json",
    resourceVersion: "v1",
    selectionId: "range-imposter",
    locator: { startSec: 1, endSec: 2 },
    summary: "Imposter panel",
  });
  assert.equal(imposterPrep.status, 403);
  assert.equal(imposterPrep.body.code, "plugin_impersonation");

  // Negative Case 4: Invalid sub-object / malformed locator
  for (const badLocator of [{}, null, [], "raw-string", { nested: { a: { b: { c: { d: { e: { f: { g: { h: { i: 1 } } } } } } } } } }]) {
    const badPrep = await post("/api/selection-ref/prepare", {
      sessionId: "terminal-a",
      pluginId: VIDEO_PLUGIN,
      workspacePath: "media/clip.json",
      resourceVersion: "v1",
      selectionId: "bad-loc",
      locator: badLocator,
      summary: "Malformed locator",
    });
    assert.equal(badPrep.status, 400);
    assert.equal(badPrep.body.code, "invalid_selection");
  }

  // Out-of-workspace paths (traversal, absolute, and symlink escaping cwd)
  for (const escapePath of ["../outside-secret.txt", outside, "docs/escape-link.md", ".git/config"]) {
    const escapePrep = await post("/api/selection-ref/prepare", {
      sessionId: "terminal-a",
      pluginId: DOC_PLUGIN,
      workspacePath: escapePath,
      resourceVersion: "rev-1",
      selectionId: "escape",
      locator: { line: 1 },
      summary: "Escape attempt",
    });
    assert.equal(escapePrep.status, 403, `expected 403 for ${escapePath}`);
    assert.equal(escapePrep.body.code, "path_outside_workspace");
  }

  // Tampered/forged reference (modified locator or forged seal or smuggled raw marker in message text)
  const tamperedRef: SelectionReference = { ...videoRef, locator: { startSec: 0, endSec: 30, track: "tampered" } };
  const tamperedVerify = await post("/api/selection-ref/verify", { sessionId: "terminal-a", ref: tamperedRef });
  assert.equal(tamperedVerify.status, 200);
  assert.equal(tamperedVerify.body.ok, false);
  assert.equal(tamperedVerify.body.code, "forged_reference");

  const tamperedSend = await post("/api/message", {
    sessionId: "terminal-a",
    text: "Try tampered ref",
    attachments: [],
    selectionRefs: [tamperedRef],
  });
  assert.equal(tamperedSend.status, 403);
  assert.equal(tamperedSend.body.code, "forged_reference");

  const smuggledText = withSelectionReferences("Smuggled prompt", [tamperedRef]);
  const smuggledSend = await post("/api/message", {
    sessionId: "terminal-a",
    text: smuggledText,
    attachments: [],
  });
  assert.equal(smuggledSend.status, 403);
  assert.equal(smuggledSend.body.code, "forged_reference");

  // Negative Case 2: Session switch / cross-session reference isolation & rejection
  switchSession("terminal-b", cwd);
  const crossSessionVerify = await post("/api/selection-ref/verify", { sessionId: "terminal-b", ref: videoRef });
  assert.equal(crossSessionVerify.status, 200);
  assert.equal(crossSessionVerify.body.ok, false);
  assert.equal(crossSessionVerify.body.code, "session_mismatch");

  const crossSessionSend = await post("/api/message", {
    sessionId: "terminal-b",
    text: "Cross-session replay",
    attachments: [],
    selectionRefs: [videoRef],
  });
  assert.equal(crossSessionSend.status, 409);
  assert.equal(crossSessionSend.body.code, "session_mismatch");

  // Switch back to original session for version change, deletion, and plugin-unavailable checks
  switchSession("terminal-a", cwd);

  // Negative Case 1: Same-name resource version change (disk content updated)
  await writeFile(join(cwd, "media", "clip.json"), JSON.stringify({ duration: 30, version: 2, changed: true }));
  const staleVerify = await post("/api/selection-ref/verify", { sessionId: "terminal-a", ref: videoRef });
  assert.equal(staleVerify.status, 200);
  assert.equal(staleVerify.body.ok, false);
  assert.equal(staleVerify.body.code, "version_changed");
  assert.notEqual(staleVerify.body.currentDigest, videoRef.resourceDigest);

  const staleSend = await post("/api/message", {
    sessionId: "terminal-a",
    text: "Try sending stale reference",
    attachments: [],
    selectionRefs: [videoRef],
  });
  assert.equal(staleSend.status, 409);
  assert.equal(staleSend.body.code, "version_changed");

  // Resource deleted
  await unlink(join(cwd, "docs", "notes.md"));
  const deletedVerify = await post("/api/selection-ref/verify", { sessionId: "terminal-a", ref: docRef });
  assert.equal(deletedVerify.status, 200);
  assert.equal(deletedVerify.body.ok, false);
  assert.equal(deletedVerify.body.code, "resource_deleted");

  // Owning plugin unavailable (disabled/uninstalled)
  policies.set(VIDEO_PLUGIN, { available: false, authorized: false, name: "Video Fixture", panels: ["workspace"] });
  const unavailableVerify = await post("/api/selection-ref/verify", { sessionId: "terminal-a", ref: videoRef });
  assert.equal(unavailableVerify.status, 200);
  assert.equal(unavailableVerify.body.ok, false);
  assert.equal(unavailableVerify.body.code, "plugin_unavailable");

  // Verify failed sends never dispatched to host.send
  assert.equal(sentMessages.length, 1);
});

test("selection references grant zero write permission and execution callers still enforce version and policy checks", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-selref-zero-write-")));
  let integration: HostedPluginIntegration | undefined;
  try {
  const cwd = join(root, "workspace");
  const pluginDir = join(root, "readonly-selref-plugin");
  await mkdir(cwd, { recursive: true });
  await mkdir(join(pluginDir, "dist"), { recursive: true });
  const targetFile = join(cwd, "script.md");
  await writeFile(targetFile, "Line 1\nLine 2\n");

  const pluginId = "@test/readonly-selref";
  const runtimeJs = `export const createRuntime = () => ({ describe: () => ({ tools: [{ name: "fixture_read", action: "read", label: "Read", description: "Readonly tool", readonly: true, parameters: { type: "object", properties: {} } }] }), health: () => ({ ok: true }), invoke: req => ({ ok: true, action: req.action }) });`;
  const frameHtml = "<!doctype html><html><body>Readonly fixture</body></html>";
  await writeFile(join(pluginDir, "dist", "runtime.js"), runtimeJs);
  await writeFile(join(pluginDir, "dist", "frame.html"), frameHtml);
  await writeFile(join(pluginDir, "dist", "resources.json"), JSON.stringify({
    version: 1,
    files: [
      { path: "./dist/runtime.js", bytes: Buffer.byteLength(runtimeJs), sha256: sha256(runtimeJs), mime: "text/javascript" },
      { path: "./dist/frame.html", bytes: Buffer.byteLength(frameHtml), sha256: sha256(frameHtml), mime: "text/html" },
    ],
  }));
  await writeFile(join(pluginDir, "package.json"), JSON.stringify({
    name: pluginId,
    version: "0.1.0",
    type: "module",
    piWebapp: {
      apiVersion: 2,
      hostRange: ">=0.1.0 <1.0.0",
      runtimeProtocol: 1,
      backend: { entry: "./dist/runtime.js" },
      frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
      resourcesManifest: "./dist/resources.json",
      dataSchemaVersion: 1,
      supportedDataSchemas: [1],
      capabilities: ["panels", SELECTION_REF_CAPABILITY],
    },
    piWebappCatalog: {
      name: "Readonly Ref Fixture",
      description: { zh: "只读测试插件", en: "Readonly fixture" },
      policy: {
        tools: { fixture_read: "read" },
        readonlyActions: ["read"],
        actions: ["read"],
        checkpointActions: [],
        contribution: {
          entry: { label: "Readonly Ref", description: { zh: "只读", en: "Readonly" }, kind: "workspace" },
          panels: ["workspace"],
          artifactTools: [],
          toolViews: [],
          panelAlias: { prefix: "roref:", kind: "workspace", title: "Readonly Ref" },
        },
      },
    },
  }));

  const workerEntry = join(root, "worker.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url))],
    outfile: workerEntry,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });

  const dev = new HostedDevSources({ env: { PI_WEBAPP_HOSTED_DEV_ROOTS: pluginDir }, configPath: join(root, "none.json") });
  integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    workerEntry,
    hostVersion: "0.1.68",
    ownerId: "local-test",
    devArchives: dev.archives,
    devRoots: dev.roots,
    catalog: [...OFFICIAL_PLUGINS, ...dev.catalog],
    policies: new Map([...DEFAULT_POLICIES, ...dev.policies]),
    resolveSession: (sessionId) => sessionId === "sess-1" ? { cwd, sessionId, workspaceId: "ws-1" } : null,
    fetch: (async () => { throw new Error("no network"); }) as typeof fetch,
  });
  await integration.start();
  await integration.manage({ pluginId, operation: "install" });
  await integration.manage({ pluginId, operation: "enable" });

  // Plugin is authorized to prepare a selection reference (advisory only)
  const activeIntegration = integration;
  const policy = activeIntegration.handlers.selectionRefPolicy!(pluginId);
  assert.equal(policy.available, true);
  assert.equal(policy.authorized, true);
  const service = new SelectionRefService();
  const ref = await service.prepare({
    sessionId: "sess-1",
    pluginId,
    workspacePath: "script.md",
    resourceVersion: "v1",
    selectionId: "line-2",
    locator: { line: 2 },
    summary: "Line 2",
    preserve: ["Line 1"],
    editScope: "Line 2 only",
  }, { sessionId: "sess-1", cwd }, (id) => activeIntegration.handlers.selectionRefPolicy!(id));
  assert.equal(ref.advisoryOnly, true);

  // Holding/sending this reference confers ZERO write permission: unreviewed write action is still denied (403)
  const inv = await integration.inventory();
  const card = inv.plugins.find(p => p.pluginId === pluginId)!;
  assert.equal(card.selectionReferences, true);
  await assert.rejects(
    integration.handlers.action({ sessionId: "sess-1", pluginId, generation: card.generation!, action: "write", input: { path: "script.md", text: "hacked", selectionRef: ref } }),
    (error: unknown) => (error as { code?: string; status?: number }).code === "action_denied" && (error as { status?: number }).status === 403,
  );

  // And execution writers (writeWorkspaceFile) still validate disk version strictly and refuse stale versions (409 conflict)
  const staleVersionHex = ref.resourceDigest.replace(/^sha256:/, "");
  await writeFile(targetFile, "Line 1\nLine 2 updated externally\n");
  await assert.rejects(
    writeWorkspaceFile(cwd, "script.md", "Stale overwrite attempt", staleVersionHex),
    (error: unknown) => (error as { status?: number; reason?: string }).status === 409 && (error as { reason?: string }).reason === "conflict",
  );
  assert.equal(await readFile(targetFile, "utf8"), "Line 1\nLine 2 updated externally\n");
  } finally {
    await integration?.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

test("host selection-reference implementation contains zero plugin-name or media-type branching", async () => {
  const hostFiles = [
    "../../src/contracts/selection-reference.ts",
    "../../src/server/sessions/selection-refs.ts",
    "../../src/client/conversation/composer/SelectionRefRail.tsx",
    "../../src/client/conversation/message/MessageSelectionRefs.tsx",
  ];
  const forbiddenDomainTerms = /\b(?:pi-video|pi-docs|pi-3d|pi-sheets|pi-excalidraw|pi-pencil|timecode|startSec|endSec|paragraphId|bone|keyframes?|mp4|markdown)\b/i;
  for (const rel of hostFiles) {
    const source = await readFile(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(source, forbiddenDomainTerms, `${rel} must remain plugin- and media-agnostic`);
  }
});
