import assert from "node:assert/strict";
import test from "node:test";
import { classifyDevProblems } from "../../src/client/plugins/hosted/ui/dev-notices.ts";
import type { HostedDevInfo } from "../../src/contracts/hosted-plugins.ts";

test("classifyDevProblems separates config notices, build errors, and view_barrier blocks", () => {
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

  assert.equal(result.buildErrors.length, 1, "non-barrier source errors belong in buildErrors");
  assert.equal(result.buildErrors[0]!.pluginId, "@chengzhiyi/pi-video");
});

test("classifyDevProblems handles absent dev info cleanly", () => {
  const result = classifyDevProblems(undefined);
  assert.deepEqual(result, { configProblems: [], buildErrors: [], viewBarriers: [] });
});
