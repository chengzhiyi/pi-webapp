import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { HostedPluginManager } from "../../src/server/plugins/hosted/lifecycle/manager.ts";
import { HostedDevSources, HostedDevWatcher } from "../../src/server/plugins/hosted/lifecycle/dev-plugins.ts";
import { HostedStateBroker } from "../../src/server/plugins/hosted/state/state-broker.ts";
import { HostedPluginError } from "../../src/server/plugins/hosted/runtime/errors.ts";
import { atomicJson } from "../../src/server/plugins/hosted/state/storage.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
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

test("same-version host restart advances generation for view fencing while reusing stateRef without forking", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-resume-active-"));
  const workerEntry = await buildWorker(root);
  const managers: HostedPluginManager[] = [];
  t.after(async () => {
    for (const m of managers) await m.shutdown().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const fixture = integrationFixture("0.1.0");
  const first = new HostedPluginManager({ root, hostVersion: "0.1.29", workerEntry, hooks });
  managers.push(first);
  await first.installer.installArchive(id, fixture.bytes, integrity(fixture.bytes), "0.1.0");
  await first.manage(id, "enable");

  const broker = new HostedStateBroker(join(root, "data"), id);
  const activeBefore = (await broker.active())!;
  const statesBefore = (await readdir(join(broker.root, "states"))).sort();

  await first.shutdown();

  const restarted = new HostedPluginManager({ root, hostVersion: "0.1.29", workerEntry, hooks });
  managers.push(restarted);
  await restarted.start();

  const activeAfter = (await broker.active())!;
  const statesAfter = (await readdir(join(broker.root, "states"))).sort();
  const card = (await restarted.inventory()).plugins.find(p => p.id === id)!;

  assert.equal(card.phase, "active");
  assert.equal(card.runningVersion, "0.1.0");
  assert.equal(activeAfter.generation, activeBefore.generation + 1, "restart advances generation to fence stale browser views");
  assert.equal(activeAfter.stateRef, activeBefore.stateRef, "same-version restart must reuse stateRef without forking");
  assert.deepEqual(statesAfter, statesBefore, "same-version restart must not duplicate state snapshots");
});

test("unresolved fork.json on startup reports gc_recovery_required to NodeTelemetry and advises offline recovery", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-startup-telemetry-"));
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
  const managers: HostedPluginManager[] = [];
  t.after(async () => {
    for (const m of managers) await m.shutdown().catch(() => {});
    await telemetry.close();
    await rm(root, { recursive: true, force: true });
  });

  const fixture = integrationFixture("0.1.0");
  const first = new HostedPluginManager({ root, hostVersion: "0.1.29", workerEntry, hooks });
  managers.push(first);
  await first.installer.installArchive(id, fixture.bytes, integrity(fixture.bytes), "0.1.0");
  await first.manage(id, "enable");
  await first.shutdown();

  // Simulate an interrupted fork left behind on disk
  const broker = new HostedStateBroker(join(root, "data"), id);
  const orphanRef = randomUUID();
  await mkdir(join(broker.root, "states", orphanRef), { recursive: true });
  await atomicJson(join(broker.root, "fork.json"), { version: 1, stateRef: orphanRef });

  const restarted = new HostedPluginManager({
    root,
    hostVersion: "0.1.29",
    workerEntry,
    hooks,
    reportError: (cause, context) => {
      telemetry.capture(cause, context);
    },
  });
  managers.push(restarted);
  await restarted.start();
  await telemetry.flush(2000);

  const card = (await restarted.inventory()).plugins.find(p => p.id === id)!;
  assert.equal(card.error?.code, "gc_recovery_required");
  assert.match(card.error!.message, /offline hosted-recovery/, "gc_recovery_required must advise offline recovery, not reinstall/update");

  const diag = sent.find(ev => ev.error_code === "gc_recovery_required" && ev.plugin_id === id);
  assert.ok(diag, `expected gc_recovery_required diagnostic event to be captured, got: ${JSON.stringify(sent)}`);
  assert.equal(diag.stage, "hosted_startup");
});

test("HostedDevWatcher does not append 'Fix and save again' on gc_recovery_required and reports via onError", async t => {
  const root = await mkdtemp(join(tmpdir(), "hosted-dev-recovery-"));
  const pkgDir = join(root, "pkg");
  t.after(() => rm(root, { recursive: true, force: true }));

  const manifest = {
    apiVersion: 2,
    hostRange: ">=0.1.0 <1.0.0",
    runtimeProtocol: 1,
    backend: { entry: "./dist/runtime.js" },
    frontend: { document: "./dist/frame.html", controller: "./dist/frame.html" },
    resourcesManifest: "./dist/resources.json",
    dataSchemaVersion: 1,
    supportedDataSchemas: [1],
    capabilities: [],
  };
  await mkdir(join(pkgDir, "dist"), { recursive: true });
  await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: id, version: "0.1.0", piWebapp: manifest }));
  await writeFile(join(pkgDir, "dist/resources.json"), JSON.stringify({ version: 1, files: [] }));

  const sources = new HostedDevSources({ env: { PI_WEBAPP_HOSTED_DEV_ROOTS: pkgDir } });
  const reported: Array<{ cause: unknown; context: Record<string, unknown> }> = [];
  const watcher = new HostedDevWatcher({
    sources,
    log: () => {},
    onError: (cause, context) => {
      reported.push({ cause, context });
    },
    switcher: {
      update: async () => {
        throw new HostedPluginError("gc_recovery_required", "Unresolved fork.json; stop all owners and inspect the reserved state before retrying");
      },
    },
  });

  // Two ticks to settle devSignature and trigger apply()
  await watcher.tick();
  await watcher.tick();

  const source = watcher.info().sources.find(s => s.pluginId === id);
  assert.ok(source, "expected watched dev source");
  assert.equal(source.state, "error");
  assert.equal(source.code, "gc_recovery_required");
  assert.doesNotMatch(source.message!, /Fix and save again/, "gc_recovery_required cannot be resolved by rebuilding and saving");
  assert.equal(reported.length, 1, "gc_recovery_required in dev watcher should be reported to telemetry");
  assert.equal(reported[0]!.context.pluginId, id);
  assert.equal(reported[0]!.context.code, "gc_recovery_required");
  assert.equal(reported[0]!.context.stage, "hosted_dev_sync");
});
