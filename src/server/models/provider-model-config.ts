import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";

import type { ProviderModelFields as ModelFields, ProviderModelsView, ProviderModelChange as ModelChange } from "#contracts/bridge-contract.ts";
export type { ProviderModelFields as ModelFields, ProviderModelRow as ModelRow, ProviderModelsView, ProviderModelChange as ModelChange } from "#contracts/bridge-contract.ts";

function validBaseUrl(value: string): boolean {
  if (!value || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return (url.protocol === "https:" || url.protocol === "http:") && Boolean(url.hostname) && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

function validModelId(id: unknown): id is string {
  return typeof id === "string" && id.trim().length > 0 && id.length <= 200;
}

export function validModelChange(value: unknown): value is ModelChange {
  if (!value || typeof value !== "object") return false;
  const change = value as Partial<ModelChange>;
  if (change.action === "save") return (change.originalId === undefined || typeof change.originalId === "string") && validModel(change.model);
  if (change.action === "base_url") return change.baseUrl === null || (typeof change.baseUrl === "string" && validBaseUrl(change.baseUrl));
  if (change.action === "set_enabled") return validModelId(change.id) && typeof change.enabled === "boolean";
  if (change.action === "set_all_enabled") return typeof change.enabled === "boolean";
  if (change.action === "reset") return change.scope === "visibility" || change.scope === "all";
  return change.action === "remove" && validModelId(change.id);
}

interface ProviderConfig {
  baseUrl?: string;
  models?: ModelFields[];
  modelOverrides?: Record<string, Partial<ModelFields> & Record<string, unknown>>;
  [key: string]: unknown;
}
interface ModelsFile { providers: Record<string, ProviderConfig>; [key: string]: unknown }

function validModel(model: unknown): model is ModelFields {
  if (!model || typeof model !== "object") return false;
  const value = model as Partial<ModelFields>;
  if (typeof value.id !== "string" || !value.id.trim() || value.id.length > 200) return false;
  if (value.name !== undefined && (typeof value.name !== "string" || !value.name.trim() || value.name.length > 200)) return false;
  for (const number of [value.contextWindow, value.maxTokens]) {
    if (number !== undefined && (!Number.isSafeInteger(number) || number <= 0)) return false;
  }
  return value.input === undefined || (Array.isArray(value.input) && value.input.length > 0 && value.input.every((item) => item === "text" || item === "image") && new Set(value.input).size === value.input.length);
}

async function readModelsFile(path: string): Promise<{ config: ModelsFile; existing?: string }> {
  let existing: string | undefined;
  try { existing = await readFile(path, "utf8"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (existing === undefined) return { config: { providers: {} } };
  let config: ModelsFile;
  try { config = JSON.parse(existing) as ModelsFile; }
  catch { throw new Error("models.json 含注释或格式错误，请在配置文件中手动修改"); }
  if (!config || typeof config !== "object" || !config.providers || typeof config.providers !== "object" || Array.isArray(config.providers)) throw new Error("models.json 结构无效");
  return { config, existing };
}

async function writeModelsFile(path: string, config: ModelsFile, existing?: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const mode = existing === undefined ? 0o600 : (await stat(path)).mode & 0o777;
  const temporary = `${path}.pi-web-${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode, flag: "wx" });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

function modelKey(provider: string, id: string): string {
  return `${provider}/${id}`;
}

function splitThinkingSuffix(pattern: string): { base: string; suffix?: string } {
  const match = /^(.+):(off|minimal|low|medium|high|xhigh)$/i.exec(pattern.trim());
  return match ? { base: match[1]!, suffix: match[2]!.toLowerCase() } : { base: pattern.trim() };
}

function stripThinkingSuffix(pattern: string): string {
  return splitThinkingSuffix(pattern).base;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

function matchPatternAgainstModels<T extends { provider: string; id: string }>(
  pattern: string,
  models: readonly T[],
): { matches: T[]; suffix?: string } {
  const { base, suffix } = splitThinkingSuffix(pattern);
  const lower = base.toLowerCase();
  const exactFull = models.filter((model) => modelKey(model.provider, model.id).toLowerCase() === lower);
  if (exactFull.length > 0) return { matches: exactFull, suffix };
  const exactId = models.filter((model) => model.id.toLowerCase() === lower);
  if (exactId.length > 0) return { matches: exactId, suffix };
  if (base.includes("*") || base.includes("?")) {
    const regex = globToRegExp(base);
    return {
      matches: models.filter((model) => regex.test(modelKey(model.provider, model.id)) || regex.test(model.id)),
      suffix,
    };
  }
  return { matches: [], suffix };
}

interface ResolvedVisibility {
  universe: Array<{ provider: string; id: string }>;
  enabledKeys: Set<string>;
  thinkingByKey: Map<string, string>;
  unmatchedPatterns: string[];
}

function resolveVisibility(
  runtime: ModelRuntime,
  patterns: string[] | undefined,
  extraProviderId?: string,
  extraAvailable?: ReadonlyArray<{ provider: string; id: string }>,
): ResolvedVisibility {
  const available = runtime.getAvailableSnapshot();
  const seen = new Set<string>();
  const universe: Array<{ provider: string; id: string }> = [];
  for (const model of available) {
    const key = modelKey(model.provider, model.id);
    if (!seen.has(key)) {
      seen.add(key);
      universe.push({ provider: model.provider, id: model.id });
    }
  }
  if (extraAvailable) {
    for (const model of extraAvailable) {
      const key = modelKey(model.provider, model.id);
      if (!seen.has(key)) {
        seen.add(key);
        universe.push({ provider: model.provider, id: model.id });
      }
    }
  }
  if (extraProviderId) {
    for (const model of runtime.getModels(extraProviderId)) {
      const key = modelKey(model.provider, model.id);
      if (!seen.has(key)) {
        seen.add(key);
        universe.push({ provider: model.provider, id: model.id });
      }
    }
  }
  const thinkingByKey = new Map<string, string>();
  const unmatchedPatterns: string[] = [];
  if (!patterns?.length) {
    return {
      universe,
      enabledKeys: new Set(universe.map((m) => modelKey(m.provider, m.id))),
      thinkingByKey,
      unmatchedPatterns,
    };
  }

  const enabledKeys = new Set<string>();
  for (const pattern of patterns) {
    const { matches, suffix } = matchPatternAgainstModels(pattern, universe);
    if (matches.length === 0) {
      if (!unmatchedPatterns.includes(pattern)) unmatchedPatterns.push(pattern);
      continue;
    }
    for (const model of matches) {
      const key = modelKey(model.provider, model.id);
      enabledKeys.add(key);
      if (suffix) thinkingByKey.set(key, suffix);
    }
  }
  return { universe, enabledKeys, thinkingByKey, unmatchedPatterns };
}

/** Filter an available-model list using Pi's `enabledModels` setting (falling back to all if no pattern matches). */
export function filterEnabledModels<T extends { provider: string; id: string }>(
  available: readonly T[],
  enabledPatterns: string[] | undefined,
): T[] {
  if (!enabledPatterns?.length || available.length === 0) return [...available];
  const enabledKeys = new Set<string>();
  for (const pattern of enabledPatterns) {
    const { matches } = matchPatternAgainstModels(pattern, available);
    for (const model of matches) enabledKeys.add(modelKey(model.provider, model.id));
  }
  const filtered = available.filter((model) => enabledKeys.has(modelKey(model.provider, model.id)));
  return filtered.length > 0 ? filtered : [...available];
}

/** When a curated `enabledModels` list is active, ensure a newly connected provider's models are enabled. */
export async function syncNewProviderEnabledModels(
  providerId: string,
  runtime: ModelRuntime,
  settings: SettingsManager,
  extraAvailable?: ReadonlyArray<{ provider: string; id: string }>,
): Promise<void> {
  const current = settings.getEnabledModels();
  if (!current?.length) return;
  const { universe, enabledKeys, thinkingByKey, unmatchedPatterns } = resolveVisibility(runtime, current, providerId, extraAvailable);
  const providerModels = universe.filter((model) => model.provider === providerId);
  if (providerModels.length === 0) return;
  const alreadyHasProvider = providerModels.some((model) => enabledKeys.has(modelKey(providerId, model.id)));
  if (alreadyHasProvider) return;
  for (const model of providerModels) enabledKeys.add(modelKey(providerId, model.id));
  await persistVisibility(settings, universe, enabledKeys, thinkingByKey, unmatchedPatterns, { requireAtLeastOne: false });
}

export interface ExternalModelRef {
  provider: string;
  id: string;
  name?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: readonly ("text" | "image")[];
}

/** Return Pi's effective model catalog with the saved customization source and enabled state for each row. */
export async function getProviderModels(
  path: string,
  providerId: string,
  runtime: ModelRuntime,
  settings?: SettingsManager,
  extraAvailable?: ReadonlyArray<ExternalModelRef>,
): Promise<ProviderModelsView> {
  if (!runtime.getProvider(providerId)) throw new Error("提供方不存在");
  const { config } = await readModelsFile(path);
  const provider = config.providers[providerId];
  const custom = new Set(provider?.models?.map((model) => model.id) ?? []);
  const enabledPatterns = settings?.getEnabledModels();
  const visibility = enabledPatterns?.length
    ? resolveVisibility(runtime, enabledPatterns, providerId, extraAvailable)
    : null;
  const runtimeModels = runtime.getModels(providerId);
  const seenIds = new Set(runtimeModels.map((model) => model.id));
  const merged = [
    ...runtimeModels.map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      input: [...model.input],
      source: custom.has(model.id) ? "custom" as const : "builtin" as const,
      overridden: Boolean(provider?.modelOverrides?.[model.id]),
      enabled: visibility ? visibility.enabledKeys.has(modelKey(providerId, model.id)) : true,
    })),
    ...(extraAvailable ?? [])
      .filter((model) => model.provider === providerId && !seenIds.has(model.id))
      .map((model) => ({
        id: model.id,
        ...(model.name ? { name: model.name } : {}),
        ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
        ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
        ...(model.input?.length ? { input: [...model.input] } : {}),
        source: custom.has(model.id) ? "custom" as const : "builtin" as const,
        overridden: Boolean(provider?.modelOverrides?.[model.id]),
        enabled: visibility ? visibility.enabledKeys.has(modelKey(providerId, model.id)) : true,
      })),
  ];
  return {
    providerId,
    baseUrl: provider?.baseUrl,
    models: merged,
  };
}

async function persistVisibility(
  settings: SettingsManager,
  universe: Array<{ provider: string; id: string }>,
  enabledKeys: Set<string>,
  thinkingByKey: Map<string, string>,
  unmatchedPatterns: string[],
  options: { requireAtLeastOne: boolean },
): Promise<void> {
  const enabledInUniverse = universe.filter((model) => enabledKeys.has(modelKey(model.provider, model.id)));
  if (universe.length > 0 && enabledInUniverse.length === 0) {
    if (options.requireAtLeastOne) throw new Error("至少需要保留一个已启用的模型");
    settings.setEnabledModels(undefined);
    await settings.flush();
    return;
  }
  if (enabledInUniverse.length === universe.length && unmatchedPatterns.length === 0) {
    settings.setEnabledModels(undefined);
  } else {
    const next = [
      ...enabledInUniverse.map((model) => {
        const key = modelKey(model.provider, model.id);
        const thinking = thinkingByKey.get(key);
        return thinking ? `${key}:${thinking}` : key;
      }),
      ...unmatchedPatterns,
    ];
    settings.setEnabledModels(next);
  }
  await settings.flush();
}

/** Apply one model edit without rebuilding unrelated fields or provider definitions. */
export async function updateProviderModel(
  path: string,
  providerId: string,
  change: ModelChange,
  runtime: ModelRuntime,
  settings?: SettingsManager,
  extraAvailable?: ReadonlyArray<{ provider: string; id: string }>,
): Promise<void> {
  if (!runtime.getProvider(providerId)) throw new Error("提供方不存在");

  if (change.action === "set_enabled" || change.action === "set_all_enabled") {
    if (!settings) throw new Error("模型设置服务不可用");
    const { universe, enabledKeys, thinkingByKey, unmatchedPatterns } = resolveVisibility(
      runtime,
      settings.getEnabledModels(),
      providerId,
      extraAvailable,
    );
    const providerModels = universe.filter((model) => model.provider === providerId);
    if (change.action === "set_enabled" && !providerModels.some((model) => model.id === change.id)) {
      throw new Error("模型不存在");
    }
    if (change.action === "set_enabled") {
      const key = modelKey(providerId, change.id);
      if (change.enabled) enabledKeys.add(key);
      else enabledKeys.delete(key);
    } else {
      for (const model of providerModels) {
        const key = modelKey(providerId, model.id);
        if (change.enabled) enabledKeys.add(key);
        else enabledKeys.delete(key);
      }
    }
    await persistVisibility(settings, universe, enabledKeys, thinkingByKey, unmatchedPatterns, { requireAtLeastOne: true });
    return;
  }

  if (change.action === "reset") {
    if (change.scope === "all") {
      const { config, existing } = await readModelsFile(path);
      const currentProvider = config.providers[providerId];
      if (currentProvider?.modelOverrides && Object.keys(currentProvider.modelOverrides).length > 0) {
        const nextProvider = { ...currentProvider };
        delete nextProvider.modelOverrides;
        if (Object.keys(nextProvider).length) config.providers[providerId] = nextProvider;
        else delete config.providers[providerId];
        await writeModelsFile(path, config, existing);
      }
    }
    if (settings) {
      const currentPatterns = settings.getEnabledModels();
      if (currentPatterns?.length) {
        const { universe, enabledKeys, thinkingByKey, unmatchedPatterns } = resolveVisibility(
          runtime,
          currentPatterns,
          providerId,
          extraAvailable,
        );
        const providerModels = universe.filter((model) => model.provider === providerId);
        for (const model of providerModels) enabledKeys.add(modelKey(providerId, model.id));
        const providerPrefix = `${providerId.toLowerCase()}/`;
        const remainingUnmatched = unmatchedPatterns.filter(
          (pattern) => !stripThinkingSuffix(pattern).toLowerCase().startsWith(providerPrefix),
        );
        await persistVisibility(settings, universe, enabledKeys, thinkingByKey, remainingUnmatched, { requireAtLeastOne: false });
      }
    }
    return;
  }

  const { config, existing } = await readModelsFile(path);
  const provider = { ...(config.providers[providerId] ?? {}) };
  const models = [...(provider.models ?? [])];
  const overrides = { ...(provider.modelOverrides ?? {}) };
  let addedCustomId: string | null = null;
  let renamedCustom: { from: string; to: string } | null = null;
  let removedCustomId: string | null = null;

  if (change.action === "base_url") {
    if (change.baseUrl !== null && !validBaseUrl(change.baseUrl)) throw new Error("API 地址无效");
    if (change.baseUrl === null) delete provider.baseUrl;
    else provider.baseUrl = change.baseUrl;
  } else if (change.action === "save") {
    if (!validModel(change.model)) throw new Error("模型参数无效");
    const model: ModelFields = {
      id: change.model.id.trim(),
      ...(change.model.name === undefined ? {} : { name: change.model.name }),
      ...(change.model.contextWindow === undefined ? {} : { contextWindow: change.model.contextWindow }),
      ...(change.model.maxTokens === undefined ? {} : { maxTokens: change.model.maxTokens }),
      ...(change.model.input === undefined ? {} : { input: change.model.input }),
    };
    const originalId = change.originalId;
    const index = originalId === undefined ? -1 : models.findIndex((item) => item.id === originalId);
    if (originalId === undefined && (models.some((item) => item.id === model.id) || runtime.getModel(providerId, model.id))) throw new Error("模型 ID 已存在");
    if (index >= 0) {
      if (model.id !== originalId && (models.some((item) => item.id === model.id) || runtime.getModel(providerId, model.id))) throw new Error("模型 ID 已存在");
      const next = { ...models[index], ...model };
      for (const field of ["name", "contextWindow", "maxTokens", "input"] as const) if (model[field] === undefined) delete next[field];
      models[index] = next;
      if (originalId !== undefined && originalId !== model.id) renamedCustom = { from: originalId, to: model.id };
    } else if (originalId !== undefined && runtime.getModel(providerId, originalId)) {
      if (model.id !== originalId) throw new Error("内置模型 ID 不可修改");
      const { id: _id, ...fields } = model;
      overrides[originalId] = { ...overrides[originalId], ...fields };
      for (const field of ["name", "contextWindow", "maxTokens", "input"] as const) if (model[field] === undefined) delete overrides[originalId][field];
    } else if (originalId !== undefined) throw new Error("模型不存在");
    else {
      models.push(model);
      addedCustomId = model.id;
    }
  } else {
    const index = models.findIndex((item) => item.id === change.id);
    if (index >= 0) {
      models.splice(index, 1);
      removedCustomId = change.id;
    } else if (Object.hasOwn(overrides, change.id)) delete overrides[change.id];
    else throw new Error("只能移除自定义模型或恢复已修改的内置模型");
  }
  if (models.length) provider.models = models; else delete provider.models;
  if (Object.keys(overrides).length) provider.modelOverrides = overrides; else delete provider.modelOverrides;
  if (Object.keys(provider).length) config.providers[providerId] = provider;
  else delete config.providers[providerId];
  await writeModelsFile(path, config, existing);

  if (settings) {
    const currentPatterns = settings.getEnabledModels();
    if (currentPatterns?.length) {
      if (addedCustomId) {
        const ref = modelKey(providerId, addedCustomId);
        if (!currentPatterns.some((pattern) => stripThinkingSuffix(pattern).toLowerCase() === ref.toLowerCase())) {
          settings.setEnabledModels([...currentPatterns, ref]);
          await settings.flush();
        }
      } else if (renamedCustom) {
        const oldRef = modelKey(providerId, renamedCustom.from).toLowerCase();
        const newRef = modelKey(providerId, renamedCustom.to);
        const nextPatterns = currentPatterns.map((pattern) => {
          const { base, suffix } = splitThinkingSuffix(pattern);
          return base.toLowerCase() === oldRef ? (suffix ? `${newRef}:${suffix}` : newRef) : pattern;
        });
        settings.setEnabledModels(nextPatterns);
        await settings.flush();
      } else if (removedCustomId) {
        const removedRef = modelKey(providerId, removedCustomId).toLowerCase();
        const nextPatterns = currentPatterns.filter((pattern) => stripThinkingSuffix(pattern).toLowerCase() !== removedRef);
        settings.setEnabledModels(nextPatterns.length > 0 ? nextPatterns : undefined);
        await settings.flush();
      }
    }
  }
}
