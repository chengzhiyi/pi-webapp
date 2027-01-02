import type { HostedPalette, HostedSafeAreaInsets } from "@chengzhiyi/pi-web-protocol";
import type { WorkbenchEntryCategory } from "./workbench.ts";

export type { HostedPalette, HostedSafeAreaInsets };
/** Standard npm discovery keyword for pi-webapp hosted v2 plugins. */
export const COMMUNITY_PLUGIN_KEYWORD = "pi-webapp-plugin" as const;
/** Official npm package scope automatically recognized as verified official plugins. */
export const OFFICIAL_PLUGIN_SCOPE = "@chengzhiyi/" as const;
export type DiscoveredPluginCategory = "design" | "docs" | "media3d" | "workflow" | "devdata";
export type HostedCatalogIcon = "drawing" | "design" | "video" | "spreadsheet" | "stage3d" | "document";
export type HostedFileHandlerMode = "default" | "option";
export interface HostedFileHandler {
  /** Lowercase extensions including leading dot, e.g. `[".excalidraw"]`. */
  extensions: readonly string[];
  /** `"default"` opens automatically when clicked; `"option"` appears in Open With only. */
  mode: HostedFileHandlerMode;
  /** Target panel kind declared in `panels`; defaults to `panelAlias.kind`. */
  panelKind?: string;
}
/** JSON-only browser API. The server resolves cwd/workspace from authenticated session access. */
export interface HostedContribution {
  entry: { label: string; description: { zh: string; en: string }; kind: string; category?: WorkbenchEntryCategory; requiresWorkspace?: boolean; multiple?: boolean; hidden?: boolean };
  panels: string[]; artifactTools: string[]; toolViews: string[];
  panelAlias: { prefix: string; kind: string; title: string };
  fileHandlers?: HostedFileHandler[];
}
export interface HostedPluginStarter {
  title: { zh: string; en: string };
  description: { zh: string; en: string };
  prompt: { zh: string; en: string };
}
export interface HostedPluginCard {
  pluginId: string; name: string; official: boolean; installed: boolean; enabled: boolean;
  /** True when registered by the user as an external/third-party hosted plugin (removable without modifying host code). */
  external?: boolean;
  /** Reviewed host artwork key (legacy fallback for packages without self-declared SVG assets). */
  icon?: HostedCatalogIcon;
  /** Plugin-owned static SVG icon URL verified by resourcesManifest SHA-256. */
  iconUrl?: string;
  /** `"mask"` tints a monochrome SVG with host `currentColor`; `"image"` renders full-color artwork. */
  iconMode?: "image" | "mask";
  /** Plugin-owned decorative launcher SVG artwork URL verified by resourcesManifest SHA-256. */
  artworkUrl?: string;
  /** Frontend rendering mode: iframe (default) or pure host-rendered declarative JSON UI. */
  frontendMode?: "iframe" | "declarative";
  /** Immutable asset base URL for resolving `./dist/...` images in declarative views. */
  assetBase?: string;
  /** Plugin-declared safe file download permissions. */
  downloads?: { extensions: readonly string[]; maxBytes?: number };
  /** Plugin-declared local recovery draft metadata. */
  recovery?: { draftPrefix?: string; draftExtension?: string };
  /** A previous activation/checkpoint remains available after uninstall. */
  hasRetainedData?: boolean;
  /** Catalog blurb, shown before the plugin is enabled. */
  description?: { zh: string; en: string };
  /** Optional generic starter task surfaced on empty conversations (catalog metadata only). */
  starter?: HostedPluginStarter;
  /** Secrets this enabled plugin declares and whether each is stored. Values never leave the host. */
  secrets?: Array<{ name: string; configured: boolean;
    /** "browser": host can sign in through OAuth device flow in the user's browser. "token-page": only a pre-filled token page is available. */
    signIn?: "browser" | "token-page"; createUrl?: string }>;
  version?: string; availableVersion?: string; pendingVersion?: string; generation?: number;
  /** Actual live worker version currently serving requests (null when stopped/disabled). */
  runningVersion?: string | null;
  /** Locally installed immutable versions (newest first), available for explicit rollback. */
  installedVersions?: string[];
  /** Effective code origin for this plugin. */
  source?: "official" | "dev" | "external";
  /** True when open or unconfirmed views are holding a plugin switch barrier. */
  viewBarrierPending?: boolean;
  phase: string; error?: string; errorCode?: string;
  updatePolicy?: "notify" | "automatic" | "pinned"; pinnedVersion?: string;
  updateDiagnostic?: { hostVersion: string; checkedAt: string; status: "available" | "up-to-date" | "failed"; version?: string; message: string; code?: string };
  /** Manifest-only, integrity-qualified served documents, never arbitrary package paths. */
  documentUrl?: string; controllerUrl?: string; contribution?: HostedContribution;
  /** Capability-qualified prefix for streaming workspace assets (`/hosted-plugins/<encodedId>/<assetToken>/workspace`). */
  workspaceAssetPrefix?: string;
  /** Reviewed browser features the host delegates to this plugin's frames (iframe `allow`), e.g. a nested editor's microphone. */
  frameAllow?: string[];
  /** True when this enabled plugin declares and is granted the `selection.references` capability. */
  selectionReferences?: boolean;
  /** True when this enabled plugin declares `ui.overlay` for persistent companion overlay mounting. */
  overlay?: boolean;
  /** True when this enabled plugin declares `session.events` for read-only sanitized session activity streams. */
  sessionEvents?: boolean;
  /** True when this enabled plugin declares `voice.broker` for host-mediated voice capabilities. */
  voiceBroker?: boolean;
  /** True when this enabled plugin declares `revisions` for unified version history & AI-edit undo. */
  supportsRevisions?: boolean;
}
/** A plugin asked to lift a background session's read-only restriction; only the user can answer. */
export interface HostedExecuteApproval { id: string; pluginId: string; sessionId: string; title: string }
/** Present only when the developer explicitly opted in (PI_WEBAPP_HOSTED_DEV_ROOTS / ARCHIVES or hosted-dev.json). */
export interface HostedDevInfo {
  /** Why a configured source is not usable: bad path, unknown id, invalid manifest, restart needed... */
  notices: Array<{ level: "error" | "warning" | "info"; pluginId?: string; message: string }>;
  sources: Array<{ pluginId: string; root: string; state: "waiting-build" | "switching" | "synced" | "pending" | "not-installed" | "error"; version?: string; code?: string; message?: string }>;
}
export interface HostedPluginCatalog { plugins: HostedPluginCard[]; offline?: boolean; approvals?: HostedExecuteApproval[]; dev?: HostedDevInfo }
export interface DiscoveredPluginSummary {
  pluginId: string;
  name: string;
  description: { zh: string; en: string };
  version: string;
  hostRange?: string;
  official: boolean;
  category: DiscoveredPluginCategory;
  frontendMode?: "iframe" | "declarative";
  capabilities?: string[];
  author?: string;
  updatedAt?: string;
  monthlyDownloads?: number;
  keywords?: string[];
  links?: { npm?: string; homepage?: string; repository?: string };
  icon?: HostedCatalogIcon;
  installed: boolean;
  enabled: boolean;
  registered: boolean;
  bundledOffline?: boolean;
}
export interface CommunityPluginDiscoveryResult {
  keyword: string;
  query: string;
  total: number;
  items: DiscoveredPluginSummary[];
  cachedAt: string;
  source: "snapshot" | "npm" | "cache" | "offline";
  offline?: boolean;
}
export interface ExternalPluginInspection {
  pluginId: string;
  name: string;
  description: { zh: string; en: string };
  version: string;
  hostRange: string;
  registry: string;
  official: boolean;
  alreadyOfficial: boolean;
  alreadyRegistered: boolean;
  frontendMode: "iframe" | "declarative";
  capabilities: string[];
  workspaceFiles: Array<{ extension: string; binary: boolean; maxBytes: number; createDirectory?: string }>;
  browser?: { wasm?: boolean; media?: boolean; allow?: string[] };
  downloads?: { extensions: string[]; maxBytes?: number };
  panels: string[];
  fileHandlers?: HostedFileHandler[];
}
export type HostedManageOperation = "install" | "enable" | "disable" | "update" | "uninstall" | "check" | "check-all" | "retry" | "rollback" | "refresh" | "policy" | "cancel-download" | "register-external" | "remove-external";
export interface HostedManageInput { pluginId: string; operation: HostedManageOperation; /** Optional npm registry URL for `register-external`. */ registry?: string; /** Exact client nonce; cancellation cannot target another request. */ downloadId?: string; version?: string; /** Optional explicit installed version to roll back to (defaults to previous installed/active version). */ targetVersion?: string; updatePolicy?: "notify" | "automatic" | "pinned"; /** Explicit user-accepted undo-history reset warning. Never set by default. */ reopenEditors?: boolean }
export interface HostedActionInput {
  sessionId: string; pluginId: string; generation: number; action: string; input?: unknown;
  /** Host adapter attaches these, never the iframe. Used ONLY for bounded flush-action admission. */
  viewToken?: string; mountId?: string;
}
export interface HostedMount {
  kind: "controller" | "workspace" | "editor" | "tool" | "overlay"; sessionId: string;
  locale: "zh" | "en"; theme: "light" | "dark"; contentId?: string;
  /** Optional workspace-relative path when this view was opened directly for a workspace file. */
  filePath?: string;
  /** Optional node ID to focus when returning to an orchestration view. */
  focusNodeId?: string;
  visible?: boolean; title?: string;
  /** Resolved host colors for a frame's own chrome; new fields are optional for older hosts. */
  palette?: HostedPalette;
  /** Current host overlay safe-area insets; new fields are optional for older hosts/frames. */
  safeAreaInsets?: HostedSafeAreaInsets;
  /** Capability-qualified read-only streaming base URL for workspace assets in this session (`<prefix>/<sessionId>`). */
  workspaceAssetBase?: string;
  /** Optional UI services, negotiated per mount. Older frames may ignore them. */
  hostUi?: { toolCard?: true; autoResize?: true; notifications?: true; downloadFile?: true; selectionRef?: true };
}
export interface HostedViewIdentity { sessionId: string; pluginId: string; generation: number; mountId: string }
export type HostedViewInput = HostedViewIdentity & (
  | { operation: "register"; kind: HostedMount["kind"]; /** Client persists this nonce before sending, so a lost reply is recoverable. */ viewToken?: string }
  | { operation: "poll"; viewToken: string; after: number; /** Aggregate transport never holds a socket. */ immediate?: boolean }
  | { operation: "change"; viewToken: string; dirty: boolean; busy: boolean }
  | { operation: "ack"; viewToken: string; commandId: number; ok: boolean; error?: string }
  | { operation: "close"; viewToken: string }
  /** Inspect/reconcile an exact previous-document capability; never a save acknowledgement. */
  | { operation: "reconcile"; viewToken: string }
  /** Read-only: reports liveness without fencing, retiring or acknowledging anything. */
  | { operation: "status"; viewToken: string }
  | { operation: "recover"; viewToken: string; confirmation: "retain-unconfirmed-edits" }
  /** A registration that never initialized cannot contain local authoring edits. */
  | { operation: "cancel-initialization"; viewToken: string }
  /** Explicit per-capability user decision, not a clean/flush acknowledgement. */
  | { operation: "discard"; viewToken: string; confirmation: "discard-unconfirmed-edits" }
);
export interface HostedViewCommand { id: number; type: "freeze" | "resume" | "committed"; generation: number }
export interface HostedViewRecovery {
  state: "active" | "unconfirmed" | "retained" | "retired" | "absent";
  kind?: HostedMount["kind"]; dirty?: boolean; busy?: boolean;
  /** STATUS only: the owning document stopped polling, so no window remains to save or close it. */
  stale?: boolean;
}
/** An authoring view the host still holds for this owner; the token is a capability for its own owner only. */
export interface HostedPendingView extends HostedViewIdentity { viewToken: string; kind: HostedMount["kind"]; dirty: boolean; busy: boolean; stale?: boolean; lastSeenAt?: number }
export interface HostedViewReply { viewToken: string; commands: HostedViewCommand[]; recovery?: HostedViewRecovery }

export const OFFICIAL_HOSTED_PLUGIN: HostedPluginCard = {
  pluginId: "@chengzhiyi/pi-excalidraw", name: "Excalidraw", official: true, icon: "drawing",
  installed: false, enabled: false, phase: "not-installed",
};
