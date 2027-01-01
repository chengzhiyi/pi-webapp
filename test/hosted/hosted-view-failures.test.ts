import test from "node:test";
import assert from "node:assert/strict";
import { createHostedViewFailureTracker, type HostedViewToastInput } from "../../src/client/plugins/hosted/runtime/view-failures.ts";

test("single plugin failure shows plugin-specific toast and retries all its frames", () => {
  const shown: HostedViewToastInput[] = [], dismissed: string[] = [];
  const tracker = createHostedViewFailureTracker({
    show: input => { shown.push(input); return input.key ?? ""; },
    dismiss: key => { dismissed.push(key); },
  });
  const retried: string[] = [];
  const controller = {}, editor = {};
  tracker.failed({ pluginId: "p1", name: "OpenPencil" }, controller, "en", new Error("Host unavailable"), () => retried.push("controller"));
  tracker.failed({ pluginId: "p1", name: "OpenPencil" }, editor, "en", new Error("Host unavailable"), () => retried.push("editor"));
  const toast = shown.at(-1)!;
  assert.equal(toast.key, "hosted-view");
  assert.equal(toast.message, "OpenPencil lost its connection");
  assert.equal(toast.detail, "Host unavailable");
  assert.equal(toast.action?.label, "Reconnect");
  toast.action?.onClick();
  assert.deepEqual(retried, ["controller", "editor"]);
  assert.deepEqual(dismissed, []);
});

test("multiple plugin failures consolidate into one toast and reconnect all plugins without eviction", () => {
  const shown: HostedViewToastInput[] = [], dismissed: string[] = [];
  const tracker = createHostedViewFailureTracker({
    show: input => { shown.push(input); return input.key ?? ""; },
    dismiss: key => { dismissed.push(key); },
  });
  const retried: string[] = [];
  const plugins = [
    { pluginId: "p1", name: "OpenPencil" },
    { pluginId: "p2", name: "Excalidraw" },
    { pluginId: "p3", name: "Docs" },
    { pluginId: "p4", name: "Sheets" },
    { pluginId: "p5", name: "3D Stage" },
  ];
  for (const plugin of plugins) {
    tracker.failed(plugin, {}, "zh", new Error("Hosted view poll timed out after 10000ms"), () => retried.push(plugin.name));
  }
  // Every update targets the same single toast key so none of the 5 plugins can be evicted by Toast's 4-item cap.
  assert.ok(shown.every(item => item.key === "hosted-view"));
  const toast = shown.at(-1)!;
  assert.equal(toast.message, "OpenPencil、Excalidraw、Docs 等 5 个插件连接中断");
  assert.equal(toast.detail, "Hosted view poll timed out after 10000ms");
  assert.equal(toast.action?.label, "全部重新连接");
  toast.action?.onClick();
  assert.deepEqual(retried, ["OpenPencil", "Excalidraw", "Docs", "Sheets", "3D Stage"]);
  assert.deepEqual(dismissed, []);
});

test("partial recovery shrinks consolidated toast back to single plugin and dismisses when all recover", () => {
  const shown: HostedViewToastInput[] = [], dismissed: string[] = [];
  const tracker = createHostedViewFailureTracker({
    show: input => { shown.push(input); return input.key ?? ""; },
    dismiss: key => { dismissed.push(key); },
  });
  const ownerA = {}, ownerB = {};
  tracker.failed({ pluginId: "p1", name: "Excalidraw" }, ownerA, "zh", new Error("timeout"), () => {});
  tracker.failed({ pluginId: "p2", name: "3D Stage" }, ownerB, "zh", new Error("stale"), () => {});
  assert.equal(shown.at(-1)?.message, "Excalidraw、3D Stage 连接中断");
  assert.equal(shown.at(-1)?.detail, "Excalidraw: timeout\n3D Stage: stale");

  tracker.recovered("p1", ownerA);
  assert.equal(shown.at(-1)?.message, "3D Stage 连接中断");
  assert.equal(shown.at(-1)?.detail, "stale");
  assert.equal(shown.at(-1)?.action?.label, "重新连接");
  assert.deepEqual(dismissed, []);

  tracker.recovered("p2", ownerB);
  assert.deepEqual(dismissed, ["hosted-view"]);
});
