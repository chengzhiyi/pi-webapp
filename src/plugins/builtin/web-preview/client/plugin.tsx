import { useSyncExternalStore } from "react";
import { defineWebPlugin } from "@chengzhiyi/pi-web-protocol";
import { IconGlobeOutlineRegular } from "#ui/shared/primitives/icons/index.tsx";
import type { WorkbenchPluginDefinition } from "#contracts/workbench.ts";
import { randomUUID } from "#client/bridge/random-uuid.ts";
import { desktopWebPreview } from "./desktop-api.ts";
import { webPreviewModel } from "./preview-model.ts";
import { WebPreview } from "./WebPreview.tsx";
import { WEB_PREVIEW_ID, WEB_PREVIEW_KIND as kind, WEB_PREVIEW_LABEL as label } from "./metadata.ts";

function normalizePreviewUrl(input: string): string {
  const trimmed = input.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  if (/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(trimmed)) return `http://${trimmed}`;
  return `https://${trimmed}`;
}

function WebPreviewTabTitle({ model, fallback }: { model: ReturnType<typeof webPreviewModel>; fallback: string }) {
  const { state } = useSyncExternalStore(model.subscribe, model.getSnapshot);
  let title = fallback;
  if (state.url) {
    const url = URL.parse(state.url);
    if (url?.hostname) title = `${url.host}${url.pathname === "/" ? "" : url.pathname}`;
  }
  return <span title={title}>{title}</span>;
}

export default defineWebPlugin<WorkbenchPluginDefinition>({
  id: WEB_PREVIEW_ID, apiVersion: 1, activate() {},
  workbench: {
    apiVersion: 1,
    entry: {
      category: "workspace",
      kind,
      label,
      multiple: true,
      requiresWorkspace: false,
      description: { zh: "在工作区打开网页", en: "Open websites in the workspace" },
      command: {
        name: "preview",
        aliases: ["web", "browser"],
        acceptsArgs: true,
        hint: { zh: "输入网址直接预览（可选）", en: "URL to preview (optional)" },
      },
      icon: IconGlobeOutlineRegular,
    },
    onCommand(args, host) {
      const api = desktopWebPreview();
      if (!api) return;
      const tabId = host.open(kind, randomUUID(), label[host.locale]);
      if (args.trim()) {
        void webPreviewModel(api, host.resourceFor(tabId)).open(normalizePreviewUrl(args));
      }
    },
    panels: [{
      kind,
      component: p => {
        const api = desktopWebPreview();
        if (!api) return null;
        const model = webPreviewModel(api, p.resource);
        return <WebPreview model={model} visible={p.visible} locale={p.locale} />;
      },
      title: (_contentId, fallback, resource) => {
        const api = desktopWebPreview();
        if (!api || !resource) return fallback;
        return <WebPreviewTabTitle model={webPreviewModel(api, resource)} fallback={fallback} />;
      },
    }],
  },
});
