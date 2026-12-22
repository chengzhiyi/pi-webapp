import assert from "node:assert/strict";
import test from "node:test";
import {
  normalizeReturnBreadcrumb,
  resolveFileHandlerWithHint,
} from "../../src/client/plugins/file-handlers.ts";
import type { LoadedPlugin } from "../../src/client/plugins/plugin-manager.ts";

function fakePlugin(
  id: string,
  fileHandlers: Array<{ extensions: string[]; mode: "default" | "option"; kind: string; label: string }>,
): LoadedPlugin {
  return {
    id,
    instanceId: `${id}/1`,
    definition: {
      id,
      apiVersion: 1,
      activate() {},
      workbench: {
        apiVersion: 1,
        panels: [],
        fileHandlers,
      },
    },
  };
}

test("resolveFileHandlerWithHint respects pluginHint even for optional extensions and falls back cleanly", () => {
  const plugins = [
    fakePlugin("@chengzhiyi/pi-docs", [
      { extensions: [".pidoc"], mode: "default", kind: "hosted:@chengzhiyi/pi-docs:editor", label: "Docs" },
      { extensions: [".md", ".markdown"], mode: "option", kind: "hosted:@chengzhiyi/pi-docs:editor", label: "Docs" },
    ]),
    fakePlugin("@chengzhiyi/pi-excalidraw", [
      { extensions: [".excalidraw"], mode: "default", kind: "hosted:@chengzhiyi/pi-excalidraw:editor", label: "Excalidraw" },
    ]),
  ];

  // Without hint, .md stays in built-in preview (null)
  assert.equal(resolveFileHandlerWithHint(plugins, "episodes/ep01/01-beat.md"), null);

  // With pluginHint "@chengzhiyi/pi-docs", .md opens in pi-docs!
  const hinted = resolveFileHandlerWithHint(plugins, "episodes/ep01/01-beat.md", { pluginHint: "@chengzhiyi/pi-docs" });
  assert.equal(hinted?.pluginId, "@chengzhiyi/pi-docs");
  assert.equal(hinted?.kind, "hosted:@chengzhiyi/pi-docs:editor");

  // With openMode: "source", even default .excalidraw falls back to null (raw source)
  assert.equal(
    resolveFileHandlerWithHint(plugins, "episodes/ep01/02-sb.excalidraw", {
      pluginHint: "@chengzhiyi/pi-excalidraw",
      openMode: "source",
    }),
    null,
  );

  // With uninstalled pluginHint, gracefully falls back to default handler for .excalidraw or null for .md
  const fallbackDefault = resolveFileHandlerWithHint(plugins, "episodes/ep01/02-sb.excalidraw", {
    pluginHint: "@chengzhiyi/pi-uninstalled",
  });
  assert.equal(fallbackDefault?.pluginId, "@chengzhiyi/pi-excalidraw");
  assert.equal(resolveFileHandlerWithHint(plugins, "episodes/ep01/01-beat.md", { pluginHint: "@chengzhiyi/pi-uninstalled" }), null);
});

test("normalizeReturnBreadcrumb qualifies relative hosted panel kinds and preserves focusNodeId", () => {
  assert.deepEqual(
    normalizeReturnBreadcrumb(
      { kind: "editor", contentId: "file:episodes/ep01/flow.canvas", title: "EP01 制作流程", focusNodeId: "node-render-3d" },
      "@chengzhiyi/pi-canvas",
    ),
    {
      kind: "hosted:@chengzhiyi/pi-canvas:editor",
      contentId: "file:episodes/ep01/flow.canvas",
      title: "EP01 制作流程",
      focusNodeId: "node-render-3d",
      sourcePluginId: "@chengzhiyi/pi-canvas",
    },
  );

  // Already-qualified kind is preserved verbatim
  assert.deepEqual(
    normalizeReturnBreadcrumb(
      { kind: "hosted:@chengzhiyi/pi-canvas:workspace", contentId: "workspace", title: "Canvas" },
      "@chengzhiyi/pi-canvas",
    ),
    {
      kind: "hosted:@chengzhiyi/pi-canvas:workspace",
      contentId: "workspace",
      title: "Canvas",
      sourcePluginId: "@chengzhiyi/pi-canvas",
    },
  );

  // Invalid breadcrumb returns null
  assert.equal(normalizeReturnBreadcrumb({ kind: "", contentId: "x", title: "t" }, "@chengzhiyi/pi-canvas"), null);
});
