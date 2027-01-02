import { constants } from "node:fs";
import { access, lstat, stat, unlink } from "node:fs/promises";
import { get } from "node:http";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { parseVersion } from "../../shared/release/release-version.mjs";
import { findUnrecognizedPiWebappEnvVars, formatUnrecognizedPiWebappEnvWarning } from "../../shared/runtime/env-vars.mjs";
import {
  checkLoopbackProxy,
  inspectHostedStorage,
  inspectStaleLauncherMarkers,
  inspectUpgradeState,
  quarantineStaleCandidate,
  removeFilesQuietly,
  removeStagingDirs,
} from "./launcher-doctor-helpers.mjs";

const loopback = "127.0.0.1";
const healthTimeoutMs = 1000;
const maxHealthBytes = 16 * 1024;
const minimumNode = [22, 19, 0]; // package.json engines.node
const minimumPi = [0, 87, 1]; // launcher Pi admission floor

function validPid(pid) {
  return Number.isInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

function isAlive(pid) {
  if (!validPid(pid)) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === "EPERM"; }
}

function validHost(host) {
  return host === loopback || host === "0.0.0.0";
}

function safeVersion(value) {
  try { parseVersion(value); return value; }
  catch { return null; }
}

function localAddress(value) {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    if (url.protocol === "http:" && url.hostname === loopback && !url.username && !url.password && url.port !== "0") return url;
  } catch { /* Malformed or absent address. */ }
  return null;
}

async function probeHealth(url) {
  const token = url.hash.slice(1);
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(token)) return null;
  try {
    // Use the authenticated readiness route used by desktop. Connect directly
    // to loopback (no shared agent, proxy, redirects, or saved path/query).
    const response = await new Promise((resolveResponse, reject) => {
      get({ hostname: loopback, port: url.port || 80, path: "/api/update/version", agent: false,
        headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(healthTimeoutMs) }, resolveResponse)
        .on("error", reject);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      return null;
    }
    // The request deadline also covers a stalled response body.
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response) {
      bytes += chunk.length;
      if (bytes > maxHealthBytes) return null;
      chunks.push(chunk);
    }
    return safeVersion(JSON.parse(Buffer.concat(chunks).toString("utf8"))?.current);
  } catch { return null; }
}

/** Print one JSON object. Accepts raw state, null, or the launcher's starting sentinel. */
export async function showStatus({ state, cliVersion }) {
  const pid = validPid(state?.pid) ? state.pid : null;
  const stopped = state == null || (pid !== null && !isAlive(pid));
  const starting = !stopped && state.starting === true;
  const address = !stopped && !starting ? localAddress(state.url) : null;
  const current = address && pid !== null ? await probeHealth(address) : null;
  console.log(JSON.stringify({
    status: stopped ? "stopped" : starting ? "starting" : current ? "healthy" : "unhealthy",
    pid: stopped ? null : pid,
    piPid: !stopped && validPid(state.piPid) ? state.piPid : null,
    listenHost: !stopped && validHost(state.listenHost) ? state.listenHost : address ? loopback : null,
    port: address ? Number(address.port || 80) : null,
    runningVersion: stopped ? null : current ?? safeVersion(state.version),
    cliVersion,
    url: address ? `${address.origin}/` : null,
  }));
}

function doctorArgs(args) {
  let host, port;
  let json = false;
  let fix = false;
  let dryRun = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") { json = true; continue; }
    if (arg === "--fix") { fix = true; continue; }
    if (arg === "--dry-run") { dryRun = true; continue; }
    const match = /^(--host|--port)(?:=(.*))?$/.exec(arg);
    if (!match) throw new Error("用法：pi-webapp doctor [--port <1–65535>] [--host <127.0.0.1|0.0.0.0>] [--json] [--fix] [--dry-run]");
    const value = match[2] ?? args[++i];
    if (match[1] === "--host") {
      if (host !== undefined) throw new Error("--host 只能指定一次");
      if (!validHost(value)) throw new Error("--host 必须是 127.0.0.1 或 0.0.0.0");
      host = value;
    } else {
      if (port !== undefined) throw new Error("--port 只能指定一次");
      if (!/^\d+$/.test(value ?? "") || Number(value) < 1 || Number(value) > 65535) throw new Error("--port 必须是 1–65535 之间的整数");
      port = Number(value);
    }
  }
  return { host: host ?? loopback, port, json, fix, dryRun };
}

function versionCheck(version, minimum) {
  const match = typeof version === "string" && /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  const parts = match ? match.slice(1).map(Number) : [];
  if (parts.length !== 3 || !parts.every(Number.isSafeInteger)) return [false, `版本无效（需要 ${minimum.join(".")} 或更新版本）`];
  const difference = parts.map((part, i) => part - minimum[i]).find(value => value !== 0) ?? 0;
  return [difference >= 0, `${parts.join(".")}（需要 ${minimum.join(".")} 或更新版本）`];
}

async function directoryCheck(path) {
  const target = resolve(path);
  let dir = target;
  try {
    for (;;) {
      const entry = await lstat(dir).catch(error => {
        if (error?.code === "ENOENT") return null;
        throw error;
      });
      if (entry) {
        const info = entry.isSymbolicLink() ? await stat(dir) : entry;
        if (!info.isDirectory()) return [false, `${dir} 不是目录`];
        await access(dir, constants.R_OK | constants.W_OK | constants.X_OK);
        return [true, dir === target ? `${dir} 可读写` : `${target} 不存在；上级目录 ${dir} 可读写`];
      }
      const parent = dirname(dir);
      if (parent === dir) return [false, `${target} 无法访问`];
      dir = parent;
    }
  } catch (error) { return [false, `${dir} 无法访问（${error?.code ?? "未知错误"}）`]; }
}

function bindPort(host, port) {
  return new Promise((resolveCheck, reject) => {
    const server = createServer(socket => socket.destroy());
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, () => server.close(error => error ? reject(error) : resolveCheck(undefined)));
  });
}

function summarizeChecks(checks) {
  const summary = { ok: 0, warn: 0, fail: 0, fixed: 0, planned: 0 };
  for (const check of checks) {
    if (check.status === "ok") summary.ok += 1;
    else if (check.status === "warn") summary.warn += 1;
    else summary.fail += 1;
    if (check.fixed) summary.fixed += 1;
    if (check.plannedAction) summary.planned += 1;
  }
  return summary;
}

async function runDoctorPass({ host, port, fix, dryRun, readState, agentDir, probePi, env, platform }) {
  const checks = [];
  const applyFix = fix && !dryRun;
  const planFix = fix && dryRun;
  const push = check => checks.push(check);

  // 1. Node.js
  const [nodeOk, nodeDetail] = versionCheck(process.versions.node, minimumNode);
  push({
    name: "Node.js",
    code: nodeOk ? "NODE_OK" : "NODE_UNSUPPORTED",
    status: nodeOk ? "ok" : "fail",
    detail: nodeDetail,
    ...(!nodeOk ? { autoFixable: false, remediation: `请升级 Node.js 至 ${minimumNode.join(".")} 或更新版本` } : {}),
  });

  // 2. Pi CLI
  try {
    const version = await probePi();
    if (version == null) {
      push({
        name: "Pi",
        code: "PI_MISSING",
        status: "fail",
        detail: "未找到 Pi",
        autoFixable: false,
        remediation: "运行 npm install -g --ignore-scripts @earendil-works/pi-coding-agent",
      });
    } else {
      const [piOk, piDetail] = versionCheck(version, minimumPi);
      push({
        name: "Pi",
        code: piOk ? "PI_OK" : "PI_UNSUPPORTED",
        status: piOk ? "ok" : "fail",
        detail: piDetail,
        ...(!piOk ? { autoFixable: false, remediation: "运行 npm install -g --ignore-scripts @earendil-works/pi-coding-agent@latest" } : {}),
      });
    }
  } catch {
    push({
      name: "Pi",
      code: "PI_PROBE_FAILED",
      status: "fail",
      detail: "无法运行 Pi --version",
      autoFixable: false,
      remediation: "确认 PATH 中的 pi 可执行且未损坏",
    });
  }

  // 3. Agent & Launcher directories
  const [agentOk, agentDetail] = await directoryCheck(agentDir);
  push({ name: "Agent directory", code: agentOk ? "AGENT_DIR_OK" : "AGENT_DIR_ERROR", status: agentOk ? "ok" : "fail", detail: agentDetail });
  const [launcherDirOk, launcherDirDetail] = await directoryCheck(join(agentDir, "pi-web"));
  push({ name: "Launcher directory", code: launcherDirOk ? "LAUNCHER_DIR_OK" : "LAUNCHER_DIR_ERROR", status: launcherDirOk ? "ok" : "fail", detail: launcherDirDetail });

  // 4. Launcher state + live health probe
  const statePath = join(agentDir, "pi-web", "launcher.json");
  let running = false;
  try {
    const state = await readState();
    if (state == null) {
      push({ name: "Launcher state", code: "LAUNCHER_STOPPED", status: "ok", detail: "没有状态文件" });
    } else if (!validPid(state.pid)) {
      let fixed = false;
      if (applyFix) fixed = await unlink(statePath).then(() => true, () => false);
      push({
        name: "Launcher state",
        code: fixed ? "LAUNCHER_STATE_CLEANED" : "LAUNCHER_STATE_INVALID",
        status: fixed ? "ok" : "fail",
        detail: fixed ? "已清理无效的状态文件" : "状态文件中的 PID 无效",
        autoFixable: true,
        ...(fixed ? { fixed } : {}),
        ...(planFix ? { plannedAction: `移除无效状态文件 ${statePath}` } : {}),
        ...(!fixed ? { remediation: "运行 `pi-webapp doctor --fix` 或 `pi-webapp repair`" } : {}),
      });
    } else if (!isAlive(state.pid)) {
      let fixed = false;
      if (applyFix) fixed = await unlink(statePath).then(() => true, () => false);
      push({
        name: "Launcher state",
        code: fixed ? "LAUNCHER_STATE_CLEANED" : "LAUNCHER_STALE_STATE",
        status: fixed ? "ok" : "fail",
        detail: fixed ? `已清理过期状态文件（PID ${state.pid} 已退出）` : `状态文件已过期：PID ${state.pid} 未运行`,
        autoFixable: true,
        ...(fixed ? { fixed } : {}),
        ...(planFix ? { plannedAction: `移除过期状态文件 ${statePath}` } : {}),
        ...(!fixed ? { remediation: "运行 `pi-webapp doctor --fix` 或 `pi-webapp repair`" } : {}),
      });
    } else {
      running = true;
      const address = state.starting === true ? null : localAddress(state.url);
      if (state.starting === true) {
        push({ name: "Launcher state", code: "LAUNCHER_STARTING", status: "ok", detail: `PID ${state.pid} 正在启动` });
      } else if (address) {
        const current = await probeHealth(address);
        if (current) {
          push({ name: "Launcher state", code: "LAUNCHER_HEALTHY", status: "ok", detail: `PID ${state.pid} 正在运行且健康（${current}，${address.origin}/）` });
        } else {
          push({
            name: "Launcher state",
            code: "LAUNCHER_UNHEALTHY",
            status: "fail",
            detail: `PID ${state.pid} 进程存活但健康检查未通过（${address.origin}/）`,
            autoFixable: false,
            remediation: "运行 `pi-webapp stop --force && pi-webapp start` 恢复服务",
          });
        }
      } else {
        push({ name: "Launcher state", code: "LAUNCHER_RUNNING", status: "ok", detail: `PID ${state.pid} 正在运行` });
      }
    }
  } catch {
    push({
      name: "Launcher state",
      code: "LAUNCHER_STATE_UNREADABLE",
      status: "fail",
      detail: "无法读取状态文件",
      autoFixable: false,
      remediation: `检查 ${statePath} 权限或内容`,
    });
  }

  // 5. Stale stop/restart control markers when stopped
  if (!running) {
    const markers = await inspectStaleLauncherMarkers(agentDir);
    if (markers.length > 0) {
      let fixed = false;
      if (applyFix) fixed = (await removeFilesQuietly(markers)) === markers.length;
      push({
        name: "Launcher markers",
        code: fixed ? "LAUNCHER_MARKERS_CLEANED" : "LAUNCHER_STALE_MARKERS",
        status: fixed ? "ok" : "warn",
        detail: fixed ? `已清理 ${markers.length} 个残留控制标记文件` : `检测到 ${markers.length} 个残留控制标记文件（launcher.stop/restart）`,
        autoFixable: true,
        ...(fixed ? { fixed } : {}),
        ...(planFix ? { plannedAction: `删除残留标记文件：${markers.join(", ")}` } : {}),
        ...(!fixed ? { remediation: "运行 `pi-webapp doctor --fix` 或 `pi-webapp repair`" } : {}),
      });
    }
  }

  // 6. Upgrade transaction & candidate hygiene
  const upgrade = await inspectUpgradeState(agentDir, { running });
  if (upgrade.issues.length > 0) {
    let fixed = false;
    if (applyFix && upgrade.candidateCanQuarantine) {
      fixed = await quarantineStaleCandidate(agentDir);
    }
    const stillHasOtherIssues = upgrade.issues.some(i => !i.code.startsWith("UPGRADE_CANDIDATE_"));
    const resolved = fixed && !stillHasOtherIssues;
    push({
      name: "Upgrade state",
      code: resolved ? "UPGRADE_CANDIDATE_QUARANTINED" : upgrade.issues[0].code,
      status: resolved ? "ok" : "warn",
      detail: resolved
        ? "已隔离过期或损坏的升级候选文件"
        : upgrade.issues.map(i => i.detail).join("；"),
      autoFixable: upgrade.candidateCanQuarantine && !stillHasOtherIssues,
      ...(fixed ? { fixed } : {}),
      ...(planFix && upgrade.candidateCanQuarantine ? { plannedAction: `隔离失效升级候选文件 ${upgrade.candFile}` } : {}),
      ...(!resolved ? { remediation: "运行 `pi-webapp doctor --fix` 清理过期候选，或重启服务完成/回滚升级" } : {}),
    });
  }

  // 7. Hosted plugins storage, staging & dynamic prerequisites
  const hosted = await inspectHostedStorage(agentDir, { running, env, platform });
  if (hosted.orphanedStaging.length > 0 && !running) {
    let fixed = false;
    if (applyFix) fixed = (await removeStagingDirs(hosted.orphanedStaging)) === hosted.orphanedStaging.length;
    push({
      name: "Hosted staging",
      code: fixed ? "HOSTED_STAGING_CLEANED" : "HOSTED_STAGING_ORPHANED",
      status: fixed ? "ok" : "warn",
      detail: fixed
        ? `已清理 ${hosted.orphanedStaging.length} 个孤儿插件暂存目录`
        : `检测到 ${hosted.orphanedStaging.length} 个孤儿插件暂存目录（hosted/packages/staging）`,
      autoFixable: true,
      ...(fixed ? { fixed } : {}),
      ...(planFix ? { plannedAction: `删除 ${hosted.orphanedStaging.length} 个孤儿暂存目录` } : {}),
      ...(!fixed ? { remediation: "运行 `pi-webapp doctor --fix` 或 `pi-webapp repair`" } : {}),
    });
  }
  if (hosted.indexCorrupt || hosted.brokenPackages.length > 0) {
    push({
      name: "Hosted plugins",
      code: hosted.indexCorrupt ? "HOSTED_INDEX_CORRUPT" : "HOSTED_PLUGINS_CORRUPT",
      status: "fail",
      detail: hosted.indexCorrupt
        ? "托管插件索引 installed.json 损坏"
        : `${hosted.brokenPackages.length} 个托管插件文件缺失或损坏：${hosted.brokenPackages.join("；")}`,
      autoFixable: false,
      remediation: "在插件管理页重新安装受损插件，或检查 hosted/packages/installed.json",
    });
  } else if (hosted.staleJournals.length > 0) {
    push({
      name: "Hosted plugins",
      code: "HOSTED_JOURNAL_STALE",
      status: "warn",
      detail: `存在未完成的插件安装/清理日志（${hosted.staleJournals.length} 个），下次启动时将自动恢复`,
      autoFixable: false,
      remediation: "运行 `pi-webapp start` 触发宿主自动事务恢复",
    });
  } else if (hosted.installedCount > 0) {
    push({
      name: "Hosted plugins",
      code: "HOSTED_PLUGINS_OK",
      status: "ok",
      detail: `${hosted.installedCount} 个已安装托管插件元数据完整`,
    });
  }

  if (hosted.missingRequiredPrereqs.length > 0) {
    push({
      name: "Plugin prerequisites",
      code: "PREREQUISITE_MISSING",
      status: "fail",
      detail: `缺少插件必需系统依赖：${hosted.missingRequiredPrereqs.join(", ")}`,
      autoFixable: false,
      remediation: hosted.prereqHelp.join(" | "),
    });
  } else if (hosted.missingOptionalPrereqs.length > 0) {
    push({
      name: "Plugin prerequisites",
      code: "PREREQUISITE_OPTIONAL_MISSING",
      status: "warn",
      detail: `缺少插件可选系统依赖：${hosted.missingOptionalPrereqs.join(", ")}`,
      autoFixable: false,
      remediation: hosted.prereqHelp.join(" | "),
    });
  } else if (hosted.declaredPrereqCount > 0) {
    push({
      name: "Plugin prerequisites",
      code: "PREREQUISITES_OK",
      status: "ok",
      detail: `全部 ${hosted.declaredPrereqCount} 项插件声明系统依赖均已在 PATH 中就绪`,
    });
  }

  // 8. Unrecognized PI_WEBAPP_* env vars & loopback proxy hygiene
  const unrecognizedEnv = findUnrecognizedPiWebappEnvVars(env);
  if (unrecognizedEnv.length > 0) {
    push({
      name: "Environment",
      code: "ENV_VAR_UNRECOGNIZED",
      status: "warn",
      detail: formatUnrecognizedPiWebappEnvWarning(unrecognizedEnv),
      autoFixable: false,
    });
  }
  const proxy = checkLoopbackProxy(env);
  if (proxy.hijacked) {
    push({
      name: "Loopback proxy",
      code: "LOOPBACK_PROXY_HIJACK",
      status: "warn",
      detail: `代理环境变量（${proxy.proxyVars.join(", ")}）已设置，但 NO_PROXY 未排除 127.0.0.1/localhost`,
      autoFixable: false,
      remediation: proxy.remediation,
    });
  }

  // 9. Optional port binding check
  if (port !== undefined) {
    try {
      await bindPort(host, port);
      push({ name: "Port", code: "PORT_OK", status: "ok", detail: `${host}:${port} 可绑定` });
    } catch (error) {
      push({
        name: "Port",
        code: "PORT_UNAVAILABLE",
        status: "fail",
        detail: `${host}:${port} 无法绑定（${error?.code ?? "未知错误"}）`,
        autoFixable: false,
        remediation: `检查占用 ${host}:${port} 的进程，或改用 --port <其他端口>`,
      });
    }
  }

  return checks;
}

/**
 * Run structured diagnostics (and optional safe auto-repairs with post-repair re-verification).
 * @param {{ args?: string[], readState: () => Promise<any>, agentDir: string, probePi: () => Promise<string | null>, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, defaultFix?: boolean }} options
 */
export async function runDoctor({
  args = [],
  readState,
  agentDir,
  probePi,
  env = process.env,
  platform = process.platform,
  defaultFix = false,
}) {
  const parsed = doctorArgs(args);
  const fix = defaultFix || parsed.fix;
  const dryRun = parsed.dryRun;
  let checks = await runDoctorPass({ host: parsed.host, port: parsed.port, fix, dryRun, readState, agentDir, probePi, env, platform });
  let reverified = false;

  if (fix && !dryRun && checks.some(c => c.fixed)) {
    const fixedNames = new Set(checks.filter(c => c.fixed).map(c => c.name));
    const verified = await runDoctorPass({ host: parsed.host, port: parsed.port, fix: false, dryRun: false, readState, agentDir, probePi, env, platform });
    checks = verified.map(check => fixedNames.has(check.name) && check.status === "ok" ? { ...check, fixed: true } : check);
    reverified = true;
  }

  return {
    ok: checks.every(c => c.status !== "fail"),
    fix,
    dryRun,
    ...(reverified ? { reverified: true } : {}),
    json: parsed.json,
    agentDir: resolve(agentDir),
    summary: summarizeChecks(checks),
    checks,
  };
}

/**
 * Print checks (human or JSON) and return whether they all passed. Invalid arguments throw.
 */
export async function showDoctor(options) {
  const report = await runDoctor(options);
  if (report.json) {
    const { json: _ignored, ...payload } = report;
    console.log(JSON.stringify(payload, null, 2));
    return report.ok;
  }
  for (const check of report.checks) {
    const tag = check.status === "ok" ? "OK" : check.status === "warn" ? "WARN" : "FAIL";
    const suffix = check.fixed ? " [已修复]" : check.plannedAction ? ` [预演: ${check.plannedAction}]` : "";
    console.log(`[${tag}] ${check.name}: ${check.detail}${suffix}`);
    if (check.remediation && check.status !== "ok") {
      console.log(`       建议：${check.remediation}`);
    }
  }
  return report.ok;
}
