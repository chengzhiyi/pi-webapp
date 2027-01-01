import assert from "node:assert/strict";
import test from "node:test";
import type { ModelOption, ProviderView } from "#contracts/bridge-contract.ts";
import {
  getProviderCategoryTabs,
  groupProvidersForSetup,
  matchesCustomProviderQuery,
  matchesProviderQuery,
  pickDefaultModel,
  providerMatchesCategory,
  providerPresetMeta,
  shouldReserveOAuthPopup,
} from "#client/settings/provider-presets.ts";

function makeProvider(id: string, name: string, methods: ProviderView["methods"] = ["api_key"]): ProviderView {
  return { id, name, configured: false, storedCredential: false, methods };
}

test("groupProvidersForSetup returns at most 4 locale-ordered primary cards and excludes legacy openai-codex", () => {
  const addable: ProviderView[] = [
    makeProvider("openai-codex", "OpenAI Codex (legacy)", ["oauth"]),
    makeProvider("anthropic", "Anthropic", ["api_key", "oauth"]),
    makeProvider("openai", "OpenAI", ["api_key", "oauth"]),
    makeProvider("openrouter", "OpenRouter", ["api_key", "oauth"]),
    makeProvider("deepseek", "DeepSeek", ["api_key"]),
    makeProvider("google", "Google", ["api_key"]),
    makeProvider("moonshotai-cn", "Moonshot AI CN", ["api_key"]),
    makeProvider("amazon-bedrock", "Amazon Bedrock", ["api_key"]),
  ];

  const zh = groupProvidersForSetup(addable, "zh");
  assert.deepEqual(zh.primary.map((card) => card.provider.id), ["deepseek", "openrouter", "openai", "anthropic"]);
  assert.ok(zh.remaining.some((provider) => provider.id === "openai-codex"));
  assert.equal(zh.remaining[0]?.id, "moonshotai-cn");

  const en = groupProvidersForSetup(addable, "en");
  assert.deepEqual(en.primary.map((card) => card.provider.id), ["openrouter", "openai", "anthropic", "google"]);
  assert.equal(en.remaining[0]?.id, "deepseek");
});

test("groupProvidersForSetup backfills from curated secondary presets when a primary is already configured", () => {
  const addable: ProviderView[] = [
    makeProvider("openai-codex", "OpenAI Codex (legacy)", ["oauth"]),
    makeProvider("openrouter", "OpenRouter", ["api_key", "oauth"]),
    makeProvider("openai", "OpenAI", ["api_key", "oauth"]),
    makeProvider("anthropic", "Anthropic", ["api_key", "oauth"]),
    makeProvider("moonshotai-cn", "Moonshot AI CN", ["api_key"]),
    makeProvider("minimax-cn", "MiniMax CN", ["api_key"]),
    makeProvider("amazon-bedrock", "Amazon Bedrock", ["api_key"]),
  ];
  const zh = groupProvidersForSetup(addable, "zh");
  assert.deepEqual(zh.primary.map((card) => card.provider.id), ["openrouter", "openai", "anthropic", "moonshotai-cn"]);
  assert.equal(zh.remaining[0]?.id, "minimax-cn");
  assert.ok(!zh.primary.some((card) => card.provider.id === "openai-codex"));
});

test("groupProvidersForSetup gracefully handles missing curated providers", () => {
  const addable: ProviderView[] = [
    makeProvider("custom-local", "Local Ollama", ["api_key"]),
    makeProvider("deepseek", "DeepSeek", ["api_key"]),
  ];
  const grouped = groupProvidersForSetup(addable, "zh");
  assert.deepEqual(grouped.primary.map((card) => card.provider.id), ["deepseek"]);
  assert.deepEqual(grouped.remaining.map((provider) => provider.id), ["custom-local"]);
});

test("matchesProviderQuery matches provider name, id, localized cues, and common model aliases", () => {
  const zhipu = makeProvider("zai-coding-cn", "Z.AI Coding CN", ["api_key"]);
  const bailian = makeProvider("qwen-token-plan-cn", "Qwen Token Plan CN", ["api_key"]);
  const openrouter = makeProvider("openrouter", "OpenRouter", ["api_key", "oauth"]);
  const anthropic = makeProvider("anthropic", "Anthropic", ["api_key", "oauth"]);
  const google = makeProvider("google", "Google", ["api_key"]);

  assert.equal(matchesProviderQuery(zhipu, "智谱", "zh"), true);
  assert.equal(matchesProviderQuery(zhipu, "glm", "zh"), true);
  assert.equal(matchesProviderQuery(bailian, "百炼", "zh"), true);
  assert.equal(matchesProviderQuery(bailian, "通义", "zh"), true);
  assert.equal(matchesProviderQuery(openrouter, "免费模型", "zh"), true);
  assert.equal(matchesProviderQuery(openrouter, "free models", "en"), true);
  assert.equal(matchesProviderQuery(anthropic, "claude", "zh"), true);
  assert.equal(matchesProviderQuery(google, "gemini", "zh"), true);
  assert.equal(matchesProviderQuery(zhipu, "anthropic", "zh"), false);
});

test("matchesCustomProviderQuery detects local servers, relays, and custom endpoints", () => {
  assert.equal(matchesCustomProviderQuery("ollama"), true);
  assert.equal(matchesCustomProviderQuery("中转"), true);
  assert.equal(matchesCustomProviderQuery("本地模型"), true);
  assert.equal(matchesCustomProviderQuery("vllm"), true);
  assert.equal(matchesCustomProviderQuery("claude"), false);
  assert.equal(matchesCustomProviderQuery(""), false);
});

test("providerMatchesCategory and getProviderCategoryTabs partition addable providers accurately", () => {
  const addable: ProviderView[] = [
    makeProvider("deepseek", "DeepSeek", ["api_key"]),
    makeProvider("openrouter", "OpenRouter", ["api_key", "oauth"]),
    makeProvider("kimi-coding", "Kimi For Coding", ["api_key", "oauth"]),
    makeProvider("amazon-bedrock", "Amazon Bedrock", ["api_key"]),
  ];

  assert.equal(providerMatchesCategory(addable[0]!, "china"), true);
  assert.equal(providerMatchesCategory(addable[1]!, "oauth"), true);
  assert.equal(providerMatchesCategory(addable[2]!, "coding"), true);
  assert.equal(providerMatchesCategory(addable[3]!, "cloud"), true);
  assert.equal(providerMatchesCategory(addable[0]!, "coding"), false);

  const tabs = getProviderCategoryTabs(addable, "zh");
  assert.deepEqual(tabs.map((tab) => [tab.id, tab.count]), [
    ["all", 4],
    ["china", 2],
    ["oauth", 2],
    ["coding", 1],
    ["cloud", 2],
  ]);
});

test("providerPresetMeta surfaces honest plan notes for coding/token-plan endpoints and valid https links", () => {
  for (const id of ["kimi-coding", "qwen-token-plan-cn", "zai-coding-cn"]) {
    const zhMeta = providerPresetMeta(id, "zh");
    assert.ok(zhMeta.planNote && zhMeta.planNote.length > 0, `${id} should include zh planNote`);
    assert.match(zhMeta.keyUrl ?? "", /^https:\/\//);
  }
  assert.match(providerPresetMeta("deepseek", "zh").keyUrl ?? "", /^https:\/\/platform\.deepseek\.com\//);
  assert.deepEqual(providerPresetMeta("unknown-provider", "en"), {});
});

test("pickDefaultModel selects preferred modern models and falls back safely", () => {
  const deepseekModels: ModelOption[] = [
    { provider: "deepseek", id: "deepseek-flash", name: "DeepSeek Flash" },
    { provider: "deepseek", id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
  ];
  assert.equal(pickDefaultModel("deepseek", deepseekModels)?.id, "deepseek-v4-pro");

  const openaiModels: ModelOption[] = [
    { provider: "openai", id: "gpt-4", name: "GPT-4" },
    { provider: "openai", id: "gpt-4.1", name: "GPT-4.1" },
  ];
  assert.equal(pickDefaultModel("openai", openaiModels)?.id, "gpt-4.1");

  const customModels: ModelOption[] = [
    { provider: "my-ollama", id: "qwen3:14b", name: "Qwen 3 14B" },
  ];
  assert.equal(pickDefaultModel("my-ollama", customModels)?.id, "qwen3:14b");
  assert.equal(pickDefaultModel("missing-provider", customModels)?.id, "qwen3:14b");
  assert.equal(pickDefaultModel("deepseek", []), null);
});

test("shouldReserveOAuthPopup skips providers that prompt before opening a browser URL", () => {
  assert.equal(shouldReserveOAuthPopup("github-copilot"), false);
  assert.equal(shouldReserveOAuthPopup("anthropic"), false);
  assert.equal(shouldReserveOAuthPopup("openrouter"), true);
  assert.equal(shouldReserveOAuthPopup("openai"), true);
});
