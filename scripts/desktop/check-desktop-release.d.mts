export interface LatestDesktopReleaseInfo {
  tag: string;
  version: string;
  build: number;
  sourceCommit: string | null;
  desktopShellFingerprint: string | null;
}

export interface ParsedLatestDesktopRelease {
  tag: string;
  version: string;
  build: number;
  manifestAssetUrl: string | null;
}

export interface PlanAutoDesktopReleaseOptions {
  currentFingerprint: string;
  latestRelease?: LatestDesktopReleaseInfo | null;
  repoVersion: string;
  repoBuildNumber: number;
  npmLatest: string;
  changedFilesSinceLastTag?: readonly string[] | null;
  force?: boolean;
}

export interface PlanAutoDesktopReleaseResult {
  shouldBuild: boolean;
  reason: string;
  version?: string;
  build?: number;
  tag?: string;
  latestTag: string | null;
  matchedFiles: string[];
}

export function parseLatestDesktopRelease(releases: unknown): ParsedLatestDesktopRelease | null;
export function planAutoDesktopRelease(options: PlanAutoDesktopReleaseOptions): PlanAutoDesktopReleaseResult;
export function applyDesktopReleaseOverrides(options: { root?: string; version: string; build: number }): Promise<void>;
export function buildFallbackReleaseNotes(options: { commits?: readonly string[]; version: string; build: number }): string;
export function fetchLatestDesktopRelease(options: {
  repository: string;
  token?: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
}): Promise<LatestDesktopReleaseInfo | null>;
export function fetchCompareSinceCommit(options: {
  repository: string;
  baseCommit: string;
  headCommit: string;
  token?: string;
  apiBase?: string;
  fetchImpl?: typeof fetch;
}): Promise<{ status: string; files: string[]; commits: string[] }>;
