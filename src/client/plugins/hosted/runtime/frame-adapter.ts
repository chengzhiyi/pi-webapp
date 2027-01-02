import type { HostedMount, HostedViewIdentity } from "#contracts/hosted-plugins.ts";
import {
  HOSTED_FRAME_REVISION_CHANGED,
  normalizeRevisionEntityId,
  type HostedFrameRevisionChanged,
} from "#contracts/revisions.ts";
import {
  parseSelectionRestoreResult,
  type SelectionReference,
  type SelectionRestoreRequest,
  type SelectionRestoreResult,
} from "#contracts/selection-reference.ts";

interface Response { type: "response"; id: string; ok: boolean; value?: unknown; error?: { code: string; message: string; status?: number; reason?: string } }
export type FrameHostCall = (method: string, input: unknown) => Promise<unknown>;
/** A private MessagePort is tied to one exact iframe Window, URL origin, mount and generation. */
export class FrameAdapter {
  private port: MessagePort | null = null;
  private pending = new Map<string, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private sequence = 0;
  private disposed = false;
  private connection = 0;
  readonly frame: HTMLIFrameElement;
  readonly identity: HostedViewIdentity;
  private host: FrameHostCall;
  private timeoutMs: number;
  private loadTimeoutMs: number;
  constructor(frame: HTMLIFrameElement, identity: HostedViewIdentity, host: FrameHostCall, timeoutMs = 10_000, loadTimeoutMs = timeoutMs === 10_000 ? 30_000 : timeoutMs) {
    this.frame = frame; this.identity = identity; this.host = host; this.timeoutMs = timeoutMs; this.loadTimeoutMs = loadTimeoutMs;
  }
  async connect(url: string, mount: HostedMount): Promise<void> {
    if (this.disposed || this.port) throw new Error("Frame already connected or disposed");
    const target = new URL(url, location.href);
    if (!["http:", "https:"].includes(target.protocol) || target.username || target.password) throw new Error("Invalid frame document URL");
    target.searchParams.set("parentOrigin", location.origin);
    for (const key of ["pluginId", "generation", "mountId"] as const) target.searchParams.set(key, String(this.identity[key]));
    const connection = ++this.connection;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => finish(new Error("Frame document timed out")), this.loadTimeoutMs);
      const finish = (error?: Error) => { clearTimeout(timer); this.frame.removeEventListener("load", load); this.frame.removeEventListener("error", failed); this.cancelLoad = null; error ? reject(error) : resolve(); };
      const failed = () => finish(new Error("Frame document failed"));
      const load = () => finish();
      this.cancelLoad = () => finish(new Error("Frame disposed"));
      this.frame.addEventListener("load", load, { once: true }); this.frame.addEventListener("error", failed, { once: true });
      this.frame.src = target.href;
    });
    if (this.disposed || connection !== this.connection || !this.frame.contentWindow) throw new Error("Frame connection superseded");
    const source = this.frame.contentWindow;
    const channel = new MessageChannel(); this.port = channel.port1;
    this.port.onmessage = event => { if (!this.disposed && this.frame.contentWindow === source && connection === this.connection) void this.receive(event.data); };
    this.port.onmessageerror = () => this.dispose(); this.port.start();
    source.postMessage({ type: "pi:hosted:connect", protocol: 1, pluginId: this.identity.pluginId, generation: this.identity.generation, mountId: this.identity.mountId }, target.origin, [channel.port2]);
    // A navigation after the handshake cannot reuse this capability.
    this.frame.addEventListener("load", this.navigated);
    await this.call("initialize", mount);
  }
  private cancelLoad: (() => void) | null = null;
  private navigated = () => this.dispose();
  private async receive(data: unknown) {
    if (!data || typeof data !== "object") return;
    const message = data as Response & { method?: string; input?: unknown };
    if (typeof message.id !== "string") return;
    if (message.type === "response") {
      const pending = this.pending.get(message.id); if (!pending) return;
      this.pending.delete(message.id); clearTimeout(pending.timer);
      if (message.ok === true) pending.resolve(message.value);
      else pending.reject(Object.assign(new Error(message.error?.message ?? "Frame RPC failed"), message.error));
    } else if ((message as { type: string }).type === "request" && typeof message.method === "string") {
      try { const value = await this.host(message.method, message.input); this.port?.postMessage({ type: "response", id: message.id, ok: true, value }); }
      catch (cause) {
        const error = cause as Error & { code?: string; status?: number; reason?: string };
        this.port?.postMessage({ type: "response", id: message.id, ok: false, error: { code: error.code ?? "host_error", message: error.message ?? String(cause), status: error.status, reason: error.reason } });
      }
    }
  }
  call(method: string, input?: unknown): Promise<unknown> {
    if (this.disposed || !this.port) return Promise.reject(new Error("Frame is not connected"));
    const id = `${this.identity.mountId}:${++this.sequence}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`Frame ${method} timed out; edits were not acknowledged`)); }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.port!.postMessage({ type: "request", id, method, input }); }
      catch (error) { clearTimeout(timer); this.pending.delete(id); reject(error); }
    });
  }
  dispose() {
    if (this.disposed) return; this.disposed = true; ++this.connection;
    this.cancelLoad?.(); this.frame.removeEventListener("load", this.navigated);
    for (const item of this.pending.values()) { clearTimeout(item.timer); item.reject(new Error("Frame disposed")); }
    this.pending.clear(); this.port?.close(); this.port = null;
  }
}

interface RegisteredFrame {
  identity: HostedViewIdentity;
  ready: Promise<unknown>;
  adapter: FrameAdapter;
  afterFlush?(): Promise<void>;
  toolCallId?: string;
  retire?(): Promise<void>;
  kind?: HostedMount["kind"];
  contentId?: string;
  panelKind?: string;
}
/** No controller-only shortcut: hidden editors and all streaming tool frames participate. */
export class FrameRegistry {
  private frames = new Set<RegisteredFrame>();
  private incarnations = new Map<string, number>();
  private waiters = new Set<() => void>();
  incarnation(sessionId: string, callId: string | undefined) { return this.incarnations.get(`${sessionId}/${callId}`) ?? 0; }
  add(item: RegisteredFrame) {
    this.frames.add(item);
    for (const notify of [...this.waiters]) notify();
    return () => this.frames.delete(item);
  }
  private findSelectionTarget(sessionId: string, ref: SelectionReference): RegisteredFrame | undefined {
    const candidates = [...this.frames].filter(frame =>
      frame.identity.sessionId === sessionId
      && frame.identity.pluginId === ref.pluginId
      && frame.kind !== "controller"
      && frame.kind !== "overlay"
      && frame.kind !== "tool",
    );
    return candidates.find(frame => frame.panelKind === ref.panelKind && frame.contentId === ref.contentId)
      ?? candidates.find(frame => frame.contentId === ref.contentId)
      ?? candidates.find(frame => frame.panelKind === ref.panelKind);
  }
  private waitForSelectionTarget(sessionId: string, ref: SelectionReference, timeoutMs: number): Promise<RegisteredFrame | null> {
    const existing = this.findSelectionTarget(sessionId, ref);
    if (existing) return Promise.resolve(existing);
    return new Promise(resolve => {
      const done = (frame: RegisteredFrame | null) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(frame);
      };
      const check = () => {
        const match = this.findSelectionTarget(sessionId, ref);
        if (match) done(match);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      this.waiters.add(check);
      check();
    });
  }
  async restoreSelection(sessionId: string, ref: SelectionReference, timeoutMs = 8_000): Promise<SelectionRestoreResult> {
    const frame = await this.waitForSelectionTarget(sessionId, ref, timeoutMs);
    if (!frame) {
      return { ok: false, code: "plugin_unavailable", message: "Owning plugin view did not become ready" };
    }
    try {
      await frame.ready;
      const payload: SelectionRestoreRequest = {
        refId: ref.id,
        workspacePath: ref.workspacePath,
        resourceVersion: ref.resourceVersion,
        resourceDigest: ref.resourceDigest,
        selectionId: ref.selectionId,
        locator: ref.locator,
        summary: ref.summary,
        preserve: ref.preserve,
        ...(ref.editScope ? { editScope: ref.editScope } : {}),
      };
      const reply = await frame.adapter.call("restoreSelection", payload);
      return parseSelectionRestoreResult(reply);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      if (/unsupported/i.test(message)) {
        return { ok: false, code: "unsupported", message };
      }
      return { ok: false, code: "restore_failed", message };
    }
  }
  /** Retire only this tab's live realms. Authoring retirement already requires
   * the realm's freeze (which flushes) and the server's close acknowledgement. */
  async retireWithin(sessionId: string, resolveRoot: () => Element | null | undefined, close: () => void) {
    const root = resolveRoot();
    const changed = () => new Error("Plugin views changed during tab close; retry");
    if (!root?.isConnected) throw changed();
    const within = () => [...this.frames].filter(frame => frame.identity.sessionId === sessionId && root.contains(frame.adapter.frame));
    const frames = within();
    const checkScope = () => {
      const current = within();
      if (!root.isConnected || resolveRoot() !== root || current.length !== frames.length || frames.some(frame => !current.includes(frame))) throw changed();
      // An iframe can enter the DOM before its registration effect runs.
      const registered = new Set(current.map(frame => frame.adapter.frame));
      for (const iframe of root.querySelectorAll<HTMLIFrameElement>("[data-hosted-plugin] iframe")) {
        if (!registered.has(iframe)) throw changed();
      }
    };
    checkScope();
    const retire = frames.map(frame => {
      const { retire } = frame;
      if (!retire) throw new Error("View cannot retire safely");
      return () => retire.call(frame);
    });
    if (frames.length) {
      await Promise.all(frames.map(frame => frame.ready));
      checkScope();
      const results = await Promise.allSettled(retire.map(async run => run()));
      const failed = results.find(result => result.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
      checkScope();
    }
    // Commit in the same turn as the final scope check, before tearing down the ports.
    close();
  }
  async retireTools(sessionId: string, callIds: readonly string[]) {
    const frames = [...this.frames].filter(frame => frame.identity.sessionId === sessionId && frame.toolCallId && callIds.includes(frame.toolCallId));
    await Promise.all(frames.map(async frame => { await frame.ready; if (!frame.retire) throw new Error("View cannot retire safely"); await frame.retire(); }));
    // Publish new incarnations atomically, only when the retained projection can
    // actually leave. A partially failed retirement must not remount closed siblings.
    for (const frame of frames) {
      const key = `${sessionId}/${frame.toolCallId}`;
      this.incarnations.set(key, (this.incarnations.get(key) ?? 0) + 1);
    }
  }
  async flush(sessionId: string) {
    const isNonAuthoring = (kind: HostedMount["kind"] | undefined) => kind === "controller" || kind === "overlay";
    const frames = [...this.frames].filter(frame => frame.identity.sessionId === sessionId);
    const results = await Promise.allSettled(frames.map(async frame => {
      if (isNonAuthoring(frame.kind)) {
        // Headless controllers and floating overlays hold no user authoring state; mount/RPC failures
        // surface via view toast and must never block chat send or session navigation.
        try { await frame.ready; await frame.adapter.call("flush"); await frame.afterFlush?.(); }
        catch { return; }
        return;
      }
      await frame.ready; await frame.adapter.call("flush"); await frame.afterFlush?.();
    }));
    const failed = results.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    const authoring = frames.filter(frame => !isNonAuthoring(frame.kind));
    const currentAuthoring = [...this.frames].filter(frame => frame.identity.sessionId === sessionId && !isNonAuthoring(frame.kind));
    if (authoring.length !== currentAuthoring.length || authoring.some(frame => !this.frames.has(frame))) throw new Error("Plugin views changed during flush; retry without losing your prompt");
  }
  /** Notify live interactive frames for `(sessionId, pluginId, entityId)` of a revision change/restore. */
  async notifyRevisionChanged(
    sessionId: string,
    pluginId: string,
    payload: HostedFrameRevisionChanged,
    excludeMountId?: string,
  ): Promise<boolean> {
    const targetEntityId = normalizeRevisionEntityId(payload.entityId) ?? payload.entityId;
    const matches = [...this.frames].filter(frame => {
      if (frame.identity.sessionId !== sessionId || frame.identity.pluginId !== pluginId) return false;
      if (excludeMountId && frame.identity.mountId === excludeMountId) return false;
      if (frame.kind !== "editor" && frame.kind !== "workspace") return false;
      if (!frame.contentId) return false;
      const frameEntity = normalizeRevisionEntityId(frame.contentId) ?? frame.contentId;
      return frameEntity === targetEntityId;
    });
    if (!matches.length) return false;
    let delivered = false;
    await Promise.allSettled(matches.map(async frame => {
      try {
        await frame.ready;
        await frame.adapter.call(HOSTED_FRAME_REVISION_CHANGED, payload);
        delivered = true;
      } catch {
        // Older or non-supporting frames may reject unknown RPC methods; degrade silently.
      }
    }));
    return delivered;
  }
}
export const hostedFrames = new FrameRegistry();
