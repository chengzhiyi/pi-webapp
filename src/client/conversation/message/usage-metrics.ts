import type { ViewUsage } from "#contracts/bridge-contract.ts";

const MIN_DECODE_MS_FOR_RATE = 50;
const MIN_TTFT_MS_FOR_PREFILL = 50;

export interface UsageSpeedSummary {
  decodeTokPerSec: number | null;
  prefillTokPerSec: number | null;
  ttftMs: number | null;
  decodeMs: number | null;
  modelTotalMs: number | null;
  ttftSharePct: number | null;
}

function stripTrailingZeros(value: string): string {
  return value.replace(/\.0+$/, "").replace(/(\.\d*[1-9])0+$/, "$1");
}

export function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) return `${stripTrailingZeros((value / 1_000_000).toFixed(2))}M tok`;
  if (value >= 1_000) {
    const thousands = value / 1_000;
    if (thousands >= 999.95) return "1M tok";
    return `${stripTrailingZeros(thousands.toFixed(1))}k tok`;
  }
  return `${Math.round(value).toLocaleString()} tok`;
}

export function formatTokPerSec(value: number): string {
  if (value >= 100) return `${Math.round(value).toLocaleString()} tok/s`;
  return `${value.toFixed(1)} tok/s`;
}

export function formatLatencyMs(ms: number): string {
  if (ms < 1_000) return `${Math.round(ms)} ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(2)}s`;
  const mins = Math.floor(seconds / 60);
  const remSec = Math.round(seconds % 60);
  return `${mins}m ${remSec}s`;
}

export function computeUsageSpeed(usage: ViewUsage): UsageSpeedSummary | null {
  if (usage.ttftMs === undefined && usage.decodeMs === undefined) return null;
  const ttftMs = usage.ttftMs ?? null;
  const decodeMs = usage.decodeMs ?? null;
  const modelTotalMs = (ttftMs ?? 0) + (decodeMs ?? 0);
  const decodeTokPerSec = usage.output > 0 && decodeMs !== null && decodeMs >= MIN_DECODE_MS_FOR_RATE
    ? usage.output / (decodeMs / 1_000)
    : null;
  const billedInput = usage.input + usage.cacheRead + usage.cacheWrite;
  const prefillTokPerSec = billedInput > 0 && ttftMs !== null && ttftMs >= MIN_TTFT_MS_FOR_PREFILL
    ? billedInput / (ttftMs / 1_000)
    : null;
  const ttftSharePct = modelTotalMs > 0 && ttftMs !== null && decodeMs !== null
    ? Math.max(0, Math.min(100, Math.round((ttftMs / modelTotalMs) * 100)))
    : null;
  return {
    decodeTokPerSec,
    prefillTokPerSec,
    ttftMs,
    decodeMs,
    modelTotalMs: modelTotalMs > 0 ? modelTotalMs : null,
    ttftSharePct,
  };
}
