import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { filterEnabledModels, getProviderModels, syncNewProviderEnabledModels, updateProviderModel, validModelChange } from "../../src/server/models/provider-model-config.ts";

test("edits built-in models as overrides and preserves unrelated provider configuration", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-models-"));
  const path = join(dir, "models.json");
  try {
    await writeFile(path, JSON.stringify({ providers: { deepseek: { headers: { "X-Test": "keep" }, modelOverrides: { "deepseek-flash": { cost: { input: 2 } } } } } }));
    const runtime = await ModelRuntime.create({ modelsPath: path, authPath: join(dir, "auth.json"), refreshOnCreate: false });
    await runtime.refresh({ allowNetwork: false });
    const view = await getProviderModels(path, "deepseek", runtime);
    assert.equal(view.models.find((model) => model.id === "deepseek-flash")?.source, "builtin");
    await updateProviderModel(path, "deepseek", { action: "save", originalId: "deepseek-flash", model: { id: "deepseek-flash", name: "Flash custom", contextWindow: 1000000, maxTokens: 256000, input: ["text", "image"] } }, runtime);
    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.equal(saved.providers.deepseek.headers["X-Test"], "keep");
    assert.equal(saved.providers.deepseek.modelOverrides["deepseek-flash"].cost.input, 2);
    assert.equal(saved.providers.deepseek.modelOverrides["deepseek-flash"].maxTokens, 256000);
    await runtime.refresh({ allowNetwork: false });
    assert.equal(runtime.getModel("deepseek", "deepseek-flash")?.contextWindow, 1000000);
    assert.equal(runtime.getModel("deepseek", "deepseek-flash")?.maxTokens, 256000);
    await updateProviderModel(path, "deepseek", { action: "remove", id: "deepseek-flash" }, runtime);
    assert.equal(JSON.parse(await readFile(path, "utf8")).providers.deepseek.modelOverrides, undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("adds and removes custom models without deleting built-in models", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-models-"));
  const path = join(dir, "models.json");
  try {
    const runtime = await ModelRuntime.create({ modelsPath: path, authPath: join(dir, "auth.json"), refreshOnCreate: false });
    await updateProviderModel(path, "deepseek", { action: "save", model: { id: "my-model", name: "My model", contextWindow: 128000, maxTokens: 32000, input: ["text"] } }, runtime);
    await runtime.refresh({ allowNetwork: false });
    assert.equal(runtime.getModel("deepseek", "my-model")?.name, "My model");
    await assert.rejects(updateProviderModel(path, "deepseek", { action: "save", model: { id: "my-model" } }, runtime), /已存在/);
    await updateProviderModel(path, "deepseek", { action: "remove", id: "my-model" }, runtime);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")).providers, {});
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("refuses invalid model values and leaves commented configuration untouched", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-models-"));
  const path = join(dir, "models.json");
  try {
    const runtime = await ModelRuntime.create({ modelsPath: path, authPath: join(dir, "auth.json"), refreshOnCreate: false });
    await assert.rejects(updateProviderModel(path, "deepseek", { action: "save", model: { id: "bad", maxTokens: -1 } }, runtime), /模型参数/);
    await writeFile(path, '{ "providers": {} // hand edited\n}');
    await assert.rejects(updateProviderModel(path, "deepseek", { action: "save", model: { id: "new" } }, runtime), /注释/);
    assert.equal(await readFile(path, "utf8"), '{ "providers": {} // hand edited\n}');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("ignores fields outside the curated model editor", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-models-"));
  const path = join(dir, "models.json");
  try {
    const runtime = await ModelRuntime.create({ modelsPath: path, authPath: join(dir, "auth.json"), refreshOnCreate: false });
    await updateProviderModel(path, "deepseek", { action: "save", model: { id: "safe", baseUrl: "https://wrong.example", apiKey: "secret" } as never }, runtime);
    const saved = JSON.parse(await readFile(path, "utf8"));
    assert.deepEqual(saved.providers.deepseek.models, [{ id: "safe" }]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("provider API URL overrides requests and can be restored without losing model edits", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-models-"));
  const path = join(dir, "models.json");
  try {
    const runtime = await ModelRuntime.create({ modelsPath: path, authPath: join(dir, "auth.json"), refreshOnCreate: false });
    const original = runtime.getModel("deepseek", "deepseek-flash")?.baseUrl;
    await updateProviderModel(path, "deepseek", { action: "base_url", baseUrl: "https://proxy.example.test/v1" }, runtime);
    await runtime.refresh({ allowNetwork: false });
    assert.equal(runtime.getModel("deepseek", "deepseek-flash")?.baseUrl, "https://proxy.example.test/v1");
    assert.equal((await getProviderModels(path, "deepseek", runtime)).baseUrl, "https://proxy.example.test/v1");
    await updateProviderModel(path, "deepseek", { action: "save", originalId: "deepseek-flash", model: { id: "deepseek-flash", name: "Custom flash" } }, runtime);
    await updateProviderModel(path, "deepseek", { action: "base_url", baseUrl: null }, runtime);
    await runtime.refresh({ allowNetwork: false });
    assert.equal(runtime.getModel("deepseek", "deepseek-flash")?.baseUrl, original);
    assert.equal(JSON.parse(await readFile(path, "utf8")).providers.deepseek.modelOverrides["deepseek-flash"].name, "Custom flash");
    await assert.rejects(updateProviderModel(path, "deepseek", { action: "base_url", baseUrl: "file:///tmp/secret" }, runtime), /地址/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("enables, disables, filters, and resets provider models via Pi enabledModels", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-models-vis-"));
  const modelsPath = join(dir, "models.json");
  const authPath = join(dir, "auth.json");
  try {
    await writeFile(authPath, JSON.stringify({
      deepseek: { type: "api_key", key: "fixture-deepseek-key" },
      openai: { type: "api_key", key: "fixture-openai-key" },
    }));
    const runtime = await ModelRuntime.create({ modelsPath, authPath, refreshOnCreate: false });
    await runtime.refresh({ allowNetwork: false });
    const settings = SettingsManager.create(dir, dir);

    const deepseekModels = runtime.getModels("deepseek");
    assert.ok(deepseekModels.length >= 2, "expected at least two deepseek models");
    const first = deepseekModels[0]!;
    const second = deepseekModels[1]!;

    // Default state: all models enabled, enabledModels unset.
    let view = await getProviderModels(modelsPath, "deepseek", runtime, settings);
    assert.equal(view.models.every((model) => model.enabled === true), true);
    assert.equal(settings.getEnabledModels(), undefined);

    // Disable one built-in model -> reflected in catalog & filtered list.
    await updateProviderModel(modelsPath, "deepseek", { action: "set_enabled", id: first.id, enabled: false }, runtime, settings);
    view = await getProviderModels(modelsPath, "deepseek", runtime, settings);
    assert.equal(view.models.find((model) => model.id === first.id)?.enabled, false);
    assert.equal(view.models.find((model) => model.id === second.id)?.enabled, true);

    const available = runtime.getAvailableSnapshot();
    const visible = filterEnabledModels(available, settings.getEnabledModels());
    assert.equal(visible.some((model) => model.provider === "deepseek" && model.id === first.id), false);
    assert.equal(visible.some((model) => model.provider === "deepseek" && model.id === second.id), true);

    // Adding a custom model while enabledModels is active automatically enables it; renaming keeps it enabled.
    await updateProviderModel(modelsPath, "deepseek", { action: "save", model: { id: "my-custom", name: "My Custom" } }, runtime, settings);
    await runtime.refresh({ allowNetwork: false });
    view = await getProviderModels(modelsPath, "deepseek", runtime, settings);
    assert.equal(view.models.find((model) => model.id === "my-custom")?.enabled, true);

    await updateProviderModel(modelsPath, "deepseek", { action: "save", originalId: "my-custom", model: { id: "my-custom-v2", name: "My Custom V2" } }, runtime, settings);
    await runtime.refresh({ allowNetwork: false });
    view = await getProviderModels(modelsPath, "deepseek", runtime, settings);
    assert.equal(view.models.find((model) => model.id === "my-custom-v2")?.enabled, true);

    // Override a built-in model, then reset visibility only -> override stays, visibility restored.
    await updateProviderModel(modelsPath, "deepseek", { action: "save", originalId: second.id, model: { id: second.id, name: "Edited Name" } }, runtime, settings);
    await runtime.refresh({ allowNetwork: false });
    await updateProviderModel(modelsPath, "deepseek", { action: "reset", scope: "visibility" }, runtime, settings);
    view = await getProviderModels(modelsPath, "deepseek", runtime, settings);
    assert.equal(view.models.every((model) => model.enabled === true), true);
    assert.equal(view.models.find((model) => model.id === second.id)?.overridden, true);
    assert.equal(settings.getEnabledModels(), undefined);

    // Disable all models of deepseek (allowed because openai still has enabled models), then reset scope=all.
    await updateProviderModel(modelsPath, "deepseek", { action: "set_all_enabled", enabled: false }, runtime, settings);
    view = await getProviderModels(modelsPath, "deepseek", runtime, settings);
    assert.equal(view.models.every((model) => model.enabled === false), true);

    // Disabling all models of the last remaining provider must fail.
    await assert.rejects(
      updateProviderModel(modelsPath, "openai", { action: "set_all_enabled", enabled: false }, runtime, settings),
      /至少需要保留一个已启用的模型/,
    );

    // Reset scope=all restores visibility and clears built-in overrides while preserving custom models.
    await updateProviderModel(modelsPath, "deepseek", { action: "reset", scope: "all" }, runtime, settings);
    await runtime.refresh({ allowNetwork: false });
    view = await getProviderModels(modelsPath, "deepseek", runtime, settings);
    assert.equal(view.models.every((model) => model.enabled === true), true);
    assert.equal(view.models.find((model) => model.id === second.id)?.overridden, false);
    assert.equal(view.models.some((model) => model.id === "my-custom-v2"), true);
    assert.equal(settings.getEnabledModels(), undefined);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("syncNewProviderEnabledModels enables models of a newly connected provider when a filter is active", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-models-sync-"));
  const modelsPath = join(dir, "models.json");
  const authPath = join(dir, "auth.json");
  try {
    await writeFile(authPath, JSON.stringify({
      deepseek: { type: "api_key", key: "fixture-deepseek-key" },
    }));
    const runtime = await ModelRuntime.create({ modelsPath, authPath, refreshOnCreate: false });
    await runtime.refresh({ allowNetwork: false });
    const settings = SettingsManager.create(dir, dir);
    const first = runtime.getModels("deepseek")[0]!;
    await updateProviderModel(modelsPath, "deepseek", { action: "set_enabled", id: first.id, enabled: false }, runtime, settings);
    assert.ok(settings.getEnabledModels()?.length);

    // Simulate connecting openai later.
    await writeFile(authPath, JSON.stringify({
      deepseek: { type: "api_key", key: "fixture-deepseek-key" },
      openai: { type: "api_key", key: "fixture-openai-key" },
    }));
    await runtime.refresh({ allowNetwork: false });
    await syncNewProviderEnabledModels("openai", runtime, settings);
    const openaiView = await getProviderModels(modelsPath, "openai", runtime, settings);
    assert.equal(openaiView.models.every((model) => model.enabled === true), true);
    const deepseekView = await getProviderModels(modelsPath, "deepseek", runtime, settings);
    assert.equal(deepseekView.models.find((model) => model.id === first.id)?.enabled, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("validModelChange validates visibility and reset payloads", () => {
  assert.equal(validModelChange({ action: "set_enabled", id: "gemini-2.5-flash", enabled: false }), true);
  assert.equal(validModelChange({ action: "set_enabled", id: "", enabled: false }), false);
  assert.equal(validModelChange({ action: "set_enabled", id: "gemini-2.5-flash", enabled: "no" }), false);
  assert.equal(validModelChange({ action: "set_all_enabled", enabled: true }), true);
  assert.equal(validModelChange({ action: "set_all_enabled", enabled: 1 }), false);
  assert.equal(validModelChange({ action: "reset", scope: "visibility" }), true);
  assert.equal(validModelChange({ action: "reset", scope: "all" }), true);
  assert.equal(validModelChange({ action: "reset", scope: "invalid" }), false);
});
