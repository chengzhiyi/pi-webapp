import { constants } from "node:fs";
import { access, lstat, readdir, readFile, rm, stat, unlink } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { candidatePath, candidateTtlMs, readCandidate, upgradeTransactionPath, validCandidate, validUpgradeTransaction } from "../../shared/release/upgrade-transaction.mjs";

const PROXY_ENV_KEYS = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"];
const SAFE_STAGE_NAME = /^stage-[A-Za-z0-9]+$/;

function hostCoveredByNoProxy(noProxyEntries, host) {
  for (const raw of noProxyEntries) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry === "*" || entry === host) return true;
    if (host === "127.0.0.1" && (entry === "127.0.0.0/8" || entry === "127.0.0.1/32")) return true;
  }
  return false;
}

export function checkLoopbackProxy(env = process.env) {
  const proxyVars = PROXY_ENV_KEYS.filter(key => typeof env[key] === "string" && env[key].trim().length > 0);
  const noProxyValue = (env.NO_PROXY ?? env.no_proxy ?? "").trim();
  if (proxyVars.length === 0) return { hijacked: false, proxyVars: [], noProxyValue };
  const entries = noProxyValue ? noProxyValue.split(",") : [];
  if (hostCoveredByNoProxy(entries, "127.0.0.1") && hostCoveredByNoProxy(entries, "localhost")) {
    return { hijacked: false, proxyVars, noProxyValue };
  }
  return {
    hijacked: true,
    proxyVars,
    noProxyValue,
    remediation: '将环回地址加入 NO_PROXY，例如：export NO_PROXY="127.0.0.1,localhost"',
  };
}

export function extractManifestPrerequisites(manifest) {
  if (!manifest || typeof manifest !== "object") return [];
  const binaries = manifest.prerequisites?.binaries;
  if (!Array.isArray(binaries)) return [];
  const out = [];
  for (const item of binaries) {
    if (!item || typeof item !== "object") continue;
    if (typeof item.name !== "string" || !/^[A-Za-z0-9._-]+$/.test(item.name)) continue;
    let help;
    if (typeof item.help === "string" && item.help.trim()) {
      help = item.help.trim();
    } else if (item.help && typeof item.help === "object") {
      help = {
        ...(typeof item.help.darwin === "string" ? { darwin: item.help.darwin } : {}),
        ...(typeof item.help.linux === "string" ? { linux: item.help.linux } : {}),
        ...(typeof item.help.win32 === "string" ? { win32: item.help.win32 } : {}),
      };
    }
    out.push({
      name: item.name,
      ...(typeof item.optional === "boolean" ? { optional: item.optional } : {}),
      ...(help ? { help } : {}),
    });
  }
  return out;
}

export function formatPrerequisiteHelp(help, platform = process.platform) {
  if (!help) return undefined;
  if (typeof help === "string") return help;
  if (platform === "darwin" && help.darwin) return help.darwin;
  if (platform === "win32" && help.win32) return help.win32;
  if (platform === "linux" && help.linux) return help.linux;
  return help.darwin ?? help.linux ?? help.win32;
}

export async function probeBinaryOnPath(name, env = process.env, platform = process.platform) {
  if (!name || !/^[A-Za-z0-9._-]+$/.test(name)) return null;
  const rawPath = env.PATH ?? env.Path ?? "";
  if (!rawPath) return null;
  const dirs = rawPath.split(delimiter).filter(Boolean);
  const exts = platform === "win32"
    ? (env.PATHEXT ?? ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean).map(ext => ext.toLowerCase())
    : [""];
  const mode = platform === "win32" ? constants.F_OK : constants.X_OK;
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = ext && !name.toLowerCase().endsWith(ext) ? join(dir, `${name}${ext}`) : join(dir, name);
      try {
        const info = await stat(candidate);
        if (!info.isFile()) continue;
        await access(candidate, mode);
        return candidate;
      } catch { /* continue searching PATH */ }
    }
  }
  return null;
}

export async function inspectStaleLauncherMarkers(agentDir) {
  const files = [join(agentDir, "pi-web", "launcher.stop"), join(agentDir, "pi-web", "launcher.restart")];
  const found = [];
  for (const file of files) {
    const info = await lstat(file).catch(() => null);
    if (info && !info.isSymbolicLink() && info.isFile()) found.push(file);
  }
  return found;
}

export async function removeFilesQuietly(paths) {
  let removed = 0;
  for (const file of paths) {
    if (await unlink(file).then(() => true, () => false)) removed += 1;
  }
  return removed;
}

/** Read-only inspection of upgrade candidate & transaction state (never mutates during doctor). */
export async function inspectUpgradeState(agentDir, { running = false, now = Date.now() } = {}) {
  const issues = [];
  const candFile = candidatePath(agentDir);
  const candRaw = await readFile(candFile, "utf8").catch(() => null);
  let candidateCanQuarantine = false;
  if (candRaw !== null) {
    try {
      const parsed = JSON.parse(candRaw);
      if (!validCandidate(parsed)) {
        issues.push({ code: "UPGRADE_CANDIDATE_INVALID", detail: "升级候选文件格式无效" });
        candidateCanQuarantine = true;
      } else if (now - Date.parse(parsed.createdAt) > candidateTtlMs) {
        issues.push({ code: "UPGRADE_CANDIDATE_EXPIRED", detail: `升级候选 ${parsed.version} 已超过 24 小时过期` });
        candidateCanQuarantine = true;
      }
    } catch {
      issues.push({ code: "UPGRADE_CANDIDATE_INVALID", detail: "升级候选文件 JSON 损坏" });
      candidateCanQuarantine = true;
    }
  }

  const txFile = upgradeTransactionPath(agentDir);
  const txRaw = await readFile(txFile, "utf8").catch(() => null);
  if (txRaw !== null) {
    try {
      const parsed = JSON.parse(txRaw);
      if (!validUpgradeTransaction(parsed)) {
        issues.push({ code: "UPGRADE_TRANSACTION_INVALID", detail: "升级事务记录格式无效" });
      } else if (!running && parsed.phase === "selected") {
        issues.push({ code: "UPGRADE_TRANSACTION_STALLED", detail: `升级事务停留在 selected（目标 ${parsed.version}，来源 ${parsed.from}）` });
      }
    } catch {
      issues.push({ code: "UPGRADE_TRANSACTION_INVALID", detail: "升级事务记录 JSON 损坏" });
    }
  }

  return { issues, candidateCanQuarantine, candFile };
}

export async function quarantineStaleCandidate(agentDir, now = Date.now()) {
  // `readCandidate` safely quarantines invalid/expired records without deleting bytes.
  const current = await readCandidate(agentDir, now);
  return current === null;
}

/** Read-only inspection of hosted plugin storage, orphaned staging dirs, and declared prerequisites. */
export async function inspectHostedStorage(agentDir, { running = false, env = process.env, platform = process.platform } = {}) {
  const packagesRoot = join(agentDir, "pi-web", "hosted", "packages");
  const stagingRoot = join(packagesRoot, "staging");
  const orphanedStaging = [];
  const stagingEntries = await readdir(stagingRoot).catch(() => []);
  for (const name of stagingEntries) {
    if (!SAFE_STAGE_NAME.test(name)) continue;
    const full = join(stagingRoot, name);
    const info = await lstat(full).catch(() => null);
    if (info && !info.isSymbolicLink() && info.isDirectory()) orphanedStaging.push(full);
  }

  const staleJournals = [];
  if (!running) {
    for (const fileName of ["install-journal.json", "gc-journal.json"]) {
      const full = join(packagesRoot, fileName);
      const info = await lstat(full).catch(() => null);
      if (info && !info.isSymbolicLink() && info.isFile()) staleJournals.push(full);
    }
  }

  const indexFile = join(packagesRoot, "installed.json");
  const indexRaw = await readFile(indexFile, "utf8").catch(() => null);
  let installedCount = 0;
  let indexCorrupt = false;
  const brokenPackages = [];
  const missingRequiredPrereqs = [];
  const missingOptionalPrereqs = [];
  const prereqHelp = [];
  let declaredPrereqCount = 0;

  if (indexRaw !== null) {
    try {
      const index = JSON.parse(indexRaw);
      if (index?.schema !== 1 || !index.versions || typeof index.versions !== "object" || Array.isArray(index.versions)) {
        indexCorrupt = true;
      } else {
        for (const [pluginId, versions] of Object.entries(index.versions)) {
          if (!Array.isArray(versions) || versions.length === 0) continue;
          installedCount += 1;
          const latest = versions[versions.length - 1];
          const pkgJsonPath = typeof latest?.directory === "string"
            ? join(packagesRoot, "versions", latest.directory, "package.json")
            : null;
          if (!pkgJsonPath) {
            brokenPackages.push(`${pluginId}（安装记录缺少目录）`);
            continue;
          }
          const pkgRaw = await readFile(pkgJsonPath, "utf8").catch(() => null);
          if (pkgRaw === null) {
            brokenPackages.push(`${pluginId}@${latest.version ?? "?"}（缺少 package.json）`);
            continue;
          }
          let pkg;
          try { pkg = JSON.parse(pkgRaw); }
          catch {
            brokenPackages.push(`${pluginId}@${latest.version ?? "?"}（package.json 损坏）`);
            continue;
          }
          for (const bin of extractManifestPrerequisites(pkg.piWebapp)) {
            declaredPrereqCount += 1;
            const found = await probeBinaryOnPath(bin.name, env, platform);
            if (found) continue;
            const label = `${pluginId}:${bin.name}`;
            if (bin.optional) missingOptionalPrereqs.push(label);
            else missingRequiredPrereqs.push(label);
            const help = formatPrerequisiteHelp(bin.help, platform);
            prereqHelp.push(help ? `${bin.name}: ${help}` : `请安装 ${bin.name} 并加入 PATH`);
          }
        }
      }
    } catch {
      indexCorrupt = true;
    }
  }

  return {
    packagesRoot,
    orphanedStaging,
    staleJournals,
    installedCount,
    indexCorrupt,
    brokenPackages,
    declaredPrereqCount,
    missingRequiredPrereqs,
    missingOptionalPrereqs,
    prereqHelp,
  };
}

export async function removeStagingDirs(dirs) {
  let removed = 0;
  for (const dir of dirs) {
    const info = await lstat(dir).catch(() => null);
    if (!info || info.isSymbolicLink() || !info.isDirectory()) continue;
    if (await rm(dir, { recursive: true, force: true }).then(() => true, () => false)) removed += 1;
  }
  return removed;
}
