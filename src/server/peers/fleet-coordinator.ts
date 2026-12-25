import { createHash } from "node:crypto";
import type { BridgeEvent } from "#contracts/bridge-contract.ts";
import type {
  FleetSnapshotView,
  PeerDelegatedSessionState,
  PeerDelegatedSessionStatusView,
  PeerDelegationRecord,
  PeerFleetMachineView,
  PeerPendingApproval,
} from "#contracts/fleet.ts";
import type { WorkflowJobView } from "#contracts/workspace-assets.ts";
import { sanitizePeerFleetMachine, type PeerAdapterClient } from "./peer-adapter-client.ts";

export interface RecordDelegationInput {
  peerId: string;
  peerName: string;
  sessionId: string;
  workspaceId: string;
  workspacePath: string;
  title: string;
  parentSessionId?: string;
  createdAt: string;
}

export interface FleetCoordinatorOptions {
  peerAdapter: Pick<PeerAdapterClient, "isConfigured" | "fetchFleet"> & Partial<Pick<PeerAdapterClient, "getDelegatedSessionStatus">>;
  localHostname: string;
  localJobs(): WorkflowJobView[] | Promise<WorkflowJobView[]>;
  syncRemoteJobs?(): Promise<void>;
  publish(event: Extract<BridgeEvent, { type: "fleet" }>): void;
  idlePollMs?: number;
  activePollMs?: number;
}

const DEFAULT_IDLE_POLL_MS = 5_000;
const DEFAULT_ACTIVE_POLL_MS = 2_000;
const MAX_DELEGATIONS = 50;

function delegationKey(peerId: string, sessionId: string): string {
  return `${peerId}\0${sessionId}`;
}

function isActiveDelegatedState(state: PeerDelegatedSessionState): boolean {
  return state === "running" || state === "awaiting_approval";
}

function isTerminalDelegatedState(state: PeerDelegatedSessionState): boolean {
  return state === "done" || state === "failed" || state === "aborted";
}

function compareMachines(a: PeerFleetMachineView, b: PeerFleetMachineView): number {
  if (a.online !== b.online) return a.online ? -1 : 1;
  if (a.online) {
    const rttA = typeof a.rttMs === "number" && Number.isFinite(a.rttMs) ? a.rttMs : Number.POSITIVE_INFINITY;
    const rttB = typeof b.rttMs === "number" && Number.isFinite(b.rttMs) ? b.rttMs : Number.POSITIVE_INFINITY;
    if (rttA !== rttB) return rttA - rttB;
  }
  return a.name.localeCompare(b.name);
}

function isActiveJobState(state: WorkflowJobView["state"]): boolean {
  return state === "queued" || state === "running";
}

function hasActiveWork(
  machines: readonly PeerFleetMachineView[],
  delegations: readonly PeerDelegationRecord[],
  jobs: readonly WorkflowJobView[],
): boolean {
  if (delegations.some(record => isActiveDelegatedState(record.state))) return true;
  if (jobs.some(job => isActiveJobState(job.state))) return true;
  return machines.some(machine => {
    const snap = machine.snapshot;
    if (!snap) return false;
    const approvals = Array.isArray(snap.pendingApprovals) ? snap.pendingApprovals : [];
    const sessions = Array.isArray(snap.sessions) ? snap.sessions : [];
    const workflowJobs = Array.isArray(snap.workflowJobs) ? snap.workflowJobs : [];
    return approvals.length > 0
      || sessions.some(session => !session.idle)
      || workflowJobs.some(job => isActiveJobState(job.state));
  });
}

function snapshotHash(snapshot: FleetSnapshotView): string {
  const canonical = {
    configured: snapshot.configured,
    localHostname: snapshot.localHostname,
    machines: [...snapshot.machines]
      .sort((a, b) => a.nodeId.localeCompare(b.nodeId))
      .map(({ rttMs: _rttMs, ...rest }) => rest),
    pendingApprovals: snapshot.pendingApprovals,
    jobs: snapshot.jobs,
    delegations: snapshot.delegations ?? [],
  };
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function flattenPendingApprovals(
  machines: readonly PeerFleetMachineView[],
): Array<PeerPendingApproval & { peerId: string; peerName: string }> {
  const flattened: Array<PeerPendingApproval & { peerId: string; peerName: string }> = [];
  for (const machine of machines) {
    const approvals = machine.snapshot?.pendingApprovals;
    if (!Array.isArray(approvals) || approvals.length === 0) continue;
    for (const approval of approvals) {
      flattened.push({
        ...approval,
        peerId: machine.nodeId,
        peerName: machine.name,
      });
    }
  }
  return flattened;
}

function mergeJobs(localJobs: readonly WorkflowJobView[], machines: readonly PeerFleetMachineView[]): WorkflowJobView[] {
  const byId = new Map<string, WorkflowJobView>();
  for (const job of localJobs) byId.set(job.jobId, job);
  for (const machine of machines) {
    const remoteJobs = machine.snapshot?.workflowJobs;
    if (!Array.isArray(remoteJobs) || remoteJobs.length === 0) continue;
    for (const job of remoteJobs) {
      if (byId.has(job.jobId)) continue;
      const sourceNode = job.sourceNode?.trim() ? job.sourceNode : (machine.snapshot?.hostname || machine.name);
      const targetNode = job.targetNode === "local" ? machine.nodeId : job.targetNode;
      byId.set(job.jobId, {
        ...job,
        ...(sourceNode ? { sourceNode } : {}),
        targetNode,
      });
    }
  }
  return [...byId.values()].sort((a, b) => {
    const startA = typeof a.startedAt === "number" && Number.isFinite(a.startedAt) ? a.startedAt : 0;
    const startB = typeof b.startedAt === "number" && Number.isFinite(b.startedAt) ? b.startedAt : 0;
    return startB - startA;
  });
}

export class FleetCoordinator {
  private readonly peerAdapter: FleetCoordinatorOptions["peerAdapter"];
  private readonly localHostname: string;
  private readonly localJobs: FleetCoordinatorOptions["localJobs"];
  private readonly syncRemoteJobs?: FleetCoordinatorOptions["syncRemoteJobs"];
  private readonly publish: FleetCoordinatorOptions["publish"];
  private readonly idlePollMs: number;
  private readonly activePollMs: number;

  private subscriberCount = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<FleetSnapshotView> | null = null;
  private lastSnapshot: FleetSnapshotView | null = null;
  private lastHash: string | null = null;
  private readonly delegations = new Map<string, PeerDelegationRecord>();
  private closed = false;
  private epoch = 0;

  constructor(options: FleetCoordinatorOptions) {
    this.peerAdapter = options.peerAdapter;
    this.localHostname = options.localHostname;
    this.localJobs = options.localJobs;
    this.syncRemoteJobs = options.syncRemoteJobs;
    this.publish = options.publish;
    this.idlePollMs = options.idlePollMs ?? DEFAULT_IDLE_POLL_MS;
    this.activePollMs = options.activePollMs ?? DEFAULT_ACTIVE_POLL_MS;
  }

  private unconfiguredSnapshot(): FleetSnapshotView {
    return {
      configured: false,
      localHostname: this.localHostname,
      machines: [],
      pendingApprovals: [],
      jobs: [],
      syncedAt: null,
    };
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private delegationsList(): PeerDelegationRecord[] {
    return [...this.delegations.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.createdAt.localeCompare(a.createdAt))
      .map(record => ({ ...record }));
  }

  private pruneDelegations(): void {
    if (this.delegations.size <= MAX_DELEGATIONS) return;
    const candidates = [...this.delegations.entries()].sort(([, a], [, b]) => {
      const termA = isTerminalDelegatedState(a.state) ? 0 : 1;
      const termB = isTerminalDelegatedState(b.state) ? 0 : 1;
      if (termA !== termB) return termA - termB;
      return a.updatedAt.localeCompare(b.updatedAt) || a.createdAt.localeCompare(b.createdAt);
    });
    const excess = this.delegations.size - MAX_DELEGATIONS;
    for (let i = 0; i < excess; i++) {
      this.delegations.delete(candidates[i]![0]);
    }
  }

  private publishDelegationSnapshot(reschedule: boolean): void {
    if (this.closed) return;
    if (!this.lastSnapshot?.configured) {
      if (reschedule && this.subscriberCount > 0 && !this.inFlight) {
        this.clearTimer();
        void this.poll(this.epoch, true);
      }
      return;
    }
    const next: FleetSnapshotView = {
      ...this.lastSnapshot,
      delegations: this.delegationsList(),
    };
    this.lastSnapshot = next;
    const hash = snapshotHash(next);
    if (this.subscriberCount > 0 && hash !== this.lastHash) {
      this.lastHash = hash;
      this.publish({ type: "fleet", snapshot: next });
    }
    if (reschedule) this.scheduleNext(this.epoch, next);
  }

  private async pollActiveDelegations(): Promise<Array<{ key: string; status: PeerDelegatedSessionStatusView }>> {
    const getStatus = this.peerAdapter.getDelegatedSessionStatus?.bind(this.peerAdapter);
    if (!getStatus) return [];
    const active = [...this.delegations.entries()].filter(([, record]) => isActiveDelegatedState(record.state));
    if (active.length === 0) return [];
    const settled = await Promise.all(active.map(async ([key, record]) => {
      try {
        const status = await getStatus(record.peerId, record.sessionId);
        return { key, status };
      } catch {
        return null;
      }
    }));
    return settled.filter((entry): entry is { key: string; status: PeerDelegatedSessionStatusView } => entry !== null);
  }

  private applyDelegationUpdates(
    updates: ReadonlyArray<{ key: string; status: PeerDelegatedSessionStatusView }>,
    machines: readonly PeerFleetMachineView[],
  ): void {
    if (updates.length === 0) return;
    for (const { key, status } of updates) {
      const existing = this.delegations.get(key);
      if (!existing) continue;
      const wasActive = isActiveDelegatedState(existing.state);
      const isTerminal = isTerminalDelegatedState(status.state);
      const matchedName = existing.peerName === existing.peerId
        ? machines.find(machine => machine.nodeId === existing.peerId)?.name
        : undefined;
      const lastAssistantText = status.lastAssistantText ?? existing.lastAssistantText;
      const error = status.error ?? existing.error;
      const next: PeerDelegationRecord = {
        peerId: existing.peerId,
        peerName: matchedName ?? existing.peerName,
        sessionId: existing.sessionId,
        workspaceId: status.workspaceId ?? existing.workspaceId,
        workspacePath: status.workspacePath ?? existing.workspacePath,
        title: status.title ?? existing.title,
        ...(existing.parentSessionId !== undefined ? { parentSessionId: existing.parentSessionId } : {}),
        state: status.state,
        summary: status.summary ?? existing.summary,
        ...(lastAssistantText !== undefined ? { lastAssistantText } : {}),
        ...(error !== undefined ? { error } : {}),
        createdAt: existing.createdAt,
        updatedAt: status.updatedAt || existing.updatedAt,
        // Decision 2A: flag completion unread in UI state; never auto-wake any parent session.
        unread: existing.unread || (wasActive && isTerminal),
      };
      this.delegations.set(key, next);
    }
    this.pruneDelegations();
  }

  private scheduleNext(epoch: number, snapshot: FleetSnapshotView): void {
    this.clearTimer();
    if (this.closed || this.subscriberCount <= 0 || this.epoch !== epoch || !snapshot.configured) return;
    const delayMs = hasActiveWork(snapshot.machines, snapshot.delegations ?? [], snapshot.jobs) ? this.activePollMs : this.idlePollMs;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (this.closed || this.subscriberCount <= 0 || this.epoch !== epoch) return;
      void this.poll(epoch, true);
    }, delayMs);
    this.timer.unref?.();
  }

  private async poll(epoch: number, reschedule: boolean): Promise<FleetSnapshotView> {
    if (this.inFlight) return this.inFlight;
    const task = (async (): Promise<FleetSnapshotView> => {
      let configured = false;
      try {
        configured = await this.peerAdapter.isConfigured();
      } catch {
        configured = false;
      }
      if (this.closed || this.epoch !== epoch) {
        return this.lastSnapshot ?? this.unconfiguredSnapshot();
      }
      if (!configured) {
        const wasConfigured = Boolean(this.lastSnapshot?.configured || this.lastHash !== null);
        this.delegations.clear();
        const empty = this.unconfiguredSnapshot();
        this.lastSnapshot = empty;
        this.lastHash = null;
        this.clearTimer();
        if (wasConfigured && this.subscriberCount > 0) {
          this.publish({ type: "fleet", snapshot: empty });
        }
        return empty;
      }

      let snapshot: FleetSnapshotView;
      try {
        const [fleet, jobs, delegationUpdates] = await Promise.all([
          this.peerAdapter.fetchFleet({ includeOffline: true }),
          Promise.resolve().then(() => this.syncRemoteJobs?.()).catch(() => {}).then(() => this.localJobs()),
          this.pollActiveDelegations(),
        ]);
        if (this.closed || this.epoch !== epoch) {
          return this.lastSnapshot ?? this.unconfiguredSnapshot();
        }
        const machines = (Array.isArray(fleet?.machines) ? fleet.machines : [])
          .map(sanitizePeerFleetMachine)
          .filter((machine): machine is PeerFleetMachineView => machine !== null)
          .sort(compareMachines);
        this.applyDelegationUpdates(delegationUpdates, machines);
        const syncedAt = typeof fleet?.syncedAt === "string" ? fleet.syncedAt : null;
        snapshot = {
          configured: true,
          localHostname: this.localHostname,
          machines,
          pendingApprovals: flattenPendingApprovals(machines),
          jobs: mergeJobs(jobs, machines),
          delegations: this.delegationsList(),
          syncedAt,
        };
      } catch {
        const jobs = await Promise.resolve(this.localJobs()).catch(() => [] as WorkflowJobView[]);
        snapshot = this.lastSnapshot?.configured
          ? { ...this.lastSnapshot, jobs: mergeJobs(jobs, this.lastSnapshot.machines), delegations: this.delegationsList() }
          : {
              configured: true,
              localHostname: this.localHostname,
              machines: [],
              pendingApprovals: [],
              jobs,
              delegations: this.delegationsList(),
              syncedAt: null,
            };
        if (reschedule) this.scheduleNext(epoch, snapshot);
        return snapshot;
      }

      if (this.closed || this.epoch !== epoch) return snapshot;
      this.lastSnapshot = snapshot;
      const hash = snapshotHash(snapshot);
      if (hash !== this.lastHash && this.subscriberCount > 0) {
        this.lastHash = hash;
        this.publish({ type: "fleet", snapshot });
      }
      if (reschedule) this.scheduleNext(epoch, snapshot);
      return snapshot;
    })().finally(() => {
      if (this.inFlight === task) this.inFlight = null;
    });

    this.inFlight = task;
    return task;
  }

  recordDelegation(input: RecordDelegationInput): PeerDelegationRecord {
    const record: PeerDelegationRecord = {
      peerId: input.peerId,
      peerName: input.peerName,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      workspacePath: input.workspacePath,
      title: input.title,
      ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
      state: "running",
      summary: "",
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
      unread: false,
    };
    if (this.closed) return { ...record };
    this.delegations.set(delegationKey(input.peerId, input.sessionId), record);
    this.pruneDelegations();
    this.publishDelegationSnapshot(true);
    return { ...record };
  }

  markDelegationRead(peerId: string, sessionId: string): boolean {
    if (this.closed) return false;
    const key = delegationKey(peerId, sessionId);
    const existing = this.delegations.get(key);
    if (!existing?.unread) return false;
    this.delegations.set(key, { ...existing, unread: false });
    this.publishDelegationSnapshot(false);
    return true;
  }

  peekPeerName(peerId: string): string | undefined {
    return this.lastSnapshot?.machines.find(machine => machine.nodeId === peerId)?.name;
  }

  async getSnapshot(options?: { force?: boolean }): Promise<FleetSnapshotView> {
    if (this.closed) {
      return this.lastSnapshot ?? this.unconfiguredSnapshot();
    }
    if (options?.force) {
      return this.refreshNow();
    }
    if (this.lastSnapshot?.configured) {
      return this.lastSnapshot;
    }
    const configured = await this.peerAdapter.isConfigured().catch(() => false);
    if (!configured) return this.unconfiguredSnapshot();
    return this.refreshNow();
  }

  setActiveSubscribers(count: number): void {
    const next = Math.max(0, count);
    const prev = this.subscriberCount;
    this.subscriberCount = next;
    if (this.closed) {
      this.clearTimer();
      return;
    }
    if (next === 0) {
      this.epoch++;
      this.clearTimer();
      return;
    }
    if (prev === 0 && next > 0) {
      const epoch = ++this.epoch;
      if (this.inFlight) {
        void this.inFlight.then(() => {
          if (!this.closed && this.subscriberCount > 0 && this.epoch === epoch) {
            void this.poll(epoch, true);
          }
        });
      } else {
        void this.poll(epoch, true);
      }
    }
  }

  refreshNow(): Promise<FleetSnapshotView> {
    if (this.closed) return Promise.resolve(this.lastSnapshot ?? this.unconfiguredSnapshot());
    const reschedule = this.subscriberCount > 0;
    const epoch = this.epoch;
    this.clearTimer();
    return this.poll(epoch, reschedule);
  }

  close(): void {
    this.closed = true;
    this.subscriberCount = 0;
    this.epoch++;
    this.clearTimer();
  }
}
