import { defineWebPlugin } from "@chengzhiyi/pi-web-protocol";
import { BUILTIN_IDS } from "#contracts/plugins.ts";
import type { WorkbenchPluginDefinition } from "#contracts/workbench.ts";
import { HubSettingsSection } from "./HubSettingsSection.tsx";
import { HubSidebarStatus } from "./HubSidebarStatus.tsx";

export default defineWebPlugin<WorkbenchPluginDefinition>({
  id: BUILTIN_IDS.hub,
  apiVersion: 1,
  activate() {},
  workbench: {
    apiVersion: 1,
    panels: [],
    settingsSections: [
      {
        id: "hub",
        label: { zh: "Pi Hub", en: "Pi Hub" },
        component: HubSettingsSection,
      },
    ],
    sidebarFooterItems: [
      {
        id: "hub-status",
        component: HubSidebarStatus,
      },
    ],
  },
});
