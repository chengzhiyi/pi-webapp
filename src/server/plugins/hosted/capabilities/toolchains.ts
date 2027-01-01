import { BLENDER } from "./toolchains/blender.ts";
import { OPENFILM } from "./toolchains/openfilm.ts";

/** One npm tarball the host fetches and checks itself: no npm, no install scripts, exact version and integrity. */
export interface ToolchainPackage { name: string; version: string; integrity: string; tarball: string }
/** What a finished command left behind that the host hands back: images (bounded) and files (paths only). */
export interface CommandOutputs { images: string[]; files: string[] }
/** Host-resolved context passed into reviewed command argv builders (never controlled by plugin input). */
export interface ToolchainCommandContext {
  /** Resolves a host-reviewed script key (from `JobsPolicy.scripts`) to an integrity-verified absolute path. */
  script(key: string): string;
}
/** A reviewed command: arguments are built here from typed input, never passed through from the plugin. */
export interface ToolchainCommand {
  argv(input: Record<string, unknown>, ctx?: ToolchainCommandContext): string[];
  /** Longest the process may run before the host stops it. */
  maxRunMs: number;
  /** At most this many of this command run at once per plugin. */
  concurrency: number;
  /** Optional custom line parser for progress updates shown while a job runs. */
  progress?(line: string): string | null;
  outputs?(output: string): CommandOutputs;
  /** Optional workspace-relative ephemeral files to unlink strictly inside workspace root once the job terminates (after outputs are read). */
  cleanup?(input: Record<string, unknown>): string[];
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
/** Specification for an optional pure system-binary toolchain (no npm tarballs downloaded or bundled). */
export interface ToolchainSystemBinary {
  /** Executable basename searched on PATH / searchPath (e.g. "blender"). */
  executable: string;
  /** Additional platform-specific full executable paths checked when not on PATH (e.g. macOS .app bundles). */
  candidates?: Partial<Record<NodeJS.Platform, readonly string[]>>;
  /** Arguments used to probe version (e.g. ["--version"]). */
  versionArgs?: readonly string[];
  /** Extract `[major, minor, patch]` from version output. */
  parseVersion?(output: string): readonly [number, number, number] | null;
  /** Minimum supported `[major, minor, patch]`. */
  minVersion?: readonly [number, number, number];
}
export interface ToolchainProjects {
  /** A folder holding this file is a project (and is not searched further). */
  marker: string;
  /** What the host reads from a project for its card: all optional, all bounded. */
  describe(folder: string): Promise<{ durationS?: number; width?: number; height?: number; clips?: number; poster?: Buffer }>;
}
export interface ToolchainDefinition {
  id: string;
  /** `"node-package"` (default) installs pinned npm tarballs; `"system-binary"` probes an optional local OS executable directly. */
  kind?: "node-package" | "system-binary";
  /** Required when `kind === "system-binary"`. */
  binary?: ToolchainSystemBinary;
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

const registry = new Map<string, ToolchainDefinition>([
  [OPENFILM.id, OPENFILM],
  [BLENDER.id, BLENDER],
]);

export function registerToolchain(definition: ToolchainDefinition): void {
  registry.set(definition.id, definition);
}

export { BLENDER, OPENFILM };
export const TOOLCHAINS: ReadonlyMap<string, ToolchainDefinition> = registry;
