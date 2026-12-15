import { spawn } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const DEFAULT_SPEC = "pi-webapp@latest";
const DEFAULT_CSS_PATH = "/assets/bootstrap.css";
const SAFE_CSS_ASSET = /^assets\/(?:[\w-]+\/)*[\w.-]+\.css$/;
const DEFAULT_RETRIES = 1;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_INSTALL_TIMEOUT_MS = 180_000;
const DEFAULT_CLI_TIMEOUT_MS = 75_000;

/** Strip access tokens and Authorization headers from diagnostic output. */
export function sanitizeDiagnostics(text, secrets = []) {
  let result = String(text ?? "");
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length > 0) {
      result = result.split(secret).join("[REDACTED]");
    }
  }
  result = result.replace(/(http:\/\/127\.0\.0\.1:\d+\/[^#\s]*)#[^\s"'<>]+/g, "$1#[REDACTED]");
  result = result.replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "$1[REDACTED]");
  return result;
}

/** Run an async operation with bounded retries on failure. */
export async function runWithRetry(fn, { retries = DEFAULT_RETRIES, delayMs = 5_000, sleep = delay } = {}) {
  if (!Number.isInteger(retries) || retries < 0) throw new Error("retries must be a non-negative integer");
  const attemptErrors = [];
  for (let attempt = 1; attempt <= retries + 1; attempt++) {
    try {
      const value = await fn(attempt);
      return { ok: true, attempts: attempt, value, attemptErrors };
    } catch (error) {
      attemptErrors.push(error instanceof Error ? error.message : String(error));
      if (attempt <= retries && delayMs > 0) await sleep(delayMs);
    }
  }
  return { ok: false, attempts: retries + 1, value: null, attemptErrors };
}

function runCommand(file, args, { cwd, env, timeoutMs = DEFAULT_CLI_TIMEOUT_MS }) {
  return new Promise((resolveResult, reject) => {
    const child = spawn(file, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const maxBytes = 256 * 1024;
    const append = (current, chunk) => {
      const next = current + chunk.toString("utf8");
      return next.length > maxBytes ? next.slice(-maxBytes) : next;
    };
    child.stdout?.on("data", chunk => { stdout = append(stdout, chunk); });
    child.stderr?.on("data", chunk => { stderr = append(stderr, chunk); });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* already exited */ } }, 3_000).unref();
    }, timeoutMs);
    timer.unref();
    child.once("error", error => { clearTimeout(timer); reject(error); });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      resolveResult({ code: code ?? 1, signal, timedOut, stdout, stderr });
    });
  });
}

/** Discover the primary built CSS asset path from Vite's manifest (with legacy assets/ fallback). */
export async function discoverPrimaryCssAsset(webDistDir) {
  try {
    const manifest = JSON.parse(await readFile(join(webDistDir, ".vite", "manifest.json"), "utf8"));
    if (manifest && typeof manifest === "object") {
      const entries = Object.values(manifest).filter(entry => entry && typeof entry === "object");
      const prioritized = [
        ...entries.filter(entry => entry.isEntry === true || entry.name === "bootstrap"),
        ...entries.filter(entry => entry.isEntry !== true && entry.name !== "bootstrap"),
      ];
      for (const entry of prioritized) {
        if (!Array.isArray(entry.css)) continue;
        for (const css of entry.css) {
          if (typeof css === "string" && SAFE_CSS_ASSET.test(css)) return `/${css}`;
        }
      }
    }
  } catch { /* Fall back to scanning web/dist/assets for legacy builds without a manifest. */ }

  const names = (await readdir(join(webDistDir, "assets")).catch(() => []))
    .filter(name => /^[\w.-]+\.css$/.test(name))
    .sort();
  if (names.includes("bootstrap.css")) return "/assets/bootstrap.css";
  if (names.includes("style.css")) return "/assets/style.css";
  if (names.length > 0) return `/assets/${names[0]}`;
  throw new Error(`No built CSS asset found in ${webDistDir}`);
}

/** Verify core page assets, auth boundary, health endpoint, and API routes on a running instance. */
export async function verifyColdInstallHttp({
  origin,
  token,
  expectedVersion,
  cssPath = DEFAULT_CSS_PATH,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
}) {
  const base = new URL(origin);
  if (base.protocol !== "http:" || base.hostname !== "127.0.0.1") {
    throw new Error(`Expected loopback HTTP origin, received ${base.origin}`);
  }
  if (typeof token !== "string" || token.length === 0) {
    throw new Error("Launcher state is missing an access token");
  }
  const authHeaders = { Authorization: `Bearer ${token}` };
  const request = async (path, headers = {}) => {
    const response = await fetchImpl(new URL(path, base), {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await response.text();
    return { status: response.status, contentType: response.headers.get("content-type") ?? "", text };
  };

  const checks = {};

  const index = await request("/");
  if (index.status !== 200) throw new Error(`GET / returned HTTP ${index.status}`);
  if (!index.contentType.toLowerCase().includes("text/html")) throw new Error(`GET / returned unexpected content-type: ${index.contentType}`);
  if (!/<html[\s>]/i.test(index.text) || !index.text.includes('id="root"')) throw new Error("GET / did not return expected pi-webapp HTML shell");
  checks.indexHtml = { status: index.status, bytes: index.text.length };

  const appJs = await request("/assets/app.js");
  if (appJs.status !== 200 || appJs.text.length < 100) throw new Error(`GET /assets/app.js failed (HTTP ${appJs.status}, ${appJs.text.length} bytes)`);
  checks.appJs = { status: appJs.status, bytes: appJs.text.length };

  const styleCss = await request(cssPath);
  if (styleCss.status !== 200 || styleCss.text.length < 100) throw new Error(`GET ${cssPath} failed (HTTP ${styleCss.status}, ${styleCss.text.length} bytes)`);
  if (!styleCss.contentType.toLowerCase().includes("text/css")) throw new Error(`GET ${cssPath} returned unexpected content-type: ${styleCss.contentType}`);
  checks.styleCss = { path: cssPath, status: styleCss.status, bytes: styleCss.text.length };

  const unauthVersion = await request("/api/update/version");
  if (unauthVersion.status !== 401) throw new Error(`Unauthenticated GET /api/update/version returned HTTP ${unauthVersion.status}, expected 401`);
  checks.unauthenticatedAuthGate = { status: unauthVersion.status };

  const version = await request("/api/update/version", authHeaders);
  if (version.status !== 200) throw new Error(`Authenticated GET /api/update/version returned HTTP ${version.status}`);
  let versionPayload;
  try { versionPayload = JSON.parse(version.text); }
  catch { throw new Error("GET /api/update/version returned invalid JSON"); }
  if (expectedVersion && versionPayload?.current !== expectedVersion) {
    throw new Error(`Health version mismatch: expected ${expectedVersion}, received ${versionPayload?.current}`);
  }
  checks.healthVersion = { status: version.status, current: versionPayload?.current ?? null };

  const session = await request("/api/session", authHeaders);
  if (session.status !== 200) throw new Error(`GET /api/session returned HTTP ${session.status}`);
  let sessionPayload;
  try { sessionPayload = JSON.parse(session.text); }
  catch { throw new Error("GET /api/session returned invalid JSON"); }
  if (typeof sessionPayload?.sessionId !== "string" || sessionPayload.sessionId.length === 0) {
    throw new Error("GET /api/session response did not include a valid sessionId");
  }
  checks.sessionApi = { status: session.status };

  const workspaces = await request("/api/workspaces", authHeaders);
  if (workspaces.status !== 200) throw new Error(`GET /api/workspaces returned HTTP ${workspaces.status}`);
  let workspacesPayload;
  try { workspacesPayload = JSON.parse(workspaces.text); }
  catch { throw new Error("GET /api/workspaces returned invalid JSON"); }
  if (!Array.isArray(workspacesPayload?.items)) {
    throw new Error("GET /api/workspaces response did not include an items array");
  }
  checks.workspacesApi = { status: workspaces.status, workspaceCount: workspacesPayload.items.length };

  return checks;
}

async function runSingleColdInstallAttempt({ spec, baseTempDir }) {
  const startedAt = Date.now();
  await mkdir(baseTempDir, { recursive: true });
  const root = await mkdtemp(join(baseTempDir, "pi-webapp-cold-install-"));
  const installDir = join(root, "app");
  const agentDir = join(root, "agent");
  const workDir = join(root, "workspace");
  const cliEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: agentDir,
    PI_WEBAPP_AUTO_OPEN: "0",
    PI_WEB_SENTRY_ENABLED: "false",
    PI_WEBAPP_PLUGIN_DEV_ROOTS: "",
    PI_WEBAPP_PI_CLI: "",
    PI_WEBAPP_RUNTIME: "",
    NODE_OPTIONS: "",
  };
  let cliPath = null;
  let started = false;
  let confirmedStopped = false;
  let token = "";

  try {
    await mkdir(installDir, { recursive: true });
    await mkdir(workDir, { recursive: true });
    await writeFile(join(installDir, "package.json"), JSON.stringify({ name: "pi-webapp-cold-smoke", private: true }, null, 2) + "\n");

    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    const install = await runCommand(npmBin, ["install", "--no-audit", "--no-fund", spec], {
      cwd: installDir,
      env: cliEnv,
      timeoutMs: DEFAULT_INSTALL_TIMEOUT_MS,
    });
    if (install.timedOut || install.code !== 0) {
      const detail = sanitizeDiagnostics(install.stderr || install.stdout);
      throw new Error(`npm install ${spec} failed (code=${install.code}, timedOut=${install.timedOut}): ${detail.slice(-800)}`);
    }

    const pkgRoot = join(installDir, "node_modules", "pi-webapp");
    const installedPkg = JSON.parse(await readFile(join(pkgRoot, "package.json"), "utf8"));
    const installedVersion = installedPkg.version;
    cliPath = join(pkgRoot, "bin", "pi-webapp.mjs");

    const versionCheck = await runCommand(process.execPath, [cliPath, "--version"], { cwd: workDir, env: cliEnv });
    if (versionCheck.timedOut || versionCheck.code !== 0 || versionCheck.stdout.trim() !== installedVersion) {
      throw new Error(`pi-webapp --version mismatch (code=${versionCheck.code}, stdout=${JSON.stringify(versionCheck.stdout.trim())}, expected=${installedVersion})`);
    }

    const start = await runCommand(process.execPath, [cliPath, "start", "--no-open"], { cwd: workDir, env: cliEnv });
    if (start.timedOut || start.code !== 0) {
      const detail = sanitizeDiagnostics(start.stderr || start.stdout);
      throw new Error(`pi-webapp start --no-open failed (code=${start.code}, timedOut=${start.timedOut}): ${detail.slice(-800)}`);
    }
    started = true;

    const status = await runCommand(process.execPath, [cliPath, "status", "--json"], { cwd: workDir, env: cliEnv });
    if (status.timedOut || status.code !== 0) {
      throw new Error(`pi-webapp status --json failed (code=${status.code}): ${sanitizeDiagnostics(status.stderr || status.stdout).slice(-500)}`);
    }
    let statusPayload;
    try { statusPayload = JSON.parse(status.stdout.trim()); }
    catch { throw new Error(`pi-webapp status --json returned invalid JSON: ${sanitizeDiagnostics(status.stdout).slice(-300)}`); }
    if (statusPayload.status !== "healthy") {
      throw new Error(`Expected healthy launcher status, received ${JSON.stringify(statusPayload)}`);
    }
    if (statusPayload.runningVersion !== installedVersion) {
      throw new Error(`Launcher status version mismatch: expected ${installedVersion}, received ${statusPayload.runningVersion}`);
    }

    const statePath = join(agentDir, "pi-web", "launcher.json");
    const launcherState = JSON.parse(await readFile(statePath, "utf8"));
    const parsedUrl = new URL(launcherState.url);
    token = parsedUrl.hash.slice(1);
    const cssPath = await discoverPrimaryCssAsset(join(pkgRoot, "web", "dist"));
    const httpChecks = await verifyColdInstallHttp({
      origin: parsedUrl.origin,
      token,
      expectedVersion: installedVersion,
      cssPath,
    });

    const stop = await runCommand(process.execPath, [cliPath, "stop"], { cwd: workDir, env: cliEnv });
    if (stop.timedOut || stop.code !== 0) {
      throw new Error(`pi-webapp stop failed (code=${stop.code}): ${sanitizeDiagnostics(stop.stderr || stop.stdout, [token]).slice(-500)}`);
    }

    const stoppedStatus = await runCommand(process.execPath, [cliPath, "status", "--json"], { cwd: workDir, env: cliEnv });
    if (stoppedStatus.timedOut || stoppedStatus.code !== 0) {
      throw new Error(`Post-stop status check failed (code=${stoppedStatus.code})`);
    }
    const stoppedPayload = JSON.parse(stoppedStatus.stdout.trim());
    if (stoppedPayload.status !== "stopped") {
      throw new Error(`Expected stopped status after stop, received ${JSON.stringify(stoppedPayload)}`);
    }
    confirmedStopped = true;

    return {
      spec,
      version: installedVersion,
      origin: `${parsedUrl.origin}/`,
      durationMs: Date.now() - startedAt,
      checks: {
        cliVersion: installedVersion,
        launcherStatus: statusPayload.status,
        ...httpChecks,
        postStopStatus: stoppedPayload.status,
      },
    };
  } catch (error) {
    let launcherLogTail = "";
    try {
      const log = await readFile(join(agentDir, "pi-web", "launcher.log"), "utf8");
      launcherLogTail = sanitizeDiagnostics(log.slice(-1_200), [token]);
    } catch { /* No launcher log written yet. */ }
    const message = sanitizeDiagnostics(error instanceof Error ? error.message : String(error), [token]);
    throw new Error(launcherLogTail ? `${message}\n--- launcher.log tail ---\n${launcherLogTail}` : message);
  } finally {
    if (started && !confirmedStopped && cliPath) {
      await runCommand(process.execPath, [cliPath, "stop", "--force"], { cwd: workDir, env: cliEnv, timeoutMs: 20_000 }).catch(() => {});
    }
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

export async function runColdInstallSmoke({
  spec = DEFAULT_SPEC,
  retries = DEFAULT_RETRIES,
  delayMs = 5_000,
  baseTempDir = process.env.RUNNER_TEMP || tmpdir(),
  reportPath = null,
} = {}) {
  const startedAt = Date.now();
  const outcome = await runWithRetry(
    () => runSingleColdInstallAttempt({ spec, baseTempDir }),
    { retries, delayMs },
  );
  const report = {
    probe: "cold-install",
    spec,
    ok: outcome.ok,
    attempts: outcome.attempts,
    maxAttempts: retries + 1,
    version: outcome.value?.version ?? null,
    origin: outcome.value?.origin ?? null,
    durationMs: Date.now() - startedAt,
    checks: outcome.value?.checks ?? null,
    errors: outcome.attemptErrors,
  };
  if (reportPath) {
    const resolved = resolve(reportPath);
    await mkdir(dirname(resolved), { recursive: true });
    await writeFile(resolved, JSON.stringify(report, null, 2) + "\n");
  }
  return report;
}

function parseCliArgs(argv) {
  const options = { spec: DEFAULT_SPEC, retries: DEFAULT_RETRIES, reportPath: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--spec") options.spec = argv[++i] ?? DEFAULT_SPEC;
    else if (arg === "--retries") options.retries = Number(argv[++i] ?? DEFAULT_RETRIES);
    else if (arg === "--report") options.reportPath = argv[++i] ?? null;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const options = parseCliArgs(process.argv.slice(2));
    const report = await runColdInstallSmoke(options);
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(sanitizeDiagnostics(error instanceof Error ? error.message : String(error)));
    process.exitCode = 1;
  }
}
