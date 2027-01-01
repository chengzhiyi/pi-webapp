import assert from "node:assert/strict";
import test from "node:test";
import type { LoadedPlugin } from "#client/plugins/plugin-manager.ts";
import {
  BUILTIN_SOURCE_HANDLER_ID,
  hostedFileTabContentId,
  matchingFileHandlers,
  parseHostedFileTabPath,
  resolveDefaultFileHandler,
  writeFileHandlerPreference,
} from "#client/plugins/file-handlers.ts";

function fakeStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  };
}

function pluginWithHandlers(
  id: string,
  label: string,
  fileHandlers: NonNullable<NonNullable<LoadedPlugin["definition"]["workbench"]>["fileHandlers"]>,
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

test("file tab contentId encoding rejects traversal and parses clean workspace paths", () => {
  assert.equal(hostedFileTabContentId("episodes/ep01/02-storyboard.excalidraw"), "file:episodes/ep01/02-storyboard.excalidraw");
  assert.equal(parseHostedFileTabPath("file:episodes/ep01/02-storyboard.excalidraw"), "episodes/ep01/02-storyboard.excalidraw");
  assert.equal(parseHostedFileTabPath("file:../secret.excalidraw"), null);
  assert.equal(parseHostedFileTabPath("file:/etc/passwd"), null);
  assert.equal(parseHostedFileTabPath("diagram:abc-123"), null);
  assert.equal(parseHostedFileTabPath(undefined), null);
});

test("resolveDefaultFileHandler opens default formats in enabled plugins and falls back when uninstalled", () => {
  const excalidraw = pluginWithHandlers("@chengzhiyi/pi-excalidraw", "Excalidraw", [
    { extensions: [".excalidraw"], mode: "default", kind: "hosted:@chengzhiyi/pi-excalidraw:editor", label: "Excalidraw" },
  ]);
  const docs = pluginWithHandlers("@chengzhiyi/pi-docs", "Docs", [
    { extensions: [".pidoc"], mode: "default", kind: "hosted:@chengzhiyi/pi-docs:editor", label: "Docs" },
    { extensions: [".md", ".markdown"], mode: "option", kind: "hosted:@chengzhiyi/pi-docs:editor", label: "Docs" },
  ]);
  const sheets = pluginWithHandlers("@chengzhiyi/pi-sheets", "Sheets", [
    { extensions: [".pisheet", ".xlsx"], mode: "default", kind: "hosted:@chengzhiyi/pi-sheets:editor", label: "Sheets" },
    { extensions: [".csv"], mode: "option", kind: "hosted:@chengzhiyi/pi-sheets:editor", label: "Sheets" },
  ]);
  const stage3d = pluginWithHandlers("@chengzhiyi/pi-3d", "3D Stage", [
    { extensions: [".pi3d", ".glb"], mode: "default", kind: "hosted:@chengzhiyi/pi-3d:editor", label: "3D Stage" },
  ]);
  const storage = fakeStorage();

  // Plugin not installed / not enabled -> falls back to built-in Files viewer (null).
  assert.equal(resolveDefaultFileHandler([docs], "episodes/ep01/02-storyboard.excalidraw", storage), null);
  assert.equal(resolveDefaultFileHandler([docs], "assets/characters/amo/amo-head.glb", storage), null);

  // Enabled default handler matches case-insensitively.
  const matched = resolveDefaultFileHandler([excalidraw, docs, sheets, stage3d], "episodes/ep01/02-storyboard.EXCALIDRAW", storage);
  assert.equal(matched?.pluginId, "@chengzhiyi/pi-excalidraw");
  assert.equal(matched?.kind, "hosted:@chengzhiyi/pi-excalidraw:editor");
  const matchedGlb = resolveDefaultFileHandler([excalidraw, docs, sheets, stage3d], "assets/characters/amo/amo-head.GLB", storage);
  assert.equal(matchedGlb?.pluginId, "@chengzhiyi/pi-3d");
  assert.equal(matchedGlb?.kind, "hosted:@chengzhiyi/pi-3d:editor");

  // Option-only formats (.md, .csv) stay in built-in Files viewer by default, while appearing in matchingFileHandlers.
  assert.equal(resolveDefaultFileHandler([excalidraw, docs, sheets], "episodes/ep01/01-beat.md", storage), null);
  assert.deepEqual(matchingFileHandlers([excalidraw, docs, sheets], "episodes/ep01/01-beat.md").map(h => h.pluginId), ["@chengzhiyi/pi-docs"]);
  assert.equal(resolveDefaultFileHandler([excalidraw, docs, sheets], "data/orders.csv", storage), null);
  assert.deepEqual(matchingFileHandlers([excalidraw, docs, sheets], "data/orders.csv").map(h => h.pluginId), ["@chengzhiyi/pi-sheets"]);

  // Auxiliary formats (.json, .png) never match unless explicitly declared in fileHandlers.
  assert.equal(resolveDefaultFileHandler([excalidraw, docs, sheets], "production-manifest.json", storage), null);
  assert.deepEqual(matchingFileHandlers([excalidraw, docs, sheets], "production-manifest.json"), []);

  // User preference can force built-in source editor for a default plugin format.
  writeFileHandlerPreference("a.excalidraw", BUILTIN_SOURCE_HANDLER_ID, storage);
  assert.equal(resolveDefaultFileHandler([excalidraw], "episodes/ep01/02-storyboard.excalidraw", storage), null);

  // User preference can opt-in an optional handler (e.g. .md -> Docs), and degrades safely if plugin is later disabled.
  writeFileHandlerPreference("notes.md", "@chengzhiyi/pi-docs", storage);
  assert.equal(resolveDefaultFileHandler([docs], "notes.md", storage)?.pluginId, "@chengzhiyi/pi-docs");
  assert.equal(resolveDefaultFileHandler([excalidraw], "notes.md", storage), null);
});
