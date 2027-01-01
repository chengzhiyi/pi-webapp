import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { HostedScope } from "@chengzhiyi/pi-web-protocol";
import { HostedPluginError } from "../runtime/errors.ts";
import { extractHostedArchive, MAX_ARCHIVE_BYTES } from "../lifecycle/archive.ts";
import { regularFile, RESOURCE_LIMITS, sha256, type HostedPackage } from "../state/resources.ts";
import { TOOLCHAINS, type ToolchainCommandContext, type ToolchainDefinition, type ToolchainPackage, type ToolchainService } from "./toolchains.ts";

/** Reviewed, host-owned: which toolchain a plugin may run, which of its commands, services, and integrity-checked scripts. */
export interface JobsPolicy {
  toolchain: string;
  commands: readonly string[];
  services: readonly string[];
  /** Optional host-reviewed map of script key -> package-relative script path (verified against `resources.json` SHA-256). */
  scripts?: Readonly<Record<string, string>>;
}
export interface HostedServicePortEntry {
  pluginId: string;
  service: string;
  port: number;
  companionPort?: number;
}
export interface JobRunnerOptions {
  /** Host-owned folder: installed toolchains and their homes. */
  root: string;
  policy(pluginId: string): JobsPolicy | undefined;
  /** Optional list of known reviewed plugin ids for resolving adopted service ownership before the first ensure/frame call. */
  pluginIds?(): Iterable<string>;
  toolchains?: ReadonlyMap<string, ToolchainDefinition>;
  /** Tarball source; defaults to `tarballDir`, else the registry over https. Tests pass local bytes. */
  tarball?(pkg: ToolchainPackage, progress: (received: number, total: number | null) => void): Promise<Buffer>;
  /** Folder of `<name>-<version>.tgz` files: offline install (integrity still decides). */
  tarballDir?: string;
  /** Another npm registry origin (https), e.g. a mirror; integrity still decides. */
  registry?: string;
  /** Mirror for the browser download (Playwright's PLAYWRIGHT_DOWNLOAD_HOST). */
  browserDownloadHost?: string;
  /** Extra folders searched for system executables (ffmpeg) after PATH. */
  searchPath?: readonly string[];
  /** Optional override for resolving a system-binary toolchain's executable (`null` forces missing, useful in tests). */
  systemBinaries?: Readonly<Record<string, string | null>>;
  /** Optional override for resolving host-reviewed script paths in unit tests without a full HostedPackage. */
  resolveScript?(pluginId: string, relPath: string): Promise<string>;
  keepAliveMs?: number;
  /** A download that receives nothing for this long is retried from where it stopped (default 60 s). */
  idleMs?: number;
  fetch?: typeof fetch;
}
export type JobState = "queued" | "running" | "done" | "failed" | "cancelled" | "timed_out";
export interface JobView {
  jobId: string; command: string; state: JobState; exitCode: number | null;
  /** Combined stdout/stderr, ANSI removed, keys redacted, the last 64 KiB. */
  output: string;
  /** The last progress line (`… frames · about 4 s left`), when there is one. */
  progress: string | null;
  elapsedMs: number;
  /** Epoch ms of the most recent process output or lifecycle transition (for liveness checks). */
  heartbeatAt: number;
  /** Workspace-relative folder the job ran in. */
  folder: string;
  images?: { path: string; mimeType: string; data: string }[];
  files?: string[];
}
export interface ToolchainStatus {
  toolchain: string;
  state: "missing" | "installing" | "ready" | "error";
  progress: { receivedBytes: number; totalBytes: number | null; package: string } | null;
  missing: string[];
  error: { code: string; message: string } | null;
  /** Detected semantic version string for `system-binary` toolchains, when available. */
  version?: string | null;
  /** Platform installation hint for optional system binaries. */
  help?: string;
}
interface Job {
  id: string; pluginId: string; root: string; folder: string; command: string; state: JobState; exitCode: number | null;
  output: string; started: number; ended: number | null; lastActivityAt: number; child: ChildProcess | null; done: Promise<void>; finish(): void;
  cleanupPaths?: string[];
  view?: JobView;
  viewPromise?: Promise<JobView>;
}
interface Install { state: ToolchainStatus["state"]; progress: ToolchainStatus["progress"]; error: ToolchainStatus["error"]; ready?: Promise<string> }
interface Service { origin: string | null; port: number | null; pluginId?: string; timer?: ReturnType<typeof setInterval>; last?: { pluginId: string; scope: HostedScope; folder: string } }

const MAX_OUTPUT = 64 * 1024;
const MAX_WAIT_MS = 25_000;
const MAX_IMAGES = 4, MAX_IMAGE_BYTES = 2 * 1024 * 1024;
const METHODS = new Set(["jobs.start", "jobs.status", "jobs.cancel", "jobs.list", "toolchain.status", "toolchain.prepare", "services.ensure", "services.status", "projects.list"]);
/** Folders never searched for projects: tools' own (dot folders) and what packages and builds make. */
const SKIP = new Set(["node_modules", "dist", "build", "out", "target", "vendor", "coverage", "__pycache__"]);
const MAX_PROJECTS = 60, MAX_SCAN_DIRS = 3000, MAX_SCAN_DEPTH = 4;
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
/** A service address prints its key (Studio's `?key=`): the host parses it from the raw output, and never returns it. */
export const redact = (text: string) => text.replace(/([?&]key=)[0-9a-f]{16,}/gi, "$1[redacted]");
const deny = (message: string): never => { throw new HostedPluginError("capability_denied", message, { status: 403 }); };
const bad = (message: string): never => { throw new HostedPluginError("invalid_input", message, { status: 400 }); };

/** Verifies an npm `sha512-…` integrity string. */
export function integrityMatches(bytes: Buffer, integrity: string): boolean {
  const m = /^sha512-([A-Za-z0-9+/]+={0,2})$/.exec(integrity);
  return !!m && createHash("sha512").update(bytes).digest("base64") === m[1];
}
const listen = (port: number) => new Promise<number | null>(done => {
  const server = createServer();
  server.once("error", () => done(null));
  server.listen(port, "127.0.0.1", () => { const p = (server.address() as { port: number }).port; server.close(() => done(p)); });
});
/** A loopback port that is free, with the next one free too (Studio serves its film origin on port + 1). */
async function freePortPair(): Promise<number> {
  for (let i = 0; i < 20; i++) {
    const port = await listen(0);
    if (port && port < 65535 && await listen(port + 1)) return port;
  }
  throw new HostedPluginError("service_failed", "No free loopback port for the service");
}

/**
 * Host-run jobs for plugins whose reviewed policy names a toolchain. The plugin never names an executable, an argument
 * string or an absolute path: it names a reviewed command and gives typed input; the host builds argv, picks the
 * folder inside the invocation's workspace, and runs the pinned toolchain with a minimal environment.
 * Not an OS sandbox: the toolchain runs with the person's permissions, like the agent's own shell.
 *
 * Tool calls never wait on a download: until the toolchain is ready, commands fail with `toolchain_not_ready` (and the
 * install starts), while `toolchain.status` reports progress for the plugin's panel.
 */
export class HostedJobRunner {
  private readonly options: JobRunnerOptions;
  private readonly toolchains: ReadonlyMap<string, ToolchainDefinition>;
  private readonly installs = new Map<string, Install>();
  private readonly jobs = new Map<string, Job>();
  /** One per toolchain service, for the whole host (`<toolchain>:<service>`). */
  private readonly services = new Map<string, Service>();
  private loaded: Promise<void>;
  private closed = false;
  constructor(options: JobRunnerOptions) {
    this.options = options; this.toolchains = options.toolchains ?? TOOLCHAINS;
    this.loaded = this.load().catch(() => {});
  }
  handles(method: string): boolean { return METHODS.has(method); }
  /** True while any tracked job is queued or running. */
  hasActiveJobs(): boolean {
    for (const job of this.jobs.values()) {
      if (job.state === "running" || job.state === "queued") return true;
    }
    return false;
  }

  /** Kept service ports, and services a previous host run left running (adopted: Studio still holds the person's edit record). */
  private async load() {
    for (const def of this.toolchains.values()) for (const [name, svc] of Object.entries(def.services)) {
      const key = `${def.id}:${name}`;
      const kept = await readFile(this.servicesFile(def), "utf8").then(t => (JSON.parse(t) as Record<string, { port?: number }>)[name]?.port ?? null, () => null);
      const running = await svc.running(this.home(def)).catch(() => null);
      const port = running ? Number(new URL(running).port) : Number.isSafeInteger(kept) ? kept : null;
      const existing = this.services.get(key);
      if (existing) {
        if (running && !existing.origin) existing.origin = running;
        if (port !== null && (running || !existing.port)) existing.port = port;
      } else {
        this.services.set(key, { origin: running, port });
      }
      if (running && port !== kept) await this.keepPort(def, name, port!);
    }
  }
  private home(def: ToolchainDefinition) { return join(this.options.root, def.id, "home"); }
  private servicesFile(def: ToolchainDefinition) { return join(this.options.root, def.id, "services.json"); }
  private async keepPort(def: ToolchainDefinition, name: string, port: number) {
    await mkdir(join(this.options.root, def.id), { recursive: true, mode: 0o700 });
    const all = await readFile(this.servicesFile(def), "utf8").then(t => JSON.parse(t) as Record<string, unknown>, () => ({}));
    await writeFile(this.servicesFile(def), JSON.stringify({ ...all, [name]: { port } }));
  }

  async call(
    pluginId: string,
    scope: HostedScope,
    method: string,
    raw: unknown,
    pkg?: Pick<HostedPackage, "root" | "resources">,
  ): Promise<unknown> {
    if (this.closed) throw new HostedPluginError("hosted_unavailable", "Jobs are shutting down", { status: 503 });
    await this.loaded;
    const policy = this.options.policy(pluginId) ?? deny("No reviewed jobs policy for this plugin");
    const toolchain = this.toolchains.get(policy.toolchain) ?? deny("Unknown toolchain");
    const input = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    switch (method) {
      case "toolchain.status": return this.status(toolchain);
      case "projects.list": return { projects: await this.projects(toolchain, scope) };
      case "toolchain.prepare": {
        if (toolchain.kind === "system-binary") return this.status(toolchain);
        void this.ready(toolchain).catch(() => {});
        return this.status(toolchain);
      }
      case "jobs.start": {
        const command = typeof input.command === "string" && policy.commands.includes(input.command) ? input.command : deny("Command is not reviewed for this plugin");
        const args = (input.args && typeof input.args === "object" && !Array.isArray(input.args) ? input.args : {}) as Record<string, unknown>;
        const job = await this.start(pluginId, scope, policy, toolchain, command, args, await this.folder(scope, input.folder), pkg);
        return this.wait(job, input.waitMs);
      }
      case "jobs.status": return this.wait(this.own(pluginId, scope, input.jobId), input.waitMs);
      case "jobs.cancel": { const job = this.own(pluginId, scope, input.jobId); this.stop(job, "cancelled"); return this.wait(job, 5000); }
      case "jobs.list": return { jobs: [...this.jobs.values()].filter(j => j.pluginId === pluginId && j.root === scope.cwd).sort((a, b) => b.started - a.started).slice(0, 20)
        .map(j => { const { images: _, ...view } = j.view ?? this.snapshot(j); return { ...view, output: view.output.slice(-2000) }; }) };
      case "services.ensure": {
        const name = typeof input.service === "string" && policy.services.includes(input.service) ? input.service : deny("Service is not reviewed for this plugin");
        return this.ensure(pluginId, scope, toolchain, name, await this.folder(scope, input.folder));
      }
      case "services.status": {
        const name = typeof input.service === "string" && policy.services.includes(input.service) ? input.service : deny("Service is not reviewed for this plugin");
        const s = this.services.get(`${toolchain.id}:${name}`), svc = toolchain.services[name]!;
        return { running: !!s?.origin && await svc.health(s.origin), origin: s?.origin ?? null };
      }
      default: return deny("Unknown jobs method");
    }
  }
  /**
   * Loopback origins a plugin's reviewed frame may embed: its services' kept ports, running or not yet started. A frame
   * cannot reload itself (the host's handshake is one-shot), so the first document already names the port the service
   * will start on: one is picked here and kept.
   */
  frameOrigins(pluginId: string, names?: readonly string[]): string[] {
    const policy = this.options.policy(pluginId), def = policy && this.toolchains.get(policy.toolchain);
    if (!policy || !def) return [];
    return policy.services.filter(n => (!names || names.includes(n)) && def.services[n]).map(n => {
      const key = `${def.id}:${n}`;
      let s = this.services.get(key);
      if (!s) { s = { origin: null, port: null }; this.services.set(key, s); }
      s.pluginId = pluginId;
      if (!s.origin && !s.port) {
        s.port = 20_000 + 2 * Math.floor(Math.random() * 15_000);
        void this.keepPort(def, n, s.port).catch(() => {});
      }
      return s.origin ?? `http://127.0.0.1:${s.port}`;
    });
  }

  private servicePortOf(s: Service): number | null {
    if (s.origin) {
      try {
        const parsed = Number(new URL(s.origin).port);
        if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
      } catch { /* fall through to kept port */ }
    }
    if (typeof s.port === "number" && Number.isSafeInteger(s.port) && s.port >= 1 && s.port <= 65535) {
      return s.port;
    }
    return null;
  }

  /** Host-owned allowlist of kept/running plugin service ports (+ companion `port + 1`) for controlled loopback proxying. */
  allowlistedServicePorts(): HostedServicePortEntry[] {
    const entries: HostedServicePortEntry[] = [];
    for (const [key, s] of this.services) {
      const port = this.servicePortOf(s);
      if (port === null) continue;
      const sepIdx = key.indexOf(":");
      const toolchainId = sepIdx === -1 ? key : key.slice(0, sepIdx);
      const service = sepIdx === -1 ? "" : key.slice(sepIdx + 1);
      let pluginId = s.last?.pluginId ?? s.pluginId;
      if (!pluginId && this.options.pluginIds) {
        for (const candidate of this.options.pluginIds()) {
          const p = this.options.policy(candidate);
          if (p && p.toolchain === toolchainId && p.services.includes(service)) {
            pluginId = candidate;
            break;
          }
        }
      }
      entries.push({
        pluginId: pluginId ?? toolchainId,
        service,
        port,
        ...(port < 65535 ? { companionPort: port + 1 } : {}),
      });
    }
    return entries;
  }

  /** Kept/running service port pairs owned by a specific plugin's reviewed `jobs.services`. */
  servicePortsForPlugin(pluginId: string): Array<{ port: number; companionPort?: number }> {
    const policy = this.options.policy(pluginId);
    const def = policy && this.toolchains.get(policy.toolchain);
    if (!policy || !def) return [];
    const ports: Array<{ port: number; companionPort?: number }> = [];
    for (const name of policy.services) {
      if (!def.services[name]) continue;
      const s = this.services.get(`${def.id}:${name}`);
      if (!s) continue;
      const port = this.servicePortOf(s);
      if (port === null) continue;
      ports.push({ port, ...(port < 65535 ? { companionPort: port + 1 } : {}) });
    }
    return ports;
  }

  /**
   * The toolchain's projects inside the invocation's workspace, newest first: breadth-first, at most four levels down,
   * never into dot folders, package or build output, or through a symlink; bounded in folders read and results.
   */
  private async projects(def: ToolchainDefinition, scope: HostedScope) {
    const spec = def.projects;
    if (!spec) return [];
    const root = await realpath(scope.cwd);
    const { readdir, lstat } = await import("node:fs/promises");
    const found: { folder: string; modifiedMs: number }[] = [];
    let queue = [root], scanned = 0;
    for (let depth = 0; depth <= MAX_SCAN_DEPTH && queue.length && found.length < MAX_PROJECTS; depth++) {
      const next: string[] = [];
      for (const dir of queue) {
        if (++scanned > MAX_SCAN_DIRS || found.length >= MAX_PROJECTS) break;
        const marker = await lstat(join(dir, spec.marker)).catch(() => null);
        if (marker?.isFile()) { found.push({ folder: dir, modifiedMs: marker.mtimeMs }); continue; }
        const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const e of entries) if (e.isDirectory() && !e.isSymbolicLink() && !e.name.startsWith(".") && !SKIP.has(e.name)) next.push(join(dir, e.name));
      }
      queue = next;
    }
    found.sort((a, b) => b.modifiedMs - a.modifiedMs);
    return Promise.all(found.map(async p => {
      const d = await spec.describe(p.folder).catch(() => ({} as Awaited<ReturnType<typeof spec.describe>>));
      return { folder: relative(root, p.folder) || ".", name: p.folder === root ? basename(root) : basename(p.folder), modifiedMs: Math.round(p.modifiedMs),
        ...(d.durationS !== undefined ? { durationS: d.durationS } : {}), ...(d.width ? { width: d.width, height: d.height } : {}), ...(d.clips !== undefined ? { clips: d.clips } : {}),
        ...(d.poster ? { poster: `data:image/jpeg;base64,${d.poster.toString("base64")}` } : {}) };
    }));
  }
  /** A folder inside the invocation's workspace (never one the plugin names absolutely); missing levels are made. */
  private async folder(scope: HostedScope, value: unknown): Promise<string> {
    const root = await realpath(scope.cwd);
    if (value === undefined || value === "" || value === ".") return root;
    if (typeof value !== "string" || value.length > 512 || isAbsolute(value) || value.includes("\\") || value.includes("\0") || value.split("/").some(p => p === ".." || p.startsWith("."))) bad("Use a workspace-relative folder");
    const target = resolve(root, value as string);
    try { const real = await realpath(target); if (real !== root && !real.startsWith(root + sep)) bad("Folder escapes the workspace"); return real; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // The nearest folder that exists (through any symlink) must be inside the workspace; the rest is made new.
      let existing = dirname(target);
      for (;;) {
        try { existing = await realpath(existing); break; }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== "ENOENT" || existing === root) throw e; existing = dirname(existing); }
      }
      if (existing !== root && !existing.startsWith(root + sep)) bad("Folder escapes the workspace");
      await mkdir(target, { recursive: true });
      const made = await realpath(target);
      if (!made.startsWith(root + sep)) bad("Folder escapes the workspace");
      return made;
    }
  }
  private own(pluginId: string, scope: HostedScope, id: unknown): Job {
    const job = typeof id === "string" ? this.jobs.get(id) : undefined;
    if (!job || job.pluginId !== pluginId || job.root !== scope.cwd) throw new HostedPluginError("not_found", "No such job", { status: 404 });
    return job;
  }

  // ── install ─────────────────────────────────────────────────────────────────────────────────────
  private digest(def: ToolchainDefinition) { return createHash("sha256").update(JSON.stringify([def.packages, def.prepare, ...(def.adapt ? [def.adapt.revision] : [])])).digest("hex").slice(0, 16); }
  private record(def: ToolchainDefinition): Install {
    let r = this.installs.get(def.id);
    if (!r) { r = { state: "missing", progress: null, error: null }; this.installs.set(def.id, r); }
    return r;
  }
  private compareSemver(a: readonly [number, number, number], b: readonly [number, number, number]): number {
    for (let i = 0; i < 3; i++) {
      if (a[i]! !== b[i]!) return a[i]! - b[i]!;
    }
    return 0;
  }
  private async resolveSystemBinaryPath(def: ToolchainDefinition): Promise<string | null> {
    const bin = def.binary;
    if (!bin) return null;
    if (this.options.systemBinaries && Object.hasOwn(this.options.systemBinaries, def.id)) {
      const override = this.options.systemBinaries[def.id];
      if (!override) return null;
      try {
        await access(override, constants.X_OK);
        if ((await stat(override)).isFile()) return override;
      } catch {
        return null;
      }
      return null;
    }
    try {
      return await this.executable(def, bin.executable);
    } catch {
      /* check platform candidates */
    }
    const candidates = bin.candidates?.[process.platform] ?? [];
    for (const file of candidates) {
      if (!file || !isAbsolute(file)) continue;
      try {
        await access(file, constants.X_OK);
        if ((await stat(file)).isFile()) return file;
      } catch {
        /* next candidate */
      }
    }
    return null;
  }
  private async probeSystemBinary(def: ToolchainDefinition): Promise<{
    executable: string | null;
    version: string | null;
    parsedVersion: readonly [number, number, number] | null;
    versionError: { code: string; message: string } | null;
  }> {
    const bin = def.binary;
    if (!bin) return { executable: null, version: null, parsedVersion: null, versionError: { code: "toolchain_invalid", message: "Missing system binary configuration" } };
    const executable = await this.resolveSystemBinaryPath(def);
    if (!executable) return { executable: null, version: null, parsedVersion: null, versionError: null };
    if (!bin.versionArgs?.length) return { executable, version: null, parsedVersion: null, versionError: null };
    const out = await new Promise<{ code: number | null; text: string }>(done => {
      let text = "";
      const child = spawn(executable, [...bin.versionArgs!], { stdio: ["ignore", "pipe", "pipe"], env: { PATH: process.env.PATH ?? "" }, windowsHide: true });
      const add = (c: Buffer) => { text = (text + c.toString("utf8")).slice(-8192); };
      child.stdout?.on("data", add);
      child.stderr?.on("data", add);
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 10_000);
      child.once("exit", code => { clearTimeout(timer); done({ code, text }); });
      child.once("error", err => { clearTimeout(timer); done({ code: null, text: err.message }); });
    });
    if (out.code !== 0) {
      return {
        executable,
        version: null,
        parsedVersion: null,
        versionError: { code: "toolchain_probe_failed", message: `${def.id} failed version probe (exit ${out.code ?? "error"}): ${out.text.replace(ANSI, "").trim().slice(0, 300)}` },
      };
    }
    const parsed = bin.parseVersion ? bin.parseVersion(out.text) : null;
    const version = parsed ? parsed.join(".") : null;
    if (bin.minVersion) {
      if (!parsed) {
        return {
          executable,
          version: null,
          parsedVersion: null,
          versionError: { code: "toolchain_version_unsupported", message: `Could not parse ${def.id} version (requires >= ${bin.minVersion.join(".")}).` },
        };
      }
      if (this.compareSemver(parsed, bin.minVersion) < 0) {
        return {
          executable,
          version,
          parsedVersion: parsed,
          versionError: { code: "toolchain_version_unsupported", message: `${def.id} ${version} is unsupported; requires ${bin.minVersion.join(".")} or newer (${def.systemHelp}).` },
        };
      }
    }
    return { executable, version, parsedVersion: parsed, versionError: null };
  }
  private async resolvePolicyScripts(
    pluginId: string,
    policy: JobsPolicy,
    pkg?: Pick<HostedPackage, "root" | "resources">,
  ): Promise<{ resolved: ReadonlyMap<string, string>; missing: ReadonlyMap<string, HostedPluginError> }> {
    const resolved = new Map<string, string>();
    const missing = new Map<string, HostedPluginError>();
    const entries = Object.entries(policy.scripts ?? {});
    if (!entries.length) return { resolved, missing };
    for (const [key, relPath] of entries) {
      if (this.options.resolveScript) {
        resolved.set(key, await this.options.resolveScript(pluginId, relPath));
        continue;
      }
      if (!pkg) {
        missing.set(key, new HostedPluginError("capability_denied", `Verified package context is required to run reviewed script "${key}"`, { status: 403 }));
        continue;
      }
      const normalized = relPath.startsWith("./") ? relPath.slice(2) : relPath;
      const item = pkg.resources.get(normalized);
      if (!item) {
        missing.set(key, new HostedPluginError("capability_denied", `Reviewed script "${normalized}" is missing from verified package resources`, { status: 403 }));
        continue;
      }
      const bytes = await regularFile(pkg.root, normalized, Math.min(item.bytes, RESOURCE_LIMITS.other));
      if (bytes.length !== item.bytes || sha256(bytes) !== item.sha256) {
        throw new HostedPluginError("resource_changed", `Reviewed script "${normalized}" failed integrity verification`, { status: 403 });
      }
      resolved.set(key, resolve(pkg.root, normalized));
    }
    return { resolved, missing };
  }
  private async status(def: ToolchainDefinition): Promise<ToolchainStatus> {
    if (def.kind === "system-binary") {
      const probed = await this.probeSystemBinary(def);
      const missing: string[] = [];
      if (!probed.executable && def.binary) missing.push(def.binary.executable);
      for (const name of def.system) await this.executable(def, name).catch(() => missing.push(name));
      if (!probed.executable) {
        return { toolchain: def.id, state: "missing", progress: null, missing, error: null, version: null, help: def.systemHelp };
      }
      if (probed.versionError) {
        return { toolchain: def.id, state: "error", progress: null, missing, error: probed.versionError, version: probed.version, help: def.systemHelp };
      }
      return { toolchain: def.id, state: missing.length ? "missing" : "ready", progress: null, missing, error: null, version: probed.version, help: def.systemHelp };
    }
    const r = this.record(def);
    if (r.state === "missing" && await this.installed(def)) r.state = "ready";
    const missing: string[] = [];
    for (const name of def.system) await this.executable(def, name).catch(() => missing.push(name));
    return { toolchain: def.id, state: r.state, progress: r.state === "installing" ? r.progress : null, missing, error: r.error };
  }
  private async installed(def: ToolchainDefinition) {
    return readFile(join(this.options.root, def.id, this.digest(def), "installed.json"), "utf8").then(t => t === JSON.stringify(def.packages), () => false);
  }
  /** Installs (once) the pinned packages under root/<id>/<digest>/node_modules from integrity-checked tarballs, then runs the prepare steps. */
  private ready(def: ToolchainDefinition): Promise<string> {
    const r = this.record(def);
    if (r.ready) return r.ready;
    r.ready = (async () => {
      const base = join(this.options.root, def.id), final = join(base, this.digest(def));
      if (!await this.installed(def)) {
        r.state = "installing"; r.error = null;
        await mkdir(base, { recursive: true, mode: 0o700 });
        const temp = await mkdtemp(join(base, ".install-"));
        try {
          for (const pkg of def.packages) {
            r.progress = { receivedBytes: 0, totalBytes: null, package: `${pkg.name}@${pkg.version}` };
            const bytes = await this.fetchTarball(def, pkg, (received, total) => { r.progress = { receivedBytes: received, totalBytes: total, package: `${pkg.name}@${pkg.version}` }; });
            if (!integrityMatches(bytes, pkg.integrity)) throw new HostedPluginError("toolchain_integrity", `${pkg.name}@${pkg.version} does not match its pinned integrity`);
            await extractHostedArchive(bytes, join(temp, "node_modules", pkg.name));
          }
          await def.adapt?.install(join(temp, "node_modules"));
          for (const step of def.prepare) {
            r.progress = { receivedBytes: 0, totalBytes: null, package: step.label };
            await this.runPrepare(def, join(temp, "node_modules"), step);
          }
          await writeFile(join(temp, "installed.json"), JSON.stringify(def.packages));
          await rm(final, { recursive: true, force: true });
          await rename(temp, final);
        } catch (error) { await rm(temp, { recursive: true, force: true }); throw error; }
      }
      r.state = "ready"; r.progress = null;
      return join(final, "node_modules");
    })();
    r.ready.catch(error => {
      r.ready = undefined; r.state = "error"; r.progress = null;
      r.error = { code: (error as { code?: string }).code ?? "toolchain_failed", message: String((error as Error).message ?? error).slice(0, 2000) };
    });
    return r.ready;
  }
  private async runPrepare(def: ToolchainDefinition, modules: string, step: ToolchainPrepare) {
    const env = await this.env(def);
    let output = "";
    const code = await new Promise<number | null>((done, fail) => {
      const child = spawn(process.execPath, [join(modules, step.entry), ...step.args], { cwd: this.home(def), env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const add = (c: Buffer) => { output = (output + c.toString("utf8")).slice(-8000); };
      child.stdout!.on("data", add); child.stderr!.on("data", add);
      const timer = setTimeout(() => child.kill("SIGKILL"), step.maxRunMs);
      child.once("exit", c => { clearTimeout(timer); done(c); }).once("error", fail);
    });
    if (code !== 0) throw new HostedPluginError("toolchain_prepare", `${step.label} could not be installed: ${output.replace(ANSI, "").slice(-1200)}`);
  }
  private async fetchTarball(def: ToolchainDefinition, pkg: ToolchainPackage, progress: (received: number, total: number | null) => void): Promise<Buffer> {
    if (this.options.tarball) return this.options.tarball(pkg, progress);
    if (this.options.tarballDir) {
      const local = await readFile(join(this.options.tarballDir, `${pkg.name.replace(/^@/, "").replace("/", "-")}-${pkg.version}.tgz`)).catch(() => null);
      if (local) return local;
    }
    const official = new URL(pkg.tarball);
    if (official.protocol !== "https:" || official.hostname !== "registry.npmjs.org") throw new HostedPluginError("toolchain_source", "Toolchains come from registry.npmjs.org (or a configured mirror) only");
    const url = this.options.registry ? new URL(official.pathname, this.options.registry) : official;
    if (url.protocol !== "https:") throw new HostedPluginError("toolchain_source", "A toolchain registry must use https");
    // Resumable: a partial download is kept and continued with a Range request after a stall or a restart.
    const part = join(this.options.root, def.id, ".downloads", basename(official.pathname) + ".part");
    await mkdir(dirname(part), { recursive: true, mode: 0o700 });
    for (let attempt = 0; ; attempt++) {
      const have = await stat(part).then(s => s.size, () => 0);
      try {
        const controller = new AbortController();
        let idle = setTimeout(() => controller.abort(), this.options.idleMs ?? 60_000);
        const response = await (this.options.fetch ?? fetch)(url, { redirect: "follow", signal: controller.signal, headers: have ? { Range: `bytes=${have}-` } : {} });
        if (!response.ok || !response.body) throw new HostedPluginError("toolchain_download", `Could not download ${pkg.name}@${pkg.version} (${response.status})`, { status: 502 });
        const resumed = response.status === 206;
        const length = Number(response.headers.get("content-length")) || null;
        const total = length === null ? null : length + (resumed ? have : 0);
        const file = await open(part, resumed ? "a" : "w");
        let received = resumed ? have : 0;
        try {
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            clearTimeout(idle); idle = setTimeout(() => controller.abort(), this.options.idleMs ?? 60_000);
            received += chunk.byteLength;
            if (received > MAX_ARCHIVE_BYTES) throw new HostedPluginError("toolchain_download", "Toolchain archive exceeds limit");
            await file.write(chunk);
            progress(received, total);
          }
        } finally { clearTimeout(idle); await file.close(); }
        const bytes = await readFile(part);
        await rm(part, { force: true });
        return bytes;
      } catch (error) {
        if (attempt >= 4 || (error as { code?: string }).code === "toolchain_download" && /exceeds/.test(String((error as Error).message))) throw error;
        await new Promise(r => setTimeout(r, 1000 * (attempt + 1)));
      }
    }
  }
  private async executable(def: ToolchainDefinition, name: string): Promise<string> {
    const dirs = [...(process.env.PATH ?? "").split(delimiter), ...(this.options.searchPath ?? (process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]))];
    for (const dir of dirs) {
      if (!dir || !isAbsolute(dir)) continue;
      const file = join(dir, process.platform === "win32" ? `${name}.exe` : name);
      try { await access(file, constants.X_OK); if ((await stat(file)).isFile()) return file; } catch { /* next */ }
    }
    throw new HostedPluginError("toolchain_missing", `${name} was not found on this computer (${def.systemHelp}).`, { status: 412 });
  }
  private async env(def: ToolchainDefinition): Promise<NodeJS.ProcessEnv> {
    const system = await Promise.all(def.system.map(name => this.executable(def, name)));
    const home = this.home(def);
    await mkdir(home, { recursive: true, mode: 0o700 });
    const env: NodeJS.ProcessEnv = {};
    // Like the plugin worker: no PI_*, tokens, NODE_OPTIONS or npm configuration reach the toolchain.
    for (const key of ["HOME", "USERPROFILE", "LANG", "LC_ALL", "TZ", "TMPDIR", "TMP", "TEMP", "SystemRoot", "WINDIR", "LOCALAPPDATA", "XDG_DATA_HOME", "XDG_CACHE_HOME"]) if (process.env[key]) env[key] = process.env[key];
    env.PATH = [...new Set([...system.map(dirname), dirname(process.execPath), ...(process.platform === "win32" ? [] : ["/usr/bin", "/bin"])])].join(delimiter);
    if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = "1";
    Object.assign(env, def.env(home, { downloadHost: this.options.browserDownloadHost }));
    // Every command may start the service (OpenFilm opens a project in Studio first): always on the host's kept port.
    for (const [name, svc] of Object.entries(def.services)) {
      const key = `${def.id}:${name}`;
      let s = this.services.get(key);
      if (!s) { s = { origin: null, port: null }; this.services.set(key, s); }
      // Not running and its kept port taken by something else meanwhile: another pair (the next frame CSP names it).
      if (!s.port || !s.origin && !(await svc.running(this.home(def)).catch(() => null)) && !(await listen(s.port) && await listen(s.port + 1))) {
        s.port = await freePortPair(); await this.keepPort(def, name, s.port);
      }
      env[svc.portEnv] = String(s.port);
    }
    return env;
  }
  private async environment(def: ToolchainDefinition): Promise<{ executable: string; prefixArgs: string[]; env: NodeJS.ProcessEnv }> {
    if (def.kind === "system-binary") {
      const probed = await this.probeSystemBinary(def);
      if (!probed.executable) {
        throw new HostedPluginError("toolchain_missing", `${def.binary?.executable ?? def.id} was not found on this computer (${def.systemHelp}).`, { status: 412 });
      }
      if (probed.versionError) {
        throw new HostedPluginError(probed.versionError.code, probed.versionError.message, { status: 412 });
      }
      const env = await this.env(def);
      const binDir = dirname(probed.executable);
      env.PATH = [...new Set([binDir, ...(env.PATH ? env.PATH.split(delimiter) : []), ...(process.platform === "win32" ? [] : ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"])])].join(delimiter);
      return { executable: probed.executable, prefixArgs: [], env };
    }
    const [major, minor] = process.versions.node.split(".").map(Number) as [number, number];
    if (major < def.node[0] || major === def.node[0] && minor < def.node[1]) throw new HostedPluginError("toolchain_missing", `${def.id} needs Node ${def.node.join(".")} or newer; the host runs ${process.versions.node}`, { status: 412 });
    const r = this.record(def);
    if (r.state !== "ready" && !await this.installed(def)) {
      void this.ready(def).catch(() => {});
      const status = await this.status(def);
      if (status.state === "error") throw new HostedPluginError(status.error!.code, status.error!.message, { status: 502 });
      throw new HostedPluginError("toolchain_not_ready", `${def.id} is being installed${status.progress ? ` (${status.progress.package}: ${Math.round(status.progress.receivedBytes / 1048576)} MB${status.progress.totalBytes ? ` of ${Math.round(status.progress.totalBytes / 1048576)} MB` : ""})` : ""}; try again shortly`, { status: 409 });
    }
    const modules = await this.ready(def);
    return { executable: process.execPath, prefixArgs: [join(modules, def.entry)], env: await this.env(def) };
  }

  // ── jobs ────────────────────────────────────────────────────────────────────────────────────────
  private async start(
    pluginId: string,
    scope: HostedScope,
    policy: JobsPolicy,
    def: ToolchainDefinition,
    command: string,
    args: Record<string, unknown>,
    folder: string,
    pkg?: Pick<HostedPackage, "root" | "resources">,
  ): Promise<Job> {
    const spec = def.commands[command] ?? deny("Unknown command");
    const { resolved: verifiedScripts, missing: missingScripts } = await this.resolvePolicyScripts(pluginId, policy, pkg);
    const cmdCtx: ToolchainCommandContext = {
      script: (key: string) => {
        const resolvedPath = verifiedScripts.get(key);
        if (resolvedPath) return resolvedPath;
        const missingError = missingScripts.get(key);
        if (missingError) throw missingError;
        return deny(`Script "${key}" is not reviewed for this plugin`);
      },
    };
    const argv = spec.argv(args, cmdCtx);
    const cleanupPaths = spec.cleanup?.(args) ?? [];
    const running = [...this.jobs.values()].filter(j => j.pluginId === pluginId && j.command === command && j.state === "running").length;
    if (running >= spec.concurrency) throw new HostedPluginError("job_busy", `A ${command} job is already running`, { status: 409 });
    const { executable, prefixArgs, env } = await this.environment(def);
    // Studio merges an outside write with the person's edits when it settles the project: before anything reads it.
    for (const svc of Object.values(def.services)) await svc.settle(this.home(def), folder);
    let finish!: () => void;
    const done = new Promise<void>(r => { finish = r; });
    const started = Date.now();
    const job: Job = { id: randomUUID(), pluginId, root: scope.cwd, folder, command, state: "running", exitCode: null, output: "", started, ended: null, lastActivityAt: started, child: null, done, finish, cleanupPaths };
    this.jobs.set(job.id, job);
    const child = spawn(executable, [...prefixArgs, ...argv], { cwd: folder, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32", windowsHide: true });
    job.child = child;
    const append = (chunk: Buffer) => {
      job.lastActivityAt = Date.now();
      job.output = (job.output + chunk.toString("utf8").replace(ANSI, "")).slice(-MAX_OUTPUT);
    };
    child.stdout!.on("data", append); child.stderr!.on("data", append);
    const timer = setTimeout(() => this.stop(job, "timed_out"), spec.maxRunMs);
    const end = (code: number | null) => {
      clearTimeout(timer);
      if (job.ended !== null) return;
      job.ended = Date.now(); job.lastActivityAt = job.ended; job.exitCode = code;
      if (job.state === "running") job.state = code === 0 ? "done" : "failed";
      // A service the command started keeps our pipes open: never wait for them to close.
      setTimeout(() => { child.stdout?.destroy(); child.stderr?.destroy(); job.finish(); }, 50);
    };
    child.once("exit", code => end(code));
    child.once("error", error => { append(Buffer.from(`\n${error.message}\n`)); end(null); });
    // Finalize outputs & ephemeral cleanup once terminated; forget finished jobs after an hour.
    void done.then(() => {
      void this.finishJob(job).catch(() => {});
      setTimeout(() => this.jobs.delete(job.id), 60 * 60_000).unref();
    });
    return job;
  }
  private stop(job: Job, state: JobState) {
    if (job.state !== "running" || !job.child?.pid) return;
    job.state = state;
    const signal = (s: NodeJS.Signals) => { try { if (process.platform === "win32") job.child!.kill(s); else process.kill(-job.child!.pid!, s); } catch { /* gone */ } };
    signal("SIGTERM");
    setTimeout(() => { if (job.ended === null) signal("SIGKILL"); }, 5000).unref();
  }
  private async wait(job: Job, waitMs: unknown): Promise<JobView> {
    const ms = typeof waitMs === "number" && Number.isFinite(waitMs) ? Math.min(Math.max(waitMs, 0), MAX_WAIT_MS) : 0;
    if (job.state === "running" && ms) await Promise.race([job.done, new Promise(r => setTimeout(r, ms))]);
    if (job.state !== "running" && job.ended !== null) {
      return this.finishJob(job);
    }
    return this.snapshot(job);
  }
  private finishJob(job: Job): Promise<JobView> {
    if (job.view) return Promise.resolve(job.view);
    if (!job.viewPromise) {
      job.viewPromise = this.finished(job).then(view => {
        job.view = view;
        return view;
      });
    }
    return job.viewPromise;
  }
  private snapshot(job: Job): JobView {
    const lines = job.output.split(/\r?\n|\r/).map(l => l.trim()).filter(Boolean);
    const def = this.toolchains.get(this.options.policy(job.pluginId)?.toolchain ?? "");
    const customProgress = def?.commands[job.command]?.progress;
    let progress: string | null = null;
    if (customProgress) {
      for (let idx = lines.length - 1; idx >= 0; idx--) {
        const hit = customProgress(lines[idx]!);
        if (hit) { progress = hit; break; }
      }
    }
    if (!progress) {
      progress = [...lines].reverse().find(l => /\d+\/\d+ frames|left$/.test(l)) ?? null;
    }
    return { jobId: job.id, command: job.command, state: job.state, exitCode: job.exitCode, output: redact(job.output), progress, elapsedMs: (job.ended ?? Date.now()) - job.started, heartbeatAt: job.lastActivityAt, folder: relative(job.root, job.folder) || "." };
  }
  /** What the finished command reports: images read back (bounded, re-encoded smaller when needed), files as workspace paths. */
  private async finished(job: Job): Promise<JobView> {
    const view = this.snapshot(job);
    const def = this.toolchains.get(this.options.policy(job.pluginId)?.toolchain ?? "");
    const outputs = def?.commands[job.command]?.outputs?.(job.output);
    const inside = async (path: string) => {
      try { const real = await realpath(resolve(job.folder, path)); return real.startsWith(job.root + sep) ? real : null; } catch { return null; }
    };
    const cleanupSet = new Set<string>();
    for (const rel of job.cleanupPaths ?? []) {
      const real = await inside(rel);
      if (real) cleanupSet.add(real);
    }
    try {
      if (def && outputs && job.state === "done") {
        view.images = [];
        for (const path of outputs.images.slice(-MAX_IMAGES)) {
          const real = await inside(path);
          if (!real) continue;
          let bytes: Buffer = await readFile(real), mimeType = "image/png";
          if (bytes.length > MAX_IMAGE_BYTES) {
            const shrunk = await this.smaller(def, real).catch(() => null);
            if (shrunk) { bytes = shrunk; mimeType = "image/jpeg"; }
          }
          if (bytes.length <= MAX_IMAGE_BYTES) view.images.push({ path: relative(job.root, real), mimeType, data: bytes.toString("base64") });
        }
        view.files = [];
        for (const path of outputs.files) {
          const real = await inside(path);
          if (real && !cleanupSet.has(real)) view.files.push(relative(job.root, real));
        }
      }
    } finally {
      for (const target of cleanupSet) {
        await rm(target, { force: true }).catch(() => {});
      }
    }
    return view;
  }
  private async smaller(def: ToolchainDefinition, file: string): Promise<Buffer> {
    const ffmpeg = await this.executable(def, "ffmpeg"), dir = await mkdtemp(join(tmpdir(), "pi-job-image-")), out = join(dir, "sheet.jpg");
    try {
      await new Promise<void>((ok, fail) => spawn(ffmpeg, ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", file, "-vf", "scale='min(1600,iw)':-2", "-q:v", "4", out], { stdio: "ignore", env: {} })
        .once("exit", code => code === 0 ? ok() : fail(new Error("ffmpeg could not shrink the image"))).once("error", fail));
      return await readFile(out);
    } finally { await rm(dir, { recursive: true, force: true }); }
  }

  // ── services ────────────────────────────────────────────────────────────────────────────────────
  /** Starts (or reuses) the toolchain's service for a folder, on the host's kept port, and keeps it alive while the host runs. */
  private async ensure(pluginId: string, scope: HostedScope, def: ToolchainDefinition, name: string, folder: string) {
    const svc: ToolchainService = def.services[name] ?? deny("Unknown service");
    const policy = this.options.policy(pluginId) ?? deny("No reviewed jobs policy for this plugin");
    const key = `${def.id}:${name}`;
    const root = await realpath(scope.cwd);
    const job = await this.start(pluginId, scope, policy, def, svc.start, { folder: relative(root, folder) || "." }, root);
    const view = await this.wait(job, MAX_WAIT_MS);
    const address = svc.address(job.output);
    const service = this.services.get(key)!;
    if (view.state !== "done" || !address || !await svc.health(address.origin)) throw new HostedPluginError("service_failed", `Could not start ${name}: ${view.output.slice(-600)}`, { status: 502 });
    service.origin = address.origin;
    // The kept port was taken by something else: the service chose another; keep that one for the next frame CSP.
    const port = Number(new URL(address.origin).port);
    if (port !== service.port) { service.port = port; await this.keepPort(def, name, port); }
    service.pluginId = pluginId;
    service.last = { pluginId, scope, folder };
    // Keep-alive: the person's edits are protected only while Studio runs (it merges agent writes in memory).
    if (!service.timer) {
      service.timer = setInterval(() => void (async () => {
        const s = this.services.get(key);
        if (this.closed || !s?.last || s.origin && await svc.health(s.origin)) return;
        try { await this.ensure(s.last.pluginId, s.last.scope, def, name, s.last.folder); } catch { /* reported on the next ensure */ }
      })(), this.options.keepAliveMs ?? 30_000);
      service.timer.unref?.();
    }
    return { origin: address.origin, url: address.url, folder: relative(root, folder) || ".", output: view.output.slice(-2000) };
  }

  /** Host shutdown: stop running jobs and the services the host runs. */
  async dispose(): Promise<void> {
    this.closed = true;
    await this.loaded;
    for (const job of this.jobs.values()) this.stop(job, "cancelled");
    for (const def of this.toolchains.values()) for (const [name, svc] of Object.entries(def.services)) {
      const s = this.services.get(`${def.id}:${name}`);
      if (s?.timer) clearInterval(s.timer);
      if (s?.origin || await svc.running(this.home(def)).catch(() => null)) await svc.stop(this.home(def));
    }
    this.services.clear();
    await Promise.all([...this.jobs.values()].map(j => Promise.race([j.done, new Promise(r => setTimeout(r, 6000))])));
  }
}
type ToolchainPrepare = ToolchainDefinition["prepare"][number];
