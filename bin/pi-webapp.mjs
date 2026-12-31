#!/usr/bin/env node
import { spawn as spawnNode } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, existsSync, openSync, watch } from "node:fs";
import { lstat, mkdir, open, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import spawn from "cross-spawn";
import { openWebPage } from "../shared/network/open-web-page.mjs";
import { npmCommand } from "../shared/network/npm-command.mjs";
import { packagePiCli } from "./lib/package-pi-cli.mjs";
import { observeStopOutcome } from "./lib/launcher-state.mjs";
import { compareVersions, parseVersion } from "../shared/release/release-version.mjs";
import { desktopProtocolVersion, desktopUpdatePath, readDesktopRelease, rollbackDesktopRelease, validateDesktopRelease } from "../shared/release/managed-release.mjs";

import { launcherHandoffProtocol, readHandoff, writeHandoff } from "../shared/release/launcher-handoff.mjs";
import { evaluateColdStartCandidate, readCandidate, recordFailedVersion, recordUpgradeTransaction, retireCandidate, rollbackSelection, selectCandidate } from "../shared/release/upgrade-transaction.mjs";
import { findUnrecognizedPiWebappEnvVars, formatUnrecognizedPiWebappEnvWarning } from "../shared/runtime/env-vars.mjs";

const minimum = [0, 87, 1];
const packageVersion = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version;
const runtimeKind = process.env.PI_WEBAPP_RUNTIME === "desktop" ? "desktop" : "npm";
const desktopPackages = runtimeKind === "desktop" && process.env.PI_WEBAPP_DESKTOP_PACKAGE_UPDATES === "1";
// Downgrade consent is bound to the native bundle, not the currently selected
// business package (which may already be an alpha). Preserve that binding at
// both restart admission and successor dependency selection.
const desktopFallbackVersion = process.env.PI_WEBAPP_DESKTOP_VERSION ?? packageVersion;
const runtimeInfo = { version: packageVersion, bridgeVersion: 1, runtimeKind, desktopProtocolVersion, launcherHandoffProtocol, launcherVersion: packageVersion, desktopShell: { version: process.env.PI_WEBAPP_DESKTOP_VERSION ?? "unknown", build: process.env.PI_WEBAPP_DESKTOP_BUILD ?? "unknown" }, desktopReleaseChannels: process.env.PI_WEBAPP_DESKTOP_RELEASE_CHANNELS === "1" };
const launcher = fileURLToPath(import.meta.url);
const extension = fileURLToPath(new URL("../dist/extension.js", import.meta.url));
const agentDir = resolve((process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent")).replace(/^~(?=$|[\\/])/, homedir()));
const statePath = join(agentDir, "pi-web", "launcher.json");
const stopPath = join(agentDir, "pi-web", "launcher.stop");
const restartPath = join(agentDir, "pi-web", "launcher.restart");
const updatePath = desktopPackages ? desktopUpdatePath(agentDir) : join(agentDir, "pi-web", "update.json");
const logPath = join(agentDir, "pi-web", "launcher.log");

function versionParts(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  return match ? match.slice(1).map(Number) : null;
}

function compatible(parts, required) {
  for (let i = 0; i < 3; i++) {
    if (parts[i] !== required[i]) return parts[i] > required[i];
  }
  return true;
}

function probeVersion(command, args = []) {
  const result = spawn.sync(command, [...args, "--version"], { encoding: "utf8", timeout: 15_000, windowsHide: true });
  if (result.error?.code === "ENOENT") return null;
  if (result.error || result.status !== 0) {
    throw new Error(`无法运行 Pi：${result.error?.message || result.stderr?.trim() || command}`);
  }
  const version = result.stdout.trim();
  const parts = versionParts(version);
  if (!parts || !compatible(parts, minimum)) {
    throw new Error(`Pi 版本 ${version || "未知"} 不受支持，需要 0.87.1 或更新版本。请更新 Pi 后重试。`);
  }
  return version;
}

function probe(command) {
  return probeVersion(command) ? command : null;
}

async function locatePiCli() {
  return await packagePiCli(dirname(dirname(launcher))) ?? process.env.PI_WEBAPP_PI_CLI;
}

function installPi() {
  console.error("未找到 Pi，正在通过 npm 安装 @earendil-works/pi-coding-agent …");
  const install = npmCommand(["install", "-g", "--ignore-scripts", "@earendil-works/pi-coding-agent"]);
  const result = spawn.sync(install.file, install.args, { stdio: "inherit", windowsHide: true });
  if (result.error || result.status !== 0) {
    throw new Error(`Pi 安装失败。请手动运行 npm install -g --ignore-scripts @earendil-works/pi-coding-agent${result.error ? `（${result.error.message}）` : ""}`);
  }
  const inPath = probe("pi");
  if (inPath) return inPath;
  const prefixCommand = npmCommand(["prefix", "-g"]);
  const prefix = spawn.sync(prefixCommand.file, prefixCommand.args, { encoding: "utf8", windowsHide: true });
  if (prefix.status === 0) {
    const installed = process.platform === "win32" ? join(prefix.stdout.trim(), "pi.cmd") : join(prefix.stdout.trim(), "bin", "pi");
    if (existsSync(installed)) return probe(installed);
  }
  throw new Error("Pi 已安装，但找不到 pi 命令。请将 npm 全局可执行目录加入 PATH 后重试。");
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === "EPERM"; }
}

async function readLauncherState() {
  try { return JSON.parse(await readFile(statePath, "utf8")); }
  catch (error) { if (error?.code === "ENOENT") return null; throw error; }
}

async function activeState({ cleanup = true } = {}) {
  let state;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { state = await readLauncherState(); if (!state) return null; break; }
    catch (error) {
      if (error?.code === "ENOENT") return null;
      if (!(error instanceof SyntaxError)) throw error;
      if (attempt < 2) { await new Promise((resolveWait) => setTimeout(resolveWait, 50)); continue; }
      const age = Date.now() - (await stat(statePath)).mtimeMs;
      if (age < 5000) return { starting: true };
      if (cleanup) await unlink(statePath).catch(() => {});
      return null;
    }
  }
  if (alive(state?.pid)) return state;
  if (cleanup) await unlink(statePath).catch(() => {});
  return null;
}

async function saveState(state) {
  const temporary = `${statePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await rename(temporary, statePath);
  } finally { await unlink(temporary).catch(() => {}); }
}

function notifyParent(message) {
  if (process.connected) process.send?.(message);
}

function parseStartArgs(args) {
  const piArgs = [];
  let host, port;
  let foreground = false, noOpen = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") { piArgs.push(...args.slice(i)); break; }
    if (arg === "--foreground") { foreground = true; continue; }
    if (arg === "--no-open") { noOpen = true; continue; }
    const match = /^(--host|--port)(?:=(.*))?$/.exec(arg);
    if (!match) { piArgs.push(arg); continue; }
    const value = match[2] ?? args[++i];
    if (match[1] === "--host") {
      if (host !== undefined) throw new Error("--host 只能指定一次");
      if (value !== "127.0.0.1" && value !== "0.0.0.0") throw new Error("--host 必须是 127.0.0.1 或 0.0.0.0");
      host = value;
    } else {
      if (port !== undefined) throw new Error("--port 只能指定一次");
      if (value === undefined || !/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) throw new Error("--port 必须是 1–65535 之间的整数");
      port = Number(value);
    }
  }
  return { host, port, piArgs, foreground, noOpen };
}

async function serve(pi, args, { report = notifyParent, piCli = process.env.PI_WEBAPP_PI_CLI } = {}) {
  const { host = "127.0.0.1", port, piArgs, foreground, noOpen } = parseStartArgs(args);
  const nonce = randomUUID();
  await mkdir(dirname(statePath), { recursive: true });
  let claimed = false;
  let lock;
  try {
    lock = await open(statePath, "wx", 0o600);
    claimed = true;
    await lock.writeFile(JSON.stringify({ pid: process.pid, nonce, cwd: process.cwd(), starting: true, ...runtimeInfo }));
  } catch (error) {
    if (claimed) await unlink(statePath).catch(() => {});
    report({ type: "error", message: error?.code === "EEXIST" ? "pi-webapp 已在启动或运行" : String(error) });
    return 1;
  } finally { await lock?.close().catch(() => {}); }

  const pluginRoots = (process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS ?? "").split(delimiter).filter(Boolean).map((root) => resolve(root));
  const piPrefix = piCli ? [resolve(piCli)] : [];
  const childEnv = { ...process.env };
  delete childEnv.NODE_CHANNEL_FD;
  delete childEnv.NODE_CHANNEL_SERIALIZATION_MODE;
  const child = spawn(pi, [...piPrefix, "--mode", "rpc", "-e", extension, ...pluginRoots.flatMap((root) => ["-e", root]), ...piArgs], {
    cwd: process.cwd(), detached: foreground, windowsHide: foreground, env: { ...childEnv, UV_THREADPOOL_SIZE: process.env.UV_THREADPOOL_SIZE || "16", NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ""} --import=${JSON.stringify(new URL("./lib/model-network-bootstrap.mjs", import.meta.url).href)}`.trim(), PI_WEBAPP_AUTO_OPEN: "0", PI_WEBAPP_FOREGROUND: foreground ? "1" : "0", PI_WEBAPP_LISTEN_HOST: host, PI_WEBAPP_LISTEN_PORT: port === undefined ? "" : String(port), PI_WEBAPP_LAUNCHER_NONCE: nonce, PI_WEBAPP_LAUNCHER_HANDOFF_PROTOCOL: "1", PI_WEBAPP_LAUNCHER_VERSION: packageVersion }, stdio: ["pipe", "pipe", "pipe"],
  });
  let startupStderrTail = "";
  child.stderr?.on("data", (chunk) => {
    if (ready) return;
    const sanitized = chunk.toString("utf8").replace(/https?:\/\/[^\s"'<>]+/g, "[URL]").replace(/#[A-Za-z0-9_-]{16,}/g, "#[TOKEN]");
    startupStderrTail = `${startupStderrTail}${sanitized}`.slice(-600);
  });
  child.stderr?.pipe(process.stderr, { end: false });
  let ready = false;
  let opening = false;
  let failed = false;
  let closed = false;
  let stateWrite = Promise.resolve();
  let stopping = false;
  /** @type {any} */
  let restartRequest = null;
  /** @type {any} */
  let handoffRequest = null;
  let runningUrl = null;
  let buffer = "";
  let killTimer;
  let hardKillTimer;
  let stopReason;
  let forceStopRequested = false;
  let stopCommand;
  let stopPreflightTimer;
  let stopPreflightId;
  let stopCheckRunning = false;
  let stopCheckQueued = false;
  let stopEpoch = 0;
  const instanceId = randomUUID();
  const startedAt = performance.now();
  const lifecycle = (event, fields = {}) => {
    try {
      console.error(JSON.stringify({ timestamp: new Date().toISOString(), event,
        level: event === "pi_process_exit" && (!stopping || failed) ? "error" : "info",
        instanceId, pid: process.pid, piPid: child.pid, uptimeMs: Math.round(performance.now() - startedAt), ...fields }));
    } catch { /* Diagnostics must not interrupt process supervision. */ }
  };
  // Track the latest startup milestone so timeout/startup failures always leave an actionable trail.
  let lastStartupStage = "spawning";
  const startupStage = stage => {
    lastStartupStage = stage;
    if (process.env.PI_WEBAPP_STARTUP_TRACE === "1") lifecycle("launcher_startup_stage", { stage });
  };
  let sawStdout = false;
  const devWatchers = [];
  let devReloadTimer;
  let devReloadCount = 0;
  let devReloadCommand;
  const parseEnvInt = (name, fallback, min = 0) => {
    const raw = process.env[name];
    if (raw === undefined || raw === "") return fallback;
    const parsed = Number(raw);
    return Number.isInteger(parsed) && parsed >= min ? parsed : fallback;
  };
  const watchdogIntervalMs = foreground ? 0 : parseEnvInt("PI_WEBAPP_WATCHDOG_INTERVAL_MS", 60_000, 0);
  const watchdogThreshold = parseEnvInt("PI_WEBAPP_WATCHDOG_THRESHOLD", 3, 1);
  const watchdogProbeTimeoutMs = parseEnvInt("PI_WEBAPP_WATCHDOG_PROBE_TIMEOUT_MS", 5_000, 100);
  let watchdogTimer;
  let watchdogRunning = false;
  let watchdogFailures = 0;
  const probeWatchdog = async () => {
    if (closed || stopping || !ready || !runningUrl || watchdogRunning) return;
    watchdogRunning = true;
    try {
      const url = new URL(runningUrl);
      const headers = { Authorization: `Bearer ${url.hash.slice(1)}` };
      let reason = "unhealthy";
      let idleConfirmed = false;
      try {
        const response = await fetch(`${url.origin}/api/update/version`, { method: "GET", headers, signal: AbortSignal.timeout(watchdogProbeTimeoutMs), redirect: "error" });
        if (response.ok) {
          await response.body?.cancel().catch(() => {});
          watchdogFailures = 0;
          return;
        }
        if (response.status === 503 && response.headers.get("content-type")?.includes("application/json")) {
          const body = await response.json().catch(() => null);
          if (body?.code === "io_stalled") {
            reason = "io_stalled";
            idleConfirmed = body.idle === true;
          }
        } else {
          await response.body?.cancel().catch(() => {});
        }
      } catch (error) {
        reason = error?.name === "TimeoutError" ? "timeout" : "unreachable";
        // For timeouts without a 503 io_stalled body, probe the pure in-memory activity
        // endpoint to verify the host is genuinely idle before ever considering self-heal.
        if (reason === "timeout") {
          try {
            const activity = await fetch(`${url.origin}/api/runtime/activity`, { method: "GET", headers, signal: AbortSignal.timeout(1500), redirect: "error" });
            if (activity.ok) {
              const info = await activity.json().catch(() => null);
              idleConfirmed = info?.idle === true;
            } else {
              await activity.body?.cancel().catch(() => {});
            }
          } catch { /* Cannot confirm idle; never kill blindly. */ }
        }
      }
      if (closed || stopping) return;
      watchdogFailures++;
      lifecycle("launcher_watchdog_unhealthy", { reason, failures: watchdogFailures, idle: idleConfirmed });
      if (watchdogFailures < watchdogThreshold) return;
      if (!idleConfirmed) {
        lifecycle("launcher_watchdog_deferred", { reason, failures: watchdogFailures });
        return;
      }
      const now = Date.now();
      const recent = (process.env.PI_WEBAPP_WATCHDOG_RESTART_HISTORY ?? "")
        .split(",").map(Number).filter(ts => Number.isFinite(ts) && now - ts < 5 * 60_000);
      if (recent.length >= 3) {
        lifecycle("launcher_watchdog_exhausted", { reason, recentRestarts: recent.length });
        clearInterval(watchdogTimer);
        return;
      }
      lifecycle("launcher_watchdog_restarting", { reason, failures: watchdogFailures });
      restartRequest = { nonce, launcher, watchdog: true, watchdogHistory: [...recent, now].join(",") };
      shutdown("watchdog_restart", true);
    } finally {
      watchdogRunning = false;
    }
  };
  const finishShutdown = (reason) => {
    child.stdin?.end();
    // A handoff is not permission to kill a stalled process. The new desktop
    // must wait for this supervisor and its child to exit naturally.
    if (handoffRequest || reason === "cli_restart" || (foreground && !forceStopRequested && reason.startsWith("signal_"))) return;
    clearTimeout(killTimer);
    clearTimeout(hardKillTimer);
    const termDelayMs = forceStopRequested ? 1500 : 5000;
    killTimer = setTimeout(() => {
      if (closed) return;
      forceStopRequested = true;
      lifecycle("pi_force_stop", { reason, signal: "SIGTERM" });
      child.kill("SIGTERM");
      // A wedged child (e.g. stalled fs/promises inside session_shutdown) can
      // swallow SIGTERM indefinitely. Escalate to SIGKILL on its process tree.
      hardKillTimer = setTimeout(() => {
        if (closed || !child.pid) return;
        lifecycle("pi_force_stop", { reason, signal: "SIGKILL" });
        void killTree(child.pid);
      }, 3000);
      hardKillTimer.unref();
    }, termDelayMs);
    killTimer.unref();
  };
  const refuseShutdown = () => {
    clearTimeout(stopPreflightTimer);
    stopPreflightId = undefined;
    lifecycle("launcher_stop_refused", { reason: stopReason });
    restartRequest = null;
    // Keep the gate closed until the rejected request is gone. Otherwise the
    // interval can read that same nonce again and launch an unsolicited drain,
    // racing the caller's explicit retry (or leaving an idle host draining).
    void readFile(stopPath, "utf8").then(value => [nonce, `${nonce} restart`].includes(value.trim()) ? unlink(stopPath) : undefined)
      .catch(() => {}).finally(() => { stopping = false; });
  };
  const shutdown = (reason, force = false) => {
    if (stopping) {
      // Allow an explicit `stop --force` to break through a wedged preflight or graceful stop.
      if (!force || forceStopRequested || handoffRequest) return;
      clearTimeout(stopPreflightTimer);
      stopPreflightId = undefined;
      forceStopRequested = true;
      stopReason = reason;
      lifecycle("launcher_stop_forced", { reason, escalated: true });
      finishShutdown(reason);
      return;
    }
    stopping = true;
    clearInterval(watchdogTimer);
    stopEpoch++;
    stopReason = reason;
    lifecycle("launcher_stop_requested", { reason });
    // An explicit operator override: skip the save/drain preflight that an unresponsive view can block.
    if (force) { forceStopRequested = true; lifecycle("launcher_stop_forced", { reason }); finishShutdown(reason); return; }
    // RPC EOF can exit even when an extension's shutdown handler fails. Drain
    // while the transport is alive and require an explicit successful response.
    if (ready && stopCommand) {
      stopPreflightId = `prepare-stop-${randomUUID()}`;
      // A slow admitted batch may still be draining. A timeout is not proof it
      // stopped: keep its receipt live and never launch a second teardown.
      stopPreflightTimer = setTimeout(() => lifecycle("launcher_stop_pending", { reason }), 35_000);
      child.stdin?.write(JSON.stringify({ id: stopPreflightId, type: "prompt", message: `/${stopCommand} ${stopPreflightId}` }) + "\n");
    } else finishShutdown(reason); // Legacy runtimes have no drain command.
  };
  const fail = (message) => {
    if (failed || ready) return;
    failed = true;
    const stderrSummary = startupStderrTail.trim();
    lifecycle("launcher_startup_failed", { stage: lastStartupStage, sawStdout, ...(stderrSummary ? { stderrTail: stderrSummary } : {}) });
    report({ type: "error", message });
    shutdown("startup_failure");
  };
  const startupTimer = setTimeout(() => fail(`Pi 启动超时。日志：${logPath}`), 60000);
  const checkMarkers = async () => {
    if (closed) return;
    if (stopping && (forceStopRequested || handoffRequest)) return;
    if (stopCheckRunning) { stopCheckQueued = true; return; }
    stopCheckRunning = true;
    const epoch = stopEpoch;
    try {
      try {
        const request = (await readFile(stopPath, "utf8")).trim();
        if (stopping) {
          if (!forceStopRequested && !handoffRequest && request === `${nonce} force`) shutdown("stop_request", true);
          return;
        }
        if (epoch !== stopEpoch) return;
        if (request === nonce) shutdown("stop_request");
        else if (request === `${nonce} force`) shutdown("stop_request", true);
        else if (request === `${nonce} restart`) shutdown("cli_restart");
      } catch { /* No stop request. */ }
      if (stopping || epoch !== stopEpoch) return;
      if (runtimeKind === "desktop") {
        const handoff = await readHandoff(agentDir).catch(() => null);
        if (handoff?.nonce === nonce && handoff.pid === process.pid && handoff.phase === "requested") {
          // The authenticated HTTP gate already froze admission and received the
          // real plugin checkpoint/worker drain before publishing this request.
          try { await writeHandoff(agentDir, { ...handoff, phase: "draining" }); }
          catch { lifecycle("launcher_handoff_receipt_failed"); return; }
          handoffRequest = handoff;
          stopping = true; stopEpoch++; stopReason = "launcher_handoff";
          lifecycle("launcher_handoff_draining"); finishShutdown(stopReason); return;
        }
      }
      try {
        const request = JSON.parse(await readFile(restartPath, "utf8"));
        if (request.nonce !== nonce || (runtimeKind === "desktop" && !desktopPackages)) return;
        // A service manager owns the foreground process. Don't activate a
        // replacement launcher through the detached update handoff here.
        if (foreground) return;
        if (typeof request.candidate === "string") {
          // The host only names its validated candidate. Selection, admission and rollback are ours.
          const candidate = await readCandidate(agentDir);
          if (stopping || epoch !== stopEpoch) return;
          if (candidate && candidate.id === request.candidate && existsSync(candidate.launcher)) {
            restartRequest = { ...request, launcher: candidate.launcher, candidate };
            shutdown("restart_request");
          }
          return;
        }
        // Legacy form: the pointer was already selected by the host that wrote this marker.
        const prepared = JSON.parse(await readFile(updatePath, "utf8"));
        const selected = desktopPackages ? await readDesktopRelease(agentDir, packageVersion, desktopFallbackVersion) : prepared;
        if (stopping || epoch !== stopEpoch) return;
        if (request.launcher === selected?.launcher && existsSync(request.launcher)) {
          restartRequest = request;
          shutdown("restart_request");
        }
      } catch { /* No valid restart request. */ }
    } finally {
      stopCheckRunning = false;
      if (stopCheckQueued) { stopCheckQueued = false; void checkMarkers(); }
    }
  };
  let markerWatcher;
  try {
    markerWatcher = watch(dirname(stopPath), (_event, file) => {
      const name = file ? String(file) : "";
      if (!name || name === "launcher.stop" || name === "launcher.restart" || name === "launcher-handoff.json") void checkMarkers();
    });
    markerWatcher.on("error", () => {});
    markerWatcher.unref?.();
  } catch { /* Fall back to interval polling alone if watching is unavailable. */ }
  const stopTimer = setInterval(() => void checkMarkers(), 1500);
  const onTerminate = () => shutdown("signal_sigterm");
  const onInterrupt = () => shutdown("signal_sigint");
  process.on("SIGTERM", onTerminate);
  process.on("SIGINT", onInterrupt);
  child.stdout?.on("data", (chunk) => {
    if (failed) return;
    if (!sawStdout) { sawStdout = true; startupStage("first-rpc-output"); }
    buffer += chunk.toString("utf8");
    if (buffer.length > 8 * 1024 * 1024) { fail("Pi RPC 输出超出预期大小"); return; }
    for (let index = buffer.indexOf("\n"); index !== -1; index = buffer.indexOf("\n")) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record?.type === "extension_ui_request" && record.method === "notify" && typeof record.message === "string" && record.message.startsWith("pi-webapp-stop: ")) {
        let receipt;
        try { receipt = JSON.parse(record.message.slice("pi-webapp-stop: ".length)); } catch { continue; }
        if (!stopping || receipt.id !== stopPreflightId) continue;
        stopPreflightId = undefined;
        clearTimeout(stopPreflightTimer);
        if (receipt.ok === true) finishShutdown(stopReason);
        else refuseShutdown();
        continue;
      }
      if (record?.type === "response" && record.id === stopPreflightId && record.success === false) {
        refuseShutdown();
        continue;
      }
      if (record?.type === "response" && /^dev-reload-\d+$/.test(record.id ?? "")) {
        console.error(`pi-webapp: ${record.id} /${devReloadCommand ?? "web-dev-reload"}: ${record.success === true ? "reloaded" : `failed: ${record.error ?? "Unknown RPC error"}`}`);
        continue;
      }
      if (ready || opening) continue;
      if (record?.type === "response" && record.id === "list-commands") {
        startupStage("command-list-response");
        if (record.success !== true || !Array.isArray(record.data?.commands)) {
          fail("无法读取 Pi 扩展命令列表");
          return;
        }
        const command = record.data.commands.find((item) => item?.source === "extension"
          && item.sourceInfo?.path === extension && /^web(?::\d+)?$/.test(item.name));
        if (!command) {
          fail("Pi 没有加载当前项目的 Web 扩展");
          return;
        }
        stopCommand = record.data.commands.find((item) => item?.source === "extension"
          && item.sourceInfo?.path === extension && /^web-prepare-stop(?::\d+)?$/.test(item.name))?.name;
        devReloadCommand = record.data.commands.find((item) => item?.source === "extension"
          && item.sourceInfo?.path === extension && /^web-dev-reload(?::\d+)?$/.test(item.name))?.name;
        startupStage("opening-web-command");
        child.stdin?.write(JSON.stringify({ id: "open-web", type: "prompt", message: `/${command.name}` }) + "\n");
        continue;
      }
      if (record?.type === "response" && record.id === "open-web" && record.success === false) {
        fail(`Pi 拒绝打开网页：${record.error ?? "未知错误"}`);
        return;
      }
      if (record?.type !== "extension_ui_request" || record.method !== "notify" || typeof record.message !== "string") continue;
      if (record.message.startsWith("pi-webapp-start-error: ")) {
        fail(record.message.slice("pi-webapp-start-error: ".length));
        return;
      }
      if (!record.message.startsWith("pi-webapp: ")) continue;
      startupStage("web-ready-notification");
      let url;
      try { url = new URL(record.message.slice("pi-webapp: ".length)); }
      catch { continue; }
      if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password || !url.hash) continue;
      if (port !== undefined && Number(url.port || "80") !== port) {
        fail(`Pi Web 未监听指定端口 ${port}。日志：${logPath}`);
        return;
      }
      runningUrl = url.href;
      opening = true;
      stateWrite = saveState({ pid: process.pid, piPid: child.pid, nonce, cwd: process.cwd(), url: url.href, listenHost: host, restartConfig: { piArgs, noOpen, foreground }, ...runtimeInfo })
        .then(() => {
          if (closed || failed) return;
          ready = true;
          clearTimeout(startupTimer);
          lifecycle("launcher_ready", { port: Number(url.port || "80") });
          report({ type: "ready", pid: process.pid, url: url.href });
          if (watchdogIntervalMs > 0) {
            watchdogTimer = setInterval(() => void probeWatchdog(), watchdogIntervalMs);
            watchdogTimer.unref?.();
          }
          for (const root of pluginRoots) {
            try {
              devWatchers.push(watch(join(root, "dist"), (_event, file) => {
                if (String(file ?? "") !== "extension.js") return;
                clearTimeout(devReloadTimer);
                devReloadTimer = setTimeout(() => {
                  if (closed || stopping) return;
                  if (!devReloadCommand) { console.error("pi-webapp: development reload unavailable: local extension command not found"); return; }
                  child.stdin?.write(JSON.stringify({ id: `dev-reload-${++devReloadCount}`, type: "prompt", message: `/${devReloadCommand}` }) + "\n");
                }, 250);
              }));
            } catch (error) { console.error(`pi-webapp: cannot watch plugin ${root}: ${error}`); }
          }
        })
        .catch((error) => fail(`无法保存启动状态：${error.message}`));
      return;
    }
  });
  child.stdin?.on("error", (error) => fail(`无法向 Pi 发送启动命令：${error.message}`));
  startupStage("waiting-command-list");
  child.stdin?.write(JSON.stringify({ id: "list-commands", type: "get_commands" }) + "\n");
  await new Promise((resolveExit) => {
    child.once("error", (error) => { fail(`无法启动 Pi：${error.message}`); resolveExit(undefined); });
    child.once("close", (code, signal) => {
      closed = true;
      lifecycle("pi_process_exit", { ready, exitCode: code, signal,
        reason: stopReason ?? (ready ? "unexpected_exit" : "startup_failure"), forceStopRequested,
        port: runningUrl ? Number(new URL(runningUrl).port || "80") : null });
      if (!ready) fail(`Pi 提前退出（代码 ${code ?? "未知"}）。日志：${logPath}`);
      resolveExit(undefined);
    });
  });
  await stateWrite;
  if (handoffRequest) await writeHandoff(agentDir, { ...handoffRequest, phase: failed || child.exitCode !== 0 ? "failed" : "stopped" });
  process.off("SIGTERM", onTerminate);
  process.off("SIGINT", onInterrupt);
  clearTimeout(startupTimer);
  clearTimeout(stopPreflightTimer);
  clearTimeout(devReloadTimer);
  for (const watcher of devWatchers) watcher.close();
  markerWatcher?.close();
  clearInterval(stopTimer);
  clearInterval(watchdogTimer);
  clearTimeout(killTimer);
  clearTimeout(hardKillTimer);
  if (claimed) {
    try {
      if (JSON.parse(await readFile(statePath, "utf8")).nonce === nonce) {
        // A confirmed normal stop may supersede a restart this supervisor never
        // accepted. Archive only our request after a natural successful exit,
        // while the owner claim still excludes a successor writing its request.
        if (!restartRequest && ["cli_restart", "stop_request"].includes(stopReason) && ready && !failed && child.exitCode === 0 && !forceStopRequested) {
          try {
            const request = JSON.parse(await readFile(restartPath, "utf8"));
            if (request.nonce === nonce) {
              const history = join(agentDir, "pi-web", "restart-history");
              await mkdir(history, { recursive: true, mode: 0o700 });
              await rename(restartPath, join(history, `${nonce}-${randomUUID()}.json`));
              lifecycle("launcher_restart_request_archived");
            }
          } catch (error) {
            if (error?.code !== "ENOENT") lifecycle("launcher_restart_archive_failed", { code: error?.code ?? "invalid_request" });
          }
        }
        await unlink(statePath);
      }
    }
    catch { /* Already removed. */ }
  }
  try { if ([nonce, `${nonce} force`, `${nonce} restart`].includes((await readFile(stopPath, "utf8")).trim())) await unlink(stopPath); } catch { /* Already removed. */ }
  if (restartRequest && runningUrl) {
    if (!restartRequest.watchdog) await unlink(restartPath).catch(() => {});
    const oldUrl = new URL(runningUrl);
    const fd = openSync(logPath, "a", 0o600);
    const restartEnv = { ...process.env, PI_WEBAPP_AUTO_OPEN: "0", PI_WEBAPP_RESTART_PORT: oldUrl.port || "80", PI_WEBAPP_RESTART_TOKEN: oldUrl.hash.slice(1), ...(restartRequest.watchdogHistory ? { PI_WEBAPP_WATCHDOG_RESTART_HISTORY: restartRequest.watchdogHistory } : {}) };
    try {
      const runLauncher = async (path) => {
        const selected = desktopPackages ? await readDesktopRelease(agentDir, packageVersion, desktopFallbackVersion) : null;
        const env = selected && selected.launcher === path ? { ...restartEnv, PI_WEBAPP_PI_CLI: selected.piCli } : restartEnv;
        return new Promise((resolveExit) => {
          const next = spawnNode(process.execPath, [path, "start", ...args], { cwd: process.cwd(), env, stdio: ["ignore", fd, fd] });
          next.once("error", () => resolveExit(1));
          next.once("exit", (code) => resolveExit(code ?? 1));
        });
      };
      if (restartRequest.candidate) await upgradeInto(restartRequest.candidate, runLauncher);
      else if (restartRequest.watchdog) {
        if (await runLauncher(launcher) !== 0) console.error(`pi-webapp: 看门狗自愈重启失败。日志：${logPath}`);
      } else if (await runLauncher(restartRequest.launcher) !== 0) {
        await clearManagedLauncher(restartRequest.launcher);
        console.error("pi-webapp: 新版启动失败，正在恢复旧版服务");
        if (await runLauncher(launcher) !== 0) console.error(`pi-webapp: 旧版恢复失败。日志：${logPath}`);
      }
    } finally { closeSync(fd); }
  }
  return failed || !ready || forceStopRequested || child.exitCode !== 0 ? 1 : 0;
}

/** The launcher-owned upgrade transaction: select the candidate's pointer, admit the new host only
 * when its launcher reports ready (plugins are not part of admission), otherwise restore the exact
 * previous pointer and restart this release. Every outcome, with its real cause, goes to history. */
async function upgradeInto(candidate, runLauncher, { currentVersion = packageVersion, restartCurrent = true } = {}) {
  const base = { id: candidate.id, version: candidate.version, from: currentVersion };
  // Retire the candidate and suppress the failed version before recording the outcome so callers
  // observing the terminal transaction always see consistent rollback state.
  const recover = async (message) => {
    await retireCandidate(agentDir, candidate.id, "rolled-back").catch(() => {});
    await recordFailedVersion(agentDir, { version: candidate.version, reason: message }).catch(() => {});
    await recordUpgradeTransaction(agentDir, { ...base, phase: "rolled-back", message }).catch(() => {});
    console.error(`pi-webapp: ${message}`);
    if (restartCurrent && await runLauncher(launcher) !== 0) console.error(`pi-webapp: 旧版恢复失败。日志：${logPath}`);
    return "rolled-back";
  };
  let selection;
  try {
    selection = await selectCandidate({ agentDir, desktop: desktopPackages, currentVersion, candidate });
    await recordUpgradeTransaction(agentDir, { ...base, phase: "selected" });
  } catch (error) {
    if (selection) await rollbackSelection(selection).catch(() => {});
    return recover(`Version ${candidate.version} was not selected: ${error instanceof Error ? error.message : String(error)}; current version kept`);
  }
  const code = await runLauncher(candidate.launcher);
  if (code === 0) {
    await retireCandidate(agentDir, candidate.id, "committed").catch(() => {});
    await recordUpgradeTransaction(agentDir, { ...base, phase: "committed", message: "New version reported ready" }).catch(() => {});
    return "committed";
  }
  const restored = await rollbackSelection(selection).catch(() => false);
  return recover(`Version ${candidate.version} failed to start (launcher exit code ${code}); ${restored ? "previous version restored" : "version selection was changed by another client and left as is"}. Log: ${logPath}`);
}

async function readUpdateChannel(dir) {
  try {
    const preference = JSON.parse(await readFile(join(dir, "pi-web", "update-preferences.json"), "utf8"));
    return preference && typeof preference === "object" && (preference.channel === "stable" || preference.channel === "alpha")
      ? preference.channel
      : null;
  } catch (error) {
    if (error?.code === "ENOENT") return "stable";
    return null;
  }
}

async function resolveCurrentVersion() {
  if (desktopPackages) {
    const selected = await readDesktopRelease(agentDir, packageVersion, desktopFallbackVersion);
    return selected?.version ?? packageVersion;
  }
  try {
    if (existsSync(fileURLToPath(new URL("../.git", import.meta.url)))) return packageVersion;
    const update = JSON.parse(await readFile(updatePath, "utf8"));
    parseVersion(update.version);
    if (compareVersions(update.version, packageVersion) < 0 && !(update.allowDowngrade === true && update.baseVersion === packageVersion)) return packageVersion;
    if (existsSync(update.launcher)) return update.version;
  } catch { /* Fall back to packageVersion. */ }
  return packageVersion;
}

async function clearManagedLauncher(path) {
  if (desktopPackages) { await rollbackDesktopRelease(agentDir, path); return; }
  try {
    const selected = JSON.parse(await readFile(updatePath, "utf8"));
    if (selected.launcher === path) {
      if (selected.previous) {
        const temporary = `${updatePath}.${randomUUID()}.tmp`;
        await writeFile(temporary, JSON.stringify(selected.previous), { mode: 0o600 });
        await rename(temporary, updatePath);
      } else await unlink(updatePath);
    }
  } catch { /* No matching managed release. */ }
}

async function managedLauncher() {
  if (runtimeKind === "desktop") {
    if (!desktopPackages) return null;
    const selected = await readDesktopRelease(agentDir, packageVersion, desktopFallbackVersion);
    return selected && await realpath(selected.launcher) !== await realpath(launcher) ? selected.launcher : null;
  }
  try {
    if (existsSync(fileURLToPath(new URL("../.git", import.meta.url)))) return null;
    const update = JSON.parse(await readFile(updatePath, "utf8"));
    const current = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
    parseVersion(update.version); parseVersion(current.version);
    if (compareVersions(update.version, current.version) < 0 && !(update.allowDowngrade === true && update.baseVersion === current.version)) return null;
    if (update.version === current.version || !existsSync(update.launcher)) return null;
    return update.launcher;
  } catch { return null; }
}

let envWarned = false;
function warnUnrecognizedEnvVars() {
  if (envWarned || runtimeKind === "desktop") return;
  envWarned = true;
  const warning = formatUnrecognizedPiWebappEnvWarning(findUnrecognizedPiWebappEnvVars(process.env));
  if (warning) console.warn(warning);
}

async function start(args, { cwd = process.cwd(), requireNew = false } = {}) {
  warnUnrecognizedEnvVars();
  const { host, port, piArgs, foreground, noOpen } = parseStartArgs(args);
  const existing = await activeState();
  if (existing) {
    if (foreground || requireNew) throw new Error("pi-webapp 已在启动或运行，请先停止服务。");
    if ((host !== undefined || port !== undefined) && (!existing.url
      || (host !== undefined && host !== (existing.listenHost ?? "127.0.0.1"))
      || (port !== undefined && port !== Number(new URL(existing.url).port || "80")))) {
      throw new Error("pi-webapp 已在启动或使用不同的监听配置。请先运行 pi-webapp stop，再使用指定参数启动。");
    }
    console.log(existing.url ? `pi-webapp 已在后台运行：${existing.url}` : "pi-webapp 正在启动");
    if (existing.url && !noOpen) await openPageIfLocal(existing.url);
    return;
  }
  if (!foreground) {
    const channel = await readUpdateChannel(agentDir);
    const currentVersion = await resolveCurrentVersion();
    const { candidate } = channel
      ? await evaluateColdStartCandidate({
          agentDir,
          currentVersion,
          channel,
          paused: process.env.PI_WEBAPP_PAUSE_PACKAGE_UPDATES === "1",
          ...(desktopPackages ? {
            validateDesktop: async (entry) => {
              await validateDesktopRelease(agentDir, { version: entry.version, launcher: entry.launcher, desktopProtocolVersion });
            },
          } : {}),
        })
      : { candidate: null };
    if (candidate) {
      const runLauncher = async (path) => {
        const selected = desktopPackages ? await readDesktopRelease(agentDir, packageVersion, desktopFallbackVersion) : null;
        const env = selected && selected.launcher === path ? { ...process.env, PI_WEBAPP_PI_CLI: selected.piCli } : process.env;
        return new Promise((resolveExit) => {
          const next = spawnNode(process.execPath, [path, "start", ...args], { cwd, env, stdio: "inherit" });
          next.once("error", () => resolveExit(1));
          next.once("exit", (status) => resolveExit(status ?? 1));
        });
      };
      const outcome = await upgradeInto(candidate, runLauncher, { currentVersion, restartCurrent: false });
      if (outcome === "committed") return;
    }
  }
  const managed = await managedLauncher();
  if (managed) {
    const selected = desktopPackages ? await readDesktopRelease(agentDir, packageVersion, desktopFallbackVersion) : null;
    const env = selected && selected.launcher === managed ? { ...process.env, PI_WEBAPP_PI_CLI: selected.piCli } : process.env;
    const next = spawnNode(process.execPath, [managed, "start", ...args], { cwd, env, stdio: "inherit", detached: foreground, windowsHide: foreground });
    const onTerminate = () => next.kill("SIGTERM");
    const onInterrupt = () => next.kill("SIGINT");
    if (foreground) {
      process.on("SIGTERM", onTerminate);
      process.on("SIGINT", onInterrupt);
    }
    let code;
    try {
      code = await new Promise((resolveExit, rejectExit) => { next.once("error", rejectExit); next.once("exit", (status) => resolveExit(status ?? 1)); });
    } finally {
      process.off("SIGTERM", onTerminate);
      process.off("SIGINT", onInterrupt);
    }
    if (foreground) { process.exitCode = code; return; }
    if (code !== 0) {
      await clearManagedLauncher(managed);
      console.error(`pi-webapp: 新版启动失败（代码 ${code ?? "未知"}），正在恢复当前安装`);
      await start(args, { cwd, requireNew });
    }
    return;
  }
  const nodeVersion = versionParts(process.versions.node);
  if (!nodeVersion || !compatible(nodeVersion, [22, 19, 0])) throw new Error("需要 Node.js 22.19 或更新版本。");
  if (!existsSync(extension)) throw new Error("找不到构建后的扩展。请先运行 npm run build。");
  if (piArgs.some((arg) => ["--mode", "--print", "-p"].includes(arg))) throw new Error("后台启动不支持覆盖 Pi 的运行模式");
  const piCli = await locatePiCli();
  const pi = piCli ? process.execPath : probe("pi") ?? installPi();
  if (foreground) {
    process.exitCode = await serve(pi, args, { piCli, report(message) {
      if (message.type === "error") console.error(`pi-webapp: ${message.message}`);
      else {
        console.log(`pi-webapp 正在前台运行（PID ${message.pid}）：${message.url}`);
        if (!noOpen) void openPageIfLocal(message.url);
      }
    } });
    return;
  }
  await mkdir(dirname(statePath), { recursive: true });
  const logFd = openSync(logPath, "a", 0o600);
  let worker;
  try {
    worker = spawnNode(process.execPath, [launcher, "__serve", pi, ...args], {
      detached: true, cwd, env: { ...process.env, ...(piCli ? { PI_WEBAPP_PI_CLI: piCli } : {}) }, stdio: ["ignore", logFd, logFd, "ipc"],
    });
  } finally { closeSync(logFd); }
  let ready;
  try {
    ready = await new Promise((resolveReady, rejectReady) => {
      const timer = setTimeout(() => rejectReady(new Error(`后台启动超时。日志：${logPath}`)), 65000);
      worker.once("message", (message) => {
        clearTimeout(timer);
        if (message?.type === "ready") resolveReady(message);
        else rejectReady(new Error(message?.message ?? "后台启动失败"));
      });
      worker.once("error", rejectReady);
      worker.once("exit", (code) => rejectReady(new Error(`后台进程退出（代码 ${code ?? "未知"}）。日志：${logPath}`)));
    });
  } finally {
    if (worker.connected) worker.disconnect();
    worker.unref();
  }
  console.log(`pi-webapp 已在后台运行（PID ${ready.pid}）：${ready.url}`);
  console.log("停止服务：pi-webapp stop（源码目录中可运行 npm run stop）");
  if (!noOpen) await openPageIfLocal(ready.url);
}

async function openPageIfLocal(url) {
  if (process.env.PI_WEBAPP_AUTO_OPEN === "0") return;
  try {
    if (!await openWebPage(url)) console.log("当前没有本地图形桌面，请手动打开上方地址。");
  } catch {
    console.error("无法自动打开浏览器，请手动打开上方地址。");
  }
}

// Last resort for `stop --force`: a supervisor that predates the force marker (or is wedged)
// never answers it, so end the whole process tree. Hosted ownership recovers from SIGKILL.
async function killTree(pid) {
  if (process.platform === "win32") { spawn.sync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }); return; }
  const listed = spawn.sync("pgrep", ["-P", String(pid)], { encoding: "utf8" });
  for (const child of String(listed.stdout ?? "").split("\n").map(Number).filter(Number.isInteger)) if (child > 0) await killTree(child);
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

async function stop(force = false, expectedNonce) {
  const state = await activeState();
  if (expectedNonce && state?.nonce !== expectedNonce) throw new Error("服务状态已改变，已取消重启。请重新查看 pi-webapp status。");
  if (!state) { console.log("pi-webapp 未运行"); return; }
  if (!state.nonce) throw new Error("pi-webapp 正在启动，请稍后再停止");
  if (force) console.error("pi-webapp: 强制停止将跳过插件视图的保存确认，未保存的编辑可能丢失。");
  await writeFile(stopPath, expectedNonce ? `${state.nonce} restart` : force ? `${state.nonce} force` : state.nonce, { mode: 0o600 });
  for (let attempt = 0; attempt < 400; attempt++) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 100));
    const outcome = await observeStopOutcome(activeState, stopPath, state.nonce);
    if (outcome === "stopped") { console.log("pi-webapp 已停止"); return; }
    if (force && outcome === "pending" && attempt === 49) {
      console.error("pi-webapp: 服务 5 秒内没有响应强制停止，正在直接结束后台进程及其子进程。");
      await killTree(state.pid);
      if (Number.isInteger(state.piPid) && state.piPid > 0 && alive(state.piPid)) await killTree(state.piPid);
      await unlink(stopPath).catch(() => {});
      for (let wait = 0; wait < 50 && alive(state.pid); wait++) await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      if (alive(state.pid)) throw new Error(`无法结束后台进程 PID：${state.pid}`);
      await activeState();
      console.log("pi-webapp 已强制停止");
      return;
    }
    if (outcome === "refused") throw new Error("停止已取消：插件保存或释放未完成，服务及数据已保留。请先保存并关闭所有 pi-webapp 浏览器标签页，或在插件页处理未确认的视图后重试；开发时可运行 pi-webapp stop --force 强制停止（可能丢失未保存的编辑）。");
  }
  throw new Error(`停止超时。后台进程 PID：${state.pid}；日志：${logPath}`);
}

async function restart() {
  const state = await activeState();
  if (!state?.url || !state.nonce) throw new Error("没有已就绪的后台服务。请运行 pi-webapp start 或等待启动完成。");
  if (runtimeKind !== "npm" || state.runtimeKind !== "npm") throw new Error("请从桌面应用重新启动桌面服务。");
  const config = state.restartConfig;
  if (config?.foreground) throw new Error("请在原终端或服务管理器中重新启动前台服务。");
  if (!Array.isArray(config?.piArgs) || !config.piArgs.every(arg => typeof arg === "string") || typeof state.cwd !== "string") {
    throw new Error("此服务没有保存启动参数。请先执行 pi-webapp stop，再用原参数启动。");
  }
  const url = new URL(state.url);
  const args = ["--host", state.listenHost ?? "127.0.0.1", "--port", url.port || "80", ...(config.noOpen ? ["--no-open"] : []), ...config.piArgs];
  parseStartArgs(args);
  if (!(await stat(state.cwd)).isDirectory()) throw new Error("原工作目录已不可用，已取消重启。");
  await stop(false, state.nonce);
  await start(args, { cwd: state.cwd, requireNew: true });
}

function readNpmOutput(args, errorMessage) {
  const command = npmCommand(args);
  const result = spawn.sync(command.file, command.args, { encoding: "utf8", timeout: 20000, windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`${errorMessage}：${result.error?.message || result.stderr?.trim() || `npm 退出码 ${result.status}`}`);
  return result.stdout.trim();
}

async function update(checkOnly) {
  if (!checkOnly) {
    const unsupported = "仅支持自更新通过 npm 全局安装的 pi-webapp。npx 请使用 npx pi-webapp@latest；源码请通过 Git 更新；桌面版请在应用内更新。";
    if (runtimeKind === "desktop" || existsSync(fileURLToPath(new URL("../.git", import.meta.url)))) throw new Error(unsupported);
    const root = readNpmOutput(["root", "-g"], "无法定位 npm 全局安装目录");
    const installed = join(root, "pi-webapp");
    // Don't replace a linked checkout or install globally from an npx/local copy.
    if (!root || !(await lstat(installed).catch(() => null))?.isDirectory()
      || await realpath(installed) !== await realpath(dirname(dirname(launcher)))) throw new Error(unsupported);
  }

  const output = readNpmOutput(["view", "pi-webapp@latest", "version", "--json"], "无法查询 pi-webapp 最新版本");
  let latest;
  try { latest = JSON.parse(output); parseVersion(latest); }
  catch { throw new Error("npm 返回的 pi-webapp 最新版本无效"); }
  const comparison = compareVersions(latest, packageVersion);
  console.log(`pi-webapp CLI：${packageVersion}；npm latest：${latest}`);
  if (comparison <= 0) {
    console.log(comparison === 0 ? "已是最新版本" : "当前版本更新，不会降级");
    return;
  }
  if (checkOnly) { console.log("有可用更新"); return; }
  if (await activeState()) throw new Error("pi-webapp 正在启动或运行。请先完成任务并执行 pi-webapp stop，再更新 CLI。");

  const command = npmCommand(["install", "-g", `pi-webapp@${latest}`]);
  const result = spawn.sync(command.file, command.args, { stdio: "inherit", windowsHide: true });
  if (result.error || result.status !== 0) throw new Error(`更新失败：${result.error?.message || `npm 退出码 ${result.status}`}`);
  console.log(`pi-webapp CLI 已更新至 ${latest}。服务未启动，可运行 pi-webapp start。`);
}

async function main() {
  const [argument, ...rest] = process.argv.slice(2);
  if (argument === "__serve") { await serve(rest[0], rest.slice(1)); return; }
  if (argument === "--version" || argument === "-v") {
    if (rest.length) throw new Error("用法：pi-webapp --version");
    console.log(packageVersion);
    return;
  }
  if (argument === "update") {
    const usage = "用法：pi-webapp update [--check]";
    if (rest.length === 1 && ["--help", "-h"].includes(rest[0])) { console.log(usage); return; }
    if (rest.length && !(rest.length === 1 && rest[0] === "--check")) throw new Error(usage);
    await update(rest.length === 1);
    return;
  }
  if (argument === "logs") {
    if (rest.length === 1 && ["--help", "-h"].includes(rest[0])) { console.log("用法：pi-webapp logs [--tail <N>] [--follow]"); return; }
    const { showLogs } = await import("./lib/launcher-logs.mjs");
    try { await showLogs(logPath, rest); }
    catch (error) { if (error?.code !== "ENOENT") throw error; throw new Error("还没有后台日志。请先启动后台服务；前台模式的日志直接输出到终端。"); }
    return;
  }
  if (argument === "doctor") {
    if (rest.length === 1 && ["--help", "-h"].includes(rest[0])) { console.log("用法：pi-webapp doctor [--host <127.0.0.1|0.0.0.0>] [--port <1–65535>]"); return; }
    const { showDoctor } = await import("./lib/launcher-diagnostics.mjs");
    const passed = await showDoctor({ args: rest, readState: readLauncherState, agentDir, async probePi() {
      const cli = await locatePiCli();
      return cli ? probeVersion(process.execPath, [cli]) : probeVersion("pi");
    } });
    if (!passed) process.exitCode = 1;
    return;
  }
  if (argument === "restart") {
    if (rest.length === 1 && ["--help", "-h"].includes(rest[0])) { console.log("用法：pi-webapp restart"); return; }
    if (rest.length) throw new Error("用法：pi-webapp restart");
    await restart();
    return;
  }
  if (argument === "status" && rest.length === 1 && rest[0] === "--json") {
    const { showStatus } = await import("./lib/launcher-diagnostics.mjs");
    await showStatus({ state: await activeState({ cleanup: false }), cliVersion: packageVersion });
    return;
  }
  if (argument === "stop" || argument === "status") {
    const force = argument === "stop" && rest.length === 1 && rest[0] === "--force";
    if (rest.length && !force) throw new Error(`用法：pi-webapp ${argument}${argument === "stop" ? " [--force]" : " [--json]"}`);
    if (argument === "stop") await stop(force);
    else {
      const state = await activeState();
      console.log(state ? `pi-webapp ${state.url ? `正在运行：${state.url}` : "正在启动"}` : "pi-webapp 未运行");
    }
    return;
  }
  const usage = "用法：pi-webapp [start] [--port <1–65535>] [--host <127.0.0.1|0.0.0.0>] [--foreground] [--no-open] [Pi 参数]\n      pi-webapp status [--json] | stop [--force] | restart\n      pi-webapp logs [--tail <N>] [--follow]\n      pi-webapp doctor [--host <127.0.0.1|0.0.0.0>] [--port <1–65535>]\n      pi-webapp --version | update [--check]";
  if (argument === "--help" || argument === "-h" || (argument === "start" && rest.length === 1 && ["--help", "-h"].includes(rest[0]))) { console.log(usage); return; }
  if (argument && argument !== "start" && !argument.startsWith("-")) throw new Error(usage);
  await start(argument === "start" || !argument ? rest : [argument, ...rest]);
}

main().catch((error) => {
  console.error(`pi-webapp: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
