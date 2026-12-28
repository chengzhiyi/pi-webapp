import assert from "node:assert/strict";
import test from "node:test";
import { classifyDevProblems } from "../../src/client/plugins/hosted/ui/dev-notices.ts";
import { hostedProblemText } from "../../src/client/plugins/hosted/ui/problem-text.ts";
import type { HostedDevInfo } from "../../src/contracts/hosted-plugins.ts";

test("classifyDevProblems separates config notices, build errors, recovery errors, and view_barrier blocks", () => {
  const dev: HostedDevInfo = {
    notices: [
      { level: "info", message: "dev mode enabled" },
      { level: "error", pluginId: "@chengzhiyi/pi-docs", message: "/bad/path: directory does not exist" },
      { level: "warning", message: "restart needed" },
    ],
    sources: [
      { pluginId: "@chengzhiyi/pi-canvas", root: "/dev/canvas", state: "synced", version: "0.1.1" },
      {
        pluginId: "@chengzhiyi/pi-3d",
        root: "/dev/3d",
        state: "error",
        code: "view_barrier",
        message: "Missing view flush acknowledgement; old version retained. (view_barrier)",
      },
      {
        pluginId: "@chengzhiyi/pi-video",
        root: "/dev/video",
        state: "error",
        code: "invalid_package",
        message: "Resource hash mismatch (invalid_package). Fix and save again.",
      },
      {
        pluginId: "@chengzhiyi/pi-sheets",
        root: "/dev/sheets",
        state: "error",
        message: "Missing view flush acknowledgement; old version retained. (view_barrier). Fix and save again.",
      },
      {
        pluginId: "@chengzhiyi/pi-docs",
        root: "/dev/docs",
        state: "error",
        code: "gc_recovery_required",
        message: "Unresolved fork.json; stop all owners and inspect the reserved state before retrying (gc_recovery_required)",
      },
      {
        pluginId: "@chengzhiyi/pi-excalidraw",
        root: "/dev/excalidraw",
        state: "error",
        message: "Another host owns this plugin (runtime_owned)",
      },
    ],
  };

  const result = classifyDevProblems(dev);

  assert.equal(result.configProblems.length, 2, "only non-info dev notices belong in config problems");
  assert.deepEqual(
    result.configProblems.map(item => item.message),
    ["/bad/path: directory does not exist", "restart needed"],
  );

  assert.equal(result.viewBarriers.length, 2, "view_barrier sources (by code or fallback text) are separated from config/build errors");
  assert.deepEqual(
    result.viewBarriers.map(item => item.pluginId),
    ["@chengzhiyi/pi-3d", "@chengzhiyi/pi-sheets"],
  );

  assert.equal(result.recoveryErrors.length, 2, "storage/ownership recovery errors are separated from build errors");
  assert.deepEqual(
    result.recoveryErrors.map(item => item.pluginId),
    ["@chengzhiyi/pi-docs", "@chengzhiyi/pi-excalidraw"],
  );

  assert.equal(result.buildErrors.length, 1, "non-barrier non-recovery source errors belong in buildErrors");
  assert.equal(result.buildErrors[0]!.pluginId, "@chengzhiyi/pi-video");
});

test("classifyDevProblems handles absent dev info cleanly", () => {
  const result = classifyDevProblems(undefined);
  assert.deepEqual(result, { configProblems: [], buildErrors: [], viewBarriers: [], recoveryErrors: [] });
});

test("hostedProblemText gives actionable messages for incompatible_plugin, unreviewed_tool, and storage recovery errors", () => {
  const zh = (z: string, _e: string) => z;
  const en = (_z: string, e: string) => e;

  const compatZh = hostedProblemText({ code: "incompatible_plugin", message: "missing tool.images" }, true, zh);
  assert.match(compatZh, /不兼容/);
  assert.match(compatZh, /hosted-dev\.json/);

  const compatEn = hostedProblemText({ code: "incompatible_plugin", message: "missing tool.images" }, true, en);
  assert.match(compatEn, /incompatible/i);
  assert.match(compatEn, /hosted-dev\.json/);

  const toolZh = hostedProblemText({ code: "unreviewed_tool", message: "Official tool set changed" }, true, zh);
  assert.match(toolZh, /工具清单/);
  assert.match(toolZh, /hosted-dev\.json/);

  const toolEn = hostedProblemText({ code: "unreviewed_tool", message: "Official tool set changed" }, true, en);
  assert.match(toolEn, /tool set/i);
  assert.match(toolEn, /hosted-dev\.json/);

  const gcZh = hostedProblemText({ code: "gc_recovery_required", message: "Unresolved fork.json" }, true, zh);
  assert.match(gcZh, /离线恢复|恢复说明/);
  const gcEn = hostedProblemText({ code: "gc_recovery_required", message: "Unresolved fork.json" }, true, en);
  assert.match(gcEn, /recovery/i);

  const storageEn = hostedProblemText({ code: "invalid_storage", message: "Invalid active plugin record" }, true, en);
  assert.match(storageEn, /recovery|storage/i);

  const retainedPrefix = hostedProblemText({ code: "no_compatible_version", message: "none" }, true, en);
  assert.match(retainedPrefix, /Update did not finish; current plugin and data retained/);
});
