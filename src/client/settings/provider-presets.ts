import type { ModelOption, ProviderView } from "#contracts/bridge-contract.ts";

export type SetupLocale = "zh" | "en";

export type ProviderCategoryId = "all" | "china" | "oauth" | "coding" | "cloud";

export interface ProviderCategoryTab {
  id: ProviderCategoryId;
  label: string;
  count: number;
}

export interface ProviderPresetMeta {
  /** Short, calm display subtitle shown on recommendation and catalog cards. */
  cue?: { zh: string; en: string };
  /** Official console URL where users create or view their API key (always https). */
  keyUrl?: string;
  /** Optional honest caveat shown inline when a subscription/plan-specific provider is selected. */
  planNote?: { zh: string; en: string };
  /** Search aliases covering model families, Chinese names, and common nicknames. */
  aliases?: readonly string[];
  /** Catalog filter buckets beyond dynamic `oauth` detection. */
  categories?: readonly Exclude<ProviderCategoryId, "all" | "oauth">[];
  /** Marks subscription/token-plan endpoints whose keys differ from standard API keys. */
  planBadge?: boolean;
  /** Marks deprecated/legacy endpoints. */
  legacy?: boolean;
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

const CUSTOM_PROVIDER_KEYWORDS = [
  "ollama",
  "lmstudio",
  "lm studio",
  "vllm",
  "sglang",
  "oneapi",
  "one-api",
  "newapi",
  "new-api",
  "litellm",
  "openwebui",
  "relay",
  "proxy",
  "local",
  "custom",
  "self-hosted",
  "compatible",
  "本地",
  "中转",
  "代理",
  "自定义",
  "自建",
  "私有",
  "兼容",
];

const PRESET_META: Readonly<Record<string, ProviderPresetMeta>> = {
  deepseek: {
    cue: { zh: "国内直连 · API Key", en: "Fast & low-cost API" },
    keyUrl: "https://platform.deepseek.com/api_keys",
    aliases: ["深度求索", "ds", "r1", "v3", "v4"],
    categories: ["china"],
  },
  openrouter: {
    cue: { zh: "网页登录 · 含免费模型", en: "Browser sign-in · Free models" },
    keyUrl: "https://openrouter.ai/keys",
    aliases: ["free", "免费", "聚合", "路由", "claude", "gpt", "gemini"],
    categories: ["cloud"],
  },
  openai: {
    cue: { zh: "网页登录 / API Key", en: "Browser sign-in / API key" },
    keyUrl: "https://platform.openai.com/api-keys",
    aliases: ["gpt", "chatgpt", "o1", "o3", "o4", "codex"],
  },
  "openai-codex": {
    cue: { zh: "旧版 Codex 网页登录", en: "Legacy Codex browser sign-in" },
    aliases: ["gpt", "codex", "legacy", "旧版"],
    legacy: true,
  },
  anthropic: {
    cue: { zh: "网页登录 / API Key", en: "Browser sign-in / API key" },
    keyUrl: "https://console.anthropic.com/settings/keys",
    aliases: ["claude", "sonnet", "opus", "haiku", "克劳德"],
  },
  google: {
    cue: { zh: "AI Studio · 免费额度", en: "Free API key · AI Studio" },
    keyUrl: "https://aistudio.google.com/apikey",
    aliases: ["gemini", "aistudio", "ai studio", "谷歌", "双子座"],
  },
  "google-vertex": {
    cue: { zh: "Google Cloud Vertex AI", en: "Google Cloud Vertex AI" },
    aliases: ["gemini", "gcp", "vertex", "谷歌云"],
    categories: ["cloud"],
  },
  "moonshotai-cn": {
    cue: { zh: "国内直连 · 通用 Key", en: "China direct · API key" },
    keyUrl: "https://platform.moonshot.cn/console/api-keys",
    aliases: ["kimi", "月之暗面", "月暗"],
    categories: ["china"],
  },
  moonshotai: {
    cue: { zh: "国际版 · API Key", en: "Global · API key" },
    keyUrl: "https://platform.moonshot.ai/console/api-keys",
    aliases: ["kimi", "月之暗面"],
  },
  "minimax-cn": {
    cue: { zh: "国内直连 · 通用 Key", en: "China direct · API key" },
    keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key",
    aliases: ["海螺", "稀宇", "m2", "m3"],
    categories: ["china"],
  },
  minimax: {
    cue: { zh: "国际版 · API Key", en: "Global · API key" },
    aliases: ["海螺", "稀宇", "m2", "m3"],
  },
  "github-copilot": {
    cue: { zh: "已有 Copilot 订阅", en: "Existing Copilot subscription" },
    aliases: ["copilot", "github", "微软", "编程"],
    categories: ["coding"],
    planNote: {
      zh: "个人 GitHub 账号请在下一步将企业域名留空，直接点继续。",
      en: "For personal github.com accounts, leave the Enterprise domain blank on the next step.",
    },
  },
  "kimi-coding": {
    cue: { zh: "编程套餐 · 国内直连", en: "Kimi Coding plan" },
    keyUrl: "https://www.kimi.com/coding",
    aliases: ["kimi", "moonshot", "月之暗面", "编程"],
    categories: ["china", "coding"],
    planBadge: true,
    planNote: {
      zh: "仅适用于 Kimi For Coding 编程套餐订阅；普通开放平台 Key 请选 Moonshot AI CN。",
      en: "Requires a Kimi For Coding subscription. For standard API keys, choose Moonshot AI.",
    },
  },
  "qwen-token-plan-cn": {
    cue: { zh: "百炼 Token 套餐 Key", en: "Bailian Token Plan key" },
    keyUrl: "https://bailian.console.aliyun.com/",
    aliases: ["通义", "千问", "百炼", "阿里", "aliyun", "alibaba", "dashscope", "bailian"],
    categories: ["china", "coding"],
    planBadge: true,
    planNote: {
      zh: "仅适用于阿里云百炼 Token Plan / Coding 套餐专属 Key，普通百炼 API Key 会鉴权失败。",
      en: "Requires an Alibaba Bailian Token Plan key; standard DashScope keys will not authenticate here.",
    },
  },
  "qwen-token-plan": {
    cue: { zh: "通义国际 Token 套餐", en: "Qwen international Token Plan" },
    aliases: ["通义", "千问", "阿里", "alibaba", "dashscope"],
    categories: ["coding"],
    planBadge: true,
  },
  "qwen-token-plan-individual": {
    cue: { zh: "通义个人 Token 套餐", en: "Qwen individual Token Plan" },
    aliases: ["通义", "千问", "阿里", "百炼"],
    categories: ["china", "coding"],
    planBadge: true,
  },
  "zai-coding-cn": {
    cue: { zh: "智谱 Coding 套餐 Key", en: "Z.AI Coding Plan key" },
    keyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
    aliases: ["智谱", "清言", "glm", "zhipu", "bigmodel"],
    categories: ["china", "coding"],
    planBadge: true,
    planNote: {
      zh: "仅适用于智谱 GLM Coding 套餐专属 Key。",
      en: "Requires a Z.AI / GLM Coding Plan key.",
    },
  },
  zai: {
    cue: { zh: "智谱 Z.AI · 通用 Key", en: "Z.AI / GLM API key" },
    keyUrl: "https://open.bigmodel.cn/usercenter/apikeys",
    aliases: ["智谱", "清言", "glm", "zhipu", "bigmodel"],
    categories: ["china"],
  },
  "xiaomi-token-plan-cn": {
    cue: { zh: "小米 Token 套餐（国内）", en: "Xiaomi Token Plan (CN)" },
    aliases: ["小米", "mimo"],
    categories: ["china", "coding"],
    planBadge: true,
  },
  "xiaomi-token-plan-sgp": {
    cue: { zh: "小米 Token 套餐（新加坡）", en: "Xiaomi Token Plan (SGP)" },
    aliases: ["小米", "mimo"],
    categories: ["coding"],
    planBadge: true,
  },
  "xiaomi-token-plan-ams": {
    cue: { zh: "小米 Token 套餐（欧洲）", en: "Xiaomi Token Plan (AMS)" },
    aliases: ["小米", "mimo"],
    categories: ["coding"],
    planBadge: true,
  },
  xiaomi: {
    cue: { zh: "小米 MiMo · 国内直连", en: "Xiaomi MiMo API" },
    aliases: ["小米", "mimo"],
    categories: ["china"],
  },
  "ant-ling": {
    cue: { zh: "蚂蚁百灵 · 国内直连", en: "Ant Ling API" },
    aliases: ["蚂蚁", "百灵", "ant", "ling"],
    categories: ["china"],
  },
  opencode: {
    cue: { zh: "OpenCode 编程服务", en: "OpenCode service" },
    aliases: ["编程", "coding"],
    categories: ["coding"],
  },
  "opencode-go": {
    cue: { zh: "OpenCode Go 套餐", en: "OpenCode Go plan" },
    aliases: ["编程", "coding"],
    categories: ["coding"],
    planBadge: true,
  },
  groq: {
    cue: { zh: "高速推理 · 含免费额度", en: "Fast inference · Free tier" },
    keyUrl: "https://console.groq.com/keys",
    aliases: ["llama", "高速", "推理", "免费"],
    categories: ["cloud"],
  },
  mistral: {
    cue: { zh: "Mistral 官方 API", en: "Mistral API" },
    keyUrl: "https://console.mistral.ai/api-keys",
    aliases: ["codestral", "pixtral"],
  },
  xai: {
    cue: { zh: "Grok · 网页登录 / Key", en: "Grok · Browser / API key" },
    keyUrl: "https://console.x.ai/",
    aliases: ["grok", "马斯克"],
  },
  "amazon-bedrock": {
    cue: { zh: "AWS Bedrock 云托管", en: "AWS Bedrock cloud" },
    aliases: ["aws", "bedrock", "亚马逊", "claude"],
    categories: ["cloud"],
  },
  azure: {
    cue: { zh: "Azure OpenAI 企业云", en: "Microsoft Azure cloud" },
    aliases: ["microsoft", "微软", "openai", "gpt"],
    categories: ["cloud"],
  },
  "cloudflare-ai-gateway": {
    cue: { zh: "Cloudflare AI 网关", en: "Cloudflare AI Gateway" },
    aliases: ["cf", "cloudflare", "gateway", "网关"],
    categories: ["cloud"],
  },
  "cloudflare-workers-ai": {
    cue: { zh: "Cloudflare Workers AI", en: "Cloudflare Workers AI" },
    aliases: ["cf", "cloudflare", "workers"],
    categories: ["cloud"],
  },
  "vercel-ai-gateway": {
    cue: { zh: "Vercel AI 聚合网关", en: "Vercel AI Gateway" },
    aliases: ["vercel", "gateway", "聚合", "网关"],
    categories: ["cloud"],
  },
  together: {
    cue: { zh: "开源模型高速推理", en: "Open-source inference cloud" },
    aliases: ["llama", "推理", "聚合"],
    categories: ["cloud"],
  },
  fireworks: {
    cue: { zh: "低延迟推理平台", en: "Fast inference cloud" },
    aliases: ["llama", "推理"],
    categories: ["cloud"],
  },
  cerebras: {
    cue: { zh: "超高速硬件推理", en: "Ultra-fast inference" },
    aliases: ["llama", "高速", "推理"],
    categories: ["cloud"],
  },
  baseten: {
    cue: { zh: "云端模型推理托管", en: "Hosted inference cloud" },
    aliases: ["推理"],
    categories: ["cloud"],
  },
  huggingface: {
    cue: { zh: "Hugging Face 推理服务", en: "Hugging Face Inference" },
    aliases: ["hf", "抱脸", "开源"],
    categories: ["cloud"],
  },
  nvidia: {
    cue: { zh: "NVIDIA NIM 推理服务", en: "NVIDIA NIM API" },
    aliases: ["nim", "英伟达", "推理"],
    categories: ["cloud"],
  },
  meta: {
    cue: { zh: "Meta Llama 官方 API", en: "Meta Llama API" },
    aliases: ["llama"],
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

export function providerPresetMeta(providerId: string, locale: SetupLocale): {
  cue?: string;
  keyUrl?: string;
  planNote?: string;
  planBadge?: boolean;
  legacy?: boolean;
} {
  const entry = PRESET_META[providerId];
  if (!entry) return {};
  return {
    ...(entry.cue ? { cue: entry.cue[locale] } : {}),
    ...(safeHttpsUrl(entry.keyUrl) ? { keyUrl: safeHttpsUrl(entry.keyUrl) } : {}),
    ...(entry.planNote ? { planNote: entry.planNote[locale] } : {}),
    ...(entry.planBadge ? { planBadge: true } : {}),
    ...(entry.legacy ? { legacy: true } : {}),
  };
}

/**
 * Determine which catalog filter categories a provider belongs to.
 */
export function providerMatchesCategory(provider: ProviderView, category: ProviderCategoryId): boolean {
  if (category === "all") return true;
  if (category === "oauth") return provider.methods.includes("oauth");
  const entry = PRESET_META[provider.id];
  return Boolean(entry?.categories?.includes(category));
}

/**
 * Return visible filter tabs (always including `all`, plus non-empty category buckets).
 */
export function getProviderCategoryTabs(addable: readonly ProviderView[], locale: SetupLocale): ProviderCategoryTab[] {
  const specs: Array<{ id: ProviderCategoryId; zh: string; en: string }> = [
    { id: "all", zh: "全部", en: "All" },
    { id: "china", zh: "国内直连", en: "China direct" },
    { id: "oauth", zh: "网页登录", en: "Browser sign-in" },
    { id: "coding", zh: "编程套餐", en: "Coding plans" },
    { id: "cloud", zh: "云与聚合", en: "Cloud & gateways" },
  ];
  const tabs: ProviderCategoryTab[] = [];
  for (const spec of specs) {
    const count = spec.id === "all"
      ? addable.length
      : addable.filter((provider) => providerMatchesCategory(provider, spec.id)).length;
    if (spec.id === "all" || count > 0) {
      tabs.push({ id: spec.id, label: locale === "zh" ? spec.zh : spec.en, count });
    }
  }
  return tabs;
}

/**
 * Check whether a provider matches a free-text search query
 * across its display name, id, localized preset cue, and common model/brand aliases.
 */
export function matchesProviderQuery(provider: ProviderView, query: string, locale: SetupLocale): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const entry = PRESET_META[provider.id];
  const cue = entry?.cue?.[locale] ?? "";
  const aliases = entry?.aliases?.join(" ") ?? "";
  const haystack = `${provider.name} ${provider.id} ${cue} ${aliases}`.toLowerCase();
  return haystack.includes(q);
}

/**
 * Detect when the user is searching for a local model server, relay, or custom OpenAI/Anthropic endpoint.
 */
export function matchesCustomProviderQuery(query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  return CUSTOM_PROVIDER_KEYWORDS.some((keyword) => q.includes(keyword) || keyword.includes(q) && q.length >= 2);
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
