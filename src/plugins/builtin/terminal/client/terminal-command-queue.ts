export interface TerminalResizeValue {
  cols: number;
  rows: number;
}

export type TerminalCommandSender = (
  action: "input" | "resize",
  value: { data?: string; cols?: number; rows?: number },
  signal?: AbortSignal,
) => Promise<void>;

export interface TerminalCommandQueueOptions {
  maxPendingInputBytes?: number;
  maxInputChunkChars?: number;
  isAllowed: (lifetime: AbortController) => boolean;
  send: TerminalCommandSender;
  onFatalError: (lifetime: AbortController, error: unknown) => void;
  onOverflow: (lifetime: AbortController) => void;
}

/**
 * Single-flight command queue for remote/local PTY terminals.
 * Coalesces rapid keystrokes and consecutive resize events while a request is
 * in flight so high-RTT paths (e.g., Cloud Proxy / WAN relay) flush in O(1)
 * round-trips instead of one HTTP POST per character.
 */
export class TerminalCommandQueue {
  private readonly maxPendingInputBytes: number;
  private readonly maxInputChunkChars: number;
  private readonly isAllowed: (lifetime: AbortController) => boolean;
  private readonly send: TerminalCommandSender;
  private readonly onFatalError: (lifetime: AbortController, error: unknown) => void;
  private readonly onOverflow: (lifetime: AbortController) => void;

  private activeLifetime: AbortController | undefined;
  private pendingInput = "";
  private pendingResize: TerminalResizeValue | undefined;
  private inFlight = false;
  private drainPromise: Promise<void> = Promise.resolve();

  constructor(options: TerminalCommandQueueOptions) {
    this.maxPendingInputBytes = options.maxPendingInputBytes ?? 64 * 1024;
    this.maxInputChunkChars = options.maxInputChunkChars ?? 4000;
    this.isAllowed = options.isAllowed;
    this.send = options.send;
    this.onFatalError = options.onFatalError;
    this.onOverflow = options.onOverflow;
  }

  /** Reset any buffered commands when switching or tearing down a connection lifetime. */
  reset(nextLifetime?: AbortController): void {
    this.activeLifetime = nextLifetime;
    this.pendingInput = "";
    this.pendingResize = undefined;
  }

  enqueueInput(lifetime: AbortController, data: string): void {
    if (!data || !this.isAllowed(lifetime)) return;
    if (this.activeLifetime !== lifetime) this.reset(lifetime);
    if (this.pendingInput.length + data.length > this.maxPendingInputBytes) {
      this.reset(undefined);
      this.onOverflow(lifetime);
      return;
    }
    this.pendingInput += data;
    this.scheduleDrain(lifetime);
  }

  enqueueResize(lifetime: AbortController, size: TerminalResizeValue): void {
    if (!this.isAllowed(lifetime)) return;
    if (this.activeLifetime !== lifetime) this.reset(lifetime);
    // Keep only the latest dimensions; stale intermediate resizes are superseded.
    this.pendingResize = { cols: size.cols, rows: size.rows };
    this.scheduleDrain(lifetime);
  }

  /** Resolves once the currently scheduled flush loop goes idle (useful in tests). */
  idle(): Promise<void> {
    return this.drainPromise;
  }

  private scheduleDrain(lifetime: AbortController): void {
    if (this.inFlight) return;
    this.inFlight = true;
    this.drainPromise = this.drain(lifetime).finally(() => {
      this.inFlight = false;
      // If a newer lifetime queued work while the previous drain was unwinding, pick it up.
      if (
        this.activeLifetime &&
        (this.pendingInput.length > 0 || this.pendingResize !== undefined) &&
        this.isAllowed(this.activeLifetime)
      ) {
        this.scheduleDrain(this.activeLifetime);
      }
    });
  }

  private async drain(lifetime: AbortController): Promise<void> {
    while (this.activeLifetime === lifetime && this.isAllowed(lifetime) && !lifetime.signal.aborted) {
      if (this.pendingResize !== undefined) {
        const size = this.pendingResize;
        this.pendingResize = undefined;
        try {
          await this.send("resize", size, lifetime.signal);
        } catch (error) {
          this.handleSendError(lifetime, error);
          return;
        }
        continue;
      }

      if (this.pendingInput.length > 0) {
        const chunk = sliceByCodePoints(this.pendingInput, this.maxInputChunkChars);
        this.pendingInput = this.pendingInput.slice(chunk.length);
        try {
          await this.send("input", { data: chunk }, lifetime.signal);
        } catch (error) {
          this.handleSendError(lifetime, error);
          return;
        }
        continue;
      }

      break;
    }

    if (this.activeLifetime === lifetime && (!this.isAllowed(lifetime) || lifetime.signal.aborted)) {
      this.reset(undefined);
    }
  }

  private handleSendError(lifetime: AbortController, error: unknown): void {
    // Never replay uncertain input after a failed send or disconnect.
    if (this.activeLifetime === lifetime) {
      this.pendingInput = "";
      this.pendingResize = undefined;
    }
    this.onFatalError(lifetime, error);
  }
}

/** Slice up to `maxChars` Unicode code points without splitting surrogate pairs. */
function sliceByCodePoints(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  let count = 0;
  let idx = 0;
  for (const ch of text) {
    if (count >= maxChars) break;
    idx += ch.length;
    count += 1;
  }
  return text.slice(0, idx);
}
