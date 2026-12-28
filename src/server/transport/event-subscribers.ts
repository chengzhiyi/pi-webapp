import type { BridgeEvent } from "#contracts/bridge-contract.ts";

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
const encode = (event: BridgeEvent) => `${JSON.stringify(event)}\n`;

export class EventSubscribers {
  private readonly streams = new Set<Stream>();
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

  add(stream: Stream, snapshot: Extract<BridgeEvent, { type: "snapshot" }>): void {
    this.streams.add(stream);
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
    const line = encode(event);
    this.onPublish?.(event.type, Buffer.byteLength(line), this.streams.size);
    for (const stream of this.streams) if (this.canWrite(stream)) stream.write(line);
  }

  close(reconnect: boolean): void {
    const line = encode({ type: "shutdown", reconnect });
    for (const stream of this.streams) if (this.canWrite(stream)) stream.end(line);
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
