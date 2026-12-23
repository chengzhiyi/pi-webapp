export const DEFAULT_RELEASE_STATE_PATH: string;
export interface RegistryReleaseState {
  distTags: Record<string, string | undefined>;
  versions: string[];
}
export function fetchDistTags(name: string): { latest?: string; alpha?: string; [tag: string]: string | undefined };
export function parseReleaseStateJson(rawText: string): RegistryReleaseState;
export function fetchReleaseState(name: string): RegistryReleaseState;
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
export function recordPublishedVersion(filePath: string | undefined, version: string): string[];
