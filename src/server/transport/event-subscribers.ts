import type { BridgeEvent } from "#contracts/bridge-contract.ts";
import { createSessionSnapshotPatch, snapshotBase, type SessionSnapshotBase } from "#contracts/session-patch.ts";

// Allow one large snapshot regardless of size; disconnect only when subsequent
// events find too much already queued. Reconnecting starts from a fresh snapshot.
const maxQueuedBytes = 4 * 1024 * 1024;
interface Stream {
  readonly destroyed: boolean;
  readonly writableLength: number;
  once(event: "close", listener: () => void): void;
  write(line: string): void;
  end(line: string): void;
  destroy(): void;
}
interface SubscriberState {
  supportsPatches: boolean;
  base: SessionSnapshotBase;
}
const encode = (event: BridgeEvent) => `${JSON.stringify(event)}\n`;

export class EventSubscribers {
  private readonly streams = new Map<Stream, SubscriberState>();
  private readonly onChange?: (count: number) => void;
  private readonly onPublish?: (eventType: BridgeEvent["type"], byteLength: number, subscriberCount: number) => void;

  constructor(
    onChange?: (count: number) => void,
    onPublish?: (eventType: BridgeEvent["type"], byteLength: number, subscriberCount: number) => void,
  ) {
    this.onChange = onChange;
    this.onPublish = onPublish;
  }

  get size(): number { return this.streams.size; }

  private notify(): void {
    this.onChange?.(this.streams.size);
  }

  add(
    stream: Stream,
    snapshot: Extract<BridgeEvent, { type: "snapshot" }>,
    options?: { supportsPatches?: boolean },
  ): void {
    this.streams.set(stream, {
      supportsPatches: options?.supportsPatches === true,
      base: snapshotBase(snapshot.session),
    });
    stream.once("close", () => {
      if (this.streams.delete(stream)) this.notify();
    });
    const line = encode(snapshot);
    stream.write(line);
    this.onPublish?.(snapshot.type, Buffer.byteLength(line), this.streams.size);
    this.notify();
  }

  publish(event: BridgeEvent): void {
    if (!this.streams.size) return;
    if (event.type !== "snapshot") {
      const line = encode(event);
      this.onPublish?.(event.type, Buffer.byteLength(line), this.streams.size);
      for (const stream of [...this.streams.keys()]) if (this.canWrite(stream)) stream.write(line);
      return;
    }

    const nextSession = event.session;
    const nextBase = snapshotBase(nextSession);
    let fullLine: string | null = null;
    let fullBytes = 0;
    let fullCount = 0;

    // Fast-path cache: subscribers connected to the same session almost always share one baseline.
    let cachedBase: SessionSnapshotBase | null = null;
    let cachedPatchLine: string | null = null;
    let patchCount = 0;
    let maxPatchBytes = 0;

    for (const [stream, state] of [...this.streams.entries()]) {
      if (!this.canWrite(stream)) continue;
      let line: string | null = null;
      if (state.supportsPatches) {
        if (state.base === cachedBase && cachedPatchLine !== null) {
          line = cachedPatchLine;
          patchCount++;
        } else {
          const patch = createSessionSnapshotPatch(state.base, nextSession);
          if (patch) {
            line = encode({ type: "snapshot_patch", patch });
            const bytes = Buffer.byteLength(line);
            cachedBase = state.base;
            cachedPatchLine = line;
            if (bytes > maxPatchBytes) maxPatchBytes = bytes;
            patchCount++;
          }
        }
      }
      if (line === null) {
        if (fullLine === null) {
          fullLine = encode(event);
          fullBytes = Buffer.byteLength(fullLine);
        }
        line = fullLine;
        fullCount++;
      }
      stream.write(line);
      state.base = nextBase;
    }

    if (patchCount > 0) this.onPublish?.("snapshot_patch", maxPatchBytes, patchCount);
    if (fullCount > 0) this.onPublish?.("snapshot", fullBytes, fullCount);
  }

  close(reconnect: boolean): void {
    const line = encode({ type: "shutdown", reconnect });
    for (const stream of [...this.streams.keys()]) if (this.canWrite(stream)) stream.end(line);
    const hadAny = this.streams.size > 0;
    this.streams.clear();
    if (hadAny) this.notify();
  }

  private canWrite(stream: Stream): boolean {
    if (!stream.destroyed && stream.writableLength < maxQueuedBytes) return true;
    const removed = this.streams.delete(stream);
    if (!stream.destroyed) stream.destroy();
    if (removed) this.notify();
    return false;
  }
}
