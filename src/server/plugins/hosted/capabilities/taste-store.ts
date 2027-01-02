import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { RevisionMeta, RevisionRevertNotice } from "#contracts/revisions.ts";
import {
  TASTE_LIMITS,
  TASTE_MANAGED_MARKER,
  TASTE_SKILL_NAMES,
  type TasteContextResponse,
  type TasteEvidence,
  type TasteListResponse,
  type TastePromptItem,
  type TasteRecord,
  type TasteScope,
  type TasteSignalKind,
  type TasteVersionActor,
  type TasteVersionEntry,
} from "#contracts/taste.ts";
import { HostedPluginError } from "../runtime/errors.ts";

const GENERIC_SUMMARY_RE =
  /^(?:autosave|auto[- ]?save|save|saved|sync|synced|checkpoint|snapshot|update|updated|edit|edited|manual edit|canvas edit|restore|restored|revert|reverted|initial|init|untitled|unknown|patch|applied)$/i;

interface TasteScopeFile {
  version: 1;
  scope: TasteScope;
  workspaceCwd?: string;
  workspaceHash?: string;
  tastes: TasteRecord[];
  updatedAt: number;
}

interface TasteVersionSnapshot extends TasteVersionEntry {
  tastes: TasteRecord[];
  skillContent: string | null;
}

interface TasteVersionsFile {
  version: 1;
  nextSeq: number;
  items: TasteVersionSnapshot[];
}

interface DerivedSignal {
  plugin: string;
  trigger: string;
  rule: string;
  initialConfidence: number;
  kind: TasteSignalKind;
  evidenceSummary: string;
  entityId?: string;
  revId?: string;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0.5;
  return Math.round(Math.max(0, Math.min(1, value)) * 100) / 100;
}

export function deriveTastePluginKey(raw: string | undefined): string {
  const cleaned = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (!cleaned || cleaned === "*" || cleaned === "all" || cleaned === "any" || cleaned === "general") return "*";
  const withoutScope = cleaned.includes("/") ? cleaned.slice(cleaned.lastIndexOf("/") + 1) : cleaned;
  const withoutPrefix = withoutScope.startsWith("pi-") && withoutScope.length > 3 ? withoutScope.slice(3) : withoutScope;
  return withoutPrefix.replace(/[^a-z0-9._-]+/g, "-").slice(0, 64) || "*";
}

function normalizeRuleText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, TASTE_LIMITS.maxRuleLength);
}

function normalizeTriggerText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim().slice(0, TASTE_LIMITS.maxTriggerLength);
}

function normalizeRuleKey(plugin: string, rule: string): string {
  const normPlugin = deriveTastePluginKey(plugin);
  const normRule = normalizeRuleText(rule)
    .toLowerCase()
    .replace(/[`'"“”‘’.,!?;:()[\]{}，。！？；：（）【】]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${normPlugin}::${normRule}`;
}

function isMeaningfulSummary(raw: string | undefined): boolean {
  const text = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  return text.length >= 4 && !GENERIC_SUMMARY_RE.test(text);
}

export function resolveSharedTasteBaseDir(explicit?: string): string {
  if (explicit && explicit.trim()) return resolve(explicit.trim());
  if (process.env.COLAYER_TASTE_DIR?.trim()) return resolve(process.env.COLAYER_TASTE_DIR.trim());
  const xdg = process.env.XDG_DATA_HOME?.trim();
  return join(xdg || join(homedir(), ".local", "share"), "colayer-tastes");
}

function resolveGlobalSkillsDir(explicit?: string): string {
  if (explicit && explicit.trim()) return resolve(explicit.trim());
  return join(homedir(), ".agents", "skills");
}

async function readJsonSafe<T>(path: string): Promise<T | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch {
    return null;
  }
}

async function writeAtomicJson(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  await rename(tmp, path);
}

function cloneTastes(tastes: readonly TasteRecord[]): TasteRecord[] {
  return tastes.map(item => ({ ...item, evidence: item.evidence.map(e => ({ ...e })) }));
}

function toPublicVersion(entry: TasteVersionSnapshot): TasteVersionEntry {
  return {
    seq: entry.seq,
    actor: entry.actor,
    summary: entry.summary,
    createdAt: entry.createdAt,
    tasteCount: entry.tasteCount,
    activeCount: entry.activeCount,
    ...(entry.skillPath ? { skillPath: entry.skillPath } : {}),
    skillSynced: entry.skillSynced,
  };
}

function shouldAutoSyncSkill(tastes: readonly TasteRecord[]): boolean {
  const active = tastes.filter(t => t.status === "active" && t.confidence >= TASTE_LIMITS.activationConfidence);
  return active.length >= TASTE_LIMITS.autoSkillMinActive || active.some(t => t.confidence >= TASTE_LIMITS.autoSkillHighConfidence);
}

export function selectActiveTastes(
  workspaceTastes: readonly TasteRecord[],
  globalTastes: readonly TasteRecord[],
  plugin?: string,
  limit: number = TASTE_LIMITS.maxInjectedTastes,
): TastePromptItem[] {
  const target = deriveTastePluginKey(plugin);
  const matches = (t: TasteRecord) => target === "*" || t.plugin === "*" || t.plugin === target;
  const combined = [...workspaceTastes, ...globalTastes]
    .filter(t => t.status === "active" && t.confidence >= TASTE_LIMITS.activationConfidence && matches(t))
    .sort((a, b) => {
      const aExact = target !== "*" && a.plugin === target ? 1 : 0;
      const bExact = target !== "*" && b.plugin === target ? 1 : 0;
      if (aExact !== bExact) return bExact - aExact;
      const aWs = a.scope === "workspace" ? 1 : 0;
      const bWs = b.scope === "workspace" ? 1 : 0;
      if (aWs !== bWs) return bWs - aWs;
      if (b.confidence !== a.confidence) return b.confidence - a.confidence;
      return b.updatedAt - a.updatedAt;
    });
  const seen = new Set<string>();
  const out: TastePromptItem[] = [];
  for (const item of combined) {
    const key = normalizeRuleKey(item.plugin, item.rule);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id: item.id, scope: item.scope, plugin: item.plugin, trigger: item.trigger, rule: item.rule, confidence: item.confidence });
    if (out.length >= limit) break;
  }
  return out;
}

export function formatTastePromptSection(items: readonly TastePromptItem[], plugin?: string): string {
  if (!items.length) return "";
  const target = deriveTastePluginKey(plugin);
  const heading = target !== "*" ? `[Creative Preferences — Workspace & Global (${target})]` : "[Creative Preferences — Workspace & Global]";
  const lines = [
    heading,
    "Follow these learned creative preferences unless the user explicitly overrides them in the current request:",
    ...items.map(item => `- [${item.scope}/${item.plugin === "*" ? "general" : item.plugin}] ${item.rule}${item.trigger ? ` (${item.trigger})` : ""}`),
  ];
  return lines.join("\n");
}

function renderTasteSkillMarkdown(scope: TasteScope, tastes: readonly TasteRecord[], workspaceName?: string): string {
  const active = tastes
    .filter(t => t.status === "active" && t.confidence >= TASTE_LIMITS.activationConfidence)
    .sort((a, b) => a.plugin.localeCompare(b.plugin) || b.confidence - a.confidence || b.updatedAt - a.updatedAt);
  const skillName = TASTE_SKILL_NAMES[scope];
  const label = scope === "workspace" ? workspaceName || "this workspace" : "all workspaces";
  const plugins = [...new Set(active.map(t => t.plugin).filter(p => p !== "*"))];
  const pluginHint = plugins.length ? ` Plugins: ${plugins.join(", ")}.` : "";
  const description = scope === "workspace"
    ? `Learned workspace-isolated creative preferences for ${label} (${active.length} active rule${active.length === 1 ? "" : "s"}).${pluginHint}`
    : `Personal global creative preferences across workspaces (${active.length} active rule${active.length === 1 ? "" : "s"}).${pluginHint}`;

  const grouped = new Map<string, TasteRecord[]>();
  for (const item of active) {
    const key = item.plugin === "*" ? "General" : item.plugin;
    grouped.set(key, [...(grouped.get(key) ?? []), item]);
  }
  const sections = [...grouped.entries()].map(([group, items]) =>
    `## ${group}\n\n${items.map(i => `- ${i.rule}${i.trigger ? ` — *Trigger:* ${i.trigger}` : ""} *(confidence: ${Math.round(i.confidence * 100)}%)*`).join("\n")}`,
  );
  return `---\nname: ${skillName}\ndescription: ${description}\n---\n\n${TASTE_MANAGED_MARKER}\n\n# ${scope === "workspace" ? `Workspace Creative Preferences (${label})` : "Global Creative Preferences"}\n\nApply these learned creative preferences when creating or updating visual canvases and documents in ${label}.\n\n${sections.length ? sections.join("\n\n") : "## Preferences\n\n- No active preferences yet."}\n\n---\n\n> Both humans and agents can edit this file directly, or undo/restore preference versions at any time.\n`;
}

export interface HostedTasteStoreOptions {
  baseDir?: string;
  globalSkillsDir?: string;
  autoSyncSkill?: boolean;
}

/**
 * Shared workspace-isolated creative taste store interoperable with CoLayer (`colayer-tastes`).
 * Captures passive signals from reverts & AI->Human revisions without confirmation dialogs,
 * maintains versioned snapshots, and auto-syncs undoable `.agents/skills/` SKILL.md artifacts.
 */
export class HostedTasteStore {
  readonly baseDir: string;
  readonly globalSkillsDir: string;
  private readonly autoSyncSkill: boolean;
  private readonly lastRevisionByEntity = new Map<string, RevisionMeta>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: HostedTasteStoreOptions = {}) {
    this.baseDir = resolveSharedTasteBaseDir(options.baseDir);
    this.globalSkillsDir = resolveGlobalSkillsDir(options.globalSkillsDir);
    this.autoSyncSkill = options.autoSyncSkill ?? true;
  }

  private serialized<T>(task: () => Promise<T>): Promise<T> {
    const next = this.queue.then(task, task);
    this.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  private async scopePaths(scope: TasteScope, cwd?: string) {
    if (scope === "global") {
      const dir = join(this.baseDir, "global");
      return {
        dir,
        storePath: join(dir, "tastes.json"),
        versionsPath: join(dir, "versions.json"),
        skillPath: join(this.globalSkillsDir, TASTE_SKILL_NAMES.global, "SKILL.md"),
      };
    }
    if (!cwd?.trim()) throw new HostedPluginError("invalid_input", "Workspace cwd is required", { status: 400 });
    const abs = resolve(cwd);
    const canonicalCwd = await realpath(abs).catch(() => abs);
    const hash = sha256Hex(canonicalCwd).slice(0, 16);
    const dir = join(this.baseDir, "workspaces", hash);
    return {
      dir,
      storePath: join(dir, "tastes.json"),
      versionsPath: join(dir, "versions.json"),
      skillPath: join(canonicalCwd, ".agents", "skills", TASTE_SKILL_NAMES.workspace, "SKILL.md"),
      canonicalCwd,
      hash,
    };
  }

  private async readScope(scope: TasteScope, cwd?: string) {
    const paths = await this.scopePaths(scope, cwd);
    const raw = await readJsonSafe<TasteScopeFile>(paths.storePath);
    const data: TasteScopeFile = raw && Array.isArray(raw.tastes)
      ? raw
      : { version: 1, scope, ...(paths.canonicalCwd ? { workspaceCwd: paths.canonicalCwd } : {}), ...(paths.hash ? { workspaceHash: paths.hash } : {}), tastes: [], updatedAt: Date.now() };
    const rawVersions = await readJsonSafe<TasteVersionsFile>(paths.versionsPath);
    const versions: TasteVersionsFile = rawVersions && Array.isArray(rawVersions.items)
      ? rawVersions
      : { version: 1, nextSeq: 1, items: [] };
    return { paths, data, versions };
  }

  private async writeManagedSkill(skillPath: string, content: string | null): Promise<boolean> {
    let existing: string | null = null;
    try { existing = await readFile(skillPath, "utf8"); } catch { existing = null; }
    if (existing !== null && !existing.includes(TASTE_MANAGED_MARKER)) return false;
    if (content === null) {
      if (existing !== null) await rm(skillPath, { force: true });
      return true;
    }
    await mkdir(dirname(skillPath), { recursive: true });
    await writeFile(skillPath, content, "utf8");
    return true;
  }

  private applySignal(tastes: TasteRecord[], scope: TasteScope, signal: DerivedSignal): TasteRecord {
    const key = normalizeRuleKey(signal.plugin, signal.rule);
    const now = Date.now();
    const ev: TasteEvidence = {
      kind: signal.kind,
      at: now,
      ...(signal.entityId ? { entityId: signal.entityId } : {}),
      ...(signal.revId ? { revId: signal.revId } : {}),
      summary: signal.evidenceSummary.slice(0, TASTE_LIMITS.maxSummaryLength),
    };
    const existing = tastes.find(item => normalizeRuleKey(item.plugin, item.rule) === key);
    if (existing) {
      if (existing.status === "dismissed" && signal.kind !== "manual" && signal.kind !== "agent") return existing;
      existing.occurrences += 1;
      existing.confidence = clampConfidence(Math.max(existing.confidence, signal.initialConfidence) + 0.2);
      if (existing.confidence >= TASTE_LIMITS.activationConfidence && existing.status !== "promoted") existing.status = "active";
      existing.evidence = [...existing.evidence, ev].slice(-TASTE_LIMITS.maxEvidencePerTaste);
      existing.updatedAt = now;
      return existing;
    }
    const confidence = clampConfidence(signal.initialConfidence);
    const created: TasteRecord = {
      id: `tst_${randomUUID().slice(0, 10)}`,
      scope,
      plugin: deriveTastePluginKey(signal.plugin),
      trigger: normalizeTriggerText(signal.trigger),
      rule: normalizeRuleText(signal.rule),
      confidence,
      occurrences: 1,
      status: confidence >= TASTE_LIMITS.activationConfidence ? "active" : "candidate",
      evidence: [ev],
      createdAt: now,
      updatedAt: now,
    };
    tastes.push(created);
    return created;
  }

  private commitMutation(params: {
    scope: TasteScope;
    cwd?: string;
    actor: TasteVersionActor;
    summary: string;
    syncSkillMode: "auto" | "force" | "skip";
    explicitSkillContent?: string | null;
    mutate: (data: TasteScopeFile) => boolean;
  }) {
    return this.serialized(async () => {
      const { paths, data, versions } = await this.readScope(params.scope, params.cwd);
      const changed = params.mutate(data);
      if (!changed && params.syncSkillMode !== "force") {
        return { changed: false, version: null as TasteVersionEntry | null, skillPath: undefined as string | undefined, skillSynced: false };
      }
      data.updatedAt = Date.now();
      if (data.tastes.length > TASTE_LIMITS.maxTastesPerScope) {
        data.tastes.sort((a, b) => b.updatedAt - a.updatedAt);
        data.tastes = data.tastes.slice(0, TASTE_LIMITS.maxTastesPerScope);
      }

      let skillSynced = false;
      let skillContent: string | null = null;
      try { skillContent = await readFile(paths.skillPath, "utf8"); } catch { skillContent = null; }

      if (params.explicitSkillContent !== undefined) {
        skillSynced = await this.writeManagedSkill(paths.skillPath, params.explicitSkillContent);
        skillContent = params.explicitSkillContent;
      } else if (
        params.syncSkillMode === "force" ||
        (params.syncSkillMode === "auto" && this.autoSyncSkill && shouldAutoSyncSkill(data.tastes))
      ) {
        const active = data.tastes.filter(t => t.status === "active" && t.confidence >= TASTE_LIMITS.activationConfidence);
        const nextMd = active.length > 0
          ? renderTasteSkillMarkdown(params.scope, data.tastes, paths.canonicalCwd ? basename(paths.canonicalCwd) : undefined)
          : null;
        skillSynced = await this.writeManagedSkill(paths.skillPath, nextMd);
        if (skillSynced) {
          skillContent = nextMd;
          for (const t of active) {
            if (nextMd) t.promotedSkillPath = paths.skillPath;
            else delete t.promotedSkillPath;
          }
        }
      }

      const activeCount = data.tastes.filter(t => t.status === "active" && t.confidence >= TASTE_LIMITS.activationConfidence).length;
      const snapshot: TasteVersionSnapshot = {
        seq: versions.nextSeq,
        actor: params.actor,
        summary: params.summary.slice(0, TASTE_LIMITS.maxSummaryLength),
        createdAt: Date.now(),
        tasteCount: data.tastes.length,
        activeCount,
        ...(skillSynced ? { skillPath: paths.skillPath } : {}),
        skillSynced,
        tastes: cloneTastes(data.tastes),
        skillContent,
      };
      versions.nextSeq += 1;
      versions.items.push(snapshot);
      if (versions.items.length > TASTE_LIMITS.maxVersionsPerScope) {
        versions.items.splice(0, versions.items.length - TASTE_LIMITS.maxVersionsPerScope);
      }
      await writeAtomicJson(paths.storePath, data);
      await writeAtomicJson(paths.versionsPath, versions);
      return { changed: true, version: toPublicVersion(snapshot), skillPath: skillSynced ? paths.skillPath : undefined, skillSynced };
    });
  }

  async observeRevert(params: { cwd: string; notice: RevisionRevertNotice }): Promise<void> {
    const plugin = deriveTastePluginKey(params.notice.alias || params.notice.pluginId);
    const reason = typeof params.notice.userReason === "string" ? normalizeRuleText(params.notice.userReason) : "";
    let signal: DerivedSignal | null = null;
    if (reason.length >= 3) {
      signal = {
        plugin,
        trigger: normalizeTriggerText(`When editing ${plugin} canvas`),
        rule: reason,
        initialConfidence: 0.75,
        kind: "revert",
        evidenceSummary: `Reverted v${params.notice.revertedFromSeq} with note: ${reason}`,
        entityId: params.notice.entityId,
        revId: params.notice.revertedFromRevId,
      };
    } else if (isMeaningfulSummary(params.notice.revertedFromSummary)) {
      const prev = normalizeRuleText(params.notice.revertedFromSummary);
      signal = {
        plugin,
        trigger: normalizeTriggerText(`When updating ${plugin} canvas`),
        rule: normalizeRuleText(`Avoid repeating reverted edit pattern: ${prev}`),
        initialConfidence: 0.45,
        kind: "revert",
        evidenceSummary: `Reverted v${params.notice.revertedFromSeq} (${prev})`,
        entityId: params.notice.entityId,
        revId: params.notice.revertedFromRevId,
      };
    }
    if (!signal) return;
    await this.commitMutation({
      scope: "workspace",
      cwd: params.cwd,
      actor: "auto",
      summary: `Learned from undo: ${signal.rule}`,
      syncSkillMode: "auto",
      mutate: data => this.applySignal(data.tastes, "workspace", signal!).status !== "dismissed",
    });
  }

  async observeRevision(params: { workspaceId: string; cwd: string; pluginId: string; meta: RevisionMeta }): Promise<void> {
    const key = `${params.workspaceId}::${params.pluginId}::${params.meta.entityId}`;
    const prev = this.lastRevisionByEntity.get(key);
    this.lastRevisionByEntity.set(key, params.meta);
    if (!prev || prev.actor !== "agent" || params.meta.actor !== "human" || prev.sha256 === params.meta.sha256) return;
    const deltaMs = params.meta.createdAt - prev.createdAt;
    if (deltaMs < 0 || deltaMs > TASTE_LIMITS.overrideWindowMs || !isMeaningfulSummary(params.meta.summary)) return;
    const plugin = deriveTastePluginKey(params.pluginId);
    const humanSummary = normalizeRuleText(params.meta.summary);
    const signal: DerivedSignal = {
      plugin,
      trigger: normalizeTriggerText(`After ${isMeaningfulSummary(prev.summary) ? prev.summary : "AI canvas update"}`),
      rule: normalizeRuleText(`Match user manual adjustment: ${humanSummary}`),
      initialConfidence: 0.45,
      kind: "human_override",
      evidenceSummary: `Human adjusted v${prev.seq} -> v${params.meta.seq}: ${humanSummary}`,
      entityId: params.meta.entityId,
      revId: params.meta.revId,
    };
    await this.commitMutation({
      scope: "workspace",
      cwd: params.cwd,
      actor: "auto",
      summary: `Observed adjustment: ${signal.rule}`,
      syncSkillMode: "auto",
      mutate: data => this.applySignal(data.tastes, "workspace", signal).status !== "dismissed",
    });
  }

  async upsert(params: {
    cwd?: string;
    scope: TasteScope;
    plugin?: string;
    rule: string;
    trigger?: string;
    confidence?: number;
    actor?: TasteVersionActor;
    syncSkill?: boolean;
  }) {
    const rule = normalizeRuleText(params.rule);
    if (rule.length < 2) throw new HostedPluginError("invalid_input", "Preference rule must be at least 2 characters", { status: 400 });
    const plugin = deriveTastePluginKey(params.plugin);
    const actor = params.actor ?? "human";
    const signal: DerivedSignal = {
      plugin,
      trigger: normalizeTriggerText(params.trigger || (plugin === "*" ? "General canvas work" : `When editing ${plugin}`)),
      rule,
      initialConfidence: clampConfidence(params.confidence ?? 0.8),
      kind: actor === "agent" ? "agent" : "manual",
      evidenceSummary: `${actor === "agent" ? "Agent" : "User"} saved preference`,
    };
    let saved!: TasteRecord;
    const res = await this.commitMutation({
      scope: params.scope,
      cwd: params.cwd,
      actor,
      summary: `Saved preference: ${rule}`,
      syncSkillMode: params.syncSkill ? "force" : "auto",
      mutate: data => {
        saved = this.applySignal(data.tastes, params.scope, signal);
        if (saved.status === "dismissed") saved.status = "active";
        return true;
      },
    });
    return { record: saved, version: res.version!, ...(res.skillPath ? { skillPath: res.skillPath } : {}) };
  }

  async dismiss(params: { cwd?: string; scope: TasteScope; id: string; actor?: TasteVersionActor }) {
    const res = await this.commitMutation({
      scope: params.scope,
      cwd: params.cwd,
      actor: params.actor ?? "human",
      summary: `Dismissed preference ${params.id}`,
      syncSkillMode: "auto",
      mutate: data => {
        const target = data.tastes.find(t => t.id === params.id);
        if (!target || target.status === "dismissed") return false;
        target.status = "dismissed";
        target.confidence = clampConfidence(target.confidence - 0.25);
        target.updatedAt = Date.now();
        return true;
      },
    });
    return { dismissed: res.changed, version: res.version, ...(res.skillPath ? { skillPath: res.skillPath } : {}) };
  }

  async promoteToGlobal(params: { cwd: string; id: string; syncSkill?: boolean }) {
    const ws = await this.readScope("workspace", params.cwd);
    const source = ws.data.tastes.find(t => t.id === params.id);
    if (!source) throw new HostedPluginError("invalid_input", `Workspace preference "${params.id}" not found`, { status: 404 });
    const globalResult = await this.upsert({
      scope: "global",
      plugin: source.plugin,
      rule: source.rule,
      trigger: source.trigger,
      confidence: Math.max(source.confidence, 0.85),
      actor: "human",
      syncSkill: params.syncSkill ?? true,
    });
    const wsResult = await this.commitMutation({
      scope: "workspace",
      cwd: params.cwd,
      actor: "human",
      summary: `Promoted to global: ${source.rule}`,
      syncSkillMode: "auto",
      mutate: data => {
        const target = data.tastes.find(t => t.id === params.id);
        if (!target) return false;
        target.status = "promoted";
        target.updatedAt = Date.now();
        return true;
      },
    });
    return { globalRecord: globalResult.record, ...(globalResult.skillPath ? { globalSkillPath: globalResult.skillPath } : {}), workspaceVersion: wsResult.version! };
  }

  async syncSkill(params: { cwd?: string; scope: TasteScope }) {
    const paths = await this.scopePaths(params.scope, params.cwd);
    const res = await this.commitMutation({
      scope: params.scope,
      cwd: params.cwd,
      actor: "human",
      summary: `Synced ${params.scope} taste skill`,
      syncSkillMode: "force",
      mutate: () => true,
    });
    return { skillPath: paths.skillPath, synced: res.skillSynced, version: res.version };
  }

  async listVersions(params: { scope: TasteScope; cwd?: string }): Promise<TasteVersionEntry[]> {
    const { versions } = await this.readScope(params.scope, params.cwd);
    return [...versions.items].reverse().map(toPublicVersion);
  }

  async restoreVersion(params: { scope: TasteScope; cwd?: string; targetSeq?: number }) {
    const { versions } = await this.readScope(params.scope, params.cwd);
    if (!versions.items.length) throw new HostedPluginError("invalid_input", `No ${params.scope} taste versions to restore`, { status: 404 });
    let target: TasteVersionSnapshot | null = null;
    let restoredToSeq = 0;
    if (params.targetSeq !== undefined) {
      target = versions.items.find(v => v.seq === params.targetSeq) ?? null;
      if (!target) throw new HostedPluginError("invalid_input", `Taste version v${params.targetSeq} not found`, { status: 404 });
      restoredToSeq = target.seq;
    } else if (versions.items.length >= 2) {
      target = versions.items[versions.items.length - 2]!;
      restoredToSeq = target.seq;
    }
    const res = await this.commitMutation({
      scope: params.scope,
      cwd: params.cwd,
      actor: "revert",
      summary: restoredToSeq > 0 ? `Restored tastes to v${restoredToSeq}` : "Undid initial taste update",
      syncSkillMode: "skip",
      explicitSkillContent: target ? target.skillContent : null,
      mutate: data => {
        data.tastes = target ? cloneTastes(target.tastes) : [];
        return true;
      },
    });
    return { restoredToSeq, newVersion: res.version, ...(res.skillPath ? { skillPath: res.skillPath } : {}) };
  }

  async list(params: { cwd: string; plugin?: string; scope?: TasteScope | "all"; includeCandidates?: boolean; includeDismissed?: boolean }): Promise<TasteListResponse> {
    const [ws, gl] = await Promise.all([this.readScope("workspace", params.cwd), this.readScope("global")]);
    const filterScope = params.scope ?? "all";
    const filterPlugin = params.plugin ? deriveTastePluginKey(params.plugin) : null;
    const raw = [...(filterScope === "global" ? [] : ws.data.tastes), ...(filterScope === "workspace" ? [] : gl.data.tastes)];
    const tastes = raw
      .filter(t => (params.includeDismissed || t.status !== "dismissed") && (params.includeCandidates || t.status !== "candidate") && (!filterPlugin || filterPlugin === "*" || t.plugin === filterPlugin || t.plugin === "*"))
      .sort((a, b) => b.updatedAt - a.updatedAt);
    return {
      cwd: ws.paths.canonicalCwd || resolve(params.cwd),
      workspaceHash: ws.paths.hash || "",
      workspaceSkillPath: ws.paths.skillPath,
      globalSkillPath: gl.paths.skillPath,
      tastes,
      workspaceVersionSeq: ws.versions.items[ws.versions.items.length - 1]?.seq ?? 0,
      globalVersionSeq: gl.versions.items[gl.versions.items.length - 1]?.seq ?? 0,
    };
  }

  async getContext(params: { cwd: string; plugin?: string; limit?: number }): Promise<TasteContextResponse> {
    const [ws, gl] = await Promise.all([this.readScope("workspace", params.cwd), this.readScope("global")]);
    const plugin = deriveTastePluginKey(params.plugin);
    const items = selectActiveTastes(ws.data.tastes, gl.data.tastes, plugin, params.limit);
    return { cwd: ws.paths.canonicalCwd || resolve(params.cwd), plugin, items, promptBlock: formatTastePromptSection(items, plugin) };
  }
}
