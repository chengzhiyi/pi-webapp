import type { HostedContribution, HostedFileHandler, HostedPluginStarter } from "#contracts/hosted-plugins.ts";
import { isWorkbenchEntryCategory } from "#contracts/workbench.ts";
import { HostedPluginError } from "../runtime/errors.ts";
import type { OfficialPlugin } from "./official-catalog.ts";
import { FRAME_FEATURES, MAX_WORKSPACE_FILE_BYTES, type FrameFeature, type HostedPluginPolicy, type SecretAuthPolicy, type WorkspaceFileRule } from "./plugin-policies.ts";
import { stableVersion } from "./versions.ts";

/** One plugin's complete host-side data: what the settings page shows, where to download it, and what it may do. */
export interface CatalogEntry extends OfficialPlugin { policy: HostedPluginPolicy }

/** Artwork keys the host ships. Anything else would be plugin-supplied markup, which the catalog never carries. */
export const CATALOG_ICONS = ["drawing", "design", "video", "spreadsheet", "stage3d", "document"] as const;
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*$/;
const CAPABILITY = /^[a-z][a-z0-9.-]{0,79}$/;
const TOOL = /^[a-z][a-z0-9_]{0,63}$/;
const ACTION = /^[a-z][a-z0-9_-]{0,63}$/;
const SECRET = /^[a-z][a-z0-9-]{0,63}$/;

/** Strict reader: every field is typed, bounded and named in the error, and unknown keys are rejected so typos never pass silently. */
class Reader {
  readonly where: string;
  constructor(where: string) { this.where = where; }
  fail(path: string, message: string): never { throw new HostedPluginError("invalid_catalog", `${this.where}: ${path} ${message}`); }
  object(value: unknown, path: string, keys: readonly string[], required: readonly string[] = keys): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) this.fail(path, "must be an object");
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record)) if (!keys.includes(key)) this.fail(`${path}.${key}`, "is not a known field");
    for (const key of required) if (record[key] === undefined) this.fail(`${path}.${key}`, "is required");
    return record;
  }
  string(value: unknown, path: string, max = 200, pattern?: RegExp): string {
    if (typeof value !== "string" || !value.trim() || value.length > max) this.fail(path, `must be a non-empty string of at most ${max} characters`);
    if (pattern && !pattern.test(value)) this.fail(path, `has an invalid format (${JSON.stringify(value)})`);
    return value;
  }
  strings(value: unknown, path: string, pattern: RegExp, max = 64): string[] {
    if (!Array.isArray(value) || value.length > max) this.fail(path, `must be an array of at most ${max} strings`);
    const items = value.map((item, i) => this.string(item, `${path}[${i}]`, 80, pattern));
    if (new Set(items).size !== items.length) this.fail(path, "contains duplicates");
    return items;
  }
  text(value: unknown, path: string, max = 500): { zh: string; en: string } {
    const record = this.object(value, path, ["zh", "en"]);
    return { zh: this.string(record.zh, `${path}.zh`, max), en: this.string(record.en, `${path}.en`, max) };
  }
  integer(value: unknown, path: string, min: number, max: number): number {
    if (!Number.isSafeInteger(value) || (value as number) < min || (value as number) > max) this.fail(path, `must be an integer from ${min} to ${max}`);
    return value as number;
  }
  https(value: unknown, path: string, host?: string): string {
    const text = this.string(value, path, 2048);
    let url: URL;
    try { url = new URL(text); } catch { this.fail(path, "must be an absolute URL"); }
    if (url.protocol !== "https:" || url.username || url.password || url.hash || host !== undefined && url.hostname !== host) this.fail(path, `must be an https URL${host ? ` on ${host}` : ""} without credentials or fragment`);
    return text;
  }
  subset(items: readonly string[], of: readonly string[], path: string, what: string): void {
    for (const item of items) if (!of.includes(item)) this.fail(path, `lists "${item}", which is not one of its ${what}`);
  }
}

function fileHandlers(r: Reader, value: unknown, path: string, panels: readonly string[]): HostedFileHandler[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) r.fail(path, "must be an array of 1 to 16 file handlers");
  const seen = new Set<string>();
  return value.map((raw, i) => {
    const p = `${path}[${i}]`;
    const item = r.object(raw, p, ["extensions", "mode", "panelKind"], ["extensions", "mode"]);
    const extensions = r.strings(item.extensions, `${p}.extensions`, /^\.[a-z0-9]{1,16}$/, 16);
    if (!extensions.length) r.fail(`${p}.extensions`, "must list at least one extension");
    for (const ext of extensions) {
      if (seen.has(ext)) r.fail(`${p}.extensions`, `duplicates extension "${ext}"`);
      seen.add(ext);
    }
    if (item.mode !== "default" && item.mode !== "option") r.fail(`${p}.mode`, 'must be "default" or "option"');
    const panelKind = item.panelKind !== undefined ? r.string(item.panelKind, `${p}.panelKind`, 64, ACTION) : undefined;
    if (panelKind !== undefined && !panels.includes(panelKind)) r.fail(`${p}.panelKind`, `lists "${panelKind}", which is not one of its panels`);
    return { extensions, mode: item.mode, ...(panelKind !== undefined ? { panelKind } : {}) };
  });
}

function contribution(r: Reader, value: unknown, path: string): HostedContribution {
  const c = r.object(value, path, ["entry", "panels", "artifactTools", "toolViews", "panelAlias", "fileHandlers"], ["entry", "panels", "artifactTools", "toolViews", "panelAlias"]);
  const entry = r.object(c.entry, `${path}.entry`, ["label", "description", "kind", "category", "requiresWorkspace", "multiple", "hidden"], ["label", "description", "kind"]);
  const category = entry.category;
  if (category !== undefined && !isWorkbenchEntryCategory(category)) r.fail(`${path}.entry.category`, 'must be "workspace" or "design"');
  if (entry.requiresWorkspace !== undefined && typeof entry.requiresWorkspace !== "boolean") r.fail(`${path}.entry.requiresWorkspace`, "must be a boolean");
  if (entry.multiple !== undefined && typeof entry.multiple !== "boolean") r.fail(`${path}.entry.multiple`, "must be a boolean");
  if (entry.hidden !== undefined && typeof entry.hidden !== "boolean") r.fail(`${path}.entry.hidden`, "must be a boolean");
  const alias = r.object(c.panelAlias, `${path}.panelAlias`, ["prefix", "kind", "title"]);
  const panels = r.strings(c.panels, `${path}.panels`, ACTION, 16);
  const handlers = c.fileHandlers !== undefined ? fileHandlers(r, c.fileHandlers, `${path}.fileHandlers`, panels) : undefined;
  return {
    entry: {
      label: r.string(entry.label, `${path}.entry.label`, 64),
      description: r.text(entry.description, `${path}.entry.description`, 120),
      kind: r.string(entry.kind, `${path}.entry.kind`, 32, ACTION),
      ...(category !== undefined ? { category } : {}),
      ...(entry.requiresWorkspace !== undefined ? { requiresWorkspace: entry.requiresWorkspace } : {}),
      ...(entry.multiple !== undefined ? { multiple: entry.multiple } : {}),
      ...(entry.hidden !== undefined ? { hidden: entry.hidden } : {}),
    },
    panels, artifactTools: r.strings(c.artifactTools, `${path}.artifactTools`, TOOL, 128), toolViews: r.strings(c.toolViews, `${path}.toolViews`, TOOL, 128),
    panelAlias: { prefix: r.string(alias.prefix, `${path}.panelAlias.prefix`, 32, /^[a-z][a-z0-9-]{0,30}:$/), kind: r.string(alias.kind, `${path}.panelAlias.kind`, 32, ACTION), title: r.string(alias.title, `${path}.panelAlias.title`, 64) },
    ...(handlers ? { fileHandlers: handlers } : {}),
  };
}

function workspaceFiles(r: Reader, value: unknown, path: string): WorkspaceFileRule[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) r.fail(path, "must be an array of 1 to 16 rules");
  return value.map((raw, i) => {
    const p = `${path}[${i}]`, rule = r.object(raw, p, ["extension", "binary", "maxBytes", "createDirectory"], ["extension", "binary", "maxBytes"]);
    if (typeof rule.binary !== "boolean") r.fail(`${p}.binary`, "must be a boolean");
    return {
      extension: r.string(rule.extension, `${p}.extension`, 17, /^\.[a-z0-9]{1,16}$/), binary: rule.binary, maxBytes: r.integer(rule.maxBytes, `${p}.maxBytes`, 1, MAX_WORKSPACE_FILE_BYTES),
      ...(rule.createDirectory !== undefined ? { createDirectory: r.string(rule.createDirectory, `${p}.createDirectory`, 64, /^[A-Za-z0-9_-]{1,64}$/) } : {}),
    };
  });
}

function secrets(r: Reader, value: unknown, path: string): Record<string, SecretAuthPolicy> {
  const record = r.object(value, path, Object.keys(value && typeof value === "object" ? value : {}), []);
  if (Object.keys(record).length > 16) r.fail(path, "declares more than 16 secrets");
  return Object.fromEntries(Object.entries(record).map(([name, raw]) => {
    const p = `${path}.${name}`;
    r.string(name, `${path} key`, 64, SECRET);
    const auth = r.object(raw, p, ["provider", "scope", "createUrl", "clientId"], ["provider", "scope", "createUrl"]);
    if (auth.provider !== "github") r.fail(`${p}.provider`, `must be "github" (the only sign-in the host implements)`);
    return [name, {
      provider: "github" as const, scope: r.string(auth.scope, `${p}.scope`, 200, /^[\w:. -]+$/), createUrl: r.https(auth.createUrl, `${p}.createUrl`, "github.com"),
      ...(auth.clientId !== undefined ? { clientId: r.string(auth.clientId, `${p}.clientId`, 64, /^[A-Za-z0-9._-]+$/) } : {}),
    }];
  }));
}

/** Validates one reviewed policy. The package itself can never widen what is accepted here. */
function parsePolicy(value: unknown, where: string, path: string, reviewed: boolean): HostedPluginPolicy {
  const r: Reader = new Reader(where);
  const p = r.object(value, path, ["tools", "readonlyActions", "actions", "checkpointActions", "contribution", "browser", "workspace", "runtime", "secrets", "downloads", "recovery", ...(reviewed ? ["jobs", "workflowJobs"] : [])], ["tools", "readonlyActions", "actions", "checkpointActions", "contribution"]);
  const tools = r.object(p.tools, `${path}.tools`, Object.keys(p.tools && typeof p.tools === "object" ? p.tools : {}), []);
  if (Object.keys(tools).length > 128) r.fail(`${path}.tools`, "declares more than 128 tools");
  for (const [name, action] of Object.entries(tools)) { r.string(name, `${path}.tools key`, 64, TOOL); r.string(action, `${path}.tools.${name}`, 64, ACTION); }
  const toolNames = Object.keys(tools), toolActions = Object.values(tools) as string[];
  const readonlyActions = r.strings(p.readonlyActions, `${path}.readonlyActions`, ACTION);
  const actions = r.strings(p.actions, `${path}.actions`, ACTION);
  const checkpointActions = r.strings(p.checkpointActions, `${path}.checkpointActions`, ACTION);
  r.subset(readonlyActions, toolActions, `${path}.readonlyActions`, "tool actions");
  r.subset(checkpointActions, actions, `${path}.checkpointActions`, "actions");
  const contributes = contribution(r, p.contribution, `${path}.contribution`);
  r.subset(contributes.artifactTools, toolNames, `${path}.contribution.artifactTools`, "tools");
  r.subset(contributes.toolViews, toolNames, `${path}.contribution.toolViews`, "tools");
  const policy: HostedPluginPolicy = { tools: tools as Record<string, string>, readonlyActions, actions, checkpointActions, contribution: contributes };
  if (p.browser !== undefined) {
    const browser = r.object(p.browser, `${path}.browser`, reviewed ? ["wasm", "media", "frames", "allow"] : ["wasm", "media", "allow"], []);
    if (browser.wasm !== undefined && typeof browser.wasm !== "boolean") r.fail(`${path}.browser.wasm`, "must be a boolean");
    if (browser.media !== undefined && typeof browser.media !== "boolean") r.fail(`${path}.browser.media`, "must be a boolean");
    policy.browser = {
      ...(browser.wasm !== undefined ? { wasm: browser.wasm as boolean } : {}),
      ...(browser.media !== undefined ? { media: browser.media as boolean } : {}),
    };
    if (browser.frames !== undefined) policy.browser.frames = r.strings(browser.frames, `${path}.browser.frames`, ACTION, 16);
    if (browser.allow !== undefined) {
      const allow = r.strings(browser.allow, `${path}.browser.allow`, ACTION, FRAME_FEATURES.length);
      r.subset(allow, FRAME_FEATURES, `${path}.browser.allow`, "supported browser features");
      policy.browser.allow = allow as FrameFeature[];
    }
  }
  if (p.jobs !== undefined) {
    const jobs = r.object(p.jobs, `${path}.jobs`, ["toolchain", "commands", "services", "scripts"], ["toolchain", "commands", "services"]);
    let scripts: Record<string, string> | undefined;
    if (jobs.scripts !== undefined) {
      const rawScripts = r.object(jobs.scripts, `${path}.jobs.scripts`, Object.keys(jobs.scripts && typeof jobs.scripts === "object" ? jobs.scripts : {}), []);
      const keys = Object.keys(rawScripts);
      if (keys.length > 8) r.fail(`${path}.jobs.scripts`, "declares more than 8 scripts");
      scripts = {};
      for (const [k, v] of Object.entries(rawScripts)) {
        r.string(k, `${path}.jobs.scripts key`, 64, ACTION);
        const rel = r.string(v, `${path}.jobs.scripts.${k}`, 160, /^dist\/[\w./-]+\.py$/);
        if (rel.includes("..")) r.fail(`${path}.jobs.scripts.${k}`, "must not traverse directories");
        scripts[k] = rel;
      }
    }
    policy.jobs = {
      toolchain: r.string(jobs.toolchain, `${path}.jobs.toolchain`, 64, ACTION),
      commands: r.strings(jobs.commands, `${path}.jobs.commands`, ACTION, 16),
      services: r.strings(jobs.services, `${path}.jobs.services`, ACTION, 16),
      ...(scripts ? { scripts } : {}),
    };
    r.subset(policy.browser?.frames ?? [], policy.jobs.services, `${path}.browser.frames`, "reviewed job services");
  } else if (policy.browser?.frames?.length) {
    r.fail(`${path}.browser.frames`, "requires reviewed job services");
  }
  if (p.workflowJobs !== undefined) {
    const wf = r.object(p.workflowJobs, `${path}.workflowJobs`, ["actions", "statusAction", "cancelAction", "maxRunMs", "heartbeatTimeoutMs"], ["actions"]);
    const reviewedActions = [...new Set([...toolActions, ...actions])];
    const wfActions = r.strings(wf.actions, `${path}.workflowJobs.actions`, ACTION, 32);
    if (!wfActions.length) r.fail(`${path}.workflowJobs.actions`, "must list at least one action");
    r.subset(wfActions, reviewedActions, `${path}.workflowJobs.actions`, "reviewed actions");
    const statusAction = wf.statusAction !== undefined ? r.string(wf.statusAction, `${path}.workflowJobs.statusAction`, 64, ACTION) : undefined;
    if (statusAction !== undefined) r.subset([statusAction], reviewedActions, `${path}.workflowJobs.statusAction`, "reviewed actions");
    const cancelAction = wf.cancelAction !== undefined ? r.string(wf.cancelAction, `${path}.workflowJobs.cancelAction`, 64, ACTION) : undefined;
    if (cancelAction !== undefined) r.subset([cancelAction], reviewedActions, `${path}.workflowJobs.cancelAction`, "reviewed actions");
    const maxRunMs = wf.maxRunMs !== undefined ? r.integer(wf.maxRunMs, `${path}.workflowJobs.maxRunMs`, 1_000, 7_200_000) : undefined;
    const heartbeatTimeoutMs = wf.heartbeatTimeoutMs !== undefined ? r.integer(wf.heartbeatTimeoutMs, `${path}.workflowJobs.heartbeatTimeoutMs`, 5_000, 600_000) : undefined;
    policy.workflowJobs = {
      actions: wfActions,
      ...(statusAction !== undefined ? { statusAction } : {}),
      ...(cancelAction !== undefined ? { cancelAction } : {}),
      ...(maxRunMs !== undefined ? { maxRunMs } : {}),
      ...(heartbeatTimeoutMs !== undefined ? { heartbeatTimeoutMs } : {}),
    };
  }
  if (p.workspace !== undefined) policy.workspace = { files: workspaceFiles(r, r.object(p.workspace, `${path}.workspace`, ["files"]).files, `${path}.workspace.files`) };
  if (p.runtime !== undefined) {
    const runtime = r.object(p.runtime, `${path}.runtime`, ["invokeTimeoutMs"], []);
    policy.runtime = runtime.invokeTimeoutMs === undefined ? {} : { invokeTimeoutMs: r.integer(runtime.invokeTimeoutMs, `${path}.runtime.invokeTimeoutMs`, 1_000, 180_000) };
  }
  if (p.secrets !== undefined) policy.secrets = secrets(r, p.secrets, `${path}.secrets`);
  if (p.downloads !== undefined) {
    const dl = r.object(p.downloads, `${path}.downloads`, ["extensions", "maxBytes"], ["extensions"]);
    policy.downloads = {
      extensions: r.strings(dl.extensions, `${path}.downloads.extensions`, /^[a-z0-9]{1,16}$/, 32),
      ...(dl.maxBytes !== undefined ? { maxBytes: r.integer(dl.maxBytes, `${path}.downloads.maxBytes`, 1, MAX_WORKSPACE_FILE_BYTES) } : {}),
    };
  }
  if (p.recovery !== undefined) {
    const rec = r.object(p.recovery, `${path}.recovery`, ["draftPrefix", "draftExtension"], []);
    policy.recovery = {
      ...(rec.draftPrefix !== undefined ? { draftPrefix: r.string(rec.draftPrefix, `${path}.recovery.draftPrefix`, 64, /^[a-z][a-z0-9._:-]{1,63}$/) } : {}),
      ...(rec.draftExtension !== undefined ? { draftExtension: r.string(rec.draftExtension, `${path}.recovery.draftExtension`, 17, /^\.[a-z0-9]{1,16}$/) } : {}),
    };
  }
  return policy;
}

function starter(r: Reader, value: unknown, path: string): HostedPluginStarter {
  const s = r.object(value, path, ["title", "description", "prompt"]);
  return {
    title: r.text(s.title, `${path}.title`, 80),
    description: r.text(s.description, `${path}.description`, 160),
    prompt: r.text(s.prompt, `${path}.prompt`, 600),
  };
}

const ENTRY_KEYS = ["id", "name", "icon", "description", "starter", "registry", "recommendedVersion", "requiredCapabilities", "reviewed", "policy"] as const;
/** Validates one catalog entry: the shape shared by the bundled official file and a dev package's own `piWebappCatalog` block. */
export function parseCatalogEntry(value: unknown, where: string, path = "plugin", reviewed = false): CatalogEntry {
  const r: Reader = new Reader(where);
  const e = r.object(value, path, ENTRY_KEYS, ["id", "name", "description", "registry", "recommendedVersion", "requiredCapabilities", "policy"]);
  const id = r.string(e.id, `${path}.id`, 214, PACKAGE_NAME);
  if (e.icon !== undefined && !(CATALOG_ICONS as readonly unknown[]).includes(e.icon)) r.fail(`${path}.icon`, `must be one of ${CATALOG_ICONS.join(", ")}`);
  const registry = r.https(e.registry, `${path}.registry`);
  if (new URL(registry).origin !== registry) r.fail(`${path}.registry`, "must be a bare origin such as https://registry.npmjs.org");
  const recommendedVersion = r.string(e.recommendedVersion, `${path}.recommendedVersion`, 64);
  if (!stableVersion(recommendedVersion)) r.fail(`${path}.recommendedVersion`, "must be a stable x.y.z version");
  if (e.reviewed !== undefined) r.string(e.reviewed, `${path}.reviewed`, 1000);
  const starterEntry = e.starter !== undefined ? starter(r, e.starter, `${path}.starter`) : undefined;
  return {
    id, name: r.string(e.name, `${path}.name`, 64), ...(e.icon !== undefined ? { icon: e.icon as CatalogEntry["icon"] } : {}),
    description: r.text(e.description, `${path}.description`),
    ...(starterEntry !== undefined ? { starter: starterEntry } : {}),
    registry, recommendedVersion,
    requiredCapabilities: r.strings(e.requiredCapabilities, `${path}.requiredCapabilities`, CAPABILITY),
    policy: parsePolicy(e.policy, where, `${path}.policy`, reviewed),
  };
}

/** Validates a whole catalog document (`{ schemaVersion: 1, plugins: [...] }`); ids must be unique. */
export function parseCatalog(value: unknown, where: string): CatalogEntry[] {
  const r: Reader = new Reader(where);
  const doc = r.object(value, "catalog", ["schemaVersion", "plugins"]);
  if (doc.schemaVersion !== 1) r.fail("catalog.schemaVersion", "must be 1");
  if (!Array.isArray(doc.plugins) || doc.plugins.length > 64) r.fail("catalog.plugins", "must be an array of at most 64 entries");
  const entries = doc.plugins.map((item, i) => parseCatalogEntry(item, where, `catalog.plugins[${i}]`, true));
  const ids = entries.map(entry => entry.id);
  for (const [i, id] of ids.entries()) if (ids.indexOf(id) !== i) r.fail(`catalog.plugins[${i}].id`, `duplicates ${id}`);
  return entries;
}

/** Deep-freezes parsed data so no consumer can widen a reviewed policy at runtime. */
export function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) { Object.freeze(value); for (const child of Object.values(value)) deepFreeze(child); }
  return value;
}
