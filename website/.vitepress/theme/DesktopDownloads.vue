<script setup lang="ts">
import { computed, ref } from 'vue';
import { useData } from 'vitepress';
import {
  GITHUB_RELEASES,
  formatMegabytes,
  githubAssetUrl,
  useDesktopRelease,
} from './useDesktopRelease';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));

const {
  manifest,
  source,
  mirrorState,
  detectedTarget,
  orderedTargets,
  primaryTarget,
  primaryDownloadUrl,
  checksumsUrl,
  githubReleaseUrl,
  retryMirror,
} = useDesktopRelease();

const copiedSha = ref<string | null>(null);

const targetMeta = computed<Record<string, { title: string; subtitle: string; ext: string }>>(() =>
  zh.value
    ? {
        'mac-arm64': { title: 'macOS · Apple 芯片', subtitle: 'M1 / M2 / M3 / M4 (.dmg)', ext: '.dmg' },
        'mac-x64': { title: 'macOS · Intel', subtitle: 'Intel Mac (.dmg)', ext: '.dmg' },
        'win-x64': { title: 'Windows · x64', subtitle: '64 位安装程序 (.exe)', ext: '.exe' },
        'linux-x64': { title: 'Linux · x64', subtitle: 'AppImage 便携包 (.AppImage)', ext: '.AppImage' },
      }
    : {
        'mac-arm64': { title: 'macOS · Apple Silicon', subtitle: 'M1 / M2 / M3 / M4 (.dmg)', ext: '.dmg' },
        'mac-x64': { title: 'macOS · Intel', subtitle: 'Intel Mac (.dmg)', ext: '.dmg' },
        'win-x64': { title: 'Windows · x64', subtitle: '64-bit installer (.exe)', ext: '.exe' },
        'linux-x64': { title: 'Linux · x64', subtitle: 'Portable AppImage (.AppImage)', ext: '.AppImage' },
      },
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
</script>

<template>
  <section class="desktop-dl" :aria-label="zh ? '最新桌面端下载' : 'Latest desktop downloads'">
    <div class="desktop-dl-panel">
      <div class="desktop-dl-head">
        <div class="desktop-dl-meta">
          <span class="desktop-dl-version">pi v{{ manifest.version }} · desktop {{ manifest.build }}</span>
          <span v-if="source === 'mirror'" class="desktop-dl-pill">
            {{ zh ? '直连镜像 · 无需代理' : 'Direct CDN mirror' }}
          </span>
          <span v-else-if="mirrorState === 'checking'" class="desktop-dl-pill muted">
            {{ zh ? '正在检测直连镜像…' : 'Checking CDN mirror…' }}
          </span>
          <span v-else class="desktop-dl-pill muted">
            {{ zh ? 'GitHub Releases 直链' : 'GitHub Releases direct' }}
          </span>
          <span class="desktop-dl-pill muted">{{ zh ? '未签名测试版' : 'Unsigned test build' }}</span>
        </div>
        <div class="desktop-dl-head-links">
          <a :href="checksumsUrl" target="_blank" rel="noopener">SHA256SUMS</a>
          <span aria-hidden="true">·</span>
          <a :href="githubReleaseUrl" target="_blank" rel="noopener">
            {{ zh ? 'GitHub Release 说明' : 'GitHub Release' }}
          </a>
        </div>
      </div>

      <div v-if="primaryTarget" class="desktop-dl-hero">
        <div class="desktop-dl-hero-info">
          <div class="desktop-dl-title">
            <span class="desktop-dl-rec">{{ zh ? '当前系统推荐' : 'Recommended for your OS' }}</span>
            <strong>{{ targetMeta[primaryTarget.target]?.title || primaryTarget.target }}</strong>
            <span v-if="formatMegabytes(primaryTarget.asset.bytes)" class="desktop-dl-size">
              {{ formatMegabytes(primaryTarget.asset.bytes) }}
            </span>
          </div>
          <p class="desktop-dl-sub">
            {{ targetMeta[primaryTarget.target]?.subtitle || primaryTarget.asset.name }}
            <span aria-hidden="true"> · </span>
            <code>{{ primaryTarget.asset.name }}</code>
          </p>
        </div>
        <a
          class="desktop-dl-btn primary hero"
          :href="primaryDownloadUrl(primaryTarget)"
          rel="noopener"
        >
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 3v12" />
            <path d="m7 10 5 5 5-5" />
            <path d="M5 20h14" />
          </svg>
          <span>
            {{ zh ? '立即下载' : 'Download' }}
            {{ targetMeta[primaryTarget.target]?.ext || '' }}
          </span>
        </a>
      </div>

      <div v-if="mirrorState === 'unavailable'" class="desktop-dl-notice" role="status">
        <span class="desktop-dl-notice-text">
          {{
            zh
              ? '直连下载镜像暂不可用，下方已自动切换为 GitHub Releases 直链。'
              : 'Direct CDN mirror is currently unavailable. Direct GitHub Releases downloads are active below.'
          }}
        </span>
        <div class="desktop-dl-notice-actions">
          <button type="button" class="desktop-dl-link-btn" @click="retryMirror">
            {{ zh ? '重试镜像' : 'Retry mirror' }}
          </button>
          <span aria-hidden="true">·</span>
          <a :href="GITHUB_RELEASES" target="_blank" rel="noopener">
            {{ zh ? '全部 Releases' : 'All releases' }}
          </a>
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
            <span v-if="formatMegabytes(item.asset.bytes)" class="desktop-dl-size">
              {{ formatMegabytes(item.asset.bytes) }}
            </span>
          </div>

          <div class="desktop-dl-file">
            <code>{{ item.asset.name }}</code>
          </div>

          <div class="desktop-dl-actions">
            <a
              class="desktop-dl-btn primary"
              :href="primaryDownloadUrl(item)"
              rel="noopener"
            >
              {{ zh ? '直接下载' : 'Direct download' }}
            </a>
            <a
              v-if="source === 'mirror'"
              class="desktop-dl-btn secondary"
              :href="githubAssetUrl(manifest.tag, item.asset.name)"
              target="_blank"
              rel="noopener"
            >
              {{ zh ? 'GitHub 备用' : 'GitHub' }}
            </a>
            <button
              v-if="item.asset.sha256"
              type="button"
              class="desktop-dl-sha"
              :title="item.asset.sha256"
              @click="copySha(item.asset.sha256)"
            >
              {{ copiedSha === item.asset.sha256 ? (zh ? '已复制 SHA256' : 'SHA256 copied') : `SHA256 ${item.asset.sha256.slice(0, 8)}…` }}
            </button>
            <a
              v-else
              class="desktop-dl-sha"
              :href="checksumsUrl"
              target="_blank"
              rel="noopener"
            >
              SHA256SUMS
            </a>
          </div>
        </article>
      </div>
    </div>
  </section>
</template>

<style scoped>
.desktop-dl {
  margin: 20px 0 24px;
}

.desktop-dl-panel {
  padding: 18px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 12px;
  background: var(--vp-c-bg-soft);
}

.desktop-dl-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding-bottom: 14px;
  margin-bottom: 14px;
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

.desktop-dl-hero {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 15px 16px;
  margin-bottom: 14px;
  border: 1px solid var(--vp-c-brand-1);
  border-radius: 10px;
  background: var(--vp-c-bg);
  box-shadow: 0 0 0 1px var(--vp-c-brand-soft);
}

.desktop-dl-hero-info {
  min-width: 0;
  flex: 1 1 260px;
}

.desktop-dl-hero-info code {
  font-size: 12px;
  word-break: break-all;
}

.desktop-dl-notice {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 10px 13px;
  margin-bottom: 14px;
  border: 1px solid var(--vp-c-divider);
  border-radius: 8px;
  background: var(--vp-c-bg);
  font-size: 13px;
  color: var(--vp-c-text-2);
}

.desktop-dl-notice-actions {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.desktop-dl-link-btn {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--vp-c-brand-1);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}

.desktop-dl-link-btn:hover {
  text-decoration: underline;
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
  margin: 3px 0 0;
  font-size: 12px;
  color: var(--vp-c-text-2);
  line-height: 1.45;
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
  gap: 6px;
  padding: 6px 12px;
  border-radius: 7px;
  font-size: 13px;
  font-weight: 500;
  text-decoration: none !important;
  cursor: pointer;
  transition: opacity 0.15s ease, border-color 0.15s ease;
}

.desktop-dl-btn.hero {
  padding: 9px 16px;
  font-size: 14px;
  font-weight: 600;
  flex-shrink: 0;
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
  color: var(--vp-c-text-2) !important;
  font-family: var(--vp-font-family-mono);
  font-size: 11px;
  text-decoration: none !important;
  cursor: pointer;
}

.desktop-dl-sha:hover {
  color: var(--vp-c-brand-1) !important;
}
</style>
