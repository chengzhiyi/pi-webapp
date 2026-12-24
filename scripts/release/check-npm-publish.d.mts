import type { ChannelFingerprintEntry, PublishedFingerprints, RecordedFingerprints } from "./npm-dist-tags.d.mts";

export interface ShouldPublishNpmOptions {
  channel: "stable" | "alpha";
  currentFingerprint: string;
  distTags?: Record<string, string | undefined>;
  registryFingerprints?: Partial<PublishedFingerprints>;
  recordedFingerprints?: RecordedFingerprints;
  force?: boolean;
}

export interface ShouldPublishNpmResult {
  publish: boolean;
  reason: "forced" | "no-baseline-fingerprint" | "unchanged-alpha" | "unchanged-latest" | "changed";
  baselineVersion: string | null;
  baselineFingerprint: string | null;
}

export type _ChannelFingerprintEntryRef = ChannelFingerprintEntry;

export function shouldPublishNpm(options: ShouldPublishNpmOptions): ShouldPublishNpmResult;
