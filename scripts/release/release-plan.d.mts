export interface PlanReleaseOptions {
  publishedVersions?: readonly string[];
  recordedVersions?: readonly string[];
}
export function planRelease(
  sourceVersion: unknown,
  tags: { latest?: unknown; alpha?: unknown },
  channel: unknown,
  options?: PlanReleaseOptions,
): { version: string; tag: "latest" | "alpha"; channel: "stable" | "alpha" };
export interface PlanDesktopVersionOptions {
  runtimeChanged?: boolean;
}
export function planDesktopVersion(
  sourceVersion: unknown,
  tags: { latest?: unknown; alpha?: unknown },
  options?: PlanDesktopVersionOptions,
): string;
export function assertDesktopVersionCurrent(version: string, tags: { latest?: unknown; alpha?: unknown }): void;
export function releaseChannel(ref: unknown): "stable" | "alpha";
