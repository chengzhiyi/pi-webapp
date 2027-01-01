import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { WebInteraction } from "@chengzhiyi/pi-web-protocol";
import type { WorkspaceView } from "#contracts/bridge-contract.ts";
import type {
  PeerDelegatedSessionState,
  PeerDelegatedSessionStatusView,
  PeerDelegatedSessionView,
  PeerPendingApproval,
  PeerSessionApproveResult,
} from "#contracts/fleet.ts";
import type { ExecuteApproval } from "../plugins/hosted/capabilities/execute-approvals.ts";
import { HostedPluginError } from "../plugins/hosted/runtime/errors.ts";
import { isRemoteApprovableInteraction } from "./peer-host-snapshot.ts";
import {
  InteractionAlreadyResolvedError,
  type DelegatedOpenResult,
  type OpenDelegatedOptions,
} from "../sessions/workspace-sessions.ts";
import type { WorkspaceRegistry } from "../workspaces/workspaces.ts";

/** Typed HTTP error for peer-host session delegation endpoints. */
export class PeerHostDelegationError extends HostedPluginError {
  override readonly status: number;
  readonly errorCode: string;

  constructor(errorCode: string, message: string, status: number) {
    super(errorCode, message, { status });
    this.name = "PeerHostDelegationError";
    this.errorCode = errorCode;
    this.status = status;
  }
}

export interface PeerHostDelegatedInput {
  workspaceId?: string;
  workspacePath?: string;
  prompt: string;
  title?: string;
  model?: string;
  fromMachineName: string;
  parentSessionId?: string;
}

export interface PeerHostApproveInput {
  approvalKind: PeerPendingApproval["approvalKind"];
  requestId: string;
  pluginId?: string;
  allow: boolean;
  value?: unknown;
}

export interface PeerHostDelegationDeps {
  workspaces: Pick<WorkspaceRegistry, "list" | "get" | "add">;
  sessions: {
    openDelegated(cwd: string, options: OpenDelegatedOptions): Promise<DelegatedOpenResult>;
    delegatedSessionStatus(sessionId: string): PeerDelegatedSessionStatusView | null;
    abortDelegated(sessionId: string): Promise<{ ok: true; state: PeerDelegatedSessionState } | null>;
    resolveInteraction(sessionId: string, pluginId: string, requestId: string, value: unknown): void;
    pendingInteractions?(): WebInteraction[];
  };
  foregroundInteractions?: {
    pending(sessionId: string): WebInteraction[];
    resolve(sessionId: string, pluginId: string, requestId: string, value: unknown): void;
  };
  hostedApprovals: {
    pending(): ExecuteApproval[];
    decide(id: string, allow: boolean): void;
  };
  ensureScratchWorkspace(): Promise<string>;
}

async function canonicalDirectory(path: string): Promise<string | null> {
  if (!isAbsolute(path) || path.includes("\0")) return null;
  try {
    const resolved = await realpath(path);
    return (await stat(resolved)).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function isAlreadyResolvedInteractionError(error: unknown): boolean {
  if (error instanceof InteractionAlreadyResolvedError) return true;
  if (error && typeof error === "object") {
    const record = error as { errorCode?: unknown; status?: unknown };
    if (record.errorCode === "already_resolved" || record.status === 409) return true;
  }
  return error instanceof Error && /interaction expired or session changed/i.test(error.message);
}

function isUnknownApprovalError(error: unknown): boolean {
  if (error instanceof HostedPluginError && (error.code === "unknown_approval" || error.status === 404)) {
    return true;
  }
  if (error && typeof error === "object") {
    const record = error as { code?: unknown; status?: unknown };
    return record.code === "unknown_approval" || record.status === 404;
  }
  return false;
}

/** Remote host handler enforcing workspace whitelist and atomic approval routing for delegated sessions. */
export class PeerHostDelegationService {
  private readonly deps: PeerHostDelegationDeps;

  constructor(deps: PeerHostDelegationDeps) {
    this.deps = deps;
  }

  private async canonicalWorkspaces(): Promise<Array<{ workspace: WorkspaceView; canonicalPath: string }>> {
    const entries: Array<{ workspace: WorkspaceView; canonicalPath: string }> = [];
    for (const workspace of this.deps.workspaces.list()) {
      const canonicalPath = await canonicalDirectory(workspace.path);
      if (canonicalPath) entries.push({ workspace, canonicalPath });
    }
    return entries;
  }

  private async resolveTargetWorkspace(input: PeerHostDelegatedInput): Promise<{ workspaceId: string; workspacePath: string }> {
    const hasId = input.workspaceId !== undefined;
    const hasPath = input.workspacePath !== undefined;

    if (!hasId && !hasPath) {
      const scratchDir = await this.deps.ensureScratchWorkspace();
      const workspace = await this.deps.workspaces.add(scratchDir, false);
      const canonicalScratch = (await canonicalDirectory(workspace.path)) ?? scratchDir;
      return { workspaceId: workspace.id, workspacePath: canonicalScratch };
    }

    const registered = await this.canonicalWorkspaces();

    if (hasId) {
      const match = registered.find(entry => entry.workspace.id === input.workspaceId);
      if (!match) {
        throw new PeerHostDelegationError("unregistered_workspace", "Workspace is not registered on this machine", 403);
      }
      if (hasPath) {
        const canonicalRequested = await canonicalDirectory(input.workspacePath!);
        if (!canonicalRequested || canonicalRequested !== match.canonicalPath) {
          throw new PeerHostDelegationError("unregistered_workspace", "Workspace path does not match registered workspace", 403);
        }
      }
      return { workspaceId: match.workspace.id, workspacePath: match.canonicalPath };
    }

    const canonicalRequested = await canonicalDirectory(input.workspacePath!);
    if (!canonicalRequested) {
      throw new PeerHostDelegationError("unregistered_workspace", "Workspace path is not registered on this machine", 403);
    }
    const match = registered.find(entry => entry.canonicalPath === canonicalRequested);
    if (!match) {
      throw new PeerHostDelegationError("unregistered_workspace", "Workspace path is not registered on this machine", 403);
    }
    return { workspaceId: match.workspace.id, workspacePath: match.canonicalPath };
  }

  async delegate(input: PeerHostDelegatedInput): Promise<PeerDelegatedSessionView> {
    const prompt = typeof input.prompt === "string" ? input.prompt.trim() : "";
    const fromMachineName = typeof input.fromMachineName === "string" ? input.fromMachineName.trim() : "";
    if (!prompt || !fromMachineName) {
      throw new PeerHostDelegationError("invalid_input", "Missing prompt or fromMachineName", 400);
    }
    const target = await this.resolveTargetWorkspace(input);
    const opened = await this.deps.sessions.openDelegated(target.workspacePath, {
      workspaceId: target.workspaceId,
      prompt,
      fromMachineName,
      ...(input.title !== undefined ? { title: input.title } : {}),
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
    });
    return {
      sessionId: opened.sessionId,
      workspaceId: opened.workspaceId || target.workspaceId,
      workspacePath: opened.workspacePath,
      title: opened.title,
      status: opened.status,
      createdAt: opened.createdAt,
    };
  }

  status(sessionId: string): PeerDelegatedSessionStatusView {
    const view = this.deps.sessions.delegatedSessionStatus(sessionId);
    if (!view) {
      throw new PeerHostDelegationError("session_not_found", "Delegated session not found", 404);
    }
    return view;
  }

  async abort(sessionId: string): Promise<{ ok: true; state: PeerDelegatedSessionState }> {
    const result = await this.deps.sessions.abortDelegated(sessionId);
    if (!result) {
      throw new PeerHostDelegationError("session_not_found", "Delegated session not found", 404);
    }
    return result;
  }

  async approve(sessionId: string, input: PeerHostApproveInput): Promise<PeerSessionApproveResult> {
    if (input.approvalKind === "interaction") {
      const value = input.value !== undefined ? input.value : { allow: input.allow };
      const foregroundMatch = this.deps.foregroundInteractions
        ?.pending(sessionId)
        .find(req => req.requestId === input.requestId && (input.pluginId === undefined || req.pluginId === input.pluginId));
      try {
        if (foregroundMatch && this.deps.foregroundInteractions) {
          if (!isRemoteApprovableInteraction(foregroundMatch)) {
            throw new PeerHostDelegationError(
              "local_approval_required",
              "Delegation consent approvals must be decided locally",
              403,
            );
          }
          this.deps.foregroundInteractions.resolve(sessionId, foregroundMatch.pluginId, input.requestId, value);
          return { ok: true };
        }
        const sdkMatch = this.deps.sessions
          .pendingInteractions?.()
          .find(req => req.sessionId === sessionId && req.requestId === input.requestId && (input.pluginId === undefined || req.pluginId === input.pluginId));
        if (sdkMatch && !isRemoteApprovableInteraction(sdkMatch)) {
          throw new PeerHostDelegationError(
            "local_approval_required",
            "Delegation consent approvals must be decided locally",
            403,
          );
        }
        const resolvedPluginId = input.pluginId ?? sdkMatch?.pluginId;
        if (!resolvedPluginId) {
          throw new PeerHostDelegationError("already_resolved", "Interaction already resolved or expired", 409);
        }
        this.deps.sessions.resolveInteraction(sessionId, resolvedPluginId, input.requestId, value);
        return { ok: true };
      } catch (error) {
        if (error instanceof PeerHostDelegationError) throw error;
        if (isAlreadyResolvedInteractionError(error)) {
          throw new PeerHostDelegationError("already_resolved", error instanceof Error ? error.message : "Interaction already resolved or expired", 409);
        }
        throw error;
      }
    }

    if (input.approvalKind === "hosted_execute") {
      const pending = this.deps.hostedApprovals.pending().find(entry => entry.id === input.requestId);
      if (pending) {
        if (pending.sessionId !== sessionId) {
          throw new PeerHostDelegationError("session_mismatch", "Approval request does not belong to this session", 403);
        }
        if (input.pluginId !== undefined && pending.pluginId !== input.pluginId) {
          throw new PeerHostDelegationError("plugin_mismatch", "Approval request does not belong to this plugin", 403);
        }
      }
      try {
        this.deps.hostedApprovals.decide(input.requestId, input.allow);
      } catch (error) {
        if (error instanceof PeerHostDelegationError) throw error;
        if (isUnknownApprovalError(error)) {
          throw new PeerHostDelegationError("already_resolved", "Approval already resolved or unknown", 409);
        }
        throw error;
      }
      return { ok: true };
    }

    throw new PeerHostDelegationError("invalid_input", "Unsupported approval kind", 400);
  }
}
