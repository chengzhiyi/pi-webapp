const TOAST_KEY = "hosted-view";

interface FailedPlugin {
  name: string;
  detail: string;
  views: Map<object, () => void>;
}

export interface HostedViewToastInput {
  key?: string;
  message: string;
  detail?: string;
  detailLabel?: string;
  action?: { label: string; onClick: () => void };
}

export interface HostedViewToastSink {
  show(input: HostedViewToastInput): string;
  dismiss(key: string): void;
}

/** Tracks failed hosted plugin frames under a single consolidated app toast so a shared
 * host outage never stacks 4+ toasts or evicts plugins past ToastViewport's 4-item limit.
 */
export function createHostedViewFailureTracker(sink: HostedViewToastSink) {
  const plugins = new Map<string, FailedPlugin>();
  let locale: "zh" | "en" = "en";

  function render() {
    if (!plugins.size) { sink.dismiss(TOAST_KEY); return; }
    const entries = [...plugins.values()];
    const zh = locale === "zh";
    const retryAll = () => {
      const pending: Array<() => void> = [];
      for (const entry of plugins.values()) {
        for (const run of entry.views.values()) pending.push(run);
      }
      plugins.clear();
      for (const run of pending) run();
    };
    if (entries.length === 1) {
      const [only] = entries;
      sink.show({
        key: TOAST_KEY,
        message: zh ? `${only!.name} 连接中断` : `${only!.name} lost its connection`,
        detail: only!.detail,
        detailLabel: zh ? "诊断信息" : "Diagnostics",
        action: { label: zh ? "重新连接" : "Reconnect", onClick: retryAll },
      });
      return;
    }
    const visibleNames = entries.slice(0, 3).map(entry => entry.name);
    const message = zh
      ? (entries.length > 3
        ? `${visibleNames.join("、")} 等 ${entries.length} 个插件连接中断`
        : `${visibleNames.join("、")} 连接中断`)
      : (entries.length > 3
        ? `${entries.length} plugins lost connection (${visibleNames.join(", ")}, ...)`
        : `${visibleNames.join(", ")} lost connection`);
    const uniqueDetails = new Set(entries.map(entry => entry.detail).filter(Boolean));
    const detail = uniqueDetails.size <= 1
      ? ([...uniqueDetails][0] ?? "")
      : entries.map(entry => `${entry.name}: ${entry.detail}`).join("\n");
    sink.show({
      key: TOAST_KEY,
      message,
      detail,
      detailLabel: zh ? "诊断信息" : "Diagnostics",
      action: { label: zh ? "全部重新连接" : "Reconnect all", onClick: retryAll },
    });
  }

  return {
    failed(card: { pluginId: string; name: string }, owner: object, nextLocale: "zh" | "en", cause: unknown, retry: () => void) {
      locale = nextLocale;
      const detail = cause instanceof Error ? cause.message : String(cause);
      const existing = plugins.get(card.pluginId);
      if (existing) {
        existing.name = card.name;
        existing.detail = detail;
        existing.views.set(owner, retry);
      } else {
        plugins.set(card.pluginId, { name: card.name, detail, views: new Map([[owner, retry]]) });
      }
      render();
    },
    recovered(pluginId: string, owner: object) {
      const entry = plugins.get(pluginId);
      if (!entry?.views.delete(owner)) return;
      if (!entry.views.size) plugins.delete(pluginId);
      render();
    },
  };
}
