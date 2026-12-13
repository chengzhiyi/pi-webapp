<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, ref } from 'vue';
import { useData } from 'vitepress';

interface ReleaseAsset {
  name: string;
  bytes: number;
  sha256: string;
}

interface ReleaseTarget {
  target: string;
  platform: string;
  arch: string;
  asset: ReleaseAsset;
}

interface DesktopReleaseManifest {
  schemaVersion: number;
  version: string;
  build: number;
  tag: string;
  unsigned?: boolean;
  notarized?: boolean;
  prerelease?: boolean;
  targets: ReleaseTarget[];
}

const TAG_RE = /^desktop-v\d+\.\d+\.\d+-b\d+$/;
const SAFE_NAME_RE = /^[A-Za-z0-9._-]+$/;
const GITHUB_RELEASES = 'https://github.com/chengzhiyi/pi-webapp/releases';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));

const rawBase =
  (import.meta.env?.VITE_DESKTOP_DOWNLOAD_BASE_URL as string | undefined)?.trim() ||
  'https://dl.emath.top';
const mirrorBase = rawBase.replace(/\/+$/, '');

const status = ref<'loading' | 'ready' | 'fallback'>('loading');
const manifest = ref<DesktopReleaseManifest | null>(null);
const detectedTarget = ref<string | null>(null);
const copiedSha = ref<string | null>(null);
let activeController: AbortController | null = null;

const targetOrder = ['mac-arm64', 'mac-x64', 'win-x64', 'linux-x64'];

const targetMeta = computed<Record<string, { title: string; subtitle: string }>>(() =>
  zh.value
    ? {
        'mac-arm64': { title: 'macOS · Apple 芯片', subtitle: 'M1 / M2 / M3 / M4 (.dmg)' },
        'mac-x64': { title: 'macOS · Intel', subtitle: 'Intel Mac (.dmg)' },
        'win-x64': { title: 'Windows · x64', subtitle: '64 位安装程序 (.exe)' },
        'linux-x64': { title: 'Linux · x64', subtitle: 'AppImage 便携包 (.AppImage)' },
      }
    : {
        'mac-arm64': { title: 'macOS · Apple Silicon', subtitle: 'M1 / M2 / M3 / M4 (.dmg)' },
        'mac-x64': { title: 'macOS · Intel', subtitle: 'Intel Mac (.dmg)' },
        'win-x64': { title: 'Windows · x64', subtitle: '64-bit installer (.exe)' },
        'linux-x64': { title: 'Linux · x64', subtitle: 'Portable AppImage (.AppImage)' },
      },
);

function formatMegabytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function isValidManifest(data: unknown): data is DesktopReleaseManifest {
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

async function detectPlatform(): Promise<string | null> {
  if (typeof navigator === 'undefined') return null;
  const ua = navigator.userAgent || '';
  const platform = navigator.platform || '';
  const uaData = (navigator as Navigator & {
    userAgentData?: { platform?: string; getHighEntropyValues?: (hints: string[]) => Promise<{ architecture?: string }> };
  }).userAgentData;

  const rawOs = (uaData?.platform || platform || ua).toLowerCase();
  if (rawOs.includes('win')) return 'win-x64';
  if (rawOs.includes('linux') && !rawOs.includes('android')) return 'linux-x64';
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

const orderedTargets = computed(() => {
  if (!manifest.value) return [];
  const rank = (id: string) => {
    const idx = targetOrder.indexOf(id);
    return idx === -1 ? 99 : idx;
  };
  return [...manifest.value.targets].sort((a, b) => rank(a.target) - rank(b.target));
});

function mirrorAssetUrl(tag: string, name: string): string {
  return `${mirrorBase}/releases/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

function githubAssetUrl(tag: string, name: string): string {
  return `${GITHUB_RELEASES}/download/${encodeURIComponent(tag)}/${encodeURIComponent(name)}`;
}

const checksumsMirrorUrl = computed(() =>
  manifest.value ? mirrorAssetUrl(manifest.value.tag, 'SHA256SUMS') : `${mirrorBase}/latest/SHA256SUMS`,
);

const githubReleaseUrl = computed(() =>
  manifest.value ? `${GITHUB_RELEASES}/tag/${encodeURIComponent(manifest.value.tag)}` : GITHUB_RELEASES,
);

async function copySha(sha: string) {
  try {
    await navigator.clipboard.writeText(sha);
    copiedSha.value = sha;
    setTimeout(() => {
      if (copiedSha.value === sha) copiedSha.value = null;
    }, 1600);
  } catch {
    /* Clipboard unavailable. */
  }
}

async function loadManifest() {
  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;
  status.value = 'loading';
  const timer = setTimeout(() => controller.abort(), 6000);
  try {
    const response = await fetch(`${mirrorBase}/latest/desktop-release.json`, {
      signal: controller.signal,
      cache: 'no-cache',
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const data: unknown = await response.json();
    if (!isValidManifest(data)) throw new Error('Invalid desktop release manifest');
    manifest.value = data;
    status.value = 'ready';
  } catch {
    manifest.value = null;
    status.value = 'fallback';
  } finally {
    clearTimeout(timer);
  }
}

onMounted(() => {
  void detectPlatform().then((target) => {
    detectedTarget.value = target;
  });
  void loadManifest();
});

onBeforeUnmount(() => {
  activeController?.abort();
});
</script>

<template>
  <section class="desktop-dl" :aria-label="zh ? '最新桌面端下载' : 'Latest desktop downloads'">
    <div v-if="status === 'loading'" class="desktop-dl-status">
      <span>{{ zh ? '正在获取最新桌面测试版安装包…' : 'Fetching the latest desktop test build…' }}</span>
      <a :href="GITHUB_RELEASES" target="_blank" rel="noopener">{{ zh ? '或前往 GitHub Releases' : 'or open GitHub Releases' }}</a>
    </div>

    <div v-else-if="status === 'ready' && manifest" class="desktop-dl-panel">
      <div class="desktop-dl-head">
        <div class="desktop-dl-meta">
          <span class="desktop-dl-version">pi v{{ manifest.version }} · desktop {{ manifest.build }}</span>
          <span class="desktop-dl-pill">{{ zh ? '直连镜像 · 无需代理' : 'Direct CDN mirror' }}</span>
          <span class="desktop-dl-pill muted">{{ zh ? '未签名测试版' : 'Unsigned test build' }}</span>
        </div>
        <div class="desktop-dl-head-links">
          <a :href="checksumsMirrorUrl" target="_blank" rel="noopener">SHA256SUMS</a>
          <span aria-hidden="true">·</span>
          <a :href="githubReleaseUrl" target="_blank" rel="noopener">{{ zh ? 'GitHub Releases 备用' : 'GitHub Releases' }}</a>
        </div>
      </div>

      <div class="desktop-dl-grid">
        <article
          v-for="item in orderedTargets"
          :key="item.target"
          class="desktop-dl-card"
          :class="{ recommended: detectedTarget === item.target }"
        >
          <div class="desktop-dl-card-top">
            <div>
              <div class="desktop-dl-title">
                <strong>{{ targetMeta[item.target]?.title || item.target }}</strong>
                <span v-if="detectedTarget === item.target" class="desktop-dl-rec">
                  {{ zh ? '当前系统' : 'Your OS' }}
                </span>
              </div>
              <p class="desktop-dl-sub">{{ targetMeta[item.target]?.subtitle || item.asset.name }}</p>
            </div>
            <span class="desktop-dl-size">{{ formatMegabytes(item.asset.bytes) }}</span>
          </div>

          <div class="desktop-dl-file">
            <code>{{ item.asset.name }}</code>
          </div>

          <div class="desktop-dl-actions">
            <a
              class="desktop-dl-btn primary"
              :href="mirrorAssetUrl(manifest.tag, item.asset.name)"
              rel="noopener"
            >
              {{ zh ? '直接下载' : 'Direct download' }}
            </a>
            <a
              class="desktop-dl-btn secondary"
              :href="githubAssetUrl(manifest.tag, item.asset.name)"
              target="_blank"
              rel="noopener"
            >
              {{ zh ? 'GitHub 备用' : 'GitHub' }}
            </a>
            <button
              type="button"
              class="desktop-dl-sha"
              :title="item.asset.sha256"
              @click="copySha(item.asset.sha256)"
            >
              {{ copiedSha === item.asset.sha256 ? (zh ? '已复制 SHA256' : 'SHA256 copied') : `SHA256 ${item.asset.sha256.slice(0, 8)}…` }}
            </button>
          </div>
        </article>
      </div>
    </div>

    <div v-else class="desktop-dl-fallback">
      <div class="desktop-dl-fallback-text">
        <strong>{{ zh ? '直连下载镜像暂不可用' : 'Direct download mirror is currently unavailable' }}</strong>
        <p>
          {{
            zh
              ? '请点击下方按钮前往 GitHub Releases 下载最新 desktop-v… 预发布版，或稍后重试。'
              : 'Download the newest desktop-v… pre-release from GitHub Releases below, or retry.'
          }}
        </p>
      </div>
      <div class="desktop-dl-fallback-actions">
        <a class="desktop-dl-btn primary" :href="GITHUB_RELEASES" target="_blank" rel="noopener">
          {{ zh ? '前往 GitHub Releases' : 'Open GitHub Releases' }}
        </a>
        <button type="button" class="desktop-dl-btn secondary" @click="loadManifest">
          {{ zh ? '重试镜像' : 'Retry mirror' }}
        </button>
      </div>
    </div>
  </section>
</template>

<style scoped>
.desktop-dl {
  margin: 20px 0 24px;
}

.desktop-dl-status,
.desktop-dl-fallback,
.desktop-dl-panel {
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
}

.desktop-dl-status {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 16px 18px;
  font-size: 14px;
  color: var(--vp-c-text-2);
}

.desktop-dl-panel {
  padding: 18px;
}

.desktop-dl-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 14px;
  margin-bottom: 16px;
  border-bottom: 1px solid var(--vp-c-divider);
}

.desktop-dl-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.desktop-dl-version {
  font-weight: 600;
  font-size: 15px;
  color: var(--vp-c-text-1);
}

.desktop-dl-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}

.desktop-dl-pill.muted {
  color: var(--vp-c-text-2);
  background: var(--vp-c-default-soft);
}

.desktop-dl-head-links {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--vp-c-text-2);
}

.desktop-dl-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
}

@media (max-width: 680px) {
  .desktop-dl-grid {
    grid-template-columns: 1fr;
  }
}

.desktop-dl-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 14px 15px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 10px;
  background: var(--vp-c-bg);
}

.desktop-dl-card.recommended {
  border-color: var(--vp-c-brand-1);
  box-shadow: 0 0 0 1px var(--vp-c-brand-soft);
}

.desktop-dl-card-top {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
}

.desktop-dl-title {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  font-size: 14px;
  color: var(--vp-c-text-1);
}

.desktop-dl-rec {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 600;
  color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}

.desktop-dl-sub {
  margin: 2px 0 0;
  font-size: 12px;
  color: var(--vp-c-text-2);
  line-height: 1.4;
}

.desktop-dl-size {
  flex-shrink: 0;
  font-size: 12px;
  font-weight: 500;
  color: var(--vp-c-text-2);
}

.desktop-dl-file {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.desktop-dl-file code {
  font-size: 12px;
}

.desktop-dl-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: auto;
}

.desktop-dl-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 6px 12px;
  border-radius: 7px;
  font-size: 13px;
  font-weight: 500;
  text-decoration: none !important;
  cursor: pointer;
  transition: opacity 0.15s ease, border-color 0.15s ease;
}

.desktop-dl-btn.primary {
  background: var(--vp-c-brand-1);
  color: #ffffff !important;
  border: 1px solid transparent;
}

.dark .desktop-dl-btn.primary {
  color: #070a14 !important;
}

.desktop-dl-btn.primary:hover {
  opacity: 0.9;
}

.desktop-dl-btn.secondary {
  background: transparent;
  color: var(--vp-c-text-1) !important;
  border: 1px solid var(--vp-c-divider);
}

.desktop-dl-btn.secondary:hover {
  border-color: var(--vp-c-brand-1);
}

.desktop-dl-sha {
  margin-left: auto;
  padding: 4px 6px;
  border: 0;
  background: transparent;
  color: var(--vp-c-text-2);
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  cursor: pointer;
}

.desktop-dl-sha:hover {
  color: var(--vp-c-brand-1);
}

.desktop-dl-fallback {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 16px 18px;
}

.desktop-dl-fallback-text p {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--vp-c-text-2);
}

.desktop-dl-fallback-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}
</style>
