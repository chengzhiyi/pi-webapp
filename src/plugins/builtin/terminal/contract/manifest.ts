import { BUILTIN_IDS, type PluginMetadata } from "../../../../contracts/plugins.ts";
export const metadata: PluginMetadata = {
  id: BUILTIN_IDS.terminal, kind: "builtin", version: "1.0.0", icon: "terminal",
  name: { zh: "终端", en: "Terminal" },
  description: { zh: "在工作区运行交互式 Shell。停用会结束此服务的所有终端进程。", en: "Run an interactive shell in the workspace. Disabling ends all terminals on this service." },
  disableConfirm: {
    title: { zh: "停用终端？", en: "Disable Terminal?" },
    message: { zh: "这会结束此服务所有聊天中的终端进程。未保存的 shell 工作可能丢失。", en: "This ends terminal processes in every chat on this service. Unsaved shell work may be lost." },
    confirmLabel: { zh: "停用并结束终端", en: "Disable and stop terminals" },
  },
};
