export const DEFAULT_RELEASE_STATE_PATH: string;
export interface RegistryReleaseState {
  distTags: Record<string, string | undefined>;
  versions: string[];
}
export interface ChannelFingerprintEntry {
  version: string;
  fingerprint: string;
}
export interface RecordedFingerprints {
  alpha?: ChannelFingerprintEntry;
  latest?: ChannelFingerprintEntry;
}
export interface PublishedFingerprints {
  alpha: ChannelFingerprintEntry | null;
  latest: ChannelFingerprintEntry | null;
}
export function fetchDistTags(name: string): { latest?: string; alpha?: string; [tag: string]: string | undefined };
export function parseReleaseStateJson(rawText: string): RegistryReleaseState;
export function fetchReleaseState(name: string): RegistryReleaseState;
export function isValidFingerprint(value: unknown): value is string;
export function fetchChannelFingerprint(name: string, version: unknown): ChannelFingerprintEntry | null;
export function fetchPublishedFingerprints(
  name: string,
  distTags: Record<string, string | undefined>,
): PublishedFingerprints;
export function isVersionVisibleInRegistry(state: RegistryReleaseState, version: string, tag: string): boolean;
export function waitForPublishedVisibility(options: {
  name: string;
  version: string;
  tag: string;
  fetchState?: (name: string) => RegistryReleaseState | Promise<RegistryReleaseState>;
  wait?: (ms: number) => Promise<void>;
  attempts?: number;
  intervalMs?: number;
}): Promise<{ visible: boolean; attempts: number }>;
export function readRecordedVersions(filePath?: string): string[];
export function readRecordedFingerprints(filePath?: string): RecordedFingerprints;
export function recordPublishedVersion(
  filePath: string | undefined,
  version: string,
  metadata?: { channel?: "alpha" | "stable"; fingerprint?: string },
): string[];
