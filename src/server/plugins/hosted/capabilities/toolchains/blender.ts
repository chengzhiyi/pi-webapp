import { join } from "node:path";
import { HostedPluginError } from "../../runtime/errors.ts";
import type { ToolchainDefinition } from "../toolchains.ts";

const bad = (message: string): never => {
  throw new HostedPluginError("invalid_input", message, { status: 400 });
};

/** A workspace-relative path: no `..`, no leading dash, no backslash, no NUL, no empty segments. */
const relPath = (value: unknown, what: string, extPattern?: RegExp): string => {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > 512 ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    value.split("/").some(p => p === ".." || p === "." || p === "")
  ) {
    return bad(`Invalid ${what}`);
  }
  if (extPattern && !extPattern.test(value)) {
    return bad(`Invalid ${what} file extension`);
  }
  return value;
};

const int = (value: unknown, min: number, max: number, what: string): number =>
  Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
    ? (value as number)
    : bad(`Invalid ${what}`);

const num = (value: unknown, min: number, max: number, what: string): number =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : bad(`Invalid ${what}`);

const oneOf = <T extends string>(value: unknown, allowed: readonly T[], what: string): T =>
  typeof value === "string" && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : bad(`Invalid ${what}: expected one of ${allowed.join(", ")}`);

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
const ENGINES = ["cycles", "eevee"] as const;
const DEVICES = ["auto", "metal", "cuda", "optix", "hip", "cpu"] as const;
const OUTPUT_MODES = ["mp4", "frames"] as const;
const HEX_SHA256 = /^[0-9a-f]{64}$/i;
const EPHEMERAL_JOB_PAYLOAD = /^(?:[^/]+\/)*_pi3d_render_job_[a-zA-Z0-9_-]+\.json$/;
const EPHEMERAL_CHUNK_PAYLOAD = /^(?:[^/]+\/)*_pi3d_render_chunk_[a-zA-Z0-9_-]+\.json$/;
const EPHEMERAL_FORGE_SPEC = /^(?:[^/]+\/)*_pi3d_forge_spec_[a-zA-Z0-9_-]+\.json$/;
const EPHEMERAL_LOOK_IMAGE = /^(?:[^/]+\/)*_pi3d_look_[a-zA-Z0-9_-]+\.png$/;

function ephemeralCleanupPaths(i: Record<string, unknown>, includeLookOutput: boolean): string[] {
  const paths: string[] = [];
  if (typeof i.scene === "string" && EPHEMERAL_JOB_PAYLOAD.test(i.scene)) {
    paths.push(i.scene);
  }
  if (typeof i.chunk === "string" && EPHEMERAL_CHUNK_PAYLOAD.test(i.chunk)) {
    paths.push(i.chunk);
  }
  if (Array.isArray(i.chunks)) {
    for (const c of i.chunks) {
      if (typeof c === "string" && EPHEMERAL_CHUNK_PAYLOAD.test(c)) {
        paths.push(c);
      }
    }
  }
  if (typeof i.spec === "string" && EPHEMERAL_FORGE_SPEC.test(i.spec)) {
    paths.push(i.spec);
  }
  if (includeLookOutput && typeof i.output === "string" && EPHEMERAL_LOOK_IMAGE.test(i.output)) {
    paths.push(i.output);
  }
  return paths;
}

function parseMarkedPaths(output: string, prefix: "PI3D_OUTPUT_IMAGE" | "PI3D_OUTPUT_FILE"): string[] {
  const re = new RegExp(`^${prefix}\\s+(.+)$`);
  return output
    .replace(ANSI, "")
    .split(/\r?\n|\r/)
    .map(line => re.exec(line.trim())?.[1]?.trim())
    .filter((p): p is string => Boolean(p));
}

function parseBlenderProgress(line: string): string | null {
  const trimmed = line.trim();
  if (/^PI3D_PROGRESS\s+/.test(trimmed)) {
    return trimmed.replace(/^PI3D_PROGRESS\s+/, "");
  }
  if (/^Fra:\d+/.test(trimmed) && /(Sample\s+\d+\/\d+|Path Tracing|Rendering|Compositing|Denoising)/i.test(trimmed)) {
    return trimmed.slice(0, 200);
  }
  return null;
}

export function parseBlenderVersion(output: string): readonly [number, number, number] | null {
  const match = /Blender\s+(\d+)\.(\d+)(?:\.(\d+))?/i.exec(output);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = match[3] ? Number(match[3]) : 0;
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  return [major, minor, patch] as const;
}

/**
 * Optional local Blender (>= 4.2) system-binary toolchain for headless offline 3D rendering.
 * Never bundles Blender, never runs arbitrary `--python-expr` or plugin-chosen script paths:
 * every rendering command executes only a host-reviewed, integrity-checked package script.
 */
export const BLENDER: ToolchainDefinition = {
  id: "blender",
  kind: "system-binary",
  binary: {
    executable: "blender",
    candidates: {
      darwin: [
        "/Applications/Blender.app/Contents/MacOS/Blender",
        "/opt/homebrew/bin/blender",
        "/usr/local/bin/blender",
      ],
      linux: [
        "/usr/bin/blender",
        "/usr/local/bin/blender",
        "/snap/bin/blender",
      ],
      win32: [
        "C:\\Program Files\\Blender Foundation\\Blender 5.3\\blender.exe",
        "C:\\Program Files\\Blender Foundation\\Blender 5.2\\blender.exe",
        "C:\\Program Files\\Blender Foundation\\Blender 5.1\\blender.exe",
        "C:\\Program Files\\Blender Foundation\\Blender 5.0\\blender.exe",
        "C:\\Program Files\\Blender Foundation\\Blender 4.5\\blender.exe",
        "C:\\Program Files\\Blender Foundation\\Blender 4.4\\blender.exe",
        "C:\\Program Files\\Blender Foundation\\Blender 4.3\\blender.exe",
        "C:\\Program Files\\Blender Foundation\\Blender 4.2\\blender.exe",
      ],
    },
    versionArgs: ["--version"],
    parseVersion: parseBlenderVersion,
    minVersion: [4, 2, 0],
  },
  packages: [],
  entry: "",
  node: [22, 2],
  system: [],
  systemHelp:
    "macOS: brew install --cask blender · Linux: install Blender 4.2+ via package manager or blender.org · Windows: winget install BlenderFoundation.Blender",
  env: home => ({
    BLENDER_USER_CONFIG: join(home, "config"),
    BLENDER_USER_DATAFILES: join(home, "datafiles"),
    BLENDER_USER_SCRIPTS: join(home, "scripts"),
  }),
  prepare: [],
  commands: {
    probe: {
      argv: () => ["--version"],
      maxRunMs: 15_000,
      concurrency: 2,
    },
    render_frame: {
      argv: (i, ctx) => {
        if (!ctx) return bad("Host script context is required");
        const scriptPath = ctx.script("render");
        const scene = relPath(i.scene, "scene", /\.(pi3d|json)$/i);
        const output = relPath(i.output, "output", /\.png$/i);
        const engine = i.engine === undefined ? "cycles" : oneOf(i.engine, ENGINES, "engine");
        const width = i.width === undefined ? 1280 : int(i.width, 160, 3840, "width");
        const height = i.height === undefined ? 720 : int(i.height, 120, 2160, "height");
        const time = i.time === undefined ? 0 : num(i.time, 0, 3600, "time");
        const samples = i.samples === undefined ? 32 : int(i.samples, 1, 512, "samples");
        const device = i.device === undefined ? "auto" : oneOf(i.device, DEVICES, "device");
        const denoise = i.denoise !== false;
        const transparent = i.transparent === true;
        const showSafeZone = i.showSafeZone === true;
        const argv = [
          "--background",
          "--factory-startup",
          "--disable-autoexec",
          "--python-exit-code",
          "1",
          "--python",
          scriptPath,
          "--",
          "--mode",
          "frame",
          "--scene",
          scene,
          "--output",
          output,
          "--engine",
          engine,
          "--width",
          String(width),
          "--height",
          String(height),
          "--time",
          String(time),
          "--samples",
          String(samples),
          "--device",
          device,
          "--denoise",
          denoise ? "1" : "0",
        ];
        if (transparent) argv.push("--transparent", "1");
        if (showSafeZone) argv.push("--safe-zone", "1");
        if (i.simCache !== undefined && i.simCache !== "") {
          argv.push("--sim-cache", relPath(i.simCache, "simCache", /\.json$/i));
        }
        if (i.sceneBaseDir !== undefined && i.sceneBaseDir !== "" && i.sceneBaseDir !== ".") {
          argv.push("--scene-base-dir", relPath(i.sceneBaseDir, "sceneBaseDir"));
        }
        return argv;
      },
      maxRunMs: 15 * 60_000,
      concurrency: 2,
      progress: parseBlenderProgress,
      outputs: output => ({
        images: parseMarkedPaths(output, "PI3D_OUTPUT_IMAGE").filter(p => /\.png$/i.test(p)),
        files: parseMarkedPaths(output, "PI3D_OUTPUT_FILE").filter(p => /\.png$/i.test(p)),
      }),
      cleanup: i => ephemeralCleanupPaths(i, true),
    },
    render_sequence: {
      argv: (i, ctx) => {
        if (!ctx) return bad("Host script context is required");
        const scriptPath = ctx.script("render");
        const scene = relPath(i.scene, "scene", /\.(pi3d|json)$/i);
        const outputDir = relPath(i.outputDir, "outputDir");
        const engine = i.engine === undefined ? "cycles" : oneOf(i.engine, ENGINES, "engine");
        const width = i.width === undefined ? 1920 : int(i.width, 160, 3840, "width");
        const height = i.height === undefined ? 1080 : int(i.height, 120, 2160, "height");
        const fps = i.fps === undefined ? 24 : int(i.fps, 1, 120, "fps");
        const hasFrameRange = i.firstFrame !== undefined || i.endExclusive !== undefined;
        const hasTimeRange = i.startTime !== undefined || i.endTime !== undefined;
        if (hasFrameRange && hasTimeRange) {
          return bad("Cannot specify both frameRange (firstFrame/endExclusive) and time range (startTime/endTime)");
        }
        const outputMode = i.outputMode === undefined ? undefined : oneOf(i.outputMode, OUTPUT_MODES, "outputMode");
        if (outputMode === "frames" && i.mp4Output !== undefined && i.mp4Output !== "") {
          return bad("mp4Output cannot be set when outputMode is frames");
        }
        const samples = i.samples === undefined ? 32 : int(i.samples, 1, 512, "samples");
        const device = i.device === undefined ? "auto" : oneOf(i.device, DEVICES, "device");
        const denoise = i.denoise !== false;
        const resume = i.resume === true;
        const transparent = i.transparent === true;
        const probeOnly = i.probeOnly === true;
        const argv = [
          "--background",
          "--factory-startup",
          "--disable-autoexec",
          "--python-exit-code",
          "1",
          "--python",
          scriptPath,
          "--",
          "--mode",
          "sequence",
          "--scene",
          scene,
          "--output-dir",
          outputDir,
          "--engine",
          engine,
          "--width",
          String(width),
          "--height",
          String(height),
          "--fps",
          String(fps),
          "--samples",
          String(samples),
          "--device",
          device,
          "--denoise",
          denoise ? "1" : "0",
        ];
        if (hasFrameRange) {
          const firstFrame = int(i.firstFrame, 0, 1_000_000, "firstFrame");
          const endExclusive = int(i.endExclusive, 1, 1_000_001, "endExclusive");
          if (endExclusive <= firstFrame) return bad("endExclusive must be > firstFrame");
          if (endExclusive - firstFrame > 7200) return bad("Sequence chunk exceeds maximum frame budget (7200 frames)");
          argv.push("--first-frame", String(firstFrame), "--end-exclusive", String(endExclusive));
        } else {
          const startTime = i.startTime === undefined ? 0 : num(i.startTime, 0, 3600, "startTime");
          const endTime = i.endTime === undefined ? 4 : num(i.endTime, 0, 3600, "endTime");
          if (endTime < startTime) return bad("endTime must be >= startTime");
          if ((endTime - startTime) * fps > 7200) return bad("Sequence exceeds maximum frame budget (7200 frames)");
          argv.push("--start-time", String(startTime), "--end-time", String(endTime));
        }
        if (outputMode !== undefined) argv.push("--output-mode", outputMode);
        if (i.chunk !== undefined && i.chunk !== "") {
          argv.push("--chunk", relPath(i.chunk, "chunk", /\.json$/i));
        }
        if (i.chunks !== undefined) {
          if (!Array.isArray(i.chunks) || i.chunks.length === 0 || i.chunks.length > 64) {
            return bad("Invalid chunks: expected non-empty array of at most 64 chunk paths");
          }
          for (const c of i.chunks) {
            argv.push("--chunk", relPath(c, "chunks[]", /\.json$/i));
          }
        }
        if (i.simCache !== undefined && i.simCache !== "") {
          argv.push("--sim-cache", relPath(i.simCache, "simCache", /\.json$/i));
        }
        if (i.renderKey !== undefined && i.renderKey !== "") {
          if (typeof i.renderKey !== "string" || !HEX_SHA256.test(i.renderKey)) {
            return bad("Invalid renderKey: expected 64-char hex sha256");
          }
          argv.push("--render-key", i.renderKey.toLowerCase());
        }
        if (i.manifestOutput !== undefined && i.manifestOutput !== "") {
          argv.push("--manifest-output", relPath(i.manifestOutput, "manifestOutput", /\.json$/i));
        }
        if (probeOnly) argv.push("--probe-only", "1");
        if (resume) argv.push("--resume", "1");
        if (transparent) argv.push("--transparent", "1");
        if (i.mp4Output !== undefined && i.mp4Output !== "") {
          argv.push("--mp4-output", relPath(i.mp4Output, "mp4Output", /\.mp4$/i));
        }
        if (i.sceneBaseDir !== undefined && i.sceneBaseDir !== "" && i.sceneBaseDir !== ".") {
          argv.push("--scene-base-dir", relPath(i.sceneBaseDir, "sceneBaseDir"));
        }
        return argv;
      },
      maxRunMs: 2 * 60 * 60_000,
      concurrency: 1,
      progress: parseBlenderProgress,
      outputs: output => ({
        images: parseMarkedPaths(output, "PI3D_OUTPUT_IMAGE").filter(p => /\.png$/i.test(p)),
        files: parseMarkedPaths(output, "PI3D_OUTPUT_FILE").filter(p => /\.(mp4|png|json)$/i.test(p)),
      }),
      cleanup: i => ephemeralCleanupPaths(i, false),
    },
    export_blend: {
      argv: (i, ctx) => {
        if (!ctx) return bad("Host script context is required");
        const scriptPath = ctx.script("render");
        const scene = relPath(i.scene, "scene", /\.(pi3d|json)$/i);
        const output = relPath(i.output, "output", /\.blend$/i);
        const time = i.time === undefined ? 0 : num(i.time, 0, 3600, "time");
        const packResources = i.packResources !== false;
        const bakeAnimation = i.bakeAnimation === true;
        const hasFrameRange = i.firstFrame !== undefined || i.endExclusive !== undefined;
        const argv = [
          "--background",
          "--factory-startup",
          "--disable-autoexec",
          "--python-exit-code",
          "1",
          "--python",
          scriptPath,
          "--",
          "--mode",
          "export_blend",
          "--scene",
          scene,
          "--output",
          output,
          "--time",
          String(time),
          "--pack-resources",
          packResources ? "1" : "0",
        ];
        if (bakeAnimation) argv.push("--bake-animation", "1");
        if (i.fps !== undefined) {
          argv.push("--fps", String(int(i.fps, 1, 120, "fps")));
        }
        if (i.width !== undefined) {
          argv.push("--width", String(int(i.width, 160, 3840, "width")));
        }
        if (i.height !== undefined) {
          argv.push("--height", String(int(i.height, 120, 2160, "height")));
        }
        if (hasFrameRange) {
          const firstFrame = int(i.firstFrame, 0, 1_000_000, "firstFrame");
          const endExclusive = int(i.endExclusive, 1, 1_000_001, "endExclusive");
          if (endExclusive <= firstFrame) return bad("endExclusive must be > firstFrame");
          if (endExclusive - firstFrame > 7200) return bad("Export animation range exceeds maximum frame budget (7200 frames)");
          argv.push("--first-frame", String(firstFrame), "--end-exclusive", String(endExclusive));
        }
        if (i.chunk !== undefined && i.chunk !== "") {
          argv.push("--chunk", relPath(i.chunk, "chunk", /\.json$/i));
        }
        if (i.chunks !== undefined) {
          if (!Array.isArray(i.chunks) || i.chunks.length === 0 || i.chunks.length > 64) {
            return bad("Invalid chunks: expected non-empty array of at most 64 chunk paths");
          }
          for (const c of i.chunks) {
            argv.push("--chunk", relPath(c, "chunks[]", /\.json$/i));
          }
        }
        if (i.simCache !== undefined && i.simCache !== "") {
          argv.push("--sim-cache", relPath(i.simCache, "simCache", /\.json$/i));
        }
        if (i.overwrite === true) argv.push("--overwrite", "1");
        else if (i.overwrite === false) argv.push("--overwrite", "0");
        if (i.reportOutput !== undefined && i.reportOutput !== "") {
          argv.push("--report-output", relPath(i.reportOutput, "reportOutput", /\.json$/i));
        }
        if (i.sceneBaseDir !== undefined && i.sceneBaseDir !== "" && i.sceneBaseDir !== ".") {
          argv.push("--scene-base-dir", relPath(i.sceneBaseDir, "sceneBaseDir"));
        }
        return argv;
      },
      maxRunMs: 10 * 60_000,
      concurrency: 2,
      progress: parseBlenderProgress,
      outputs: output => ({
        images: [],
        files: parseMarkedPaths(output, "PI3D_OUTPUT_FILE").filter(p => /\.(blend|json)$/i.test(p)),
      }),
      cleanup: i => ephemeralCleanupPaths(i, false),
    },
    forge_character: {
      argv: (i, ctx) => {
        if (!ctx) return bad("Host script context is required");
        const scriptPath = ctx.script("forge");
        const spec = relPath(i.spec, "spec", /\.json$/i);
        const output = relPath(i.output, "output", /\.glb$/i);
        const argv = [
          "--background",
          "--factory-startup",
          "--disable-autoexec",
          "--python-exit-code",
          "1",
          "--python",
          scriptPath,
          "--",
          "--spec",
          spec,
          "--output",
          output,
        ];
        if (i.groomOutput !== undefined && i.groomOutput !== "") {
          argv.push("--groom-output", relPath(i.groomOutput, "groomOutput", /\.json$/i));
        }
        if (i.previewOutput !== undefined && i.previewOutput !== "") {
          argv.push("--preview-output", relPath(i.previewOutput, "previewOutput", /\.png$/i));
        }
        return argv;
      },
      maxRunMs: 10 * 60_000,
      concurrency: 1,
      progress: parseBlenderProgress,
      outputs: output => ({
        images: parseMarkedPaths(output, "PI3D_OUTPUT_IMAGE").filter(p => /\.png$/i.test(p)),
        files: parseMarkedPaths(output, "PI3D_OUTPUT_FILE").filter(p => /\.(glb|json|png)$/i.test(p)),
      }),
      cleanup: i => ephemeralCleanupPaths(i, false),
    },
  },
  services: {},
};
