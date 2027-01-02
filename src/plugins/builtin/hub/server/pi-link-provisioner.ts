import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, chmod, lstat, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { promisify } from "node:util";
import type { HubProvisionStatus } from "../contract/types.ts";
import { validateHubUrl } from "./auth-controller.ts";
import { resolveHubDir } from "./state-store.ts";

const execFileAsync = promisify(execFile);
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;
const MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;
const MAX_MIRROR_URLS = 5;
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const DEFAULT_STALL_TIMEOUT_MS = 45_000;
const DEFAULT_MAX_DOWNLOAD_MS = 10 * 60_000;
const DEFAULT_SLOW_FALLBACK_WINDOW_MS = 8_000;
export const DEFAULT_MIN_FALLBACK_BYTES_PER_SEC = 200 * 1024;
const VERSION_CHECK_TIMEOUT_MS = 3_000;
const MANIFEST_CHECK_TIMEOUT_MS = 5_000;
const PI_LINK_VERSION_RE = /^(?:pi-link\s+)?v?(\d+\.\d+\.\d+)$/i;
const SEMVER_TRIPLET_RE = /^v?(\d+)\.(\d+)\.(\d+)$/i;

class ArchiveIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArchiveIntegrityError";
  }
}

export class UnsupportedPlatformError extends Error {
  readonly platform: string;
  constructor(platform: string) {
    super(`Unsupported platform for pi-link binary: ${platform}`);
    this.name = "UnsupportedPlatformError";
    this.platform = platform;
  }
}

export interface BinaryResolution {
  path: string;
  source: "env" | "bundled" | "cache";
  version: string | null;
  upgraded?: boolean;
}

export interface PiLinkManifestPlatformEntry {
  url: string;
  mirrors?: string[];
  sha256: string;
  size: number;
}

export interface PiLinkManifest {
  version: string;
  platforms: Record<string, PiLinkManifestPlatformEntry>;
}

export interface PiLinkProvisionerOptions {
  hubDir?: string;
  env?: NodeJS.ProcessEnv;
  bundledBinaryPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  fetchImpl?: typeof fetch;
  requestTimeoutMs?: number;
  stallTimeoutMs?: number;
  maxDownloadMs?: number;
  slowFallbackWindowMs?: number;
  minFallbackBytesPerSec?: number;
}

export function platformKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`;
}

export function piLinkBinaryName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "pi-link.exe" : "pi-link";
}

export function parsePiLinkVersion(stdout: string): string | null {
  const firstLine = stdout.trim().split(/\r?\n/, 1)[0]?.trim() ?? "";
  const match = PI_LINK_VERSION_RE.exec(firstLine);
  return match?.[1] ?? null;
}

function parseSemverTriplet(value: string): [number, number, number] | null {
  const match = SEMVER_TRIPLET_RE.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
  const left = parseSemverTriplet(a);
  const right = parseSemverTriplet(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function isExecutableFile(filePath: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function parseManifest(raw: unknown): PiLinkManifest {
  if (!isRecord(raw) || typeof raw.version !== "string" || !isRecord(raw.platforms)) {
    throw new Error("Invalid pi-link manifest JSON");
  }
  const platforms: Record<string, PiLinkManifestPlatformEntry> = {};
  for (const [key, entry] of Object.entries(raw.platforms)) {
    if (!isRecord(entry) || typeof entry.url !== "string" || typeof entry.sha256 !== "string" || typeof entry.size !== "number") {
      throw new Error(`Invalid pi-link manifest entry for ${key}`);
    }
    if (!SHA256_HEX_RE.test(entry.sha256)) {
      throw new Error(`Invalid pi-link manifest SHA256 for ${key}`);
    }
    if (!Number.isFinite(entry.size) || entry.size <= 0 || entry.size > MAX_ARCHIVE_BYTES) {
      throw new Error(`Invalid pi-link manifest archive size for ${key}`);
    }
    const primaryUrl = validateHubUrl(entry.url);
    const mirrors: string[] = [];
    if (entry.mirrors !== undefined) {
      if (!Array.isArray(entry.mirrors)) {
        throw new Error(`Invalid pi-link manifest mirrors for ${key}`);
      }
      for (const rawMirror of entry.mirrors.slice(0, MAX_MIRROR_URLS)) {
        if (typeof rawMirror !== "string") {
          throw new Error(`Invalid pi-link manifest mirror URL for ${key}`);
        }
        const safeMirror = validateHubUrl(rawMirror);
        if (safeMirror !== primaryUrl && !mirrors.includes(safeMirror)) {
          mirrors.push(safeMirror);
        }
      }
    }
    platforms[key] = {
      url: primaryUrl,
      ...(mirrors.length > 0 ? { mirrors } : {}),
      sha256: entry.sha256.toLowerCase(),
      size: entry.size,
    };
  }
  return { version: raw.version, platforms };
}

function status(
  state: HubProvisionStatus["state"],
  overrides: Partial<Omit<HubProvisionStatus, "state">> = {},
): HubProvisionStatus {
  return {
    state,
    progressPercent: overrides.progressPercent ?? null,
    version: overrides.version ?? null,
    binaryPath: overrides.binaryPath ?? null,
    error: overrides.error ?? null,
  };
}

function sha256Matches(actualHex: string, expectedHex: string): boolean {
  const actualBuf = Buffer.from(actualHex.toLowerCase(), "hex");
  const expectedBuf = Buffer.from(expectedHex.toLowerCase(), "hex");
  return actualBuf.length === 32 && expectedBuf.length === 32 && timingSafeEqual(actualBuf, expectedBuf);
}

export class PiLinkProvisioner {
  private readonly hubDir: string;
  private readonly binDir: string;
  private readonly binaryName: string;
  private readonly cacheBinaryPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly bundledBinaryPath?: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private readonly stallTimeoutMs: number;
  private readonly maxDownloadMs: number;
  private readonly slowFallbackWindowMs: number;
  private readonly minFallbackBytesPerSec: number;
  private inFlight: Promise<BinaryResolution> | null = null;

  constructor(options: PiLinkProvisionerOptions = {}) {
    this.env = options.env ?? process.env;
    this.hubDir = options.hubDir ?? resolveHubDir(this.env);
    this.binDir = join(this.hubDir, "bin");
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.binaryName = piLinkBinaryName(this.platform);
    this.cacheBinaryPath = join(this.binDir, this.binaryName);
    this.bundledBinaryPath = options.bundledBinaryPath;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.stallTimeoutMs = options.stallTimeoutMs ?? Math.min(this.requestTimeoutMs, DEFAULT_STALL_TIMEOUT_MS);
    this.maxDownloadMs = options.maxDownloadMs ?? Math.max(this.requestTimeoutMs, DEFAULT_MAX_DOWNLOAD_MS);
    this.slowFallbackWindowMs = options.slowFallbackWindowMs ?? DEFAULT_SLOW_FALLBACK_WINDOW_MS;
    this.minFallbackBytesPerSec = options.minFallbackBytesPerSec ?? DEFAULT_MIN_FALLBACK_BYTES_PER_SEC;
  }

  async resolveExistingBinary(): Promise<BinaryResolution | null> {
    const envBin = this.env.PI_LINK_BIN?.trim();
    if (envBin && await isExecutableFile(envBin, this.platform)) {
      return { path: envBin, source: "env", version: null };
    }
    if (this.bundledBinaryPath && await isExecutableFile(this.bundledBinaryPath, this.platform)) {
      return { path: this.bundledBinaryPath, source: "bundled", version: null };
    }
    if (await isExecutableFile(this.cacheBinaryPath, this.platform)) {
      return { path: this.cacheBinaryPath, source: "cache", version: null };
    }
    return null;
  }

  async ensureBinary(
    manifestUrl: string,
    onProgress?: (update: HubProvisionStatus) => void,
  ): Promise<BinaryResolution> {
    if (this.inFlight) return this.inFlight;
    const job = this.runEnsureBinary(manifestUrl, onProgress).finally(() => {
      this.inFlight = null;
    });
    this.inFlight = job;
    return job;
  }

  private async readBinaryVersion(binaryPath: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(binaryPath, ["--version"], {
        timeout: VERSION_CHECK_TIMEOUT_MS,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      });
      return parsePiLinkVersion(stdout);
    } catch {
      return null;
    }
  }

  private async fetchManifest(manifestUrl: string, timeoutMs: number): Promise<PiLinkManifest> {
    const safeManifestUrl = validateHubUrl(manifestUrl);
    const manifestRes = await this.fetchImpl(safeManifestUrl, {
      method: "GET",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!manifestRes.ok) {
      throw new Error(`Failed to fetch pi-link manifest (HTTP ${manifestRes.status})`);
    }
    return parseManifest(await manifestRes.json());
  }

  private async downloadArchiveFromUrl(
    downloadUrl: string,
    manifest: PiLinkManifest,
    entry: PiLinkManifestPlatformEntry,
    archiveTmpPath: string,
    hasFallback: boolean,
    onProgress?: (update: HubProvisionStatus) => void,
  ): Promise<void> {
    const controller = new AbortController();
    let abortReason: Error | null = null;
    const triggerAbort = (reason: Error) => {
      if (!abortReason) abortReason = reason;
      controller.abort(reason);
    };

    const connectTimer = setTimeout(() => {
      triggerAbort(new Error(`Timed out connecting to download pi-link archive after ${this.requestTimeoutMs}ms`));
    }, this.requestTimeoutMs);
    const maxTimer = setTimeout(() => {
      triggerAbort(new Error(`pi-link archive download exceeded maximum duration (${this.maxDownloadMs}ms)`));
    }, this.maxDownloadMs);
    let stallTimer: ReturnType<typeof setTimeout> | null = null;
    let slowFallbackTimer: ReturnType<typeof setTimeout> | null = null;
    const resetStallTimer = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => {
        triggerAbort(new Error(`pi-link archive download stalled (no data for ${this.stallTimeoutMs}ms)`));
      }, this.stallTimeoutMs);
    };

    try {
      onProgress?.(status("downloading", { progressPercent: 0, version: manifest.version }));
      let downloadRes: Response;
      try {
        downloadRes = await this.fetchImpl(downloadUrl, {
          method: "GET",
          signal: controller.signal,
        });
      } catch (error) {
        throw abortReason ?? error;
      } finally {
        clearTimeout(connectTimer);
      }

      if (!downloadRes.ok || !downloadRes.body) {
        throw new Error(`Failed to download pi-link archive (HTTP ${downloadRes.status})`);
      }

      const hash = createHash("sha256");
      const fileHandle = await open(archiveTmpPath, "w", 0o600);
      let bytesWritten = 0;
      let lastPercent = 0;
      const streamStartMs = Date.now();
      const reader = downloadRes.body.getReader();
      if (hasFallback && this.slowFallbackWindowMs > 0 && this.minFallbackBytesPerSec > 0) {
        slowFallbackTimer = setTimeout(() => {
          const elapsedSecs = Math.max(0.001, (Date.now() - streamStartMs) / 1000);
          const avgBytesPerSec = bytesWritten / elapsedSecs;
          if (bytesWritten * 2 < entry.size && avgBytesPerSec < this.minFallbackBytesPerSec) {
            triggerAbort(
              new Error(
                `pi-link archive download too slow (${Math.round(avgBytesPerSec)} B/s < ${this.minFallbackBytesPerSec} B/s); trying mirror`,
              ),
            );
          }
        }, this.slowFallbackWindowMs);
      }
      try {
        resetStallTimer();
        while (true) {
          let chunkResult: ReadableStreamReadResult<Uint8Array>;
          try {
            chunkResult = await reader.read();
          } catch (error) {
            throw abortReason ?? error;
          }
          if (chunkResult.done) break;
          resetStallTimer();
          const { value } = chunkResult;
          bytesWritten += value.byteLength;
          if (bytesWritten > MAX_ARCHIVE_BYTES) {
            throw new ArchiveIntegrityError("Downloaded pi-link archive exceeds maximum allowed size");
          }
          hash.update(value);
          await fileHandle.writeFile(value);
          const percent = Math.min(100, Math.floor((bytesWritten / entry.size) * 100));
          if (percent !== lastPercent) {
            lastPercent = percent;
            onProgress?.(status("downloading", { progressPercent: percent, version: manifest.version }));
          }
        }
        await fileHandle.sync();
      } finally {
        await reader.cancel().catch(() => {});
        await fileHandle.close().catch(() => {});
      }

      onProgress?.(status("verifying", { progressPercent: 100, version: manifest.version }));
      if (bytesWritten !== entry.size) {
        throw new ArchiveIntegrityError(
          `Downloaded pi-link archive size mismatch (expected ${entry.size}, got ${bytesWritten})`,
        );
      }
      const actualSha256 = hash.digest("hex");
      if (!sha256Matches(actualSha256, entry.sha256)) {
        throw new ArchiveIntegrityError(
          `pi-link archive SHA256 mismatch (expected ${entry.sha256}, got ${actualSha256})`,
        );
      }
    } finally {
      clearTimeout(connectTimer);
      clearTimeout(maxTimer);
      if (stallTimer) clearTimeout(stallTimer);
      if (slowFallbackTimer) clearTimeout(slowFallbackTimer);
    }
  }

  private async downloadAndInstallArchive(
    manifest: PiLinkManifest,
    entry: PiLinkManifestPlatformEntry,
    onProgress?: (update: HubProvisionStatus) => void,
  ): Promise<void> {
    let archiveTmpPath = "";
    let extractDirTmp = "";
    try {
      await mkdir(this.binDir, { recursive: true, mode: 0o755 });
      const suffix = `${process.pid}.${randomBytes(6).toString("hex")}`;
      archiveTmpPath = join(this.binDir, `.pi-link-${suffix}.tar.gz.tmp`);
      extractDirTmp = join(this.binDir, `.pi-link-extract-${suffix}.tmp`);

      const candidates = [entry.url, ...(entry.mirrors ?? [])];
      let lastError: unknown = null;
      let downloaded = false;
      for (let i = 0; i < candidates.length; i += 1) {
        const candidateUrl = candidates[i];
        const hasFallback = i + 1 < candidates.length;
        try {
          await this.downloadArchiveFromUrl(candidateUrl, manifest, entry, archiveTmpPath, hasFallback, onProgress);
          downloaded = true;
          break;
        } catch (error) {
          lastError = error;
          await rm(archiveTmpPath, { force: true }).catch(() => {});
        }
      }
      if (!downloaded) {
        throw lastError ?? new Error("Failed to download pi-link archive");
      }

      onProgress?.(status("extracting", { progressPercent: 100, version: manifest.version }));
      const { stdout: listing } = await execFileAsync("tar", ["-tzf", archiveTmpPath], {
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });
      const entries = listing
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && line !== "." && line !== "./")
        .map((line) => line.replace(/^\.\//, ""));
      if (entries.length !== 1 || entries[0] !== this.binaryName) {
        throw new ArchiveIntegrityError(`Unexpected pi-link archive entries: ${entries.join(", ") || "(empty)"}`);
      }

      await mkdir(extractDirTmp, { recursive: true, mode: 0o700 });
      await execFileAsync("tar", ["-xzf", archiveTmpPath, "-C", extractDirTmp], {
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });

      const extractedPath = join(extractDirTmp, this.binaryName);
      const extractedStat = await lstat(extractedPath);
      if (!extractedStat.isFile()) {
        throw new ArchiveIntegrityError("Extracted pi-link entry is not a regular file");
      }
      if (process.platform !== "win32") {
        await chmod(extractedPath, 0o755);
      }
      await rename(extractedPath, this.cacheBinaryPath);
      if (process.platform !== "win32") {
        await chmod(this.cacheBinaryPath, 0o755);
      }
    } finally {
      if (archiveTmpPath) await rm(archiveTmpPath, { force: true }).catch(() => {});
      if (extractDirTmp) await rm(extractDirTmp, { recursive: true, force: true }).catch(() => {});
    }
  }

  private async runEnsureBinary(
    manifestUrl: string,
    onProgress?: (update: HubProvisionStatus) => void,
  ): Promise<BinaryResolution> {
    onProgress?.(status("checking"));
    const existing = await this.resolveExistingBinary();
    if (existing) {
      if (existing.source !== "cache") {
        onProgress?.(status("ready", { progressPercent: 100, version: existing.version, binaryPath: existing.path }));
        return existing;
      }

      const localVersion = await this.readBinaryVersion(existing.path);
      const cached: BinaryResolution = { ...existing, version: localVersion };
      if (!localVersion) {
        onProgress?.(status("ready", { progressPercent: 100, version: cached.version, binaryPath: cached.path }));
        return cached;
      }

      let manifest: PiLinkManifest;
      try {
        manifest = await this.fetchManifest(manifestUrl, Math.min(this.requestTimeoutMs, MANIFEST_CHECK_TIMEOUT_MS));
      } catch {
        onProgress?.(status("ready", { progressPercent: 100, version: cached.version, binaryPath: cached.path }));
        return cached;
      }

      const entry = manifest.platforms[platformKey(this.platform, this.arch)];
      if (!entry || compareSemver(manifest.version, localVersion) <= 0) {
        onProgress?.(status("ready", { progressPercent: 100, version: cached.version, binaryPath: cached.path }));
        return cached;
      }

      try {
        await this.downloadAndInstallArchive(manifest, entry, onProgress);
        onProgress?.(status("ready", { progressPercent: 100, version: manifest.version, binaryPath: this.cacheBinaryPath }));
        return { path: this.cacheBinaryPath, source: "cache", version: manifest.version, upgraded: true };
      } catch (error) {
        if (error instanceof ArchiveIntegrityError) {
          onProgress?.(
            status("error", { version: cached.version, binaryPath: cached.path, error: error.message }),
          );
          throw error;
        }
        onProgress?.(status("ready", { progressPercent: 100, version: cached.version, binaryPath: cached.path }));
        return cached;
      }
    }

    let unsupportedEmitted = false;
    try {
      const manifest = await this.fetchManifest(manifestUrl, this.requestTimeoutMs);
      const key = platformKey(this.platform, this.arch);
      const entry = manifest.platforms[key];
      if (!entry) {
        const error = new UnsupportedPlatformError(key);
        unsupportedEmitted = true;
        onProgress?.(status("unsupported", { version: manifest.version, error: error.message }));
        throw error;
      }

      await this.downloadAndInstallArchive(manifest, entry, onProgress);
      onProgress?.(status("ready", { progressPercent: 100, version: manifest.version, binaryPath: this.cacheBinaryPath }));
      return { path: this.cacheBinaryPath, source: "cache", version: manifest.version };
    } catch (error) {
      if (!unsupportedEmitted) {
        onProgress?.(status("error", { error: error instanceof Error ? error.message : String(error) }));
      }
      throw error;
    }
  }
}
