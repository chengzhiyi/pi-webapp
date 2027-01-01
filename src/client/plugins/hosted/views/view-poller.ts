import type { HostedViewInput, HostedViewReply } from "#contracts/hosted-plugins.ts";
import { hostedRequest } from "../runtime/api.ts";

type Poll = Extract<HostedViewInput, { operation: "poll" }>;
interface Entry { input(): Poll; accept(reply: HostedViewReply): Promise<void>; fail(error: unknown): void }
interface Result { reply?: HostedViewReply; failure?: { status: number; body: { error: string } } }

export interface HostedViewPollerOptions {
  /** Maximum consecutive retries for transient read-only transport failures (timeout, network glitch, 5xx/408/429). */
  maxTransientRetries?: number;
  /** Per-request timeout in ms for the default aggregate poll transport. */
  timeoutMs?: number;
}

class NonTransientPollError extends Error {}

function isTransientTransportError(error: unknown): boolean {
  if (error instanceof NonTransientPollError) return false;
  const status = typeof error === "object" && error !== null && "status" in error && typeof (error as { status?: unknown }).status === "number"
    ? (error as { status: number }).status
    : undefined;
  if (status !== undefined) return status === 408 || status === 429 || (status >= 500 && status <= 599);
  return true;
}

/** One short authenticated read-only poll per document, not one held HTTP/1.1 socket
 * per iframe. Idle gaps release the origin pool to SSE/assets/actions and other
 * windows. Transient read transport hiccups (e.g. sleep/wake abort or brief main-thread/pool
 * stalls) retry with bounded backoff; per-view errors and persistent outages stop explicitly.
 */
export class HostedViewPoller {
  private entries = new Set<Entry>();
  private releaseLock?: () => void;
  private timer?: ReturnType<typeof setTimeout>;
  private running = false;
  private transientFailures = 0;
  private interval: number;
  private maxTransientRetries: number;
  private request: (views: Poll[]) => Promise<{ replies: Result[] }>;
  constructor(
    interval = 250,
    request?: (views: Poll[]) => Promise<{ replies: Result[] }>,
    options: HostedViewPollerOptions = {},
  ) {
    this.interval = interval;
    this.maxTransientRetries = Math.max(0, options.maxTransientRetries ?? 3);
    const timeoutMs = options.timeoutMs ?? 10_000;
    this.request = request ?? (async (views: Poll[]) => {
      const abort = new AbortController();
      let timedOut = false;
      const timeout = setTimeout(() => {
        timedOut = true;
        abort.abort(new Error(`Hosted view poll timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      try {
        return await hostedRequest<{ replies: Result[] }>(
          "/views",
          { operation: "pollMany", views },
          abort.signal,
          { expectedNetworkFailure: true },
        );
      } catch (cause) {
        if (timedOut) {
          throw Object.assign(new Error(`Hosted view poll timed out after ${timeoutMs}ms`), { name: "TimeoutError", code: "poll_timeout", cause });
        }
        throw cause;
      } finally {
        clearTimeout(timeout);
      }
    });
  }
  add(entry: Entry) {
    this.entries.add(entry); this.holdLock(); this.schedule(0);
    return () => {
      this.entries.delete(entry);
      if (!this.entries.size) {
        if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
        this.transientFailures = 0;
        this.releaseLock?.();
      }
    };
  }
  /** Chrome's intensive timer throttling (about 1 wake-up a minute for long-hidden tabs) would
   * outlast the 15 s freeze window, and a Web Lock holder is exempt from it. Best effort only. */
  private holdLock() {
    if (this.releaseLock || typeof navigator === "undefined" || !navigator.locks) return;
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    this.releaseLock = () => { this.releaseLock = undefined; release(); };
    void navigator.locks.request(`pi:hosted:view-poller:${crypto.randomUUID()}`, () => held).catch(() => { this.releaseLock = undefined; });
  }
  /** A tab returning to the foreground or coming back online should not wait out a throttled or backoff timer. */
  wake() {
    if (this.running || !this.entries.size) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    this.schedule(0);
  }
  private schedule(delay: number) {
    if (this.running || this.timer || !this.entries.size) return;
    this.timer = setTimeout(() => { this.timer = undefined; void this.tick(); }, delay);
  }
  private async tick() {
    this.running = true;
    // Fair bounded batches even with many historical thumbnails.
    const entries = [...this.entries];
    let retryDelay: number | undefined;
    try {
      for (let offset = 0; offset < entries.length; offset += 64) {
        const batch = entries.slice(offset, offset + 64).filter(e => this.entries.has(e));
        if (!batch.length) continue;
        const { replies } = await this.request(batch.map(e => e.input()));
        if (!Array.isArray(replies) || replies.length !== batch.length) throw new NonTransientPollError("Invalid aggregate view reply");
        await Promise.all(batch.map(async (entry, i) => {
          if (!this.entries.has(entry)) return;
          try {
            const result = replies[i]!;
            if (result.failure) throw Object.assign(new Error(result.failure.body.error), { status: result.failure.status });
            if (!result.reply || result.reply.viewToken !== entry.input().viewToken) throw new Error("Mismatched view reply");
            await entry.accept(result.reply);
          } catch (error) { this.entries.delete(entry); entry.fail(error); }
        }));
      }
      this.transientFailures = 0;
    } catch (error) {
      if (isTransientTransportError(error) && this.transientFailures < this.maxTransientRetries) {
        this.transientFailures += 1;
        retryDelay = Math.min(2_000, this.interval * 2 ** (this.transientFailures - 1));
      } else {
        this.transientFailures = 0;
        for (const entry of entries) if (this.entries.delete(entry)) entry.fail(error);
      }
    } finally {
      this.running = false;
      const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
      const baseDelay = hidden ? Math.max(this.interval, 1000) : this.interval;
      this.schedule(retryDelay !== undefined ? Math.max(retryDelay, hidden ? 1000 : 0) : baseDelay);
    }
  }
}
export const hostedViewPoller = new HostedViewPoller();
if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { if (!document.hidden) hostedViewPoller.wake(); });
if (typeof window !== "undefined") window.addEventListener("online", () => { hostedViewPoller.wake(); });
