import type { ServerResponse } from "node:http";
import type { SessionView, WorkspaceListView } from "#contracts/bridge-contract.ts";
import type { PluginMetadata } from "#contracts/plugins.ts";
import type { SessionMeta } from "../../sessions/view.ts";

export interface PluginRequestContext {
  path: string;
  body: { sessionId: string } & Record<string, unknown>;
  res: ServerResponse;
  snapshot(): SessionView;
  sessionMeta?(): SessionMeta;
  busyWorkspaces(): string[];
  /** Present only on independently authorized local desktop requests. */
  localFileRequest?: { workspaces(): Promise<WorkspaceListView>; trusted(): boolean };
  json(status: number, value: unknown): void;
}
/** Authentication and JSON parsing are host-owned; domain processing and teardown are plugin-owned. */
export interface ServerPlugin {
  metadata: PluginMetadata;
  routes: readonly string[];
  /** Passive/read-only routes that should not hard-block app update restarts while in flight. */
  nonBlockingRoutes?: readonly string[];
  handle(context: PluginRequestContext): Promise<void>;
  /** Model-facing, session-owned operation; registry enforces enablement and toggle coordination. */
  agentAction?(cwd: string, sessionId: string, action: string, input: unknown, signal?: AbortSignal): unknown | Promise<unknown>;
  /** Coordinate agent starts against capability mutations without importing domain internals into transport. */
  coordinateStart?<T>(cwd: string, operation: () => Promise<T>): Promise<T>;
  requestFailure?(error: unknown): { status: number; body: { error: string; errorCode: string; reason: string } } | null;
  /** Explain why restarting the shared backend would interrupt live resources. */
  /** A reason the user should confirm before an update restart (e.g. open terminals). Never a hard block. */
  restartBlocker?(): string | null;
  /** Release what restartBlocker reported, after the user confirmed the update. */
  releaseForRestart?(): Promise<void>;
  disable?(): Promise<void>;
  close?(): Promise<void>;
}
