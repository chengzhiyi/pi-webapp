import type { ModelOption, ProviderView } from "#contracts/bridge-contract.ts";

export type SetupLocale = "zh" | "en";

export interface ProviderPresetMeta {
  /** Short, calm display subtitle shown on primary recommendation cards. */
  cue?: { zh: string; en: string };
  /** Official console URL where users create or view their API key (always https). */
  keyUrl?: string;
  /** Optional honest caveat shown inline only when a subscription/plan-specific provider is selected. */
  planNote?: { zh: string; en: string };
}

export interface PrimaryProviderCard {
  provider: ProviderView;
  cue: string;
  keyUrl?: string;
  planNote?: string;
}

export interface GroupedSetupProviders {
  primary: PrimaryProviderCard[];
  remaining: ProviderView[];
}

const PRIMARY_IDS: Record<SetupLocale, readonly string[]> = {
  zh: ["deepseek", "openrouter", "openai", "anthropic"],
  en: ["openrouter", "openai", "anthropic", "google"],
};

const SECONDARY_PRIORITY: Record<SetupLocale, readonly string[]> = {
  zh: ["moonshotai-cn", "minimax-cn", "google", "github-copilot", "kimi-coding", "qwen-token-plan-cn", "zai-coding-cn", "groq", "mistral", "xai"],
  en: ["deepseek", "github-copilot", "groq", "mistral", "xai", "moonshotai", "kimi-coding"],
};

const PRESET_META: Readonly<Record<string, ProviderPresetMeta>> = {
  deepseek: {
    cue: { zh: "国内直连 · API Key", en: "Fast & low-cost API" },
    keyUrl: "https://platform.deepseek.com/api_keys",
  },
  openrouter: {
    cue: { zh: "网页登录 · 含免费模型", en: "Browser sign-in · Free models" },
    keyUrl: "https://openrouter.ai/keys",
  },
  openai: {
    cue: { zh: "网页登录 / API Key", en: "Browser sign-in / API key" },
    keyUrl: "https://platform.openai.com/api-keys",
  },
  anthropic: {
    cue: { zh: "网页登录 / API Key", en: "Browser sign-in / API key" },
    keyUrl: "https://console.anthropic.com/settings/keys",
  },
  google: {
    cue: { zh: "AI Studio · 免费额度", en: "Free API key · AI Studio" },
    keyUrl: "https://aistudio.google.com/apikey",
  },
  "moonshotai-cn": {
    cue: { zh: "国内直连 · 通用 Key", en: "China direct · API key" },
    keyUrl: "https://platform.moonshot.cn/console/api-keys",
  },
  "minimax-cn": {
    cue: { zh: "国内直连 · 通用 Key", en: "China direct · API key" },
    keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
  },
  "github-copilot": {
    cue: { zh: "已有 Copilot 订阅", en: "Existing Copilot subscription" },
    planNote: {
      zh: "个人 GitHub 账号请在下一步将企业域名留空，直接点继续。",
      en: "For personal github.com accounts, leave the Enterprise domain blank on the next step.",
    },
  },
  "kimi-coding": {
    cue: { zh: "编程套餐 · 国内直连", en: "Kimi Coding plan" },
    keyUrl: "https://www.kimi.com/coding",
    planNote: {
      zh: "仅适用于 Kimi For Coding 编程套餐订阅；普通开放平台 Key 请选 Moonshot AI CN。",
      en: "Requires a Kimi For Coding subscription. For standard API keys, choose Moonshot AI.",
    },
  },
  "qwen-token-plan-cn": {
    cue: { zh: "百炼 Token 套餐 Key", en: "Bailian Token Plan key" },
    keyUrl: "https://bailian.console.aliyun.com/",
    planNote: {
      zh: "仅适用于阿里云百炼 Token Plan / Coding 套餐专属 Key，普通百炼 API Key 会鉴权失败。",
      en: "Requires an Alibaba Bailian Token Plan key; standard DashScope keys will not authenticate here.",
    },
  },
  "zai-coding-cn": {
    cue: { zh: "智谱 Coding 套餐 Key", en: "Z.AI Coding Plan key" },
    keyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
    planNote: {
      zh: "仅适用于智谱 GLM Coding 套餐专属 Key。",
      en: "Requires a Z.AI / GLM Coding Plan key.",
    },
  },
  groq: {
    cue: { zh: "高速推理 · 含免费额度", en: "Fast inference · Free tier" },
    keyUrl: "https://console.groq.com/keys",
  },
  mistral: {
    cue: { zh: "API Key", en: "API key" },
    keyUrl: "https://console.mistral.ai/api-keys",
  },
  xai: {
    cue: { zh: "网页登录 / API Key", en: "Browser sign-in / API key" },
    keyUrl: "https://console.x.ai/",
  },
};

const PREFERRED_MODELS: Readonly<Record<string, readonly string[]>> = {
  deepseek: ["deepseek-v4-pro", "deepseek-chat", "deepseek-flash", "deepseek-reasoner"],
  openrouter: ["anthropic/claude-sonnet-4.6", "anthropic/claude-sonnet-4.5", "openai/gpt-4.1", "google/gemini-2.5-flash", "anthropic/claude-haiku-4.5"],
  openai: ["gpt-4.1", "gpt-4o", "gpt-4.1-mini"],
  anthropic: ["claude-sonnet-4-6", "claude-sonnet-4-5", "claude-opus-4-6", "claude-fable-5-1", "claude-haiku-4-5"],
  google: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-3-flash-preview"],
  "moonshotai-cn": ["kimi-k2.7-code", "kimi-k2.6", "kimi-k3"],
  "minimax-cn": ["MiniMax-M3", "MiniMax-M2.7"],
  "kimi-coding": ["kimi-for-coding", "k3", "k3-256k"],
  "github-copilot": ["claude-sonnet-4.6", "claude-sonnet-4.5", "gpt-4.1", "gpt-4o"],
  "qwen-token-plan-cn": ["deepseek-v4-pro", "deepseek-v4.1-flash", "glm-5.1", "glm-5"],
  "zai-coding-cn": ["glm-5.3", "glm-5.3-flash", "glm-4.6v"],
};

function safeHttpsUrl(raw?: string): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" && !parsed.username && !parsed.password ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

export function providerPresetMeta(providerId: string, locale: SetupLocale): { cue?: string; keyUrl?: string; planNote?: string } {
  const entry = PRESET_META[providerId];
  if (!entry) return {};
  return {
    ...(entry.cue ? { cue: entry.cue[locale] } : {}),
    ...(safeHttpsUrl(entry.keyUrl) ? { keyUrl: safeHttpsUrl(entry.keyUrl) } : {}),
    ...(entry.planNote ? { planNote: entry.planNote[locale] } : {}),
  };
}

/**
 * Check whether an addable provider matches a free-text search query
 * across its display name, id, and localized preset cue.
 */
export function matchesProviderQuery(provider: ProviderView, query: string, locale: SetupLocale): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const meta = providerPresetMeta(provider.id, locale);
  const haystack = `${provider.name} ${provider.id} ${meta.cue ?? ""}`.toLowerCase();
  return haystack.includes(q);
}

/**
 * Partition addable providers into at most 4 balanced primary cards plus the searchable remainder.
 * When a primary preset is already configured, backfills from curated secondary presets so the
 * 2-column grid stays balanced without inventing providers or promoting legacy `openai-codex`.
 */
export function groupProvidersForSetup(addable: readonly ProviderView[], locale: SetupLocale): GroupedSetupProviders {
  const byId = new Map(addable.map((provider) => [provider.id, provider]));
  const primary: PrimaryProviderCard[] = [];
  const pickedIds = new Set<string>();

  const candidateIds = [...PRIMARY_IDS[locale], ...SECONDARY_PRIORITY[locale]];
  for (const id of candidateIds) {
    if (primary.length >= 4) break;
    if (pickedIds.has(id)) continue;
    const provider = byId.get(id);
    if (!provider) continue;
    const meta = providerPresetMeta(id, locale);
    const fallbackCue = provider.methods.includes("oauth") && provider.methods.includes("api_key")
      ? (locale === "zh" ? "网页登录 / API Key" : "Browser sign-in / API key")
      : provider.methods.includes("oauth")
        ? (locale === "zh" ? "网页登录" : "Browser sign-in")
        : "API Key";
    primary.push({
      provider,
      cue: meta.cue ?? fallbackCue,
      ...(meta.keyUrl ? { keyUrl: meta.keyUrl } : {}),
      ...(meta.planNote ? { planNote: meta.planNote } : {}),
    });
    pickedIds.add(id);
  }

  const priority = SECONDARY_PRIORITY[locale];
  const rank = (id: string) => {
    const idx = priority.indexOf(id);
    return idx >= 0 ? idx : Number.MAX_SAFE_INTEGER;
  };

  const remaining = addable
    .filter((provider) => !pickedIds.has(provider.id))
    .sort((a, b) => {
      const diff = rank(a.id) - rank(b.id);
      if (diff !== 0) return diff;
      return a.name.localeCompare(b.name);
    });

  return { primary, remaining };
}

/**
 * Pick a sensible default model after connecting a provider, preferring modern general-purpose models.
 */
export function pickDefaultModel(providerId: string, models: readonly ModelOption[]): ModelOption | null {
  if (models.length === 0) return null;
  const scoped = models.filter((model) => model.provider === providerId);
  const pool = scoped.length > 0 ? scoped : models;
  const preferred = PREFERRED_MODELS[providerId];
  if (preferred) {
    for (const candidateId of preferred) {
      const exact = pool.find((model) => model.id === candidateId);
      if (exact) return exact;
    }
  }
  return pool[0] ?? null;
}

/**
 * Providers whose OAuth flow starts with an interactive prompt or device code (not an immediate browser URL)
 * should not pre-open an empty `about:blank` popup tab.
 */
export function shouldReserveOAuthPopup(providerId: string): boolean {
  return providerId !== "github-copilot" && providerId !== "anthropic";
}
