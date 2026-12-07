import { BUILTIN_IDS, type PluginMetadata } from "../../../../contracts/plugins.ts";
export const metadata: PluginMetadata = {
  id: BUILTIN_IDS.git, kind: "builtin", version: "1.0.0", icon: "git",
  name: { zh: "Git", en: "Git" },
  description: { zh: "审阅工作区改动与提交历史，暂存文件、提交并管理本地分支。", en: "Review workspace changes and history, stage files, commit and manage local branches." },
  scopeNote: { zh: "关闭 Git 面板不禁止 Agent 或其他终端执行系统 git。", en: "Disabling the Git panel does not prevent an agent or another terminal from running system git." },
};
