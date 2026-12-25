import { randomUUID } from "node:crypto";
import { Type } from "@earendil-works/pi-ai";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { WebInteraction } from "@chengzhiyi/pi-web-protocol";
import {
  PEER_DELEGATE_APPROVAL,
  type PeerDelegateApprovalData,
  type PeerDelegateApprovalDecision,
  type PeerDelegatedSessionInput,
  type PeerDelegatedSessionState,
  type PeerDelegatedSessionStatusView,
  type PeerDelegatedSessionView,
  type PeerDelegationRecord,
  type PeerFleetMachineView,
  type PeerFleetResponse,
  type PeerPendingApproval,
} from "#contracts/fleet.ts";
import { BUILTIN_IDS } from "#contracts/plugins.ts";
import type { RecordDelegationInput } from "#server/peers/fleet-coordinator.ts";

const MAX_WAIT_SECONDS = 30;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const TERMINAL_STATES = new Set<PeerDelegatedSessionState>(["done", "failed", "aborted"]);

/** Strictly in-memory session-scoped trust store keyed by `parentSessionId` -> trusted `nodeId`s. */
export class PeerTrustStore {
  private readonly trusted = new Map<string, Set<string>>();

  isTrusted(sessionId: string, peerId: string): boolean {
    if (!sessionId || !peerId) return false;
    return this.trusted.get(sessionId)?.has(peerId) ?? false;
  }

  trust(sessionId: string, peerId: string): void {
    if (!sessionId || !peerId) return;
    let peers = this.trusted.get(sessionId);
    if (!peers) {
      peers = new Set<string>();
      this.trusted.set(sessionId, peers);
    }
    peers.add(peerId);
  }

  clearSession(sessionId: string): void {
    if (!sessionId) return;
    this.trusted.delete(sessionId);
  }

  clearAll(): void {
    this.trusted.clear();
  }
}

export interface PeerToolHost {
  /** Show an approval interaction in this session's Web UI and resolve with the user's answer. */
  ask(request: WebInteraction, signal?: AbortSignal): Promise<unknown>;
  fetchFleet(options?: { includeOffline?: boolean }): Promise<PeerFleetResponse>;
  delegateSession(input: PeerDelegatedSessionInput): Promise<PeerDelegatedSessionView>;
  getDelegatedSessionStatus(peerId: string, sessionId: string): Promise<PeerDelegatedSessionStatusView>;
  abortDelegatedSession(peerId: string, sessionId: string): Promise<{ ok: true; state: PeerDelegatedSessionState }>;
  recordDelegation(input: RecordDelegationInput): PeerDelegationRecord;
  refreshFleet?(): Promise<unknown>;
  trust: PeerTrustStore;
  localHostname: string;
  /** Optional polling interval override (ms) for deterministic unit tests. */
  pollIntervalMs?: number;
}

export interface PeerDelegateToolDetails {
  peerId: string;
  peerName: string;
  sessionId: string;
  workspaceId: string;
  workspacePath: string;
  title: string;
  status: PeerDelegatedSessionState;
  summary: string;
  lastAssistantText?: string;
  pendingApprovals?: PeerPendingApproval[];
  error?: string;
}

export interface PeerToolsOptions {
  /** Set false for delegated child sessions so cross-machine delegation stays bounded to `hop <= 1`. */
  allowDelegate?: boolean;
}

export function clampWaitSeconds(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  if (value <= 0) return 0;
  if (value >= MAX_WAIT_SECONDS) return MAX_WAIT_SECONDS;
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalTrimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requiredString(value: unknown, field: string): string {
  const trimmed = optionalTrimmed(value);
  if (!trimmed) throw new Error(`${field} must be non-empty.`);
  return trimmed;
}

function sleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (signal?.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function matchMachine(
  machines: readonly PeerFleetMachineView[],
  query: string,
): { machine: PeerFleetMachineView | null; ambiguous: PeerFleetMachineView[] } {
  const byNodeId = machines.find(machine => machine.nodeId === query);
  if (byNodeId) return { machine: byNodeId, ambiguous: [] };

  const byMachineId = machines.find(machine => machine.machineId === query);
  if (byMachineId) return { machine: byMachineId, ambiguous: [] };

  const lowered = query.toLowerCase();
  const byName = machines.filter(machine => machine.name.trim().toLowerCase() === lowered);
  if (byName.length === 1) return { machine: byName[0]!, ambiguous: [] };
  if (byName.length > 1) return { machine: null, ambiguous: byName };

  return { machine: null, ambiguous: [] };
}

function describeAvailablePeers(machines: readonly PeerFleetMachineView[]): string {
  if (machines.length === 0) return "No peers are currently visible in the fleet.";
  return `Available peers: ${machines.map(m => `${m.name} (${m.nodeId}, ${m.online ? m.webappState : "offline"})`).join("; ")}.`;
}

async function resolveDelegateTarget(host: PeerToolHost, rawPeerId: string): Promise<PeerFleetMachineView> {
  const query = rawPeerId.trim();
  if (!query) throw new Error("peerId must be a non-empty nodeId, machineId, or peer name.");

  const fleet = await host.fetchFleet({ includeOffline: true });
  const { machine, ambiguous } = matchMachine(fleet.machines, query);
  if (ambiguous.length > 1) {
    const candidates = ambiguous.map(m => `${m.name} (${m.nodeId})`).join(", ");
    throw new Error(`Ambiguous peer name "${query}" matches multiple machines: ${candidates}. Specify an exact nodeId or machineId.`);
  }
  if (!machine) {
    throw new Error(`No peer matched "${query}". ${describeAvailablePeers(fleet.machines)}`);
  }
  if (!machine.online) {
    throw new Error(`Peer "${machine.name}" (${machine.nodeId}) is currently offline and cannot accept delegated sessions.`);
  }
  if (machine.webappState !== "running") {
    const hint = machine.webappState === "legacy"
      ? "Upgrade pi-webapp on that machine to support delegated sessions."
      : "Start pi-webapp or check connectivity on that machine before delegating.";
    throw new Error(`Peer "${machine.name}" (${machine.nodeId}) is not running pi-webapp (state: ${machine.webappState}). ${hint}`);
  }
  return machine;
}

async function resolvePeerForQuery(host: PeerToolHost, rawPeerId: string): Promise<{ nodeId: string; name: string }> {
  const query = rawPeerId.trim();
  if (!query) throw new Error("peerId must be a non-empty nodeId, machineId, or peer name.");

  try {
    const fleet = await host.fetchFleet({ includeOffline: true });
    const { machine, ambiguous } = matchMachine(fleet.machines, query);
    if (ambiguous.length > 1) {
      const candidates = ambiguous.map(m => `${m.name} (${m.nodeId})`).join(", ");
      throw new Error(`Ambiguous peer name "${query}" matches multiple machines: ${candidates}. Specify an exact nodeId or machineId.`);
    }
    if (machine) return { nodeId: machine.nodeId, name: machine.name };
  } catch (error) {
    if (error instanceof Error && /Ambiguous peer name/.test(error.message)) throw error;
  }
  return { nodeId: query, name: query };
}

function summarizeMachine(machine: PeerFleetMachineView) {
  const snap = machine.snapshot;
  const sessions = snap?.sessions ?? [];
  const workspaces = (snap?.workspaces ?? []).map(ws => ({
    id: ws.id,
    title: ws.title,
    path: ws.path,
    ...(ws.available !== undefined ? { available: ws.available } : {}),
  }));
  const installedPlugins = (snap?.installedPlugins ?? []).map(plugin => ({
    id: plugin.id,
    name: plugin.name,
    workflowActions: plugin.workflowActions,
  }));
  const activeCounts = {
    sessions: sessions.length,
    busySessions: sessions.filter(session => !session.idle).length,
    delegatedSessions: sessions.filter(session => Boolean(session.delegated)).length,
    pendingApprovals: snap?.pendingApprovals.length ?? 0,
    workflowJobs: snap?.workflowJobs.length ?? 0,
  };
  return {
    nodeId: machine.nodeId,
    ...(machine.machineId !== undefined ? { machineId: machine.machineId } : {}),
    name: machine.name,
    online: machine.online,
    webappState: machine.webappState,
    ...(machine.linkType !== undefined ? { linkType: machine.linkType } : {}),
    ...(machine.rttMs !== undefined ? { rttMs: machine.rttMs } : {}),
    tags: machine.tags,
    workspaces,
    installedPlugins,
    activeCounts,
    ...(machine.error !== undefined ? { error: machine.error } : {}),
  };
}

function formatPeerListText(
  machines: ReturnType<typeof summarizeMachine>[],
  syncedAt: string | null,
): string {
  if (machines.length === 0) {
    return "No peer machines are currently visible in the fleet.";
  }
  const lines = [`Fleet peers (${machines.length})${syncedAt ? ` · synced ${syncedAt}` : ""}:`];
  for (const m of machines) {
    const statusParts = [m.online ? `online/${m.webappState}` : "offline"];
    if (m.linkType) statusParts.push(m.linkType);
    if (m.rttMs !== undefined) statusParts.push(`${Math.round(m.rttMs)}ms`);
    const tags = m.tags.length > 0 ? m.tags.join(", ") : "none";
    const workspaces = m.workspaces.length > 0
      ? m.workspaces.map(ws => `${ws.title} (${ws.id}: ${ws.path})`).join("; ")
      : "none";
    const plugins = m.installedPlugins.length > 0
      ? m.installedPlugins.map(p => `${p.name} [${p.workflowActions.length > 0 ? p.workflowActions.join(", ") : "no actions"}]`).join("; ")
      : "none";
    const c = m.activeCounts;
    lines.push(
      `- ${m.name} (${m.nodeId}${m.machineId ? ` / ${m.machineId}` : ""}) · ${statusParts.join(" · ")}`,
      `  tags: ${tags} · activity: ${c.busySessions} busy / ${c.sessions} sessions, ${c.delegatedSessions} delegated, ${c.pendingApprovals} pending approvals, ${c.workflowJobs} jobs`,
      `  workspaces: ${workspaces}`,
      `  plugins: ${plugins}`,
    );
    if (m.error) lines.push(`  error: ${m.error}`);
  }
  return lines.join("\n");
}

function formatDelegationText(details: PeerDelegateToolDetails, note?: string): string {
  const lines = [
    `Delegated "${details.title}" to ${details.peerName} (${details.peerId})`,
    `sessionId: ${details.sessionId}`,
    `workspace: ${details.workspacePath}${details.workspaceId ? ` (${details.workspaceId})` : ""}`,
    `status: ${details.status}`,
  ];
  if (details.summary) lines.push(`summary: ${details.summary}`);
  if (details.lastAssistantText) lines.push(`lastAssistantText: ${details.lastAssistantText}`);
  if (details.pendingApprovals && details.pendingApprovals.length > 0) {
    lines.push(
      `pendingApprovals (${details.pendingApprovals.length}): ${details.pendingApprovals.map(a => `${a.title} (${a.pluginId})`).join("; ")}`,
    );
  }
  if (details.error) lines.push(`error: ${details.error}`);
  if (note) lines.push(note);
  if (details.status === "running" || details.status === "awaiting_approval") {
    lines.push("Use peer_session_status to check progress or peer_session_abort to stop the remote session.");
  }
  return lines.join("\n");
}

function formatStatusText(
  peerName: string,
  peerId: string,
  sessionId: string,
  status: PeerDelegatedSessionStatusView,
): string {
  const lines = [
    `Remote session ${sessionId} on ${peerName} (${peerId})`,
    `state: ${status.state}`,
  ];
  if (status.title) lines.push(`title: ${status.title}`);
  if (status.workspacePath) {
    lines.push(`workspace: ${status.workspacePath}${status.workspaceId ? ` (${status.workspaceId})` : ""}`);
  }
  if (status.summary) lines.push(`summary: ${status.summary}`);
  if (status.lastAssistantText) lines.push(`lastAssistantText: ${status.lastAssistantText}`);
  if (status.pendingApprovals.length > 0) {
    lines.push(
      `pendingApprovals (${status.pendingApprovals.length}): ${status.pendingApprovals.map(a => `${a.title} [${a.approvalKind}/${a.pluginId}]`).join("; ")}`,
    );
  }
  if (status.error) lines.push(`error: ${status.error}`);
  lines.push(`updatedAt: ${status.updatedAt}`);
  return lines.join("\n");
}

function applyStatusUpdate(
  details: PeerDelegateToolDetails,
  status: PeerDelegatedSessionStatusView,
): PeerDelegateToolDetails {
  const next: PeerDelegateToolDetails = {
    peerId: details.peerId,
    peerName: details.peerName,
    sessionId: status.sessionId ?? details.sessionId,
    workspaceId: status.workspaceId ?? details.workspaceId,
    workspacePath: status.workspacePath ?? details.workspacePath,
    title: status.title ?? details.title,
    status: status.state,
    summary: status.summary ?? details.summary,
  };
  if (status.lastAssistantText !== undefined) next.lastAssistantText = status.lastAssistantText;
  else if (details.lastAssistantText !== undefined) next.lastAssistantText = details.lastAssistantText;
  if (status.pendingApprovals.length > 0) next.pendingApprovals = status.pendingApprovals;
  if (status.error !== undefined) next.error = status.error;
  else if (details.error !== undefined) next.error = details.error;
  return next;
}

/**
 * Builtin cross-machine coordination tools registered ONLY when a local peer adapter is configured.
 * `peer_delegate` always requires upfront user approval (Decision 1A) unless the user granted
 * in-memory trust for the exact `(parentSessionId, peerId)` pair.
 */
export function peerTools(host: PeerToolHost, options: PeerToolsOptions = {}): ToolDefinition[] {
  const allowDelegate = options.allowDelegate !== false;
  const pollIntervalMs = host.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  const listTool: ToolDefinition = {
    name: "peer_list",
    label: "peer_list",
    description: "List peer machines in the local fleet along with latency, tags, registered workspaces, installed plugins (and workflow actions), and active session/approval/job counts. Read-only.",
    parameters: Type.Object({
      includeOffline: Type.Optional(Type.Boolean({ description: "Include offline peer machines (default true)." })),
    }),
    async execute(_callId, input, signal) {
      signal?.throwIfAborted();
      const raw = isRecord(input) ? input : {};
      const includeOffline = typeof raw.includeOffline === "boolean" ? raw.includeOffline : true;
      const fleet = await host.fetchFleet({ includeOffline });
      const machines = fleet.machines.map(summarizeMachine);
      return {
        content: [{ type: "text" as const, text: formatPeerListText(machines, fleet.syncedAt) }],
        details: { machines, syncedAt: fleet.syncedAt },
      };
    },
  };

  const delegateTool: ToolDefinition = {
    name: "peer_delegate",
    label: "peer_delegate",
    description: "Delegate a task to a background session on another running pi-webapp peer machine. Resolves peerId by exact nodeId, machineId, or unique case-insensitive name. Requires upfront user approval in the Web UI unless the user trusted that peer for the current session. Returns immediately by default (waitSeconds=0) or polls up to 30s for progress.",
    parameters: Type.Object({
      peerId: Type.String({ description: "Target peer exact nodeId, machineId, or unique case-insensitive name." }),
      workspaceId: Type.Optional(Type.String({ description: "Optional registered workspace ID on the target peer." })),
      workspacePath: Type.Optional(Type.String({ description: "Optional registered workspace path on the target peer." })),
      title: Type.String({ description: "Short human-readable task title shown in the approval card and Fleet sidebar." }),
      prompt: Type.String({ description: "Complete instructions to send to the remote delegated session." }),
      waitSeconds: Type.Optional(Type.Number({ minimum: 0, maximum: MAX_WAIT_SECONDS, description: "Optional seconds to wait (0..30, default 0) for completion or approval pause." })),
    }),
    async execute(_callId, input, signal, _update, ctx) {
      signal?.throwIfAborted();
      const raw = isRecord(input) ? input : {};
      const sessionId = ctx.sessionManager.getSessionId();
      const rawPeerId = requiredString(raw.peerId, "peerId");
      const title = requiredString(raw.title, "title");
      const prompt = requiredString(raw.prompt, "prompt");
      const workspaceId = optionalTrimmed(raw.workspaceId);
      const workspacePath = optionalTrimmed(raw.workspacePath);
      const waitSeconds = clampWaitSeconds(raw.waitSeconds);

      const target = await resolveDelegateTarget(host, rawPeerId);
      signal?.throwIfAborted();

      if (!host.trust.isTrusted(sessionId, target.nodeId)) {
        const approvalData: PeerDelegateApprovalData = {
          peerId: target.nodeId,
          peerName: target.name,
          ...(workspaceId !== undefined ? { workspaceId } : {}),
          ...(workspacePath !== undefined ? { workspacePath } : {}),
          title,
          prompt,
        };
        const decision = await host.ask(
          {
            requestId: randomUUID(),
            sessionId,
            pluginId: BUILTIN_IDS.peers,
            kind: PEER_DELEGATE_APPROVAL,
            data: approvalData,
          },
          signal,
        );
        const parsed = decision && typeof decision === "object"
          ? (decision as Partial<PeerDelegateApprovalDecision>)
          : null;
        if (parsed?.allow !== true) {
          throw new Error(`The user declined delegating "${title}" to peer "${target.name}"; nothing was sent.`);
        }
        if (parsed.trustForSession === true) {
          host.trust.trust(sessionId, target.nodeId);
        }
      }

      signal?.throwIfAborted();
      const created = await host.delegateSession({
        peerId: target.nodeId,
        prompt,
        title,
        fromMachineName: host.localHostname,
        parentSessionId: sessionId,
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(workspacePath !== undefined ? { workspacePath } : {}),
      });

      const resolvedTitle = created.title ?? title;
      host.recordDelegation({
        peerId: target.nodeId,
        peerName: target.name,
        sessionId: created.sessionId,
        workspaceId: created.workspaceId,
        workspacePath: created.workspacePath,
        title: resolvedTitle,
        parentSessionId: sessionId,
        createdAt: created.createdAt,
      });

      let details: PeerDelegateToolDetails = {
        peerId: target.nodeId,
        peerName: target.name,
        sessionId: created.sessionId,
        workspaceId: created.workspaceId,
        workspacePath: created.workspacePath,
        title: resolvedTitle,
        status: created.status,
        summary: "",
      };

      let note: string | undefined;
      if (waitSeconds > 0 && !TERMINAL_STATES.has(details.status) && details.status !== "awaiting_approval") {
        const deadline = Date.now() + waitSeconds * 1_000;
        let stoppedOnSignal = false;
        while (Date.now() < deadline) {
          const remaining = deadline - Date.now();
          const waited = await sleep(Math.min(pollIntervalMs, remaining), signal);
          if (!waited) {
            stoppedOnSignal = true;
            break;
          }
          let status: PeerDelegatedSessionStatusView;
          try {
            status = await host.getDelegatedSessionStatus(target.nodeId, created.sessionId);
          } catch (error) {
            note = `Stopped waiting after status poll error: ${error instanceof Error ? error.message : String(error)}. The remote session may still be running.`;
            break;
          }
          details = applyStatusUpdate(details, status);
          if (TERMINAL_STATES.has(details.status) || details.status === "awaiting_approval") {
            void host.refreshFleet?.().catch(() => {});
            break;
          }
          if (signal?.aborted) {
            stoppedOnSignal = true;
            break;
          }
        }
        if (stoppedOnSignal) {
          note = "Stopped waiting because the tool call was aborted; the remote session may still be running unless stopped with peer_session_abort.";
        }
      }

      return {
        content: [{ type: "text" as const, text: formatDelegationText(details, note) }],
        details,
      };
    },
  };

  const statusTool: ToolDefinition = {
    name: "peer_session_status",
    label: "peer_session_status",
    description: "Check the live state, summary, last assistant text, pending approvals, and error of a remote delegated session. Read-only.",
    parameters: Type.Object({
      peerId: Type.String({ description: "Target peer exact nodeId, machineId, or unique case-insensitive name." }),
      sessionId: Type.String({ description: "Remote delegated session ID returned by peer_delegate." }),
    }),
    async execute(_callId, input, signal) {
      signal?.throwIfAborted();
      const raw = isRecord(input) ? input : {};
      const sessionId = requiredString(raw.sessionId, "sessionId");
      const target = await resolvePeerForQuery(host, requiredString(raw.peerId, "peerId"));
      const status = await host.getDelegatedSessionStatus(target.nodeId, sessionId);
      const details = {
        peerId: target.nodeId,
        peerName: target.name,
        sessionId: status.sessionId ?? sessionId,
        ...(status.workspaceId !== undefined ? { workspaceId: status.workspaceId } : {}),
        ...(status.workspacePath !== undefined ? { workspacePath: status.workspacePath } : {}),
        ...(status.title !== undefined ? { title: status.title } : {}),
        state: status.state,
        summary: status.summary ?? "",
        ...(status.lastAssistantText !== undefined ? { lastAssistantText: status.lastAssistantText } : {}),
        pendingApprovals: status.pendingApprovals,
        ...(status.usage !== undefined ? { usage: status.usage } : {}),
        updatedAt: status.updatedAt,
        ...(status.error !== undefined ? { error: status.error } : {}),
      };
      return {
        content: [{ type: "text" as const, text: formatStatusText(target.name, target.nodeId, details.sessionId, status) }],
        details,
      };
    },
  };

  const abortTool: ToolDefinition = {
    name: "peer_session_abort",
    label: "peer_session_abort",
    description: "Abort a running remote delegated session on a peer machine and refresh fleet state.",
    parameters: Type.Object({
      peerId: Type.String({ description: "Target peer exact nodeId, machineId, or unique case-insensitive name." }),
      sessionId: Type.String({ description: "Remote delegated session ID returned by peer_delegate." }),
    }),
    async execute(_callId, input, signal) {
      signal?.throwIfAborted();
      const raw = isRecord(input) ? input : {};
      const sessionId = requiredString(raw.sessionId, "sessionId");
      const target = await resolvePeerForQuery(host, requiredString(raw.peerId, "peerId"));
      const result = await host.abortDelegatedSession(target.nodeId, sessionId);
      await host.refreshFleet?.().catch(() => {});
      const details = {
        peerId: target.nodeId,
        peerName: target.name,
        sessionId,
        ok: result.ok,
        state: result.state,
      };
      return {
        content: [{
          type: "text" as const,
          text: `Abort requested for remote session ${sessionId} on ${target.name} (${target.nodeId}); state: ${result.state}.`,
        }],
        details,
      };
    },
  };

  return allowDelegate ? [listTool, delegateTool, statusTool, abortTool] : [listTool, statusTool, abortTool];
}
