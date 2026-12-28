import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { HostedPluginManager } from "../../src/server/plugins/hosted/lifecycle/manager.ts";
import { hostedApi } from "../../src/server/plugins/hosted/views/routes.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { ToolDiagnostics } from "../../src/platform/telemetry/tool-diagnostics.ts";
import { formatDiagnosticSummary } from "../../src/client/settings/diagnostic-summary.ts";
import type { DiagnosticEventPayload } from "../../src/contracts/telemetry.ts";
import { hostedId as id, integrationFixture, integrity } from "../helpers/hosted-integration-fixture.ts";

const hooks = () => ({ canSwitch: () => true, freeze: async () => {}, resume: async () => {}, committed: async () => {} });

async function buildWorker(root: string): Promise<string> {
  const outfile = join(root, "worker.mjs");
  await build({
    entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    logLevel: "silent",
  });
  return outfile;
}

test("unexpected hosted worker crash reports hosted_worker_crash telemetry with pluginId and notifies background change", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-worker-crash-"));
  const workerEntry = await buildWorker(root);
  const sent: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: { PI_WEB_TELEMETRY_ENABLED: "true" },
    target: { hubUrl: "https://hub.example.invalid", deviceToken: "test-token" },
    monitor: false,
    transport: async events => {
      sent.push(...events);
      return true;
    },
  });
  let backgroundChanges = 0;
  const manager = new HostedPluginManager({
    root,
    hostVersion: "0.1.29",
    workerEntry,
    hooks,
    onBackgroundChange: () => { backgroundChanges += 1; },
    reportError: (cause, context) => { telemetry.capture(cause, context); },
  });
  t.after(async () => {
    await manager.shutdown().catch(() => {});
    await telemetry.close();
    await rm(root, { recursive: true, force: true });
  });

  const fixture = integrationFixture("0.1.0");
  await manager.installer.installArchive(id, fixture.bytes, integrity(fixture.bytes), "0.1.0");
  await manager.manage(id, "enable");

  const pid = (manager as unknown as { supervisors: Map<string, { pid?: number }> }).supervisors.get(id)?.pid;
  assert.ok(pid, "expected active hosted worker pid");

  process.kill(pid, "SIGKILL");
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const card = (await manager.inventory()).plugins.find(p => p.id === id)!;
    if (card.phase === "failed") break;
    await new Promise(r => setTimeout(r, 40));
  }
  await telemetry.flush(2000);

  const card = (await manager.inventory()).plugins.find(p => p.id === id)!;
  assert.equal(card.phase, "failed");
  assert.equal(card.error?.code, "worker_exited");
  assert.ok(backgroundChanges >= 1, "expected onBackgroundChange to fire on worker crash");

  const diag = sent.find(ev => ev.stage === "hosted_worker_crash" && ev.plugin_id === id);
  assert.ok(diag, `expected hosted_worker_crash event for ${id}, got: ${JSON.stringify(sent)}`);
  assert.equal(diag.error_code, "worker_exited");
});

test("checkAllUpdates discovers newer compatible plugin versions, respects TTL, and stays silent offline", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-bg-updates-"));
  const workerEntry = await buildWorker(root);
  const v1 = integrationFixture("0.1.0");
  const v2 = integrationFixture("0.1.2");
  let fetchCalls = 0;
  let offline = false;
  const mockFetch: typeof fetch = async (input) => {
    fetchCalls += 1;
    if (offline) throw new Error("network unreachable");
    const url = String(input);
    if (url.endsWith(`/${encodeURIComponent(id)}`)) {
      return Response.json({
        name: id,
        "dist-tags": { latest: "0.1.2" },
        versions: {
          "0.1.0": v1.release,
          "0.1.2": v2.release,
        },
      });
    }
    return new Response("not found", { status: 404 });
  };

  let backgroundChanges = 0;
  const manager = new HostedPluginManager({
    root,
    hostVersion: "0.1.29",
    workerEntry,
    hooks,
    fetch: mockFetch,
    onBackgroundChange: () => { backgroundChanges += 1; },
  });
  t.after(async () => {
    await manager.shutdown().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  await manager.installer.installArchive(id, v1.bytes, integrity(v1.bytes), "0.1.0");

  // Offline check stays silent and never sets card.error
  offline = true;
  const offlineRes = await manager.checkAllUpdates({ force: true });
  assert.equal(offlineRes.checked, 1);
  assert.equal(offlineRes.available, 0);
  const offlineCard = (await manager.inventory()).plugins.find(p => p.id === id)!;
  assert.equal(offlineCard.error, undefined);
  assert.equal(offlineCard.availableVersion, null);

  // Online check discovers 0.1.2 and notifies background change
  offline = false;
  const onlineRes = await manager.checkAllUpdates({ force: true });
  assert.equal(onlineRes.checked, 1);
  assert.equal(onlineRes.available, 1);
  assert.equal(backgroundChanges, 1);
  const onlineCard = (await manager.inventory()).plugins.find(p => p.id === id)!;
  assert.equal(onlineCard.availableVersion, "0.1.2");

  // Non-forced call within TTL skips network
  const callsBefore = fetchCalls;
  const cachedRes = await manager.checkAllUpdates({ force: false, intervalMs: 60_000 });
  assert.equal(cachedRes.checked, 0);
  assert.equal(cachedRes.available, 1);
  assert.equal(fetchCalls, callsBefore);
});

test("hostedApi accepts check-all management operation", async () => {
  let receivedOp: string | null = null;
  const result = await hostedApi(
    {
      inventory: async () => ({ plugins: [] }),
      manage: async input => {
        receivedOp = input.operation;
        return { plugins: [] };
      },
      action: async () => null,
      views: async () => null,
      asset: async () => null,
    },
    "/api/hosted-plugins/manage",
    { pluginId: "*", operation: "check-all" },
  );
  assert.equal(receivedOp, "check-all");
  assert.deepEqual(result, { plugins: [] });
});

test("ToolDiagnostics attaches resolved pluginId for hosted plugin tools", () => {
  const captured: Array<Record<string, unknown>> = [];
  const tools = new ToolDiagnostics({
    enabled: () => true,
    capture: (_cause, ctx) => {
      captured.push(ctx);
      return "evt1";
    },
    breadcrumb: () => {},
    anonymize: v => `anon_${v}`,
    resolvePluginId: name => (name === "diagram_create" ? "@chengzhiyi/pi-excalidraw" : undefined),
  });

  tools.start({ toolCallId: "c1", toolName: "diagram_create" });
  tools.end({ toolCallId: "c1", toolName: "diagram_create", isError: true, result: new Error("Render boom") });

  assert.equal(captured.length, 1);
  assert.equal(captured[0]!.toolName, "custom");
  assert.equal(captured[0]!.pluginId, "@chengzhiyi/pi-excalidraw");
});

test("formatDiagnosticSummary scrubs sensitive paths and formats plugin updates cleanly", () => {
  const md = formatDiagnosticSummary({
    release: "pi-webapp@0.1.99",
    buildId: "abc123",
    runningVersion: "0.1.99",
    platform: "MacIntel",
    browser: "Chrome/135.0.0.0",
    telemetryEnabled: false,
    generatedAt: "2026-12-28T15:00:00.000Z",
    plugins: [
      {
        pluginId: "@chengzhiyi/pi-excalidraw",
        version: "0.1.15",
        runningVersion: "0.1.15",
        availableVersion: "0.1.16",
        enabled: true,
        phase: "active",
      },
      {
        pluginId: "/Users/alice/secret/plugin",
        version: "0.0.1",
        enabled: true,
        phase: "failed",
        errorCode: "worker_exited",
      },
    ],
  });

  assert.match(md, /pi-webapp@0\.1\.99/);
  assert.match(md, /disabled \(local-only\)/);
  assert.match(md, /`@chengzhiyi\/pi-excalidraw` v0\.1\.15 \(enabled, update=0\.1\.16\)/);
  assert.doesNotMatch(md, /\/Users\/alice/);
  assert.match(md, /error=worker_exited/);
});
