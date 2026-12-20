import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { WebPluginRuntime } from "../../src/client/plugins/plugin-manager.ts";
import { resolveActiveSettingsSection } from "../../src/client/settings/settings-section.ts";
import { BUILTIN_IDS } from "../../src/contracts/plugins.ts";

const baseDefinition = (id = "example") => ({ id, apiVersion: 1, activate() {} });

async function loadPlugins(modules: Record<string, unknown>) {
  const runtime = new WebPluginRuntime({
    loadModule: async (url) => ({ default: modules[url] }),
    loadStyle: async () => () => {},
    report() {},
  });
  await runtime.start("s1", async () => ({
    plugins: Object.keys(modules).map((id) => ({ id, client: id })),
    errors: [],
  }));
  const snapshot = runtime.getSnapshot();
  runtime.dispose();
  return snapshot;
}

test("workbench accepts settingsSections and sidebarFooterItems with empty panels", async () => {
  const snapshot = await loadPlugins({
    "ext-bilingual": {
      ...baseDefinition("ext-bilingual"),
      workbench: {
        apiVersion: 1,
        panels: [],
        settingsSections: [{ id: "account", label: { zh: "账户", en: "Account" }, component: () => null }],
        sidebarFooterItems: [{ id: "account-chip", component: () => null }],
      },
    },
    "ext-string": {
      ...baseDefinition("ext-string"),
      workbench: {
        apiVersion: 1,
        panels: [],
        settingsSections: [{ id: "sync", label: "Sync", component: () => null }],
      },
    },
  });
  assert.deepEqual(snapshot.plugins.map((plugin) => plugin.id), ["ext-bilingual", "ext-string"]);
  assert.deepEqual(snapshot.errors, []);
});

test("workbench rejects invalid settingsSections declarations", async () => {
  const cases: Array<[string, unknown]> = [
    ["non-array", "invalid"],
    ["null item", [null]],
    ["missing id", [{ label: "Account", component: () => null }]],
    ["empty id", [{ id: "", label: "Account", component: () => null }]],
    [
      "duplicate id",
      [
        { id: "account", label: "Account", component: () => null },
        { id: "account", label: "Duplicate", component: () => null },
      ],
    ],
    ["missing label", [{ id: "account", component: () => null }]],
    ["empty string label", [{ id: "account", label: "", component: () => null }]],
    ["incomplete localized label", [{ id: "account", label: { zh: "账户", en: "" }, component: () => null }]],
    ["non-string localized label", [{ id: "account", label: 42, component: () => null }]],
    ["non-function component", [{ id: "account", label: { zh: "账户", en: "Account" }, component: "not-a-fn" }]],
  ];
  for (const [name, settingsSections] of cases) {
    const snapshot = await loadPlugins({
      example: {
        ...baseDefinition("example"),
        workbench: { apiVersion: 1, panels: [], settingsSections },
      },
    });
    assert.equal(snapshot.plugins.length, 0, `expected rejection for ${name}`);
    assert.match(snapshot.errors.join("\n"), /Invalid workbench/, `expected diagnostic for ${name}`);
  }
});

test("workbench rejects invalid sidebarFooterItems declarations", async () => {
  const cases: Array<[string, unknown]> = [
    ["non-array", {}],
    ["null item", [null]],
    ["missing id", [{ component: () => null }]],
    ["empty id", [{ id: "", component: () => null }]],
    [
      "duplicate id",
      [
        { id: "footer-a", component: () => null },
        { id: "footer-a", component: () => null },
      ],
    ],
    ["non-function component", [{ id: "footer-a", component: 123 }]],
  ];
  for (const [name, sidebarFooterItems] of cases) {
    const snapshot = await loadPlugins({
      example: {
        ...baseDefinition("example"),
        workbench: { apiVersion: 1, panels: [], sidebarFooterItems },
      },
    });
    assert.equal(snapshot.plugins.length, 0, `expected rejection for ${name}`);
    assert.match(snapshot.errors.join("\n"), /Invalid workbench/, `expected diagnostic for ${name}`);
  }
});

test("workbench rejects cross-plugin duplicate settingsSections and sidebarFooterItems ids", async () => {
  const settingsCollision = await loadPlugins({
    first: {
      ...baseDefinition("first"),
      workbench: {
        apiVersion: 1,
        panels: [],
        settingsSections: [{ id: "shared", label: "First", component: () => null }],
      },
    },
    second: {
      ...baseDefinition("second"),
      workbench: {
        apiVersion: 1,
        panels: [],
        settingsSections: [{ id: "shared", label: "Second", component: () => null }],
      },
    },
  });
  assert.deepEqual(settingsCollision.plugins.map((plugin) => plugin.id), ["first"]);
  assert.match(settingsCollision.errors.join("\n"), /already registered/);

  const footerCollision = await loadPlugins({
    first: {
      ...baseDefinition("first"),
      workbench: {
        apiVersion: 1,
        panels: [],
        sidebarFooterItems: [{ id: "shared-footer", component: () => null }],
      },
    },
    second: {
      ...baseDefinition("second"),
      workbench: {
        apiVersion: 1,
        panels: [],
        sidebarFooterItems: [{ id: "shared-footer", component: () => null }],
      },
    },
  });
  assert.deepEqual(footerCollision.plugins.map((plugin) => plugin.id), ["first"]);
  assert.match(footerCollision.errors.join("\n"), /already registered/);
});

test("BUILTIN_IDS includes hub and host shells stay free of hub-specific branches", async () => {
  assert.equal((BUILTIN_IDS as Record<string, string>).hub, "@pi-webapp/hub");
  for (const rel of [
    "../../src/client/app/PiApp.tsx",
    "../../src/client/settings/PiSettings.tsx",
    "../../src/client/settings/SettingsPanel.tsx",
    "../../src/client/bridge/pi-bridge.ts",
  ]) {
    const content = await readFile(new URL(rel, import.meta.url), "utf8");
    assert.doesNotMatch(content, /@pi-webapp\/hub|BUILTIN_IDS\.hub|["']hub["']/, `unexpected hub reference in ${rel}`);
  }
  const management = await readFile(new URL("../../src/client/plugins/PluginManagementPage.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(management, /@pi-webapp\/hub|BUILTIN_IDS/, "unexpected plugin ID check in PluginManagementPage.tsx");
});

test("resolveActiveSettingsSection preserves valid sections and falls back when missing or unloaded", () => {
  const builtin = ["general", "models", "packages", "skills"];
  const withPlugin = [...builtin, "account"];

  assert.equal(resolveActiveSettingsSection("account", withPlugin, false), "account");
  assert.equal(resolveActiveSettingsSection("packages", withPlugin, true), "packages");
  assert.equal(resolveActiveSettingsSection("", withPlugin, false), "general");
  assert.equal(resolveActiveSettingsSection("", withPlugin, true), "models");
  assert.equal(resolveActiveSettingsSection("unknown", withPlugin, false), "general");
  assert.equal(resolveActiveSettingsSection("unknown", withPlugin, true), "models");
  // Deep-linked plugin section falls back while unloaded, then activates once present.
  assert.equal(resolveActiveSettingsSection("account", builtin, false), "general");
  assert.equal(resolveActiveSettingsSection("account", builtin, true), "models");
  assert.equal(resolveActiveSettingsSection("account", withPlugin, false), "account");
});
