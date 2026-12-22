import type { ReactNode, ComponentType } from "react";
import type { WebPluginDefinition, WebLocalizedText, WebSlotProps } from "@chengzhiyi/pi-web-protocol";
import type { SessionView, ViewBlock, ViewMessage } from "./bridge-contract.ts";

export interface ToolViewProps extends WebSlotProps { call: ViewBlock; result?: ViewMessage; running: boolean }
export interface TabResource { value: unknown; dispose?(): void; activate?(active: boolean): void }
export interface WorkbenchPanelProps {
  session: SessionView;
  locale: "zh" | "en";
  visible: boolean;
  contentId: string;
  title: string;
  renderMarkdown(text: string, pathImages?: { resolve(value: string): string | undefined }): ReactNode;
  open(kind: string, contentId: string, title: string): void;
  sendMessage(text: string): Promise<void>;
  /** Fill the focused workspace composer's draft without sending it. */
  fillComposer?(text: string): void;
  resource<T>(create: () => T, dispose?: (value: T) => void, activate?: (value: T, active: boolean) => void): T;
  /**
   * Describe what this tab currently shows, for prompts addressed to it from the floating composer.
   * `detail` is shown to the user ("package.json · L55–80"); `reference` is what the agent reads.
   * Call again when it changes; null clears it. The host adds the tab's title and kind itself.
   */
  reportContext?(context: TabContextReport | null): void;
}
export interface TabContextReport { detail?: string; reference?: string }
export interface WorkbenchPanelContribution {
  kind: string;
  component: ComponentType<WorkbenchPanelProps>;
  title?: (contentId: string, fallback: string, resource?: WorkbenchPanelProps["resource"]) => ReactNode;
}
export type WorkbenchEntryCategory = "workspace" | "design";
export function isWorkbenchEntryCategory(value: unknown): value is WorkbenchEntryCategory {
  return value === "workspace" || value === "design";
}
export interface WorkbenchCommandContribution {
  /** Primary slash command name without leading slash (e.g. "btw", "files", "terminal", "git", "preview"). */
  name: string;
  /** Optional aliases without leading slash (e.g. ["side"], ["term"]). */
  aliases?: readonly string[];
  /** Menu section; defaults to "tools". */
  section?: "commands" | "tools";
  /** Whether trailing arguments after the command are meaningful (e.g. "/btw <question>", "/files <path>"). */
  acceptsArgs?: boolean;
  /** Keep the command as an inline badge in the main composer when picked from the menu, and only open the side tool on submit (e.g. Antigravity /btw). */
  composeInInput?: boolean;
  /** Optional inline placeholder hint shown after the command badge. */
  hint?: WebLocalizedText;
}
export interface WorkbenchCommandHost {
  sessionId: string;
  cwd: string;
  locale: "zh" | "en";
  open(kind: string, contentId: string, title: string): string;
  /** Locate an already-open tab of the given kind (preferring the active tab). */
  findTab?(kind: string): { tabId: string; contentId: string } | null;
  /** Dispatch a prompt to the main conversation (queues as followUp if busy). */
  sendMessage?(text: string): Promise<void>;
  resourceFor(tabId: string): WorkbenchPanelProps["resource"];
}
export interface WorkbenchEntry {
  label: WebLocalizedText;
  panelTitle?: WebLocalizedText;
  description: WebLocalizedText;
  kind: string;
  multiple?: boolean;
  /** When false, the entry stays enabled even when no workspace directory is selected. Defaults to true. */
  requiresWorkspace?: boolean;
  /** The host localizes, orders and lays out the groups. Omitted categories go under Other tools. */
  category?: WorkbenchEntryCategory;
  /** Optional slash command that launches or focuses this workbench tool from the main composer. */
  command?: WorkbenchCommandContribution;
  icon: ComponentType<{ size?: number }>;
  /** Optional decorative card artwork, separate from the plugin icon. */
  artwork?: ComponentType;
}
export interface SettingsSectionProps {
  locale: "zh" | "en";
  invokePluginAction: (pluginId: string, action: string, input?: Record<string, unknown>) => Promise<unknown>;
  closeSettings: () => void;
}
export interface SettingsSectionContribution {
  id: string;
  label: WebLocalizedText;
  component: ComponentType<SettingsSectionProps>;
}
export interface SidebarFooterProps {
  wide: boolean;
  locale: "zh" | "en";
  invokePluginAction: (pluginId: string, action: string, input?: Record<string, unknown>) => Promise<unknown>;
  openSettings: (sectionId?: string) => void;
}
export interface SidebarFooterContribution {
  id: string;
  component: ComponentType<SidebarFooterProps>;
}
/** Additive host contribution. Existing protocol-v1 slots/actions remain valid for external packages. */
export interface WorkbenchPluginDefinition extends WebPluginDefinition {
  workbench?: {
    apiVersion: 1;
    /** History-only renderers may omit a launcher. */
    entry?: WorkbenchEntry;
    panels: readonly WorkbenchPanelContribution[];
    /** Declarative Settings modal sections appended after host built-in sections. */
    settingsSections?: readonly SettingsSectionContribution[];
    /** Declarative items rendered in the sidebar footer action slot alongside host shortcuts. */
    sidebarFooterItems?: readonly SidebarFooterContribution[];
    /** Native tool-result UI, also receives partial arguments while the model streams. Not an MCP Apps bridge. */
    toolViews?: readonly { tools: readonly string[]; component: ComponentType<ToolViewProps> }[];
    /** Synchronize user-edited plugin state before a main-conversation prompt is sent. */
    beforeSend?(sessionId: string): Promise<void>;
    /** Resolve a plugin-owned artifact link into a typed, owned workbench tab. */
    resolvePanel?(panelId: string): { kind: string; contentId: string; title: string } | null;
    /** Handle slash command invocation (with optional args); defaults to opening workbench.entry. */
    onCommand?(args: string, host: WorkbenchCommandHost): void | Promise<void>;
  };
}
