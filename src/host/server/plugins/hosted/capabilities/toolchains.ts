import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HostedPluginError } from "../errors.ts";
import { installOpenFilmAppearance, OPENFILM_APPEARANCE_ASSET } from "./openfilm-appearance.ts";

/** One npm tarball the host fetches and checks itself: no npm, no install scripts, exact version and integrity. */
export interface ToolchainPackage { name: string; version: string; integrity: string; tarball: string }
/** What a finished command left behind that the host hands back: images (bounded) and files (paths only). */
export interface CommandOutputs { images: string[]; files: string[] }
/** A reviewed command: arguments are built here from typed input, never passed through from the plugin. */
export interface ToolchainCommand {
  argv(input: Record<string, unknown>): string[];
  /** Longest the process may run before the host stops it. */
  maxRunMs: number;
  /** At most this many of this command run at once per plugin. */
  concurrency: number;
  outputs?(output: string): CommandOutputs;
}
/** A long-running process the host keeps alive and whose loopback origin a reviewed frame may embed. One per host. */
export interface ToolchainService {
  /** Command that starts (or reuses) the service for a folder and prints its address. */
  start: string;
  /** Environment variable that fixes the service's port (the host assigns one and keeps it, so frame CSPs can name it). */
  portEnv: string;
  /** The service's address from the start command's output: `url` is what a frame opens (it may hold a key). */
  address(output: string): { url: string; origin: string } | null;
  /** The service already running for this home (a previous host run left it): its origin, or null. */
  running(home: string): Promise<string | null>;
  health(origin: string): Promise<boolean>;
  /** Makes the service take in outside writes to `folder` before a command reads it. */
  settle(home: string, folder: string): Promise<void>;
  /** Asks the service to stop (best effort). */
  stop(home: string): Promise<void>;
}
/** A one-time step after the packages are installed (e.g. a browser download), run like a command. */
export interface ToolchainPrepare { label: string; entry: string; args: readonly string[]; maxRunMs: number }
export interface ToolchainDefinition {
  id: string;
  /** Installed side by side under node_modules/, so `require`/`import` resolve between them. */
  packages: readonly ToolchainPackage[];
  /** Node entry, relative to node_modules/. */
  entry: string;
  /** Minimum Node version the toolchain needs (major, minor). */
  node: readonly [number, number];
  /** Executables found on this computer, not installed: their folders go first on the child's PATH. */
  system: readonly string[];
  /** How to install the system executables, shown when one is missing. */
  systemHelp: string;
  /** Environment the toolchain gets, besides PATH/HOME/locale. `home` is a host-owned folder for the toolchain's own state. */
  env(home: string, mirror: { downloadHost?: string }): Record<string, string>;
  prepare: readonly ToolchainPrepare[];
  /** Host-owned adaptation of verified package contents before activating the install. */
  adapt?: { revision: string; install(modules: string): Promise<void> };
  commands: Readonly<Record<string, ToolchainCommand>>;
  services: Readonly<Record<string, ToolchainService>>;
  /** How the toolchain's projects look in a workspace, so a plugin can list them (`projects.list`). */
  projects?: ToolchainProjects;
}
export interface ToolchainProjects {
  /** A folder holding this file is a project (and is not searched further). */
  marker: string;
  /** What the host reads from a project for its card: all optional, all bounded. */
  describe(folder: string): Promise<{ durationS?: number; width?: number; height?: number; clips?: number; poster?: Buffer }>;
}

const bad = (message: string): never => { throw new HostedPluginError("invalid_input", message, { status: 400 }); };
/** A path inside the job's folder: relative, no `..`, no leading dash (never read as an option). */
const relPath = (value: unknown, what: string): string => {
  if (typeof value !== "string" || !value || value.length > 512 || value.startsWith("-") || value.startsWith("/") || value.includes("\\") || value.includes("\0")
    || value.split("/").some(p => p === ".." || p === "")) return bad(`Invalid ${what}`);
  return value;
};
const range = (value: unknown): string => typeof value === "string" && /^\d{1,5}(\.\d{1,3})?(-\d{1,5}(\.\d{1,3})?)?$/.test(value) ? value : bad("Invalid time or range: use seconds (\"4.5\") or a stretch (\"3-6\")");
const int = (value: unknown, min: number, max: number, what: string): number => Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max ? value as number : bad(`Invalid ${what}`);
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;
/** Lines `→ <path>` that openfilm prints for what it wrote. */
const arrows = (output: string) => output.replace(ANSI, "").split(/\r?\n|\r/).map(l => /^→ (.+)$/.exec(l.trim())?.[1]?.trim()).filter((p): p is string => !!p);

/** Studio's own `run.json` in a home: where it listens and its key. */
async function studioRun(home: string): Promise<{ origin: string; key: string } | null> {
  try {
    const run = JSON.parse(await readFile(join(home, "run.json"), "utf8")) as { origin?: unknown; key?: unknown };
    return typeof run.origin === "string" && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(run.origin) && typeof run.key === "string" && /^[0-9a-f]{16,128}$/.test(run.key) ? { origin: run.origin, key: run.key } : null;
  } catch { return null; }
}
async function studioHealth(origin: string): Promise<boolean> {
  try {
    const r = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(2000) });
    return r.ok && (await r.json() as { product?: string }).product === "openfilm-studio";
  } catch { return false; }
}

/**
 * OpenFilm, pinned. Reviewed: which subcommands, which options, how outputs are found. `open` also starts the host's
 * own Studio (OPENFILM_HOME is the host's), so the person's own OpenFilm Studio is never replaced or shared.
 */
export const OPENFILM: ToolchainDefinition = {
  id: "openfilm",
  packages: [
    { name: "openfilm", version: "0.3.2", integrity: "sha512-TSHiB4OKR6bB8RT4UAAj+XlCSq6B8WLCvDawSVN4hIZmumojev4T51aAdke6mHrknZqkRA7ifalHcZ5CpacA5A==", tarball: "https://registry.npmjs.org/openfilm/-/openfilm-0.3.2.tgz" },
    { name: "playwright-core", version: "1.61.1", integrity: "sha512-h7Qlt6m4REp25qvIdvbDtVmD4LqVXfpRxhORv9L0jzETM05p4fuPJ3dKyuSXQxDSbXnmS79HAgi9589lGSpLkg==", tarball: "https://registry.npmjs.org/playwright-core/-/playwright-core-1.61.1.tgz" },
  ],
  entry: "openfilm/bin/openfilm.mjs",
  node: [22, 2],
  system: ["ffmpeg", "ffprobe"],
  systemHelp: "macOS: brew install ffmpeg · Debian/Ubuntu: sudo apt install ffmpeg · Windows: winget install ffmpeg",
  env: (home, mirror) => ({
    OPENFILM_HOME: home,
    // The host shows Studio in the plugin's frame; never the person's default browser.
    OPENFILM_NO_BROWSER: "1",
    OPENFILM_NO_UPDATE_CHECK: "1",
    // The command OpenFilm names in its messages: the agent cannot run it, and should not try `npx …@latest`.
    OPENFILM_RUN: "openfilm",
    ...(mirror.downloadHost ? { PLAYWRIGHT_DOWNLOAD_HOST: mirror.downloadHost } : {}),
  }),
  // The browser films are drawn in (~94 MB): fetched once, up front, instead of inside the first `look`.
  prepare: [{ label: "Chromium", entry: "playwright-core/cli.js", args: ["install", "chromium-headless-shell"], maxRunMs: 20 * 60_000 }],
  adapt: { revision: OPENFILM_APPEARANCE_ASSET, install: installOpenFilmAppearance },
  commands: {
    open: { argv: i => ["open", i.folder === undefined ? "." : relPath(i.folder, "folder")], maxRunMs: 120_000, concurrency: 1 },
    /** The manual OpenFilm writes for agents (`openfilm` alone), or one of its skills. */
    manual: {
      argv: i => i.skill === undefined ? [] : ["skill", typeof i.skill === "string" && ["edit", "media", "canvas"].includes(i.skill) ? i.skill : bad("Unknown skill: edit, media or canvas")],
      maxRunMs: 30_000, concurrency: 2,
    },
    look: {
      argv: i => {
        const argv = ["look"];
        if (i.what !== undefined) argv.push(relPath(i.what, "file"));
        if (i.at !== undefined) argv.push(range(i.at));
        if (i.count !== undefined) argv.push("--count", String(int(i.count, 1, 48, "count")));
        if (i.full === true) argv.push("--full");
        return argv;
      },
      maxRunMs: 5 * 60_000, concurrency: 2,
      outputs: output => ({ images: arrows(output).filter(p => /\.png$/i.test(p)), files: [] }),
    },
    render: {
      argv: i => {
        const argv = ["render"];
        if (i.range !== undefined) argv.push(range(i.range));
        if (i.fps !== undefined) argv.push("--fps", String(int(i.fps, 1, 120, "fps")));
        if (i.workers !== undefined) argv.push("--workers", String(int(i.workers, 1, 8, "workers")));
        if (i.uhd === true) argv.push("--4k");
        return argv;
      },
      maxRunMs: 2 * 60 * 60_000, concurrency: 1,
      outputs: output => ({ images: [], files: arrows(output).filter(p => /\.(mp4|mov|webm)$/i.test(p)) }),
    },
  },
  services: {
    studio: {
      start: "open",
      portEnv: "OPENFILM_STUDIO_PORT",
      address: output => {
        const url = /^Studio\s+(http:\/\/127\.0\.0\.1:\d{1,5}\/open\?key=[0-9a-f]{16,128}&to=[^\s]+)$/m.exec(output.replace(ANSI, ""))?.[1];
        return url ? { url, origin: new URL(url).origin } : null;
      },
      running: async home => { const run = await studioRun(home); return run && await studioHealth(run.origin) ? run.origin : null; },
      health: studioHealth,
      // Studio merges an agent's write with the person's edits when it next reads the project (or at once while one of
      // its pages watches the folder). With the panel closed nobody reads it: ask for the project, as a page would.
      settle: async (home, folder) => {
        const run = await studioRun(home);
        if (!run) return;
        const headers = { "x-studio-key": run.key };
        try {
          const list = await (await fetch(`${run.origin}/api/projects`, { headers, signal: AbortSignal.timeout(5000) })).json() as { projects?: { id?: string; path?: string }[] };
          const project = list.projects?.find(p => p.path === folder);
          if (project?.id && /^[\w-]{1,64}$/.test(project.id)) await fetch(`${run.origin}/api/projects/${project.id}`, { headers, signal: AbortSignal.timeout(10_000) });
        } catch { /* Studio down: keep-alive restarts it; nothing was edited through it meanwhile */ }
      },
      stop: async home => {
        const run = await studioRun(home);
        if (!run) return;
        try { await fetch(`${run.origin}/api/quit`, { method: "POST", headers: { "x-studio-key": run.key, "content-type": "application/json" }, body: "{}", signal: AbortSignal.timeout(3000) }); }
        catch { /* not running */ }
      },
    },
  },
};
/** OpenFilm's own caches (Studio writes them): the poster frame and the duration; the stage size from film.html's viewport. */
OPENFILM.projects = {
  marker: "film.html",
  describe: async folder => {
    const out: { durationS?: number; width?: number; height?: number; clips?: number; poster?: Buffer } = {};
    const handle = await import("node:fs/promises").then(fs => fs.open(join(folder, "film.html"), "r")).catch(() => null);
    let head = "";
    if (handle) try { const buf = Buffer.alloc(512 * 1024); const { bytesRead } = await handle.read(buf, 0, buf.length, 0); head = buf.subarray(0, bytesRead).toString("utf8"); } finally { await handle.close(); }
    // Clips are the elements in film.html's body (SPEC §1): none means an empty film.
    const body = /<body[^>]*>([\s\S]*)/i.exec(head)?.[1] ?? "";
    out.clips = (body.match(/<(iframe|video|img|audio)\b/gi) ?? []).length;
    const vp = /<meta\s+name="viewport"\s+content="width=(\d{2,5}),\s*height=(\d{2,5})"/i.exec(head);
    out.width = vp ? Number(vp[1]) : 1920; out.height = vp ? Number(vp[2]) : 1080;
    const duration = await readFile(join(folder, ".film", "cache", "film-duration.json"), "utf8").then(t => (JSON.parse(t) as { duration?: unknown }).duration, () => undefined);
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) out.durationS = duration;
    const poster = await readFile(join(folder, ".film", "cache", "film-poster.jpg")).catch(() => null);
    if (poster && poster.length <= 256 * 1024 && poster[0] === 0xff && poster[1] === 0xd8) out.poster = poster;
    return out;
  },
};
export const TOOLCHAINS: ReadonlyMap<string, ToolchainDefinition> = new Map([[OPENFILM.id, OPENFILM]]);
