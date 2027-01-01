import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SelfUpdater, compareVersions } from "../../src/server/updates/self-update.ts";
import { readCandidate, recordFailedVersion, writeCandidate } from "../../shared/release/upgrade-transaction.mjs";
import type { UpdateStatus } from "../../src/contracts/bridge-contract.ts";

test("update checks run npm without PATH in directories containing spaces and Chinese characters", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi npm 中文 & "));
  try {
    const cli = join(root, "npm-cli.js");
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.0" }));
    await writeFile(cli, 'if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["view", "pi-webapp", "dist-tags.latest", "--json", "--prefer-online"])) process.exit(2); console.log(JSON.stringify("0.2.0"));');
    const moduleUrl = new URL("../../src/server/updates/self-update.ts", import.meta.url).href;
    const script = `const { SelfUpdater } = await import(${JSON.stringify(moduleUrl)}); console.log(JSON.stringify(await new SelfUpdater({ packageRoot: process.argv[1], agentDir: process.argv[1] }).check()));`;
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toLowerCase() !== "path"));
    const stdout = execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "-e", script, root], {
      env: { ...env, PATH: "", npm_execpath: cli }, encoding: "utf8", timeout: 15000,
    });
    assert.deepEqual(JSON.parse(stdout), {
      current: "0.1.0", channel: "stable", downgrade: false, latest: "0.2.0", available: true, canRestart: false,
      reason: "当前页面由 Pi 终端打开，无法从网页自动重启 Pi；请使用 pi-webapp 启动器。",
    });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("desktop-managed runtime never invokes npm or writes an update request", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-desktop-update-"));
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.19" }));
    const updater = new SelfUpdater({ agentDir: root, packageRoot: root, launcherNonce: "owned-desktop",
      desktopManaged: true, runNpm: async () => { throw new Error("npm must not run"); } });
    const status = await updater.check();
    assert.equal(status.canRestart, false);
    assert.equal(status.available, false);
    assert.match(status.reason ?? "", /桌面外壳尚不支持/);
    await assert.rejects(updater.prepare(), /桌面应用/);
    await assert.rejects(updater.requestRestart({ version: "0.2.0", launcher: "other" }), /桌面应用/);
    await assert.rejects(readFile(join(root, "pi-web", "update.json")), { code: "ENOENT" });
    await assert.rejects(readFile(join(root, "pi-web", "launcher.restart")), { code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("compares npm release versions numerically", () => {
  assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
  assert.equal(compareVersions("0.9.9", "0.9.9"), 0);
  assert.ok(compareVersions("0.9.8", "0.9.9") < 0);
  assert.throws(() => compareVersions("latest", "0.1.0"), /版本/);
});

test("update checks accept npm string and single-version array results", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-update-"));
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.11" }));
    for (const version of ["0.1.10", "0.1.11", "0.2.0"]) {
      for (const result of [version, [version]]) {
        await t.test(JSON.stringify(result), async () => {
          const updater = new SelfUpdater({ agentDir: root, packageRoot: root, launcherNonce: "nonce", runNpm: async () => `\n${JSON.stringify(result)}\n` });
          assert.deepEqual(await updater.check(), { current: "0.1.11", channel: "stable", downgrade: version === "0.1.10", latest: version, available: version !== "0.1.11", canRestart: true });
        });
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("update checks reject ambiguous or invalid npm version results", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-update-"));
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.11" }));
    for (const result of [[], ["0.2.0", "0.3.0"], [["0.2.0"]], [null], [123], ["latest"], null, { version: "0.2.0" }, "latest"]) {
      await t.test(JSON.stringify(result), async () => {
        const updater = new SelfUpdater({ agentDir: root, packageRoot: root, runNpm: async () => JSON.stringify(result) });
        await assert.rejects(updater.check(), /检查 npm 更新失败：npm 返回的版本号无效/);
      });
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("installs a checked npm array release before requesting a supervised restart", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-update-"));
  const packageRoot = join(root, "source");
  const agentDir = join(root, "agent");
  const calls: string[][] = [];
  let warningChecks = 0;
  try {
    await mkdir(packageRoot);
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.0" }));
    const warning = { pluginId: "@example/pi-tasks", message: "Plugin is not installed" };
    const updater = new SelfUpdater({ agentDir, packageRoot, launcherNonce: "nonce-a", pluginWarnings: async version => {
      warningChecks++; assert.equal(version, "0.2.0"); return [warning];
    }, runNpm: async (args) => {
      calls.push(args);
      if (args[0] === "view") return '["0.2.0"]';
      const prefix = args[args.indexOf("--prefix") + 1];
      const installed = join(prefix, "node_modules", "pi-webapp");
      await mkdir(join(installed, "bin"), { recursive: true });
      await mkdir(join(installed, "dist"));
      await mkdir(join(installed, "web", "dist"), { recursive: true });
      await writeFile(join(installed, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.2.0" }));
      await writeFile(join(installed, "bin", "pi-webapp.mjs"), "");
      await writeFile(join(installed, "dist", "extension.js"), "");
      await writeFile(join(installed, "web", "dist", "index.html"), "");
      return "";
    } });
    assert.deepEqual(await updater.check(), { current: "0.1.0", channel: "stable", downgrade: false, latest: "0.2.0", available: true, canRestart: true, pluginWarnings: [warning] });
    // A plugin warning is shown before updating; it never blocks preparation.
    const prepared = await updater.prepare();
    assert.equal(warningChecks, 2);
    assert.equal(prepared.version, "0.2.0");
    assert.equal(calls.filter((args) => args[0] === "install").length, 1);
    assert.equal(calls.find((args) => args[0] === "install")?.[1], "pi-webapp@0.2.0");
    await assert.rejects(readFile(join(agentDir, "pi-web", "update.json")), { code: "ENOENT" });
    assert.deepEqual(await updater.prepare(), prepared, "preparation is idempotent without a pointer write");
    await updater.requestRestart(prepared);
    // The launcher, not the host, writes the pointer when it accepts this request.
    await assert.rejects(readFile(join(agentDir, "pi-web", "update.json")), { code: "ENOENT" });
    const candidate = (await readCandidate(agentDir))!;
    assert.equal(candidate.version, "0.2.0"); assert.equal(candidate.launcher, prepared.launcher);
    await assert.rejects(updater.prepare(), /正在重启/);
    const restart = JSON.parse(await readFile(join(agentDir, "pi-web", "launcher.restart"), "utf8"));
    assert.deepEqual(restart, { nonce: "nonce-a", candidate: candidate.id });
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("failed install keeps the running release selected", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-update-"));
  const packageRoot = join(root, "source");
  const agentDir = join(root, "agent");
  try {
    await mkdir(packageRoot);
    await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.0" }));
    const updater = new SelfUpdater({ agentDir, packageRoot, launcherNonce: "nonce-a", runNpm: async (args) => {
      if (args[0] === "view") return '"0.2.0"';
      throw new Error("network unavailable");
    } });
    await assert.rejects(updater.prepare(), /network unavailable/);
    await assert.rejects(readFile(join(agentDir, "pi-web", "update.json")));
    await assert.rejects(readFile(join(agentDir, "pi-web", "launcher.restart")));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("source checkout reports updates without replacing development files", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-update-"));
  try {
    await mkdir(join(root, ".git"));
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.0" }));
    const updater = new SelfUpdater({ agentDir: root, packageRoot: root, launcherNonce: "nonce", runNpm: async () => '"0.2.0"' });
    const status = await updater.check();
    assert.equal(status.available, true);
    assert.equal(status.canRestart, false);
    assert.match(status.reason ?? "", /以免覆盖本地代码/);
    await assert.rejects(updater.prepare(), /源码目录/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("paused desktop updates skip npm checks and reject prepare without claiming desktop upgrade", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-paused-update-"));
  try {
    await writeFile(join(root, "package.json"), JSON.stringify({ name: "pi-webapp", version: "0.1.68" }));
    const updater = new SelfUpdater({
      agentDir: root,
      packageRoot: root,
      launcherNonce: "owned-desktop",
      desktopManaged: true,
      desktopPackageUpdates: true,
      packageUpdatesPaused: true,
      runNpm: async () => { throw new Error("npm must not run while updates are paused"); },
    });
    const status = await updater.check();
    assert.equal(status.available, false);
    assert.equal(status.canRestart, false);
    assert.equal(status.requiresDesktopUpgrade, undefined);
    assert.match(status.reason ?? "", /暂停自动更新/);
    await assert.rejects(updater.prepare(), /暂停自动更新/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

async function writeFixtureRelease(packageDir: string, version: string): Promise<string> {
  await mkdir(join(packageDir, "bin"), { recursive: true });
  await mkdir(join(packageDir, "dist"), { recursive: true });
  await mkdir(join(packageDir, "web", "dist"), { recursive: true });
  await writeFile(join(packageDir, "package.json"), JSON.stringify({ name: "pi-webapp", version }));
  const launcher = join(packageDir, "bin", "pi-webapp.mjs");
  await writeFile(launcher, "");
  await writeFile(join(packageDir, "dist", "extension.js"), "");
  await writeFile(join(packageDir, "web", "dist", "index.html"), "");
  return launcher;
}

test("status() rehydrates a valid on-disk candidate without invoking npm", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-rehydrate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  const agentDir = join(root, "agent");
  const stagedRoot = join(agentDir, "pi-web", "releases", "0.1.77-seed", "node_modules", "pi-webapp");
  await writeFixtureRelease(packageRoot, "0.1.76");
  const launcher = await writeFixtureRelease(stagedRoot, "0.1.77");
  await writeCandidate(agentDir, {
    id: randomUUID(),
    version: "0.1.77",
    launcher,
    packageRoot: stagedRoot,
    channel: "stable",
    downgrade: false,
  });

  let npmCalls = 0;
  const updater = new SelfUpdater({
    agentDir,
    packageRoot,
    launcherNonce: "nonce-rehydrate",
    runNpm: async () => {
      npmCalls++;
      throw new Error("ECONNREFUSED");
    },
  });
  const status = await updater.status();
  assert.equal(npmCalls, 0);
  assert.equal(status.stage, "ready");
  assert.equal(status.stagedVersion, "0.1.77");
  assert.equal(status.available, true);
  assert.equal(status.latest, "0.1.77");
  assert.equal(status.canRestart, true);
});

test("startBackgroundStaging retries with backoff and stages candidate.json silently", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-bg-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  const agentDir = join(root, "agent");
  await writeFixtureRelease(packageRoot, "0.1.76");

  let attempts = 0;
  const updater = new SelfUpdater({
    agentDir,
    packageRoot,
    launcherNonce: "nonce-bg",
    runNpm: async (args) => {
      attempts++;
      if (attempts <= 2) throw new Error("ETIMEDOUT");
      if (args[0] === "view") return JSON.stringify("0.1.77");
      const prefix = args[args.indexOf("--prefix") + 1]!;
      await writeFixtureRelease(join(prefix, "node_modules", "pi-webapp"), "0.1.77");
      return "";
    },
  });
  t.after(() => updater.stopBackgroundStaging());

  const events: UpdateStatus[] = [];
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
  updater.startBackgroundStaging({
    initialDelayMs: 10,
    intervalMs: 60_000,
    backoffMs: [20, 20, 20],
    onChange: (status) => {
      events.push(status);
      if (status.stage === "ready") resolveReady();
    },
  });

  await ready;
  updater.stopBackgroundStaging();
  const stages = events.map((event) => event.stage);
  assert.equal(stages[0], "checking");
  assert.ok(events.some((event) => event.stage === "idle" && /ETIMEDOUT/.test(event.backgroundError ?? "")));
  assert.ok(stages.includes("staging"));
  assert.equal(stages.at(-1), "ready");
  assert.equal(events.at(-1)?.stagedVersion, "0.1.77");
  assert.equal(events.at(-1)?.backgroundError, undefined);
  assert.equal((await readCandidate(agentDir))?.version, "0.1.77");
});

test("background staging skips failed versions and downloads a newer release", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-failed-skip-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  const agentDir = join(root, "agent");
  await writeFixtureRelease(packageRoot, "0.1.76");
  await recordFailedVersion(agentDir, { version: "0.1.77", reason: "boot failed" });

  let advertised = "0.1.77";
  let installCalls = 0;
  const updater = new SelfUpdater({
    agentDir,
    packageRoot,
    launcherNonce: "nonce-skip",
    runNpm: async (args) => {
      if (args[0] === "view") return JSON.stringify(advertised);
      installCalls++;
      const version = args[1]!.slice("pi-webapp@".length);
      const prefix = args[args.indexOf("--prefix") + 1]!;
      await writeFixtureRelease(join(prefix, "node_modules", "pi-webapp"), version);
      return "";
    },
  });
  t.after(() => updater.stopBackgroundStaging());

  let resolveSkipped!: () => void;
  let resolveReady!: () => void;
  const skipped = new Promise<void>((resolve) => { resolveSkipped = resolve; });
  const ready = new Promise<void>((resolve) => { resolveReady = resolve; });
  let readyEvent: UpdateStatus | undefined;

  updater.startBackgroundStaging({
    initialDelayMs: 10,
    intervalMs: 25,
    backoffMs: [20],
    onChange: (status) => {
      if (status.stage === "idle" && status.skippedFailedVersion === "0.1.77") resolveSkipped();
      if (status.stage === "ready" && status.stagedVersion === "0.1.78") {
        readyEvent = status;
        resolveReady();
      }
    },
  });

  await skipped;
  assert.equal(installCalls, 0);
  advertised = "0.1.78";
  await ready;
  updater.stopBackgroundStaging();
  assert.equal(installCalls, 1);
  assert.equal(readyEvent?.skippedFailedVersion, undefined);
  assert.equal((await readCandidate(agentDir))?.version, "0.1.78");
});

test("setChannel invalidates a mismatched on-disk staged candidate", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-channel-invalidate-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  const agentDir = join(root, "agent");
  await writeFixtureRelease(packageRoot, "0.1.76");
  const stagedRoot = join(agentDir, "pi-web", "releases", "0.1.78-alpha.1-seed", "node_modules", "pi-webapp");
  const launcher = await writeFixtureRelease(stagedRoot, "0.1.78-alpha.1");
  await mkdir(join(agentDir, "pi-web"), { recursive: true });
  await writeFile(join(agentDir, "pi-web", "update-preferences.json"), JSON.stringify({ channel: "alpha" }));
  await writeCandidate(agentDir, {
    id: randomUUID(),
    version: "0.1.78-alpha.1",
    launcher,
    packageRoot: stagedRoot,
    channel: "alpha",
    downgrade: false,
  });

  const updater = new SelfUpdater({
    agentDir,
    packageRoot,
    launcherNonce: "nonce-channel",
    runNpm: async () => { throw new Error("npm must not run"); },
  });
  const before = await updater.status();
  assert.equal(before.stage, "ready");
  assert.equal(before.stagedVersion, "0.1.78-alpha.1");
  assert.equal(before.channel, "alpha");

  await updater.setChannel("stable");
  assert.equal(await readCandidate(agentDir), null);
  const after = await updater.status();
  assert.equal(after.stage, "idle");
  assert.equal(after.stagedVersion, undefined);
  assert.equal(after.channel, "stable");
});

test("concurrent prepare() calls for the same target coalesce onto one npm install", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-coalesce-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  const agentDir = join(root, "agent");
  await writeFixtureRelease(packageRoot, "0.1.76");

  let installCalls = 0;
  let markInstallStarted!: () => void;
  let releaseInstall!: () => void;
  const installStarted = new Promise<void>((resolve) => { markInstallStarted = resolve; });
  const installGate = new Promise<void>((resolve) => { releaseInstall = resolve; });

  const updater = new SelfUpdater({
    agentDir,
    packageRoot,
    launcherNonce: "nonce-coalesce",
    runNpm: async (args) => {
      if (args[0] === "view") return JSON.stringify({ latest: "0.1.77" });
      installCalls++;
      markInstallStarted();
      await installGate;
      const prefix = args[args.indexOf("--prefix") + 1]!;
      await writeFixtureRelease(join(prefix, "node_modules", "pi-webapp"), "0.1.77");
      return "";
    },
  });
  await updater.setChannel("alpha");

  const first = updater.prepare({ channel: "alpha", version: "0.1.77" });
  const second = updater.prepare({ channel: "alpha", version: "0.1.77" });
  await installStarted;
  await assert.rejects(updater.prepare({ channel: "stable", version: "0.1.78" }), /升级准备正在进行中/);
  releaseInstall();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(installCalls, 1);
  assert.deepEqual(one, two);
  assert.equal(one.version, "0.1.77");
});

test("requestRestart routes app_update mode and requestLauncherHandoff routes strict mode", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-mode-routing-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  const agentDir = join(root, "agent");
  await writeFixtureRelease(packageRoot, "0.1.76");

  const restartCalls: Array<{ force: boolean | undefined; mode: string | undefined }> = [];
  const makeRunNpm = () => async (args: string[]) => {
    if (args[0] === "view") return JSON.stringify("0.1.77");
    const prefix = args[args.indexOf("--prefix") + 1]!;
    await writeFixtureRelease(join(prefix, "node_modules", "pi-webapp"), "0.1.77");
    return "";
  };

  const restartUpdater = new SelfUpdater({
    agentDir,
    packageRoot,
    launcherNonce: "restart-nonce",
    beforeRestart: async (force, mode) => { restartCalls.push({ force, mode }); },
    runNpm: makeRunNpm(),
  });
  const prepared = await restartUpdater.prepare();
  await restartUpdater.requestRestart(prepared);
  assert.deepEqual(restartCalls, [{ force: false, mode: "app_update" }]);

  const agentDirForced = join(root, "agent-forced");
  const forcedCalls: Array<{ force: boolean | undefined; mode: string | undefined }> = [];
  const forcedUpdater = new SelfUpdater({
    agentDir: agentDirForced,
    packageRoot,
    launcherNonce: "forced-nonce",
    beforeRestart: async (force, mode) => { forcedCalls.push({ force, mode }); },
    runNpm: makeRunNpm(),
  });
  const forcedPrepared = await forcedUpdater.prepare();
  await forcedUpdater.requestRestart(forcedPrepared, { force: true });
  assert.deepEqual(forcedCalls, [{ force: true, mode: "app_update" }]);

  const handoffDir = join(root, "agent-handoff");
  await mkdir(join(handoffDir, "pi-web"), { recursive: true });
  await writeFile(
    join(handoffDir, "pi-web", "launcher.json"),
    JSON.stringify({ nonce: "handoff-nonce", pid: process.pid, runtimeKind: "desktop", launcherHandoffProtocol: 1 }),
  );
  const previousProtocol = process.env.PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL;
  process.env.PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL = "1";
  t.after(() => {
    if (previousProtocol === undefined) delete process.env.PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL;
    else process.env.PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL = previousProtocol;
  });
  const handoffCalls: Array<{ force: boolean | undefined; mode: string | undefined }> = [];
  const handoffUpdater = new SelfUpdater({
    agentDir: handoffDir,
    packageRoot,
    launcherNonce: "handoff-nonce",
    desktopManaged: true,
    desktopPackageUpdates: true,
    beforeRestart: async (force, mode) => { handoffCalls.push({ force, mode }); },
  });
  await handoffUpdater.requestLauncherHandoff("handoff-nonce", randomUUID());
  assert.deepEqual(handoffCalls, [{ force: false, mode: "strict" }]);
});

test("setChannel() during an in-flight background check prevents stale-channel cache and candidate writes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-channel-race-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  const agentDir = join(root, "agent");
  await writeFixtureRelease(packageRoot, "0.1.76");
  await mkdir(join(agentDir, "pi-web"), { recursive: true });
  await writeFile(join(agentDir, "pi-web", "update-preferences.json"), JSON.stringify({ channel: "alpha" }));

  let installCalls = 0;
  let viewSignal: AbortSignal | undefined;
  let markViewStarted!: () => void;
  let releaseView!: () => void;
  const viewStarted = new Promise<void>((resolve) => { markViewStarted = resolve; });
  const viewGate = new Promise<void>((resolve) => { releaseView = resolve; });

  const updater = new SelfUpdater({
    agentDir,
    packageRoot,
    launcherNonce: "nonce-channel-race",
    runNpm: async (args, signal) => {
      if (args[0] === "view") {
        viewSignal = signal;
        markViewStarted();
        await viewGate;
        // Intentionally ignore signal to verify post-return channel guards as well as abort.
        return JSON.stringify({ latest: "0.1.76", alpha: "0.1.78-alpha.1" });
      }
      installCalls++;
      const prefix = args[args.indexOf("--prefix") + 1]!;
      await writeFixtureRelease(join(prefix, "node_modules", "pi-webapp"), "0.1.78-alpha.1");
      return "";
    },
  });
  t.after(() => updater.stopBackgroundStaging());

  const events: UpdateStatus[] = [];
  updater.startBackgroundStaging({
    initialDelayMs: 5,
    intervalMs: 60_000,
    onChange: (status) => { events.push(status); },
  });

  await viewStarted;
  await updater.setChannel("stable");
  assert.equal(viewSignal?.aborted, true, "setChannel must abort the in-flight background check");

  releaseView();
  await new Promise((resolve) => setTimeout(resolve, 40));

  assert.equal(installCalls, 0);
  assert.equal(await readCandidate(agentDir), null);
  const status = await updater.status();
  assert.equal(status.channel, "stable");
  assert.equal(status.stage, "idle");
  assert.equal(status.latest, null);
  assert.equal(status.stagedVersion, undefined);
  assert.equal(status.lastCheckedAt, undefined);
  assert.ok(!events.some((event) => event.stage === "staging" || event.stage === "ready"));
  assert.equal(events.at(-1)?.channel, "stable");
  assert.equal(events.at(-1)?.stage, "idle");
});

test("direct prepare() emits a terminal state after staging completes or fails", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-direct-prepare-events-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  await writeFixtureRelease(packageRoot, "0.1.76");

  // Case A: success transitions staging -> ready.
  const okAgentDir = join(root, "agent-ok");
  const okUpdater = new SelfUpdater({
    agentDir: okAgentDir,
    packageRoot,
    launcherNonce: "nonce-ok",
    runNpm: async (args) => {
      if (args[0] === "view") return JSON.stringify("0.1.77");
      const prefix = args[args.indexOf("--prefix") + 1]!;
      await writeFixtureRelease(join(prefix, "node_modules", "pi-webapp"), "0.1.77");
      return "";
    },
  });
  t.after(() => okUpdater.stopBackgroundStaging());
  const okEvents: UpdateStatus[] = [];
  okUpdater.startBackgroundStaging({ initialDelayMs: 60_000, onChange: (status) => { okEvents.push(status); } });
  await okUpdater.prepare();
  okUpdater.stopBackgroundStaging();
  assert.deepEqual(okEvents.map((event) => event.stage), ["staging", "ready"]);
  assert.equal(okEvents.at(-1)?.stagedVersion, "0.1.77");

  // Case B: failure transitions staging -> idle.
  const failAgentDir = join(root, "agent-fail");
  const failUpdater = new SelfUpdater({
    agentDir: failAgentDir,
    packageRoot,
    launcherNonce: "nonce-fail",
    runNpm: async (args) => {
      if (args[0] === "view") return JSON.stringify("0.1.77");
      throw new Error("disk full");
    },
  });
  t.after(() => failUpdater.stopBackgroundStaging());
  const failEvents: UpdateStatus[] = [];
  failUpdater.startBackgroundStaging({ initialDelayMs: 60_000, onChange: (status) => { failEvents.push(status); } });
  await assert.rejects(failUpdater.prepare(), /disk full/);
  failUpdater.stopBackgroundStaging();
  assert.deepEqual(failEvents.map((event) => event.stage), ["staging", "idle"]);
});

test("manual prepare() of a skippedFailedVersion survives status() for requestRestart() without fresh auto-rehydration", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-manual-retry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  const agentDir = join(root, "agent");
  await writeFixtureRelease(packageRoot, "0.1.76");
  await recordFailedVersion(agentDir, { version: "0.1.77", reason: "boot failed" });

  const runNpm = async (args: string[]) => {
    if (args[0] === "view") return JSON.stringify("0.1.77");
    const prefix = args[args.indexOf("--prefix") + 1]!;
    await writeFixtureRelease(join(prefix, "node_modules", "pi-webapp"), "0.1.77");
    return "";
  };
  const updater = new SelfUpdater({ agentDir, packageRoot, launcherNonce: "nonce-retry", runNpm });
  const prepared = await updater.prepare({ channel: "stable", version: "0.1.77" });

  const polled = await updater.status();
  assert.equal(polled.stage, "idle");
  assert.equal(polled.stagedVersion, undefined);
  assert.equal(polled.skippedFailedVersion, "0.1.77");

  await updater.requestRestart(prepared);
  const candidate = await readCandidate(agentDir);
  assert.equal(candidate?.version, "0.1.77");
  const restart = JSON.parse(await readFile(join(agentDir, "pi-web", "launcher.restart"), "utf8"));
  assert.deepEqual(restart, { nonce: "nonce-retry", candidate: candidate?.id });

  // A fresh instance without in-memory manualRetry never auto-rehydrates a failed version.
  const freshAgentDir = join(root, "agent-fresh");
  const freshStagedRoot = join(freshAgentDir, "pi-web", "releases", "0.1.77-seed", "node_modules", "pi-webapp");
  const freshLauncher = await writeFixtureRelease(freshStagedRoot, "0.1.77");
  await recordFailedVersion(freshAgentDir, { version: "0.1.77", reason: "boot failed" });
  await writeCandidate(freshAgentDir, {
    id: randomUUID(),
    version: "0.1.77",
    launcher: freshLauncher,
    packageRoot: freshStagedRoot,
    channel: "stable",
    downgrade: false,
  });
  const fresh = new SelfUpdater({ agentDir: freshAgentDir, packageRoot, launcherNonce: "nonce-retry", runNpm });
  const freshStatus = await fresh.status();
  assert.equal(freshStatus.stage, "idle");
  assert.equal(freshStatus.stagedVersion, undefined);
});

test("older desktop launchers skip background staging and requestLauncherHandoff() retires an idle staged candidate", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-old-desktop-handoff-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  const agentDir = join(root, "agent");
  await writeFixtureRelease(packageRoot, "0.1.76");

  const previousProtocol = process.env.PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL;
  process.env.PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL = "1";
  t.after(() => {
    if (previousProtocol === undefined) delete process.env.PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL;
    else process.env.PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL = previousProtocol;
  });

  await mkdir(join(agentDir, "pi-web"), { recursive: true });
  await writeFile(
    join(agentDir, "pi-web", "launcher.json"),
    JSON.stringify({ nonce: "handoff-nonce", pid: process.pid, runtimeKind: "desktop", launcherHandoffProtocol: 1 }),
  );

  let npmCalls = 0;
  let drainedMode: string | undefined;
  const updater = new SelfUpdater({
    agentDir,
    packageRoot,
    launcherNonce: "handoff-nonce",
    desktopManaged: true,
    desktopPackageUpdates: true,
    desktopReleaseChannels: false,
    beforeRestart: async (_force, mode) => { drainedMode = mode; },
    runNpm: async () => {
      npmCalls++;
      return JSON.stringify("0.1.77");
    },
  });
  t.after(() => updater.stopBackgroundStaging());

  updater.startBackgroundStaging({ initialDelayMs: 5, intervalMs: 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 40));
  updater.stopBackgroundStaging();
  assert.equal(npmCalls, 0);
  assert.equal(await readCandidate(agentDir), null);

  const candidateId = randomUUID();
  const stagedRoot = join(agentDir, "pi-web", "releases", "0.1.77-seed", "node_modules", "pi-webapp");
  const launcher = await writeFixtureRelease(stagedRoot, "0.1.77");
  await writeCandidate(agentDir, {
    id: candidateId,
    version: "0.1.77",
    launcher,
    packageRoot: stagedRoot,
    channel: "stable",
    downgrade: false,
  });

  const before = await updater.status();
  assert.equal(before.stage, "ready");
  assert.equal(before.stagedVersion, "0.1.77");

  const requestId = randomUUID();
  await updater.requestLauncherHandoff("handoff-nonce", requestId);
  assert.equal(drainedMode, "strict");
  assert.equal(await readCandidate(agentDir), null);
  const handoff = JSON.parse(await readFile(join(agentDir, "pi-web", "launcher-handoff.json"), "utf8"));
  assert.equal(handoff.requestId, requestId);
  assert.equal(handoff.phase, "requested");
});

test("setChannel() switch and manual check() promptly trigger background staging", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "pi-web-prompt-stage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "current");
  await writeFixtureRelease(packageRoot, "0.1.76");

  // Case A: setChannel() aborts an in-flight alpha check and promptly stages stable.
  const switchAgentDir = join(root, "agent-switch");
  await mkdir(join(switchAgentDir, "pi-web"), { recursive: true });
  await writeFile(join(switchAgentDir, "pi-web", "update-preferences.json"), JSON.stringify({ channel: "alpha" }));
  let alphaStarted!: () => void;
  let releaseAlpha!: () => void;
  const alphaInFlight = new Promise<void>((resolve) => { alphaStarted = resolve; });
  const alphaGate = new Promise<void>((resolve) => { releaseAlpha = resolve; });
  let switchReady!: () => void;
  const switchDone = new Promise<void>((resolve) => { switchReady = resolve; });
  const switchUpdater = new SelfUpdater({
    agentDir: switchAgentDir,
    packageRoot,
    launcherNonce: "nonce-switch",
    runNpm: async (args) => {
      if (args[0] === "view" && args[2] === "dist-tags") {
        alphaStarted();
        await alphaGate;
        return JSON.stringify({ latest: "0.1.76", alpha: "0.1.78-alpha.1" });
      }
      if (args[0] === "view") return JSON.stringify("0.1.77");
      const prefix = args[args.indexOf("--prefix") + 1]!;
      await writeFixtureRelease(join(prefix, "node_modules", "pi-webapp"), "0.1.77");
      return "";
    },
  });
  t.after(() => switchUpdater.stopBackgroundStaging());
  switchUpdater.startBackgroundStaging({
    initialDelayMs: 5,
    intervalMs: 60_000,
    onChange: (status) => {
      if (status.channel === "stable" && status.stage === "ready" && status.stagedVersion === "0.1.77") switchReady();
    },
  });
  await alphaInFlight;
  await switchUpdater.setChannel("stable");
  releaseAlpha();
  await switchDone;
  switchUpdater.stopBackgroundStaging();
  assert.equal((await readCandidate(switchAgentDir))?.version, "0.1.77");

  // Case B: manual check() promptly triggers staging without double-scheduling.
  const checkAgentDir = join(root, "agent-check");
  let viewCalls = 0;
  let installCalls = 0;
  let checkReady!: () => void;
  const checkDone = new Promise<void>((resolve) => { checkReady = resolve; });
  const checkUpdater = new SelfUpdater({
    agentDir: checkAgentDir,
    packageRoot,
    launcherNonce: "nonce-check",
    runNpm: async (args) => {
      if (args[0] === "view") {
        viewCalls++;
        return JSON.stringify("0.1.78");
      }
      installCalls++;
      const prefix = args[args.indexOf("--prefix") + 1]!;
      await writeFixtureRelease(join(prefix, "node_modules", "pi-webapp"), "0.1.78");
      return "";
    },
  });
  t.after(() => checkUpdater.stopBackgroundStaging());
  checkUpdater.startBackgroundStaging({
    initialDelayMs: 60_000,
    intervalMs: 60_000,
    onChange: (status) => {
      if (status.stage === "ready" && status.stagedVersion === "0.1.78") checkReady();
    },
  });
  const checked = await checkUpdater.check();
  assert.equal(checked.available, true);
  assert.equal(checked.latest, "0.1.78");
  await checkDone;
  await new Promise((resolve) => setTimeout(resolve, 30));
  checkUpdater.stopBackgroundStaging();
  assert.equal(viewCalls, 2);
  assert.equal(installCalls, 1);
  assert.equal((await readCandidate(checkAgentDir))?.version, "0.1.78");
});
