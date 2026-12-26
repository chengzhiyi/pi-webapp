import type { WebLocalizedText } from "@chengzhiyi/pi-web-protocol";

export type PluginIconKey = "files" | "git" | "terminal" | "drawing" | "plugin" | "hub";
export interface PluginDisableConfirm {
  title: WebLocalizedText;
  message: WebLocalizedText;
  confirmLabel: WebLocalizedText;
}
export interface PluginMetadata {
  id: string;
  name: WebLocalizedText;
  description: WebLocalizedText;
  version: string;
  kind: "builtin" | "external";
  /** Declarative host icon key so management UI needs no per-plugin ID checks. */
  icon?: PluginIconKey;
  /** Optional confirmation copy shown before disabling this plugin. */
  disableConfirm?: PluginDisableConfirm;
  /** Optional additional scope note shown on the plugin detail page. */
  scopeNote?: WebLocalizedText;
}
export interface ManagedPlugin extends PluginMetadata {
  enabled: boolean;
  /** External Pi entry points require an idle resource reload, not just a browser toggle. */
  managed: boolean;
  reason?: string;
}
export interface PluginManagementView { revision: string; items: ManagedPlugin[]; scope: "global" }
export interface PluginToggle { id: string; enabled: boolean; expected: string }
export const BUILTIN_IDS = { diagrams: "@pi-webapp/diagrams", git: "@pi-webapp/git", files: "@pi-webapp/files", terminal: "@pi-webapp/terminal", hub: "@pi-webapp/hub", peers: "@pi-webapp/peers" } as const;
