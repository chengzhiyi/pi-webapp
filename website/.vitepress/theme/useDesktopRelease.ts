import { computed, onMounted, ref } from 'vue';
import {
  data as fallbackManifest,
  type DesktopReleaseManifest,
  type DesktopTargetId,
  type ReleaseTarget,
} from './desktopRelease.data';

export type { DesktopReleaseManifest, DesktopTargetId, ReleaseTarget };
export type ReleaseSource = 'mirror' | 'github-api' | 'static';
export type MirrorState = 'checking' | 'ready' | 'unavailable';

export const GITHUB_RELEASES = 'https://github.com/chengzhiyi/pi-webapp/releases';
export const GITHUB_RELEASES_API = 'https://api.github.com/repos/chengzhiyi/pi-webapp/releases?per_page=10';

const TAG_RE = /^desktop-v(\d+\.\d+\.\d+)-b(\d+)$/;
const SAFE_NAME_RE = /^[A-Za-z0-9._-]+$/;

const rawBase =
  (import.meta.env?.VITE_DESKTOP_DOWNLOAD_BASE_URL as string | undefined)?.trim() ||
  'https://dl.emath.top';
export const mirrorBase = rawBase.replace(/\/+$/, '');

export const targetOrder: DesktopTargetId[] = ['mac-arm64', 'mac-x64', 'win-x64', 'linux-x64'];

const githubAssetPatterns: Array<{
  target: DesktopTargetId;
  platform: string;
  arch: string;
  pattern: RegExp;
}> = [
  { target: 'mac-arm64', platform: 'darwin', arch: 'arm64', pattern: /-mac-arm64\.dmg$/ },
  { target: 'mac-x64', platform: 'darwin', arch: 'x64', pattern: /-mac-x64\.dmg$/ },
  { target: 'win-x64', platform: 'win32', arch: 'x64', pattern: /-win-x64\.exe$/ },
  { target: 'linux-x64', platform: 'linux', arch: 'x64', pattern: /-linux-x86_64\.AppImage$/ },
];

export function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

export function mirrorAssetUrl(tag: string, name: string): string {
  return `${mirrorBase}/releases/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

export function githubAssetUrl(tag: string, name: string): string {
  return `${GITHUB_RELEASES}/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

export function isValidManifest(data: unknown): data is DesktopReleaseManifest {
  if (!data || typeof data !== 'object') return false;
  const candidate = data as Partial<DesktopReleaseManifest>;
  if (candidate.schemaVersion !== 2) return false;
  if (!candidate.tag || !TAG_RE.test(candidate.tag)) return false;
  if (!candidate.version || typeof candidate.build !== 'number') return false;
  if (!Array.isArray(candidate.targets) || candidate.targets.length === 0) return false;
  return candidate.targets.every(
    (entry) =>
      entry &&
      typeof entry.target === 'string' &&
      entry.asset &&
      SAFE_NAME_RE.test(entry.asset.name) &&
      typeof entry.asset.sha256 === 'string' &&
      typeof entry.asset.bytes === 'number',
  );
}

interface GithubApiAsset {
  name?: unknown;
  size?: unknown;
}

interface GithubApiRelease {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
}

export function parseGithubReleases(payload: unknown): DesktopReleaseManifest | null {
  if (!Array.isArray(payload)) return null;
  for (const item of payload as GithubApiRelease[]) {
    if (!item || typeof item !== 'object' || item.draft === true) continue;
    if (typeof item.tag_name !== 'string') continue;
    const match = TAG_RE.exec(item.tag_name);
    if (!match) continue;
    const assets = Array.isArray(item.assets) ? (item.assets as GithubApiAsset[]) : [];
    const targets: ReleaseTarget[] = [];
    for (const spec of githubAssetPatterns) {
      const found = assets.find(
        (asset) =>
          asset &&
          typeof asset.name === 'string' &&
          SAFE_NAME_RE.test(asset.name) &&
          spec.pattern.test(asset.name),
      );
      if (!found || typeof found.name !== 'string') continue;
      targets.push({
        target: spec.target,
        platform: spec.platform,
        arch: spec.arch,
        asset: {
          name: found.name,
          bytes: typeof found.size === 'number' && Number.isFinite(found.size) ? found.size : 0,
          sha256: '',
        },
      });
    }
    if (targets.length === 0) continue;
    return {
      schemaVersion: 2,
      version: match[1],
      build: Number(match[2]),
      tag: match[0],
      unsigned: true,
      notarized: false,
      prerelease: item.prerelease !== false,
      targets,
    };
  }
  return null;
}

export async function detectPlatform(): Promise<DesktopTargetId | null> {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent || '';
  const platform = navigator.platform || '';
  const uaData = (navigator as Navigator & {
    userAgentData?: {
      mobile?: boolean;
      platform?: string;
      getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }>;
    };
  }).userAgentData;

  if (uaData?.mobile || /iphone|ipad|ipod|android/i.test(ua)) return null;

  const rawOs = (uaData?.platform || platform || ua).toLowerCase();
  if (rawOs.includes('win')) return 'win-x64';
  if (rawOs.includes('linux')) return 'linux-x64';
  if (rawOs.includes('mac')) {
    try {
      const entropy = await uaData?.getHighEntropyValues?.(['architecture']);
      if (entropy?.architecture?.toLowerCase().includes('x86')) return 'mac-x64';
      if (entropy?.architecture?.toLowerCase().includes('arm')) return 'mac-arm64';
    } catch {
      /* High-entropy hints are optional. */
    }
    return 'mac-arm64';
  }
  return null;
}

// Module-level shared state so the home hero and desktop download page stay in sync without double-fetching.
const manifest = ref<DesktopReleaseManifest>(fallbackManifest);
const source = ref<ReleaseSource>('static');
const mirrorState = ref<MirrorState>('checking');
const detectedTarget = ref<DesktopTargetId | null>(null);

let initialized = false;
let activeController: AbortController | null = null;

async function fetchJsonWithTimeout(url: string, timeoutMs: number, signal: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  signal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      cache: 'no-cache',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return await response.json();
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', onParentAbort);
  }
}

async function loadRelease(): Promise<void> {
  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;
  mirrorState.value = 'checking';

  try {
    const data = await fetchJsonWithTimeout(`${mirrorBase}/latest/desktop-release.json`, 4000, controller.signal);
    if (controller.signal.aborted) return;
    if (!isValidManifest(data)) throw new Error('Invalid desktop release manifest');
    manifest.value = data;
    source.value = 'mirror';
    mirrorState.value = 'ready';
    return;
  } catch {
    if (controller.signal.aborted) return;
    mirrorState.value = 'unavailable';
  }

  try {
    const payload = await fetchJsonWithTimeout(GITHUB_RELEASES_API, 5000, controller.signal);
    if (controller.signal.aborted) return;
    const parsed = parseGithubReleases(payload);
    if (parsed) {
      manifest.value = parsed;
      source.value = 'github-api';
      return;
    }
  } catch {
    if (controller.signal.aborted) return;
  }

  manifest.value = fallbackManifest;
  source.value = 'static';
}

export function useDesktopRelease() {
  onMounted(() => {
    if (initialized) return;
    initialized = true;
    void detectPlatform().then((target) => {
      detectedTarget.value = target;
    });
    void loadRelease();
  });

  const orderedTargets = computed<ReleaseTarget[]>(() => {
    const rank = (id: string) => {
      const idx = targetOrder.indexOf(id as DesktopTargetId);
      return idx === -1 ? 99 : idx;
    };
    return [...manifest.value.targets].sort((a, b) => rank(a.target) - rank(b.target));
  });

  const primaryTarget = computed<ReleaseTarget | null>(() => {
    if (!detectedTarget.value) return null;
    return orderedTargets.value.find((item) => item.target === detectedTarget.value) ?? null;
  });

  function primaryDownloadUrl(item: ReleaseTarget): string {
    return source.value === 'mirror'
      ? mirrorAssetUrl(manifest.value.tag, item.asset.name)
      : githubAssetUrl(manifest.value.tag, item.asset.name);
  }

  const checksumsUrl = computed(() =>
    source.value === 'mirror'
      ? mirrorAssetUrl(manifest.value.tag, 'SHA256SUMS')
      : githubAssetUrl(manifest.value.tag, 'SHA256SUMS'),
  );

  const githubReleaseUrl = computed(() =>
    `${GITHUB_RELEASES}/tag/${encodeURIComponent(manifest.value.tag)}`,
  );

  return {
    manifest,
    source,
    mirrorState,
    detectedTarget,
    orderedTargets,
    primaryTarget,
    primaryDownloadUrl,
    checksumsUrl,
    githubReleaseUrl,
    retryMirror: loadRelease,
  };
}
