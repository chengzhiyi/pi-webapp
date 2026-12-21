import type { ViewBlock, ViewMessage } from "#contracts/bridge-contract.ts";

export interface MessageTiming {
  ttftMs: number;
  decodeMs: number;
}

interface ActiveAttempt {
  startedAt: number;
  firstDeltaAt: number | null;
  samples: Array<{ at: number; estTokens: number }>;
}

const LIVE_WINDOW_MS = 2_500;
const LIVE_MIN_ELAPSED_MS = 300;
const CJK_OR_FULLWIDTH = /[\u2E80-\u9FFF\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFFEF]/gu;

function estimateBlockTokens(blocks: readonly ViewBlock[]): { hasContent: boolean; estTokens: number } {
  let hasContent = false;
  let estTokens = 0;
  for (const block of blocks) {
    if (block.kind === "image") continue;
    const text = block.text;
    if (!hasContent && (block.kind === "toolCall" || text.trim().length > 0)) {
      hasContent = true;
    }
    if (!text) continue;
    const cjkMatches = text.match(CJK_OR_FULLWIDTH);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const otherCount = text.length - cjkCount;
    // Heuristic: CJK characters average ~0.6 tokens/char; Latin/code ~0.25 tokens/char.
    estTokens += cjkCount * 0.6 + otherCount * 0.25;
  }
  return { hasContent, estTokens };
}

/**
 * Ephemeral per-session tracker measuring TTFT, decode duration, and live
 * streaming rate without mutating Pi session JSONL files.
 */
export class MessageTimingTracker {
  private readonly now: () => number;
  private readonly timings = new WeakMap<object, MessageTiming>();
  private pendingStartAt: number | null = null;
  private active: ActiveAttempt | null = null;

  constructor(now: () => number = () => performance.now()) {
    this.now = now;
  }

  onTurnStart(): void {
    this.pendingStartAt = this.now();
  }

  onUserOrToolMessageEnd(): void {
    this.pendingStartAt = this.now();
  }

  onAssistantStart(): void {
    const startedAt = this.pendingStartAt ?? this.now();
    this.pendingStartAt = null;
    this.active = { startedAt, firstDeltaAt: null, samples: [] };
  }

  onAssistantUpdate(blocks: readonly ViewBlock[]): number | undefined {
    const timestamp = this.now();
    if (!this.active) {
      this.active = { startedAt: this.pendingStartAt ?? timestamp, firstDeltaAt: null, samples: [] };
      this.pendingStartAt = null;
    }
    const { hasContent, estTokens } = estimateBlockTokens(blocks);
    if (!hasContent) return undefined;
    if (this.active.firstDeltaAt === null) {
      this.active.firstDeltaAt = timestamp;
      this.active.samples.push({ at: timestamp, estTokens });
      return undefined;
    }
    this.active.samples.push({ at: timestamp, estTokens });
    const cutoff = timestamp - LIVE_WINDOW_MS;
    while (this.active.samples.length > 2 && this.active.samples[1]!.at <= cutoff) {
      this.active.samples.shift();
    }
    const elapsedSinceFirst = timestamp - this.active.firstDeltaAt;
    if (elapsedSinceFirst < LIVE_MIN_ELAPSED_MS) return undefined;
    const baseline = this.active.samples[0]!;
    const windowMs = timestamp - baseline.at;
    const deltaTokens = estTokens - baseline.estTokens;
    if (windowMs < LIVE_MIN_ELAPSED_MS || deltaTokens <= 0) return undefined;
    return Math.round((deltaTokens / (windowMs / 1000)) * 10) / 10;
  }

  onAssistantEnd(message: { stopReason?: string } & object): MessageTiming | null {
    const endedAt = this.now();
    const attempt = this.active;
    this.active = null;
    this.pendingStartAt = null;
    if (!attempt || message.stopReason === "error") return null;
    const ttftMs = Math.max(0, Math.round((attempt.firstDeltaAt ?? endedAt) - attempt.startedAt));
    const decodeMs = attempt.firstDeltaAt !== null ? Math.max(0, Math.round(endedAt - attempt.firstDeltaAt)) : 0;
    const timing: MessageTiming = { ttftMs, decodeMs };
    this.timings.set(message, timing);
    return timing;
  }

  onSettled(): void {
    this.active = null;
    this.pendingStartAt = null;
  }

  get(message: object): MessageTiming | undefined {
    return this.timings.get(message);
  }
}

export function attachMessageTiming(message: ViewMessage, timing: MessageTiming | undefined): ViewMessage {
  if (!timing || !message.usage) return message;
  return {
    ...message,
    usage: {
      ...message.usage,
      ttftMs: timing.ttftMs,
      decodeMs: timing.decodeMs,
    },
  };
}
