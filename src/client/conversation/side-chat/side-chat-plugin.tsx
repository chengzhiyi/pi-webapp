import { useSyncExternalStore, type MutableRefObject } from "react";
import type { LoadedPlugin } from "../../plugins/plugin-manager.ts";
import type { WorkbenchPluginDefinition } from "#contracts/workbench.ts";
import type { SideChatView } from "../../bridge/pi-bridge.ts";
import { randomUUID } from "../../bridge/random-uuid.ts";
import { SideChatPanel, type SideChatController } from "./SideChatPanel.tsx";

export const SIDE_CHAT_PLUGIN_ID = "@pi-webapp/side-chat";
export const SIDE_CHAT_KIND = "side-chat";

function IconSideChatOutline({ size = 16, className }: { size?: number; className?: string }) {
  return (
    <svg viewBox="0 0 16 16" width={size} height={size} className={className} fill="none" aria-hidden="true">
      <path d="M2.5 3.75A1.75 1.75 0 0 1 4.25 2h7.5A1.75 1.75 0 0 1 13.5 3.75v5.5A1.75 1.75 0 0 1 11.75 11H6.6l-2.85 2.4c-.35.3-.9.05-.9-.42V11h-.1A1.75 1.75 0 0 1 2.5 9.25v-5.5Z" stroke="currentColor" strokeWidth="1.35" strokeLinejoin="round" />
      <path d="M5.5 5.75h5M5.5 8h3.2" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
    </svg>
  );
}

export function sideChatIdFor(sessionId: string, contentId: string): string {
  if (!contentId || contentId === "workspace") return `side-${sessionId}`;
  return contentId.startsWith("side-") ? contentId : `side-${contentId}`;
}

export function sideChatTabLabel(chat: SideChatView | undefined, fallback: string): { label: string; tooltip: string } {
  const firstUser = chat?.messages.find((msg) => msg.role === "user");
  const raw = firstUser?.blocks
    .filter((block) => block.kind === "text")
    .map((block) => block.text)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
  if (!raw) return { label: fallback, tooltip: fallback };
  const label = raw.length > 16 ? `${raw.slice(0, 15)}…` : raw;
  return { label, tooltip: raw };
}

export interface SideChatTitleStore {
  subscribe(listener: () => void): () => void;
  getChat(contentId: string): SideChatView | undefined;
}

function SideChatTabTitle({
  contentId,
  fallback,
  store,
}: {
  contentId: string;
  fallback: string;
  store: SideChatTitleStore;
}) {
  const chat = useSyncExternalStore(store.subscribe, () => store.getChat(contentId));
  const { label, tooltip } = sideChatTabLabel(chat, fallback);
  return (
    <>
      <IconSideChatOutline size={14} />
      <span title={tooltip}>{label}</span>
    </>
  );
}

export function createSideChatPlugin(
  controllerRef: MutableRefObject<SideChatController>,
  onRequestFocus: () => void,
  titleStore: SideChatTitleStore,
): LoadedPlugin {
  const definition: WorkbenchPluginDefinition = {
    id: SIDE_CHAT_PLUGIN_ID,
    apiVersion: 1,
    activate() {},
    workbench: {
      apiVersion: 1,
      entry: {
        category: "workspace",
        kind: SIDE_CHAT_KIND,
        label: { zh: "侧边对话", en: "Side chat" },
        panelTitle: { zh: "侧边对话", en: "Side chat" },
        description: { zh: "不打断主线的独立旁路对话（/btw）", en: "Side conversation without interrupting the main chat (/btw)" },
        requiresWorkspace: false,
        multiple: true,
        command: {
          name: "btw",
          aliases: ["side"],
          section: "commands",
          acceptsArgs: true,
          composeInInput: true,
          hint: { zh: "　顺便问一个不影响主线的问题，发送后在侧边展开…", en: "  Ask a quick side question; opens side chat on send…" },
        },
        icon: IconSideChatOutline,
      },
      async onCommand(args, host) {
        // Reuse the active/existing side-chat tab for natural follow-ups; create a fresh tab if none is open.
        const existing = host.findTab?.(SIDE_CHAT_KIND);
        const contentId = existing?.contentId ?? randomUUID();
        host.open(SIDE_CHAT_KIND, contentId, host.locale === "zh" ? "侧边对话" : "Side chat");
        onRequestFocus();
        const sideChatId = sideChatIdFor(host.sessionId, contentId);
        const question = args.trim();
        if (question) {
          await controllerRef.current.send(sideChatId, question);
        } else {
          await controllerRef.current.open(sideChatId);
        }
      },
      panels: [
        {
          kind: SIDE_CHAT_KIND,
          title: (contentId, fallback) => (
            <SideChatTabTitle contentId={contentId} fallback={fallback} store={titleStore} />
          ),
          component: (p) => (
            <SideChatPanel
              sideChatId={sideChatIdFor(p.session.sessionId, p.contentId)}
              parentSessionId={p.session.sessionId}
              cwd={p.session.cwd}
              visible={p.visible}
              controller={controllerRef.current}
              renderMarkdown={(text) => p.renderMarkdown(text)}
              fillComposer={p.fillComposer}
              onNew={() => p.open(SIDE_CHAT_KIND, randomUUID(), p.locale === "zh" ? "侧边对话" : "Side chat")}
              resource={p.resource}
            />
          ),
        },
      ],
    },
  };

  return {
    id: SIDE_CHAT_PLUGIN_ID,
    instanceId: `${SIDE_CHAT_PLUGIN_ID}/host`,
    definition,
  };
}
