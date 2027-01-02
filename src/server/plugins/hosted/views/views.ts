import { randomUUID } from "node:crypto";
import type { HostedViewInput, HostedViewCommand, HostedViewReply, HostedViewIdentity, HostedActionInput, HostedViewRecovery, HostedMount } from "#contracts/hosted-plugins.ts";

/** Supplied by the route AFTER authenticating session/workspace access, never from JSON cwd. */
export interface AuthenticatedViewScope { ownerId: string; workspaceId: string; sessionId: string }
interface View {
  identity: HostedViewIdentity; scope: AuthenticatedViewScope; token: string; kind: HostedMount["kind"]; initialized: boolean;
  dirty: boolean; busy: boolean; frozen: boolean; commands: HostedViewCommand[];
  activeActions?: number;
  waiter?: () => void;
  /** Last request from the owning document; live documents poll every few hundred ms. */
  seenAt: number;
}
interface Barrier { id: number; pending: Set<string>; resolve(): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }
const fail = (message: string) => Object.assign(new Error(message), { status: 409, code: "view_barrier" });
/** One coordinator per plugin. No dirty-view TTL: lost clients require explicit recovery, not silent success. */
export class HostedViewCoordinator {
  private views = new Map<string, View>();
  // Recovery records revoke admission but do not claim that a lost draft was saved.
  // Browser journals/backups remain the recovery source after a host restart.
  private recoveries = new Map<string, View>();
  private cancelledRegistrations = new Set<string>();
  // Completed close/discard receipts remain distinguishable from unknown tokens.
  private retired = new Map<string, Pick<View, "identity" | "scope">>();
  private sequence = 0;
  private barrier: Barrier | null = null;
  private switching = false;
  private immediate = false;
  readonly pluginId: string;
  private generation: number;
  private pollMs: number;
  private freezeMs: number;
  private staleMs: number;
  constructor(pluginId: string, generation: number, pollMs = 20_000, freezeMs = 15_000, staleMs = 120_000) {
    this.pluginId = pluginId; this.generation = generation; this.pollMs = pollMs; this.freezeMs = freezeMs; this.staleMs = staleMs;
  }
  /** Use only after the host's explicit undo-reset warning has been accepted. */
  allowImmediateReopen(accepted: boolean) { this.immediate = accepted; }
  private isNonAuthoring(kind: HostedMount["kind"]): boolean {
    return kind === "controller" || kind === "overlay";
  }
  canSwitch = () => [...this.views.values()].every(view => this.isNonAuthoring(view.kind)
    ? !view.activeActions
    : this.switching ? view.frozen && !view.dirty && !view.busy
    : view.frozen || (!view.busy && (this.immediate || !["editor", "workspace"].includes(view.kind))));
  /** True when nothing but in-flight work blocks a switch: a busy (saving) view or a running non-authoring action. */
  private blockedOnlyByWork = () => [...this.views.values()].every(view => this.isNonAuthoring(view.kind) || view.frozen || this.immediate || !["editor", "workspace"].includes(view.kind));
  private authoringViews() { return [...this.views.values()].filter(view => !this.isNonAuthoring(view.kind)); }
  /** True when any open hosted editor/workspace, dirty/busy view, or active non-authoring action exists. */
  hasActiveViews(): boolean {
    for (const view of this.views.values()) {
      if (this.isNonAuthoring(view.kind)) {
        if ((view.activeActions ?? 0) > 0) return true;
      } else if (view.dirty || view.busy || (view.activeActions ?? 0) > 0 || ["editor", "workspace"].includes(view.kind)) {
        return true;
      }
    }
    return false;
  }
  /** True when this plugin currently has an open authoring view (workspace/editor/tool) in the given session. */
  hasOpenSessionView(sessionId: string): boolean {
    for (const view of this.views.values()) {
      if (!this.isNonAuthoring(view.kind) && view.scope.sessionId === sessionId) return true;
    }
    return false;
  }
  /** True when a switch barrier or freeze is currently active. */
  get barrierActive(): boolean { return this.switching || this.barrier !== null; }
  /** True when unconfirmed views from a prior barrier await explicit reconciliation. */
  hasRetainedViews(ownerId?: string): boolean {
    if (!ownerId) return this.recoveries.size > 0;
    for (const view of this.recoveries.values()) if (view.scope.ownerId === ownerId) return true;
    return false;
  }
  /** True when currently registered views would block an immediate switch without explicit reopen consent. */
  hasBlockingViews(): boolean { return !this.canSwitch(); }
  /** Lets an owner see views that may never acknowledge a barrier, so each can be discarded explicitly. */
  pendingViews(ownerId: string, now = Date.now()) {
    return this.authoringViews().filter(view => view.scope.ownerId === ownerId)
      .map(view => ({
        ...view.identity,
        viewToken: view.token,
        kind: view.kind,
        dirty: view.dirty,
        busy: view.busy,
        stale: !view.waiter && now - view.seenAt > this.staleMs,
        lastSeenAt: view.seenAt,
      }));
  }
  private sameScope(view: Pick<View, "identity" | "scope">, input: HostedViewIdentity, scope: AuthenticatedViewScope) {
    return view.scope.ownerId === scope.ownerId && view.scope.workspaceId === scope.workspaceId
      && view.identity.sessionId === input.sessionId && view.identity.mountId === input.mountId && view.identity.generation === input.generation;
  }
  private recovery(view: View, state: HostedViewRecovery["state"]): HostedViewRecovery {
    return { state, kind: view.kind, dirty: view.dirty, busy: view.busy || !!view.activeActions };
  }
  /** Additionally require a host-owned checkpoint-only action allowlist before using supervisor.flushAction(). */
  authorizesFlush(input: HostedActionInput, scope: AuthenticatedViewScope): boolean {
    const view = input.viewToken ? this.views.get(input.viewToken) : undefined;
    return !!(this.barrier && view && this.barrier.pending.has(view.token)
      && input.pluginId === this.pluginId && input.generation === this.generation
      && view.identity.generation === input.generation && view.identity.mountId === input.mountId
      && view.identity.sessionId === input.sessionId && scope.sessionId === input.sessionId
      && view.scope.ownerId === scope.ownerId && view.scope.workspaceId === scope.workspaceId);
  }
  /** Fence revoked capabilities on ordinary actions too; no bypass outside barriers. */
  admitAction(input: HostedActionInput, scope: AuthenticatedViewScope): () => void {
    if (input.viewToken === undefined && input.mountId === undefined) return () => {}; // v1 trusted host actions
    const view = input.viewToken ? this.views.get(input.viewToken) : undefined;
    if (!view || view.identity.generation !== this.generation || input.generation !== view.identity.generation || input.mountId !== view.identity.mountId || input.sessionId !== view.identity.sessionId || scope.ownerId !== view.scope.ownerId || scope.workspaceId !== view.scope.workspaceId || scope.sessionId !== view.identity.sessionId) throw fail("Unknown or stale view action capability");
    if (this.switching && this.isNonAuthoring(view.kind)) throw fail("Non-authoring view admission paused during plugin switching");
    view.initialized = true;
    view.activeActions = (view.activeActions ?? 0) + 1;
    return () => { view.activeActions!--; };
  }
  private enqueue(view: View, type: HostedViewCommand["type"], id = ++this.sequence) {
    view.commands.push({ id, type, generation: this.generation });
    if (view.waiter) { view.seenAt = Date.now(); view.waiter(); }
    return id;
  }
  private retainForRecovery(view: View) {
    view.waiter?.();
    this.views.delete(view.token);
    this.cancelledRegistrations.add(view.token);
    this.recoveries.set(view.token, view);
  }
  private retire(view: View) {
    view.waiter?.(); this.views.delete(view.token); this.cancelledRegistrations.add(view.token);
    this.retired.set(view.token, { identity: view.identity, scope: view.scope });
    if (this.retired.size > 1024) this.retired.delete(this.retired.keys().next().value!);
  }
  async handle(input: HostedViewInput, scope: AuthenticatedViewScope): Promise<HostedViewReply> {
    if (!input || input.pluginId !== this.pluginId || input.sessionId !== scope.sessionId || !scope.ownerId || !scope.workspaceId || typeof input.mountId !== "string" || input.mountId.length > 200 || !input.mountId) throw fail("Invalid authenticated view scope");
    if (input.operation === "register") {
      if (this.switching || input.generation !== this.generation) throw fail("Generation is switching; reconnect");
      if (!["controller", "workspace", "editor", "tool", "overlay"].includes(input.kind)) throw fail("Invalid mount kind");
      if (input.viewToken !== undefined && (typeof input.viewToken !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(input.viewToken))) throw fail("Invalid registration capability");
      const token = input.viewToken ?? randomUUID();
      if (this.cancelledRegistrations.has(token) || this.recoveries.has(token)) throw fail("View initialization was cancelled; register a new document identity");
      const existing = this.views.get(token);
      if (existing) {
        if (!this.sameScope(existing, input, scope) || existing.kind !== input.kind) throw fail("Duplicate view capability");
        return { viewToken: token, commands: [] };
      }
      if ([...this.views.values()].some(view => view.scope.ownerId === scope.ownerId && view.identity.mountId === input.mountId)) throw fail("Duplicate mount");
      // Unknown until initialized and changed/flush is acknowledged; conservative initial dirty state.
      const nonAuthoring = input.kind === "controller" || input.kind === "overlay";
      this.views.set(token, { identity: { pluginId: input.pluginId, sessionId: input.sessionId, generation: input.generation, mountId: input.mountId }, scope: { ...scope }, token, kind: input.kind, initialized: false, dirty: !nonAuthoring, busy: !nonAuthoring, frozen: false, commands: [], seenAt: Date.now() });
      return { viewToken: token, commands: [] };
    }
    if (typeof input.viewToken !== "string" || !input.viewToken || input.viewToken.length > 200) throw fail("Invalid view capability");
    const view = this.views.get(input.viewToken);
    const retained = this.recoveries.get(input.viewToken);
    const closed = this.retired.get(input.viewToken);
    if (closed && !this.sameScope(closed, input, scope)) throw fail("Unknown or stale view capability");
    if (input.operation === "status") {
      // Read-only probe for another document's journal: no fence, retirement or acknowledgement.
      if (view && !this.sameScope(view, input, scope) || retained && !this.sameScope(retained, input, scope)) throw fail("Unknown or stale view capability");
      if (retained) return { viewToken: input.viewToken, commands: [], recovery: this.recovery(retained, "retained") };
      if (closed) return { viewToken: input.viewToken, commands: [], recovery: { state: "retired" } };
      if (!view) return { viewToken: input.viewToken, commands: [], recovery: { state: "absent" } };
      // A waiting long poll is a live document even though it has not sent a new request.
      const stale = !view.waiter && Date.now() - view.seenAt > this.staleMs;
      return { viewToken: view.token, commands: [], recovery: { ...this.recovery(view, this.switching || view.activeActions ? "active" : "unconfirmed"), stale } };
    }
    if (view && this.sameScope(view, input, scope) && input.operation !== "reconcile" && input.operation !== "recover") view.seenAt = Date.now();
    if (input.operation === "reconcile" || input.operation === "recover") {
      if (view && !this.sameScope(view, input, scope) || retained && !this.sameScope(retained, input, scope)) throw fail("Unknown or stale view capability");
      if (retained) return { viewToken: input.viewToken, commands: [], recovery: this.recovery(retained, "retained") };
      if (closed) return { viewToken: input.viewToken, commands: [], recovery: { state: "retired" } };
      if (!view) {
        // Reconciliation may beat a late REGISTER whose response was lost at reload.
        // Fence that exact nonce so the abandoned request cannot resurrect a view.
        this.cancelledRegistrations.add(input.viewToken);
        return { viewToken: input.viewToken, commands: [], recovery: { state: "absent" } };
      }
      if (this.switching || view.activeActions) return { viewToken: view.token, commands: [], recovery: this.recovery(view, "active") };
      if (this.isNonAuthoring(view.kind)) {
        // Non-authoring planes (controllers and floating overlays) hold no user-editable local draft.
        // Their server-side actions have drained; no save/flush ACK is manufactured.
        view.waiter?.(); this.views.delete(view.token); this.cancelledRegistrations.add(view.token);
        return { viewToken: view.token, commands: [], recovery: this.recovery(view, "retired") };
      }
      if (input.operation === "recover") {
        if (input.confirmation !== "retain-unconfirmed-edits") throw fail("Explicit recovery confirmation required");
        this.retainForRecovery(view);
        return { viewToken: view.token, commands: [], recovery: this.recovery(view, "retained") };
      }
      return { viewToken: view.token, commands: [], recovery: this.recovery(view, "unconfirmed") };
    }
    if (input.operation === "discard" && retained && this.sameScope(retained, input, scope)) {
      if (input.confirmation !== "discard-unconfirmed-edits") throw fail("Explicit per-view discard confirmation required");
      this.recoveries.delete(input.viewToken);
      return { viewToken: input.viewToken, commands: [] };
    }
    if (input.operation === "discard" && !view && !retained) {
      if (input.confirmation !== "discard-unconfirmed-edits") throw fail("Explicit per-view discard confirmation required");
      if (this.switching) throw fail("View has an active barrier or action; discard refused");
      // Explicit dismissal after a restart acknowledges no save and changes no drawing.
      this.cancelledRegistrations.add(input.viewToken);
      return { viewToken: input.viewToken, commands: [] };
    }
    if (!view || !this.sameScope(view, input, scope)) throw fail("Unknown or stale view capability");
    switch (input.operation) {
      case "cancel-initialization":
        if (view.initialized || view.activeActions || this.switching) throw fail("View already initialized; preserve its recovery record");
        this.retire(view); break;
      case "change":
        if (input.generation !== this.generation) throw fail("Generation changed; reconnect before publishing view status");
        if (typeof input.dirty !== "boolean" || typeof input.busy !== "boolean") throw fail("Invalid view status");
        view.initialized = true;
        view.dirty = input.dirty; view.busy = input.busy;
        if ((view.dirty || view.busy) && view.frozen) { view.frozen = false; this.barrier?.reject(fail("A frozen view changed")); }
        break;
      case "ack": {
        if (typeof input.ok !== "boolean") throw fail("Invalid acknowledgement");
        const command = view.commands.find(command => command.id === input.commandId);
        if (!command) throw fail("Unknown command acknowledgement");
        view.commands = view.commands.filter(item => item.id > input.commandId);
        if (command.type === "freeze" && this.barrier?.id === command.id) {
          if (!input.ok) this.barrier.reject(fail(input.error ?? "A view could not flush/freeze"));
          else { view.frozen = true; view.dirty = false; view.busy = false; this.barrier.pending.delete(view.token); if (!this.barrier.pending.size) this.barrier.resolve(); }
        }
        break;
      }
      case "discard":
        if (input.confirmation !== "discard-unconfirmed-edits") throw fail("Explicit per-view discard confirmation required");
        if (this.switching || view.activeActions) throw fail("View has an active barrier or action; discard refused");
        this.retire(view); break;
      case "close":
        if (view.activeActions) throw fail("View action still in flight");
        if (!this.isNonAuthoring(view.kind) && (view.dirty || view.busy) && !view.frozen) throw fail("Dirty view cannot close without a successful flush");
        if (this.barrier?.pending.has(view.token)) throw fail("View must acknowledge freeze before closing");
        this.retire(view); break;
      case "poll": {
        if (!Number.isSafeInteger(input.after) || input.after < 0 || input.after > this.sequence) throw fail("Invalid poll cursor");
        if (view.waiter) throw fail("Only one poll per view is allowed");
        if (input.immediate !== undefined && typeof input.immediate !== "boolean") throw fail("Invalid poll mode");
        if (!input.immediate && !view.commands.some(command => command.id > input.after)) await new Promise<void>(resolve => {
          const timer = setTimeout(() => { view!.seenAt = Date.now(); done(); }, Math.min(25_000, Math.max(50, this.pollMs)));
          function done() { clearTimeout(timer); view!.waiter = undefined; resolve(); }
          view.waiter = done;
        });
        return { viewToken: view.token, commands: view.commands.filter(command => command.id > input.after) };
      }
      default: throw fail("Unknown view operation");
    }
    return { viewToken: view.token, commands: [] };
  }
  freeze = async () => {
    if (this.switching) throw fail("A view barrier is already active");
    if (!this.canSwitch()) {
      const blocked = [...this.views.values()].filter(view => view.activeActions || (view.kind !== "controller" && view.kind !== "overlay") && !view.frozen && (view.busy || !this.immediate && ["editor", "workspace"].includes(view.kind)));
      const error = fail(`Close editors before updating; old version retained. Pending views: ${blocked.map(view => `${view.kind}:${view.identity.mountId}${view.activeActions ? ` (action in flight x${view.activeActions})` : view.busy ? " (busy)" : ""}`).join(", ")}`);
      // Only in-flight work (a view mid-save, a running action) is in the way: it clears within a request, so a
      // caller that retries on its own (the dev source watcher) may try again instead of reporting a failure.
      // The code stays view_barrier for everyone else; waiting here would hold the plugin's switch serialization.
      throw this.blockedOnlyByWork() ? Object.assign(error, { reason: "view_busy" }) : error;
    }
    this.switching = true;
    const id = ++this.sequence;
    try {
      await new Promise<void>((resolve, reject) => {
        const finish = (error?: Error) => { if (this.barrier?.id !== id) return; clearTimeout(this.barrier.timer); this.barrier = null; error ? reject(error) : resolve(); };
        this.barrier = { id, pending: new Set(this.authoringViews().map(view => view.token)), resolve: () => finish(), reject: error => finish(error), timer: setTimeout(() => {
          const pending = this.authoringViews().filter(view => this.barrier?.pending.has(view.token));
          finish(fail(`Missing view flush acknowledgement; old version retained. Plugin: ${this.pluginId}. Pending views: ${pending.map(view => `${view.kind}:${view.identity.mountId} (session ${view.identity.sessionId})`).join(", ")}. Save and close these views, or review their recovery records before retrying.`));
        }, this.freezeMs) };
        for (const view of this.authoringViews()) this.enqueue(view, "freeze", id);
        if (!this.authoringViews().length) finish();
      });
    } catch (error) { await this.resume(); throw error; }
  };
  /** Scoped app-update drain: never blocks host updates on zombie or unacknowledged views.
   * Does not mutate normal staleMs (120_000) or strict freeze() semantics. */
  async freezeForAppUpdate(options?: {
    staleGraceMs?: number;
    freezeMs?: number;
    now?: number;
  }): Promise<{ prunedClean: number; recovered: string[]; timedOut: string[] }> {
    if (this.switching) throw fail("A view barrier is already active");
    const staleGraceMs = options?.staleGraceMs ?? 15_000;
    const freezeMs = options?.freezeMs ?? 3_000;
    const now = options?.now ?? Date.now();
    const label = (view: View) => `${view.kind}:${view.identity.mountId}`;
    let prunedClean = 0;
    const recovered: string[] = [];
    const remaining: View[] = [];
    for (const view of this.authoringViews()) {
      const stale = !view.waiter && now - view.seenAt > staleGraceMs;
      if (!stale) {
        remaining.push(view);
        continue;
      }
      if (!view.dirty && !view.busy && !view.activeActions) {
        this.retire(view);
        prunedClean += 1;
      } else {
        this.retainForRecovery(view);
        recovered.push(label(view));
      }
    }
    this.switching = true;
    const timedOut: string[] = [];
    if (!remaining.length) return { prunedClean, recovered, timedOut };
    const id = ++this.sequence;
    await new Promise<void>(resolve => {
      const finish = (evictPending: boolean) => {
        if (this.barrier?.id !== id) return;
        const pending = this.barrier.pending;
        clearTimeout(this.barrier.timer);
        this.barrier = null;
        if (evictPending) {
          for (const view of remaining) {
            if ((pending.has(view.token) || !view.frozen) && this.views.get(view.token) === view) {
              this.retainForRecovery(view);
              timedOut.push(label(view));
            }
          }
        }
        resolve();
      };
      this.barrier = {
        id,
        pending: new Set(remaining.map(view => view.token)),
        resolve: () => finish(false),
        reject: () => finish(true),
        timer: setTimeout(() => finish(true), freezeMs),
      };
      for (const view of remaining) this.enqueue(view, "freeze", id);
    });
    return { prunedClean, recovered, timedOut };
  }
  committed = async (active: { generation: number }) => {
    if (!this.switching || this.barrier || this.authoringViews().some(view => !view.frozen)) throw fail("Cannot commit before all views freeze");
    this.generation = active.generation;
    for (const view of this.views.values()) this.enqueue(view, "committed");
    this.switching = false; this.immediate = false;
  };
  resume = async () => {
    this.barrier?.reject(fail("Switch cancelled"));
    for (const view of this.views.values()) { this.enqueue(view, "resume"); view.frozen = false; }
    this.switching = false; this.immediate = false;
  };
  dispose() { this.barrier?.reject(fail("Coordinator stopped")); for (const view of this.views.values()) view.waiter?.(); }
}
