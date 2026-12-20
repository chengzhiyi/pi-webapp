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
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;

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
}

export interface PiLinkManifestPlatformEntry {
  url: string;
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
}

export function platformKey(platform: NodeJS.Platform = process.platform, arch: string = process.arch): string {
  return `${platform}-${arch}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, constants.X_OK);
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
    platforms[key] = {
      url: validateHubUrl(entry.url),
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
  private readonly cacheBinaryPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly bundledBinaryPath?: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly fetchImpl: typeof fetch;
  private readonly requestTimeoutMs: number;
  private inFlight: Promise<BinaryResolution> | null = null;

  constructor(options: PiLinkProvisionerOptions = {}) {
    this.env = options.env ?? process.env;
    this.hubDir = options.hubDir ?? resolveHubDir(this.env);
    this.binDir = join(this.hubDir, "bin");
    this.cacheBinaryPath = join(this.binDir, "pi-link");
    this.bundledBinaryPath = options.bundledBinaryPath;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async resolveExistingBinary(): Promise<BinaryResolution | null> {
    const envBin = this.env.PI_LINK_BIN?.trim();
    if (envBin && await isExecutableFile(envBin)) {
      return { path: envBin, source: "env", version: null };
    }
    if (this.bundledBinaryPath && await isExecutableFile(this.bundledBinaryPath)) {
      return { path: this.bundledBinaryPath, source: "bundled", version: null };
    }
    if (await isExecutableFile(this.cacheBinaryPath)) {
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

  private async runEnsureBinary(
    manifestUrl: string,
    onProgress?: (update: HubProvisionStatus) => void,
  ): Promise<BinaryResolution> {
    onProgress?.(status("checking"));
    const existing = await this.resolveExistingBinary();
    if (existing) {
      onProgress?.(status("ready", { progressPercent: 100, version: existing.version, binaryPath: existing.path }));
      return existing;
    }

    let suffix = "";
    let archiveTmpPath = "";
    let extractDirTmp = "";
    let unsupportedEmitted = false;

    try {
      const safeManifestUrl = validateHubUrl(manifestUrl);
      const manifestRes = await this.fetchImpl(safeManifestUrl, {
        method: "GET",
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!manifestRes.ok) {
        throw new Error(`Failed to fetch pi-link manifest (HTTP ${manifestRes.status})`);
      }
      const manifest = parseManifest(await manifestRes.json());
      const key = platformKey(this.platform, this.arch);
      const entry = manifest.platforms[key];
      if (!entry) {
        const error = new UnsupportedPlatformError(key);
        unsupportedEmitted = true;
        onProgress?.(status("unsupported", { version: manifest.version, error: error.message }));
        throw error;
      }

      await mkdir(this.binDir, { recursive: true, mode: 0o755 });
      suffix = `${process.pid}.${randomBytes(6).toString("hex")}`;
      archiveTmpPath = join(this.binDir, `.pi-link-${suffix}.tar.gz.tmp`);
      extractDirTmp = join(this.binDir, `.pi-link-extract-${suffix}.tmp`);

      onProgress?.(status("downloading", { progressPercent: 0, version: manifest.version }));
      const downloadRes = await this.fetchImpl(entry.url, {
        method: "GET",
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });
      if (!downloadRes.ok || !downloadRes.body) {
        throw new Error(`Failed to download pi-link archive (HTTP ${downloadRes.status})`);
      }

      const hash = createHash("sha256");
      const fileHandle = await open(archiveTmpPath, "w", 0o600);
      let bytesWritten = 0;
      let lastPercent = 0;
      try {
        const reader = downloadRes.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          bytesWritten += value.byteLength;
          if (bytesWritten > MAX_ARCHIVE_BYTES) {
            throw new Error("Downloaded pi-link archive exceeds maximum allowed size");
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
        await fileHandle.close().catch(() => {});
      }

      onProgress?.(status("verifying", { progressPercent: 100, version: manifest.version }));
      if (bytesWritten !== entry.size) {
        throw new Error(`Downloaded pi-link archive size mismatch (expected ${entry.size}, got ${bytesWritten})`);
      }
      const actualSha256 = hash.digest("hex");
      if (!sha256Matches(actualSha256, entry.sha256)) {
        throw new Error(`pi-link archive SHA256 mismatch (expected ${entry.sha256}, got ${actualSha256})`);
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
      if (entries.length !== 1 || entries[0] !== "pi-link") {
        throw new Error(`Unexpected pi-link archive entries: ${entries.join(", ") || "(empty)"}`);
      }

      await mkdir(extractDirTmp, { recursive: true, mode: 0o700 });
      await execFileAsync("tar", ["-xzf", archiveTmpPath, "-C", extractDirTmp], {
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
      });

      const extractedPath = join(extractDirTmp, "pi-link");
      const extractedStat = await lstat(extractedPath);
      if (!extractedStat.isFile()) {
        throw new Error("Extracted pi-link entry is not a regular file");
      }
      await chmod(extractedPath, 0o755);
      await rename(extractedPath, this.cacheBinaryPath);
      await chmod(this.cacheBinaryPath, 0o755);

      onProgress?.(status("ready", { progressPercent: 100, version: manifest.version, binaryPath: this.cacheBinaryPath }));
      return { path: this.cacheBinaryPath, source: "cache", version: manifest.version };
    } catch (error) {
      if (!unsupportedEmitted) {
        onProgress?.(status("error", { error: error instanceof Error ? error.message : String(error) }));
      }
      throw error;
    } finally {
      if (archiveTmpPath) await rm(archiveTmpPath, { force: true }).catch(() => {});
      if (extractDirTmp) await rm(extractDirTmp, { recursive: true, force: true }).catch(() => {});
    }
  }
}
