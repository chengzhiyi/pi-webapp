import type { ReactNode, ComponentType } from "react";
import type { WebPluginDefinition, WebLocalizedText, WebSlotProps } from "@chengzhiyi/pi-web-protocol";
import type { SessionView, ViewBlock, ViewMessage } from "./bridge-contract.ts";
import type {
  AttachSelectionRefOptions,
  FillComposerOptions,
  SelectionReference,
  SelectionReferenceInput,
  SelectionRestoreRequest,
  SelectionRestoreResult,
} from "./selection-reference.ts";

export type {
  AttachSelectionRefOptions,
  FillComposerOptions,
  SelectionReference,
  SelectionReferenceInput,
  SelectionRestoreRequest,
  SelectionRestoreResult,
};

export interface ToolViewProps extends WebSlotProps { call: ViewBlock; result?: ViewMessage; running: boolean }
export interface TabResource { value: unknown; dispose?(): void; activate?(active: boolean): void }
export interface WorkbenchFileHandler {
  /** Lowercase extensions including leading dot, e.g. `[".excalidraw"]`. */
  extensions: readonly string[];
  /** `"default"` opens automatically when clicked; `"option"` appears in Open With only. */
  mode: "default" | "option";
  /** Target workbench panel kind to open (e.g. `hosted:@example/plugin:editor`). */
  kind: string;
  label: WebLocalizedText;
  icon?: ComponentType<{ size?: number }>;
}
export interface WorkbenchFileOpenOption {
  pluginId: string;
  kind: string;
  label: WebLocalizedText;
  mode: "default" | "option";
  icon?: ComponentType<{ size?: number }>;
}
export interface WorkbenchReturnBreadcrumb {
  kind: string;
  contentId: string;
  title: string;
  focusNodeId?: string;
  sourcePluginId?: string;
}
export interface WorkbenchOpenFileOptions {
  /** Skip default plugin handlers and open in the built-in source/text viewer. */
  forceSource?: boolean;
  /** Only act if a matching plugin handler takes over; leave built-in Files handling untouched otherwise. */
  onlyIfPlugin?: boolean;
  /** Explicitly open with a specific matching plugin handler. */
  handler?: WorkbenchFileOpenOption;
  /** Preferred plugin ID when multiple or optional handlers match (e.g. `@example/plugin` for `.md`). */
  pluginHint?: string;
  /** Explicit open mode requested via `openResource`. */
  openMode?: "auto" | "local" | "remote-proxy" | "source";
  /** Owner peer node hint if the asset lives on a remote peer. */
  ownerNode?: string;
  /** Breadcrumb metadata so the host renders a 1-click "Return to Canvas" pill in PanelChrome. */
  returnTo?: WorkbenchReturnBreadcrumb;
}
export interface WorkbenchDrawerProps {
  session: SessionView;
  locale: "zh" | "en";
  open: boolean;
  selectedPath?: string;
  onClose(): void;
  openWorkspaceFile(path: string, options?: WorkbenchOpenFileOptions): boolean;
  matchingFileHandlers(path: string): readonly WorkbenchFileOpenOption[];
}
export interface WorkbenchDrawerContribution {
  /** Panel kind that already embeds this drawer's content when active (e.g. `"files"`). */
  suppressForKind?: string;
  label: WebLocalizedText;
  icon: ComponentType<{ size?: number }>;
  component: ComponentType<WorkbenchDrawerProps>;
}
export interface WorkbenchPanelProps {
  session: SessionView;
  locale: "zh" | "en";
  visible: boolean;
  contentId: string;
  title: string;
  /** Optional node ID to focus when returning to an orchestration view from a child editor tab. */
  focusNodeId?: string;
  renderMarkdown(text: string, pathImages?: { resolve(value: string): string | undefined }): ReactNode;
  open(kind: string, contentId: string, title: string): void;
  /** Route a workspace-relative file through registered plugin file handlers (or built-in preview). */
  openWorkspaceFile?(path: string, options?: WorkbenchOpenFileOptions): boolean;
  /** Return enabled plugin file handlers that can open a workspace-relative file. */
  matchingFileHandlers?(path: string): readonly WorkbenchFileOpenOption[];
  sendMessage(text: string): Promise<void>;
  /** Fill the focused workspace composer's draft without sending it. */
  fillComposer?(text: string, options?: FillComposerOptions): void;
  /** Attach a host-verified selection/version/edit-boundary reference to the composer without sending. */
  attachSelectionRef?(input: SelectionReferenceInput, options?: AttachSelectionRefOptions): Promise<SelectionReference>;
  resource<T>(create: () => T, dispose?: (value: T) => void, activate?: (value: T, active: boolean) => void): T;
  /**
   * Describe what this tab currently shows, for prompts addressed to it from the floating composer.
   * `detail` is shown to the user ("package.json · L55–80"); `reference` is what the agent reads.
   * Call again when it changes; null clears it. The host adds the tab's title and kind itself.
   */
  reportContext?(context: TabContextReport | null): void;
}
export interface TabContextReport { detail?: string; reference?: string; selectionRef?: SelectionReferenceInput }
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
  openWorkspaceFile?(path: string, options?: WorkbenchOpenFileOptions): boolean;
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
  /** When true, omit this entry from the workbench '+' launcher (e.g. ambient overlay-only plugins). */
  hidden?: boolean;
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
    /** Optional workspace file extensions this plugin can open interactively. */
    fileHandlers?: readonly WorkbenchFileHandler[];
    /** Optional floating overlay drawer accessible from the panel chrome (e.g. workspace file tree). */
    drawer?: WorkbenchDrawerContribution;
    /** Handle slash command invocation (with optional args); defaults to opening workbench.entry. */
    onCommand?(args: string, host: WorkbenchCommandHost): void | Promise<void>;
  };
}
