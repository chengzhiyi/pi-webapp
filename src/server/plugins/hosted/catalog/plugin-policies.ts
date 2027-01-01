import type { HostedContribution } from "#contracts/hosted-plugins.ts";
import { HostedPluginError } from "../runtime/errors.ts";
import type { JobsPolicy } from "../capabilities/jobs.ts";

/** Reviewed, host-owned long-running workflow job policy: which actions are exempt from the 180s sync cap and how async handles are polled/cancelled. */
export interface WorkflowJobsPolicy {
  actions: readonly string[];
  statusAction?: string;
  cancelAction?: string;
  maxRunMs?: number;
  heartbeatTimeoutMs?: number;
}

/** Reviewed, host-owned trust data for one catalog plugin. The package cannot widen it: its tools, UI actions and contribution are fixed here. */
export interface HostedPluginPolicy {
  /** Reviewed agent tool allowlist (tool name -> runtime action). Unreviewed, duplicated, or mismatched descriptors are rejected. */
  tools: Readonly<Record<string, string>>;
  /** Actions that tools may mark `readonly`; every other action must not. */
  readonlyActions: readonly string[];
  /** Actions the plugin's own frames may invoke through the host. */
  actions: readonly string[];
  /** Subset of `actions` admitted during a switch barrier (checkpoint synchronization only). */
  checkpointActions: readonly string[];
  contribution: HostedContribution;
  /** Reviewed browser permissions. `wasm` adds 'wasm-unsafe-eval'; `media` adds `media-src 'self' data: blob:` to this plugin's served resources only. */
  browser?: { wasm?: boolean; media?: boolean; frames?: readonly string[]; allow?: readonly FrameFeature[] };
  /** Reviewed host-run toolchain: which commands and services this plugin may ask the host to run. */
  jobs?: JobsPolicy;
  /** Reviewed long-running workflow job policy (async handle polling & 180s sync cap exemption). */
  workflowJobs?: WorkflowJobsPolicy;
  /** Reviewed workspace file rules. Absent = the historical `.excalidraw` text rule. */
  workspace?: { files: readonly WorkspaceFileRule[] };
  /** Reviewed per-invocation timeout (default 30 s, max 180 s). */
  runtime?: { invokeTimeoutMs?: number };
  /** Reviewed browser sign-in for secrets the package declares. Absent = the user pastes the value. */
  secrets?: Readonly<Record<string, SecretAuthPolicy>>;
  /** Optional download extension allowlist (supplements or constrains manifest `downloads`). */
  downloads?: { extensions: readonly string[]; maxBytes?: number };
  /** Optional local recovery draft metadata. */
  recovery?: { draftPrefix?: string; draftExtension?: string };
  /** True for user-opted external/third-party packages whose tools come from the package's own `describe()` within protocol limits. */
  selfDescribedTools?: boolean;
}
/** How the host helps the user obtain one secret. Built-in preset: `"github"`; custom RFC 8628 device flow providers are also supported. */
export interface SecretAuthPolicy {
  provider: string;
  /** OAuth scope requested by the device flow. */
  scope: string;
  /** Pre-filled "create a token" page, opened when browser sign-in is unavailable. */
  createUrl: string;
  /** Public OAuth App client id (device flow, no secret). Absent = the host's own OAuth App for known presets. */
  clientId?: string;
  /** Custom RFC 8628 device authorization endpoint (for non-preset providers). */
  deviceUrl?: string;
  /** Custom RFC 8628 token endpoint (for non-preset providers). */
  tokenUrl?: string;
  /** Expected verification URI origin (e.g. `https://gitlab.com`). */
  verificationOrigin?: string;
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
