<script setup lang="ts">
import { computed, ref } from 'vue';
import { useData, withBase } from 'vitepress';
import { formatMegabytes, useDesktopRelease, type DesktopTargetId } from './useDesktopRelease';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));
const href = (path: string) => withBase(`${zh.value ? '/zh' : ''}${path}`);
const copied = ref(false);
const command = 'npx pi-webapp';

const { manifest, source, primaryTarget, primaryDownloadUrl } = useDesktopRelease();

const downloadLabels = computed<Record<DesktopTargetId, string>>(() =>
  zh.value
    ? {
        'mac-arm64': '下载 macOS (Apple 芯片)',
        'mac-x64': '下载 macOS (Intel)',
        'win-x64': '下载 Windows 版',
        'linux-x64': '下载 Linux 版',
      }
    : {
        'mac-arm64': 'Download for macOS (Apple Silicon)',
        'mac-x64': 'Download for macOS (Intel)',
        'win-x64': 'Download for Windows',
        'linux-x64': 'Download for Linux',
      },
);

const primaryHref = computed(() =>
  primaryTarget.value ? primaryDownloadUrl(primaryTarget.value) : href('/desktop'),
);

const primaryLabel = computed(() => {
  const id = primaryTarget.value?.target as DesktopTargetId | undefined;
  if (id && downloadLabels.value[id]) return downloadLabels.value[id];
  return zh.value ? '免费下载桌面版' : 'Download desktop app';
});

const primarySize = computed(() =>
  primaryTarget.value ? formatMegabytes(primaryTarget.value.asset.bytes) : '',
);

const sourceNote = computed(() => {
  if (source.value === 'mirror') return zh.value ? '直连镜像' : 'Direct CDN';
  return 'GitHub Releases';
});

async function copy() {
  try {
    await navigator.clipboard.writeText(command);
    copied.value = true;
    setTimeout(() => (copied.value = false), 1600);
  } catch { /* Clipboard unavailable: the command stays selectable. */ }
}
</script>

<template>
  <div class="home-install">
    <div class="home-action-bar">
      <a
        class="home-btn primary home-btn-download"
        :href="primaryHref"
        :rel="primaryTarget ? 'noopener' : undefined"
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12 3v12" />
          <path d="m7 10 5 5 5-5" />
          <path d="M5 20h14" />
        </svg>
        <span>{{ primaryLabel }}</span>
        <span v-if="primarySize" class="home-btn-size">{{ primarySize }}</span>
      </a>
      <div class="home-install-box">
        <span class="home-install-prompt" aria-hidden="true">$</span>
        <code>{{ command }}</code>
        <button type="button" :class="{ copied }" :aria-label="zh ? '复制命令' : 'Copy command'" @click="copy">
          <svg v-if="!copied" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H15"/></svg>
          <svg v-else viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>
          <span>{{ copied ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy') }}</span>
        </button>
      </div>
      <a class="home-btn secondary" :href="href('/getting-started')">{{ zh ? '快速开始' : 'Get started' }}</a>
    </div>
    <p class="home-download-meta">
      <span>pi v{{ manifest.version }} (build {{ manifest.build }}) · {{ zh ? '未签名测试版' : 'Unsigned test build' }} · {{ sourceNote }} · MIT</span>
      <span class="home-download-sep" aria-hidden="true">·</span>
      <a :href="href('/desktop')">{{ zh ? '全部平台与安装指引 →' : 'All platforms & install guide →' }}</a>
    </p>
  </div>
</template>
