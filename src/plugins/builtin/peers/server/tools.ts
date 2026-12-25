import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep, win32 } from "node:path";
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
import {
  MAX_PEER_BLOB_BYTES,
  type WorkflowJobDispatchInput,
  type WorkflowJobInputRef,
  type WorkflowJobState,
  type WorkflowJobView,
} from "#contracts/workspace-assets.ts";
import type { RecordDelegationInput } from "#server/peers/fleet-coordinator.ts";

const MAX_WAIT_SECONDS = 30;
const DEFAULT_POLL_INTERVAL_MS = 1_000;
const TERMINAL_STATES = new Set<PeerDelegatedSessionState>(["done", "failed", "aborted"]);
const WORKFLOW_TERMINAL_STATES = new Set<WorkflowJobState>(["done", "failed", "cancelled"]);
const SHA256_RE = /^[a-f0-9]{64}$/;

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
  dispatchWorkflowJob?(
    scope: { cwd: string; workspaceId: string; sessionId: string },
    input: WorkflowJobDispatchInput,
  ): Promise<WorkflowJobView>;
  getWorkflowJobStatus?(jobId: string): Promise<WorkflowJobView>;
  cancelWorkflowJob?(jobId: string): Promise<WorkflowJobView>;
  hashWorkspaceInput?(cwd: string, relPath: string): Promise<WorkflowJobInputRef>;
  resolveWorkspaceId?(cwd: string): string;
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

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) < 0x20) return true;
  }
  return false;
}

function assertSafeWorkspaceRelPath(raw: unknown): string {
  if (typeof raw !== "string") {
    throw new Error("Input path must be a workspace-relative string.");
  }
  const normalized = raw.trim().replace(/\\/g, "/");
  if (
    !normalized
    || normalized.length > 4096
    || normalized.startsWith("/")
    || hasControlChar(normalized)
    || isAbsolute(normalized)
    || win32.isAbsolute(normalized)
  ) {
    throw new Error(`Input path "${raw}" must be a workspace-relative path.`);
  }
  const parts = normalized.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Input path "${raw}" contains forbidden traversal segments.`);
    }
    if (part.startsWith(".")) {
      throw new Error(`Input path "${raw}" references a hidden file or directory, which is forbidden.`);
    }
  }
  return parts.join("/");
}

/**
 * Validates that `relPath` is a confined regular file (no `..`, no symlinks, no hidden dot-segments,
 * `<= MAX_PEER_BLOB_BYTES`) inside `cwd` and computes its streaming SHA-256 digest.
 */
export async function hashWorkspaceInputFile(cwd: string, relPath: string): Promise<WorkflowJobInputRef> {
  const safePath = assertSafeWorkspaceRelPath(relPath);
  const root = await realpath(cwd);
  const target = resolve(root, safePath);
  const rel = relative(root, target);
  if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`Input path "${relPath}" escapes workspace root.`);
  }
  let current = root;
  const parts = rel.split(sep);
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]!);
    let info: Awaited<ReturnType<typeof lstat>>;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`Workspace input file not found: ${safePath}`);
      }
      throw error;
    }
    if (info.isSymbolicLink()) {
      throw new Error(`Symlinks are forbidden in workspace input paths: ${safePath}`);
    }
    if (i < parts.length - 1 ? !info.isDirectory() : !info.isFile()) {
      throw new Error(
        i < parts.length - 1
          ? `Workspace input parent path must be a directory: ${safePath}`
          : `Workspace input path must resolve to a regular file: ${safePath}`,
      );
    }
  }

  const handle = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      throw new Error(`Workspace input path must resolve to a regular file: ${safePath}`);
    }
    if (info.size > MAX_PEER_BLOB_BYTES) {
      throw new Error(`Workspace input file "${safePath}" exceeds the ${MAX_PEER_BLOB_BYTES} byte peer blob limit.`);
    }
    const hash = createHash("sha256");
    let totalBytes = 0;
    const chunk = Buffer.allocUnsafe(64 * 1024);
    while (true) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) break;
      totalBytes += bytesRead;
      if (totalBytes > MAX_PEER_BLOB_BYTES) {
        throw new Error(`Workspace input file "${safePath}" exceeds the ${MAX_PEER_BLOB_BYTES} byte peer blob limit.`);
      }
      hash.update(chunk.subarray(0, bytesRead));
    }
    return { path: safePath, sha256: hash.digest("hex") };
  } finally {
    await handle.close().catch(() => {});
  }
}

function describeAvailablePeersWithTags(machines: readonly PeerFleetMachineView[]): string {
  if (machines.length === 0) return "No peers are currently visible in the fleet.";
  return `Available peers: ${machines.map(m => `${m.name} (${m.nodeId}, ${m.online ? m.webappState : "offline"}, tags: [${m.tags.join(", ")}])`).join("; ")}.`;
}

async function resolveWorkflowJobTarget(
  host: PeerToolHost,
  options: { peerId?: string; tag?: string; pluginId: string },
): Promise<{ targetNode: string; targetName: string }> {
  if (options.peerId !== undefined) {
    if (options.peerId.toLowerCase() === "local") {
      return { targetNode: "local", targetName: host.localHostname || "local" };
    }
    const machine = await resolveDelegateTarget(host, options.peerId);
    return { targetNode: machine.nodeId, targetName: machine.name };
  }

  if (options.tag !== undefined) {
    const fleet = await host.fetchFleet({ includeOffline: true });
    const loweredTag = options.tag.toLowerCase();
    const candidates = fleet.machines.filter(machine =>
      machine.online
      && machine.webappState === "running"
      && machine.tags.some(tag => tag.trim().toLowerCase() === loweredTag),
    );
    if (candidates.length === 0) {
      throw new Error(`No online running peer matched tag "${options.tag}". ${describeAvailablePeersWithTags(fleet.machines)}`);
    }
    const withPlugin = candidates.filter(machine =>
      Boolean(machine.snapshot?.installedPlugins?.some(plugin => plugin.id === options.pluginId)),
    );
    const pool = withPlugin.length > 0 ? [...withPlugin] : [...candidates];
    pool.sort((a, b) => {
      const rttA = typeof a.rttMs === "number" && Number.isFinite(a.rttMs) ? a.rttMs : Number.POSITIVE_INFINITY;
      const rttB = typeof b.rttMs === "number" && Number.isFinite(b.rttMs) ? b.rttMs : Number.POSITIVE_INFINITY;
      if (rttA !== rttB) return rttA - rttB;
      return a.name.localeCompare(b.name) || a.nodeId.localeCompare(b.nodeId);
    });
    const chosen = pool[0]!;
    return { targetNode: chosen.nodeId, targetName: chosen.name };
  }

  return { targetNode: "local", targetName: host.localHostname || "local" };
}

function workflowJobDetails(job: WorkflowJobView, targetName?: string) {
  return {
    jobId: job.jobId,
    pluginId: job.pluginId,
    action: job.action,
    targetNode: job.targetNode,
    ...(targetName !== undefined ? { targetName } : {}),
    ...(job.sourceNode !== undefined ? { sourceNode: job.sourceNode } : {}),
    state: job.state,
    progress: job.progress,
    ...(job.progressPercent !== undefined ? { progressPercent: job.progressPercent } : {}),
    ...(job.stageLabel !== undefined ? { stageLabel: job.stageLabel } : {}),
    ...(job.heartbeatAt !== undefined ? { heartbeatAt: job.heartbeatAt } : {}),
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    ...(job.outputAssets !== undefined ? { outputAssets: job.outputAssets } : {}),
    ...(job.materialization !== undefined ? { materialization: job.materialization } : {}),
    ...(job.error !== undefined ? { error: job.error } : {}),
  };
}

function formatWorkflowJobText(job: WorkflowJobView, targetName?: string, note?: string): string {
  const targetLabel = targetName && targetName !== job.targetNode
    ? `${targetName} (${job.targetNode})`
    : job.targetNode;
  const lines = [
    `Workflow job ${job.jobId} (${job.pluginId}/${job.action})`,
    `target: ${targetLabel}${job.sourceNode ? ` · source: ${job.sourceNode}` : ""}`,
    `state: ${job.state}`,
  ];
  const progressParts: string[] = [];
  if (typeof job.progressPercent === "number" && Number.isFinite(job.progressPercent)) {
    progressParts.push(`${Math.round(job.progressPercent)}%`);
  }
  if (job.stageLabel) progressParts.push(job.stageLabel);
  if (job.progress) progressParts.push(job.progress);
  if (progressParts.length > 0) lines.push(`progress: ${progressParts.join(" · ")}`);

  const listedOutputs = new Set<string>();
  const outputLines: string[] = [];
  for (const out of job.outputAssets ?? []) {
    listedOutputs.add(out.path);
    const mat = job.materialization?.[out.path];
    if (mat) {
      const matDetail = [
        mat.state,
        mat.localPath ? `-> ${mat.localPath}` : null,
        mat.conflictRenamed ? "conflictRenamed" : null,
        mat.error ? `error: ${mat.error}` : null,
      ].filter(Boolean).join(" ");
      outputLines.push(`  - ${out.path} (${out.bytes} bytes, sha256: ${out.sha256.slice(0, 12)}) [${matDetail}]`);
    } else {
      outputLines.push(`  - ${out.path} (${out.bytes} bytes, sha256: ${out.sha256.slice(0, 12)})`);
    }
  }
  if (job.materialization) {
    for (const [path, mat] of Object.entries(job.materialization)) {
      if (listedOutputs.has(path)) continue;
      const matDetail = [
        mat.state,
        mat.localPath ? `-> ${mat.localPath}` : null,
        mat.conflictRenamed ? "conflictRenamed" : null,
        mat.error ? `error: ${mat.error}` : null,
      ].filter(Boolean).join(" ");
      outputLines.push(`  - ${path} (${mat.bytes} bytes, sha256: ${mat.sha256.slice(0, 12)}) [${matDetail}]`);
    }
  }
  if (outputLines.length > 0) {
    lines.push("outputs:", ...outputLines);
  }
  if (job.error) lines.push(`error: ${job.error}`);
  if (note) lines.push(note);
  if (job.state === "queued" || job.state === "running") {
    lines.push("Use peer_job_status to check progress or peer_job_cancel to cancel the job.");
  }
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

  const tools: ToolDefinition[] = allowDelegate
    ? [listTool, delegateTool, statusTool, abortTool]
    : [listTool, statusTool, abortTool];

  if (host.dispatchWorkflowJob && host.getWorkflowJobStatus && host.cancelWorkflowJob) {
    const dispatchWorkflowJob = host.dispatchWorkflowJob.bind(host);
    const getWorkflowJobStatus = host.getWorkflowJobStatus.bind(host);
    const cancelWorkflowJob = host.cancelWorkflowJob.bind(host);
    const hashInput = host.hashWorkspaceInput?.bind(host) ?? hashWorkspaceInputFile;

    const jobDispatchTool: ToolDefinition = {
      name: "peer_job_dispatch",
      label: "peer_job_dispatch",
      description: "Dispatch a deterministic reviewed plugin workflow job locally or to a peer machine (by peerId or lowest-RTT matching tag such as 'gpu'). Hashes workspace-relative input files for incremental blob push, optionally polls up to 30s, and reports materialized local output paths or remote_only assets.",
      parameters: Type.Object({
        peerId: Type.Optional(Type.String({ description: "Target peer exact nodeId, machineId, unique case-insensitive name, or 'local'. Omit to select by tag or run locally." })),
        tag: Type.Optional(Type.String({ description: "Select the lowest-RTT online running peer with this tag (case-insensitive, e.g. 'gpu'), preferring peers with pluginId installed. Ignored if peerId is provided." })),
        pluginId: Type.String({ description: "Target hosted plugin ID (e.g. '@chengzhiyi/pi-video')." }),
        action: Type.String({ description: "Reviewed workflow action name exposed by the plugin (e.g. 'render' or 'render_scene3d')." }),
        params: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Optional JSON parameters for the plugin action." })),
        inputs: Type.Optional(Type.Array(
          Type.Union([
            Type.String({ description: "Workspace-relative file path to hash and push incrementally." }),
            Type.Object({
              path: Type.String({ description: "Workspace-relative file path." }),
              sha256: Type.String({ description: "64-character lowercase hex sha256 digest." }),
            }),
          ]),
          { description: "Optional input files as workspace-relative paths or { path, sha256 } pairs." },
        )),
        remoteWorkspaceId: Type.Optional(Type.String({ description: "Optional registered workspace ID on the target remote peer (omit to run in isolated remote staging)." })),
        waitSeconds: Type.Optional(Type.Number({ minimum: 0, maximum: MAX_WAIT_SECONDS, description: "Optional seconds to wait (0..30, default 0) for completion." })),
      }),
      async execute(_callId, input, signal, _update, ctx) {
        signal?.throwIfAborted();
        const raw = isRecord(input) ? input : {};
        const sessionId = ctx.sessionManager.getSessionId();
        const pluginId = requiredString(raw.pluginId, "pluginId");
        const action = requiredString(raw.action, "action");
        const rawPeerId = optionalTrimmed(raw.peerId);
        const rawTag = optionalTrimmed(raw.tag);
        const remoteWorkspaceId = optionalTrimmed(raw.remoteWorkspaceId);
        const waitSeconds = clampWaitSeconds(raw.waitSeconds);

        let params: Record<string, unknown> = {};
        if (raw.params !== undefined) {
          if (!isRecord(raw.params)) throw new Error("params must be a JSON object.");
          params = raw.params;
        }

        const resolvedInputs: WorkflowJobInputRef[] = [];
        if (raw.inputs !== undefined) {
          if (!Array.isArray(raw.inputs)) throw new Error("inputs must be an array.");
          for (const item of raw.inputs) {
            signal?.throwIfAborted();
            if (typeof item === "string") {
              resolvedInputs.push(await hashInput(ctx.cwd, item));
            } else if (isRecord(item)) {
              const safePath = assertSafeWorkspaceRelPath(item.path);
              const sha256 = typeof item.sha256 === "string" ? item.sha256.trim() : "";
              if (!SHA256_RE.test(sha256)) {
                throw new Error(`Input "${safePath}" requires a valid 64-char lowercase hex sha256 digest.`);
              }
              resolvedInputs.push({ path: safePath, sha256 });
            } else {
              throw new Error("Each input must be a workspace-relative path string or { path, sha256 } object.");
            }
          }
        }

        const { targetNode, targetName } = await resolveWorkflowJobTarget(host, {
          peerId: rawPeerId,
          tag: rawTag,
          pluginId,
        });
        signal?.throwIfAborted();

        const workspaceId = host.resolveWorkspaceId?.(ctx.cwd) ?? ctx.cwd;
        let job = await dispatchWorkflowJob(
          { cwd: ctx.cwd, workspaceId, sessionId },
          {
            pluginId,
            action,
            params,
            inputs: resolvedInputs,
            targetNode,
            ...(remoteWorkspaceId !== undefined ? { remoteWorkspaceId } : {}),
          },
        );
        void host.refreshFleet?.().catch(() => {});

        let note: string | undefined;
        if (waitSeconds > 0 && !WORKFLOW_TERMINAL_STATES.has(job.state)) {
          const deadline = Date.now() + waitSeconds * 1_000;
          let stoppedOnSignal = false;
          while (Date.now() < deadline) {
            const remaining = deadline - Date.now();
            const waited = await sleep(Math.min(pollIntervalMs, remaining), signal);
            if (!waited) {
              stoppedOnSignal = true;
              break;
            }
            try {
              job = await getWorkflowJobStatus(job.jobId);
            } catch (error) {
              note = `Stopped waiting after job status poll error: ${error instanceof Error ? error.message : String(error)}. The job may still be running.`;
              break;
            }
            if (WORKFLOW_TERMINAL_STATES.has(job.state)) {
              void host.refreshFleet?.().catch(() => {});
              break;
            }
            if (signal?.aborted) {
              stoppedOnSignal = true;
              break;
            }
          }
          if (stoppedOnSignal) {
            note = "Stopped waiting because the tool call was aborted; the workflow job may still be running unless cancelled with peer_job_cancel.";
          }
        }

        return {
          content: [{ type: "text" as const, text: formatWorkflowJobText(job, targetName, note) }],
          details: workflowJobDetails(job, targetName),
        };
      },
    };

    const jobStatusTool: ToolDefinition = {
      name: "peer_job_status",
      label: "peer_job_status",
      description: "Check live state, progress percentage, stage label, output assets, materialization status, and error of a workflow job. Read-only.",
      parameters: Type.Object({
        jobId: Type.String({ description: "Workflow job ID returned by peer_job_dispatch." }),
      }),
      async execute(_callId, input, signal) {
        signal?.throwIfAborted();
        const raw = isRecord(input) ? input : {};
        const jobId = requiredString(raw.jobId, "jobId");
        const job = await getWorkflowJobStatus(jobId);
        return {
          content: [{ type: "text" as const, text: formatWorkflowJobText(job) }],
          details: workflowJobDetails(job),
        };
      },
    };

    const jobCancelTool: ToolDefinition = {
      name: "peer_job_cancel",
      label: "peer_job_cancel",
      description: "Cancel a running or queued workflow job and refresh fleet state.",
      parameters: Type.Object({
        jobId: Type.String({ description: "Workflow job ID returned by peer_job_dispatch." }),
      }),
      async execute(_callId, input, signal) {
        signal?.throwIfAborted();
        const raw = isRecord(input) ? input : {};
        const jobId = requiredString(raw.jobId, "jobId");
        const job = await cancelWorkflowJob(jobId);
        await host.refreshFleet?.().catch(() => {});
        return {
          content: [{
            type: "text" as const,
            text: formatWorkflowJobText(job, undefined, `Cancel requested for workflow job ${job.jobId}; state: ${job.state}.`),
          }],
          details: workflowJobDetails(job),
        };
      },
    };

    tools.push(jobDispatchTool, jobStatusTool, jobCancelTool);
  }

  return tools;
}
