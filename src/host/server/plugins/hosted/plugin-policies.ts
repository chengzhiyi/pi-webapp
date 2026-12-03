import type { HostedContribution } from "../../../../contracts/hosted-plugins.ts";
import { HostedPluginError } from "./errors.ts";
import type { JobsPolicy } from "./capabilities/jobs.ts";

/** Reviewed, host-owned trust data for one catalog plugin. The package cannot widen it: its tools, UI actions and contribution are fixed here. */
export interface HostedPluginPolicy {
  /** Agent tool name -> runtime action. A package whose descriptors differ is rejected. */
  tools: Readonly<Record<string, string>>;
  /** Actions that tools may mark `readonly`; every other action must not. */
  readonlyActions: readonly string[];
  /** Actions the plugin's own frames may invoke through the host. */
  actions: readonly string[];
  /** Subset of `actions` admitted during a switch barrier (checkpoint synchronization only). */
  checkpointActions: readonly string[];
  contribution: HostedContribution;
  /** Reviewed browser permissions. `wasm` adds 'wasm-unsafe-eval' to this plugin's served resources only. */
  browser?: { wasm?: boolean; frames?: readonly string[]; allow?: readonly FrameFeature[] };
  /** Reviewed host-run toolchain: which commands and services this plugin may ask the host to run. */
  jobs?: JobsPolicy;
  /** Reviewed workspace file rules. Absent = the historical `.excalidraw` text rule. */
  workspace?: { files: readonly WorkspaceFileRule[] };
  /** Reviewed per-invocation timeout (default 30 s, max 180 s). */
  runtime?: { invokeTimeoutMs?: number };
}
/** One workspace file kind a plugin may read/commit through the broker. */
export interface WorkspaceFileRule {
  /** Lowercase extension including the dot, e.g. ".fig". */
  extension: string;
  /** Binary rules exchange base64 over JSON IPC; text rules stay strict UTF-8. */
  binary: boolean;
  maxBytes: number;
  /** The single missing first-level directory the broker may create on commit. */
  createDirectory?: string;
}
/** Browser features a reviewed policy may delegate to a plugin's frames (and on to the services they embed). */
export const FRAME_FEATURES = ["microphone", "clipboard-read", "clipboard-write", "fullscreen"] as const;
export type FrameFeature = typeof FRAME_FEATURES[number];
export function frameAllowFor(policies: ReadonlyMap<string, HostedPluginPolicy>, id: string): string[] {
  return [...new Set(policies.get(id)?.browser?.allow ?? [])].filter(f => (FRAME_FEATURES as readonly string[]).includes(f));
}
export const MAX_WORKSPACE_FILE_BYTES = 64 * 1024 * 1024;
/** Exactly the pre-rule behavior: text `.excalidraw`, 512 KiB, may create `diagrams/`. */
export const DEFAULT_WORKSPACE_FILES: readonly WorkspaceFileRule[] = Object.freeze([Object.freeze({ extension: ".excalidraw", binary: false, maxBytes: 512 * 1024, createDirectory: "diagrams" })]);
export const EXCALIDRAW_ID = "@chengzhiyi/pi-excalidraw";
// Reviewed data from package 6328c63, not imported domain code or frontend authorization.
const EXCALIDRAW: HostedPluginPolicy = {
  tools: { excalidraw_read_me: "reference", excalidraw_create_view: "view", diagram_reference: "reference", diagram_create: "create", diagram_read: "read", diagram_patch: "patch" },
  readonlyActions: ["read", "reference"],
  actions: ["list", "new", "open", "import", "get", "focus", "sync", "initialize", "accept", "reject", "save"],
  checkpointActions: ["sync", "get", "list"],
  contribution: {
    entry: { label: "Excalidraw", description: { zh: "手绘图稿", en: "Editable drawings" }, kind: "workspace" },
    panels: ["workspace", "editor"], artifactTools: ["excalidraw_create_view", "diagram_create", "diagram_patch"],
    toolViews: ["excalidraw_create_view", "diagram_create", "diagram_patch"], panelAlias: { prefix: "diagram:", kind: "editor", title: "Excalidraw" },
  },
};
export const GITHUB_PLUGIN_ID = "@chengzhiyi/pi-github";
/** No agent tools: the plugin drives its own background sessions. Its UI may only call the board actions below. */
const GITHUB: HostedPluginPolicy = {
  tools: {}, readonlyActions: [],
  actions: ["get", "configure", "pickup", "sync", "cancel", "approve", "reject", "answer", "remove"],
  checkpointActions: ["get"],
  contribution: {
    entry: { label: "GitHub", description: { zh: "GitHub 任务", en: "GitHub tasks" }, kind: "workspace" },
    panels: ["workspace"], artifactTools: [], toolViews: [], panelAlias: { prefix: "github:", kind: "workspace", title: "GitHub" },
  },
};
export const PENCIL_ID = "@chengzhiyi/pi-pencil";
/** OpenPencil (pi-pencil). The reviewed tool set is deliberately small. Agent changes apply directly as new
 * revisions; undoing one (`revert`), saving, syncing and locking stay human-only. `accept`/`reject` remain for
 * proposals stored by older builds. */
const PENCIL: HostedPluginPolicy = {
  tools: { pencil_read_me: "reference", pencil_status: "status", pencil_inspect: "inspect", pencil_render: "render", pencil_apply_changes: "apply" },
  readonlyActions: ["reference", "status", "inspect", "render"],
  actions: ["list", "get", "accept", "reject", "revert", "save", "open", "create", "rename", "selection", "sync", "lock"],
  // A freeze flushes a person's first edits in an empty workspace, which creates their design.
  checkpointActions: ["get", "list", "sync", "create"],
  contribution: {
    entry: { label: "OpenPencil", description: { zh: "UI 设计", en: "UI design" }, kind: "workspace" },
    panels: ["workspace", "editor"], artifactTools: ["pencil_apply_changes", "pencil_propose_changes"], toolViews: [], panelAlias: { prefix: "pencil:", kind: "editor", title: "OpenPencil" },
  },
  browser: { wasm: true },
  workspace: { files: [{ extension: ".fig", binary: true, maxBytes: MAX_WORKSPACE_FILE_BYTES, createDirectory: "designs" }] },
  runtime: { invokeTimeoutMs: 120_000 },
};
export const VIDEO_ID = "@chengzhiyi/pi-video";
/** pi-video on OpenFilm. The agent edits film.html and pages with its own file tools; these tools only run the
 * reviewed OpenFilm commands through the host's job runner, and the frame shows the host's own Studio. The person's
 * frame may also start the toolchain install (`setup`), list and cancel jobs; it holds no unsaved work. */
const VIDEO: HostedPluginPolicy = {
  tools: { video_open: "open", video_look: "look", video_render: "render", video_job: "job", video_manual: "manual" },
  readonlyActions: ["look", "job", "manual"],
  // `films`: the workspace's films for the panel's home; `create`: a new film the person starts by hand.
  actions: ["studio", "films", "create", "setup", "jobs", "job", "cancel"],
  checkpointActions: [],
  contribution: {
    entry: { label: "Video", description: { zh: "视频", en: "Video" }, kind: "workspace" },
    panels: ["workspace"], artifactTools: [], toolViews: [], panelAlias: { prefix: "video:", kind: "workspace", title: "Video" },
  },
  // Studio records voice-over, copies and goes full screen inside the panel.
  browser: { frames: ["studio"], allow: ["microphone", "clipboard-write", "fullscreen"] },
  jobs: { toolchain: "openfilm", commands: ["open", "look", "render", "manual"], services: ["studio"] },
  runtime: { invokeTimeoutMs: 60_000 },
};
/** Policies are inert without a matching catalog entry, so shipping GitHub's here shows no card by itself. */
export const DEFAULT_POLICIES: ReadonlyMap<string, HostedPluginPolicy> = new Map([[EXCALIDRAW_ID, EXCALIDRAW], [GITHUB_PLUGIN_ID, GITHUB], [PENCIL_ID, PENCIL], [VIDEO_ID, VIDEO]]);

export function policyFor(policies: ReadonlyMap<string, HostedPluginPolicy>, id: string): HostedPluginPolicy {
  const policy = policies.get(id);
  if (!policy) throw new HostedPluginError("unreviewed_plugin", "No trusted tool policy for this package");
  return policy;
}

/** Workspace rules for a plugin; reviewed policy only. Unknown plugins keep the historical default. */
export function workspaceRulesFor(policies: ReadonlyMap<string, HostedPluginPolicy>, id: string): readonly WorkspaceFileRule[] {
  const rules = policies.get(id)?.workspace?.files ?? DEFAULT_WORKSPACE_FILES;
  for (const rule of rules) {
    if (!/^\.[a-z0-9]{1,16}$/.test(rule.extension) || !Number.isSafeInteger(rule.maxBytes) || rule.maxBytes <= 0 || rule.maxBytes > MAX_WORKSPACE_FILE_BYTES
      || rule.createDirectory !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(rule.createDirectory)) throw new HostedPluginError("invalid_policy", "Invalid workspace file rule");
  }
  return rules;
}
export function invokeTimeoutFor(policies: ReadonlyMap<string, HostedPluginPolicy>, id: string): number | undefined {
  const value = policies.get(id)?.runtime?.invokeTimeoutMs;
  return value === undefined ? undefined : Math.min(Math.max(value, 1_000), 180_000);
}
