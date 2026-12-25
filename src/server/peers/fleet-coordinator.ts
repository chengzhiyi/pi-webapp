import { createHash } from "node:crypto";
import type { BridgeEvent } from "#contracts/bridge-contract.ts";
import type {
  FleetSnapshotView,
  PeerFleetMachineView,
  PeerPendingApproval,
} from "#contracts/fleet.ts";
import type { WorkflowJobView } from "#contracts/workspace-assets.ts";
import { sanitizePeerFleetMachine, type PeerAdapterClient } from "./peer-adapter-client.ts";

export interface FleetCoordinatorOptions {
  peerAdapter: Pick<PeerAdapterClient, "isConfigured" | "fetchFleet">;
  localHostname: string;
  localJobs(): WorkflowJobView[] | Promise<WorkflowJobView[]>;
  publish(event: Extract<BridgeEvent, { type: "fleet" }>): void;
  idlePollMs?: number;
  activePollMs?: number;
}

const DEFAULT_IDLE_POLL_MS = 5_000;
const DEFAULT_ACTIVE_POLL_MS = 2_000;

function compareMachines(a: PeerFleetMachineView, b: PeerFleetMachineView): number {
  if (a.online !== b.online) return a.online ? -1 : 1;
  if (a.online) {
    const rttA = typeof a.rttMs === "number" && Number.isFinite(a.rttMs) ? a.rttMs : Number.POSITIVE_INFINITY;
    const rttB = typeof b.rttMs === "number" && Number.isFinite(b.rttMs) ? b.rttMs : Number.POSITIVE_INFINITY;
    if (rttA !== rttB) return rttA - rttB;
  }
  return a.name.localeCompare(b.name);
}

function hasActiveWork(machines: readonly PeerFleetMachineView[]): boolean {
  return machines.some(machine => {
    const snap = machine.snapshot;
    if (!snap) return false;
    const approvals = Array.isArray(snap.pendingApprovals) ? snap.pendingApprovals : [];
    const sessions = Array.isArray(snap.sessions) ? snap.sessions : [];
    return approvals.length > 0 || sessions.some(session => !session.idle);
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
      if (!byId.has(job.jobId)) byId.set(job.jobId, job);
    }
  }
  return [...byId.values()];
}

export class FleetCoordinator {
  private readonly peerAdapter: FleetCoordinatorOptions["peerAdapter"];
  private readonly localHostname: string;
  private readonly localJobs: FleetCoordinatorOptions["localJobs"];
  private readonly publish: FleetCoordinatorOptions["publish"];
  private readonly idlePollMs: number;
  private readonly activePollMs: number;

  private subscriberCount = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<FleetSnapshotView> | null = null;
  private lastSnapshot: FleetSnapshotView | null = null;
  private lastHash: string | null = null;
  private closed = false;
  private epoch = 0;

  constructor(options: FleetCoordinatorOptions) {
    this.peerAdapter = options.peerAdapter;
    this.localHostname = options.localHostname;
    this.localJobs = options.localJobs;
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

  private scheduleNext(epoch: number, snapshot: FleetSnapshotView): void {
    this.clearTimer();
    if (this.closed || this.subscriberCount <= 0 || this.epoch !== epoch || !snapshot.configured) return;
    const delayMs = hasActiveWork(snapshot.machines) ? this.activePollMs : this.idlePollMs;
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
        const [fleet, jobs] = await Promise.all([
          this.peerAdapter.fetchFleet({ includeOffline: true }),
          this.localJobs(),
        ]);
        const machines = (Array.isArray(fleet?.machines) ? fleet.machines : [])
          .map(sanitizePeerFleetMachine)
          .filter((machine): machine is PeerFleetMachineView => machine !== null)
          .sort(compareMachines);
        snapshot = {
          configured: true,
          localHostname: this.localHostname,
          machines,
          pendingApprovals: flattenPendingApprovals(machines),
          jobs: mergeJobs(jobs, machines),
          syncedAt: fleet.syncedAt,
        };
      } catch {
        const jobs = await Promise.resolve(this.localJobs()).catch(() => [] as WorkflowJobView[]);
        snapshot = this.lastSnapshot?.configured
          ? this.lastSnapshot
          : {
              configured: true,
              localHostname: this.localHostname,
              machines: [],
              pendingApprovals: [],
              jobs,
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

  async getSnapshot(): Promise<FleetSnapshotView> {
    if (this.lastSnapshot?.configured || this.closed) {
      return this.lastSnapshot ?? this.unconfiguredSnapshot();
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
