<script setup lang="ts">
import { computed, ref } from 'vue';
import { useData, withBase } from 'vitepress';
import { useDesktopRelease, type DesktopTargetId } from './useDesktopRelease';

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

const sourceNote = computed(() => (source.value === 'mirror' ? (zh.value ? '直连镜像' : 'Direct CDN') : 'GitHub Releases'));

async function copy() {
  try {
    await navigator.clipboard.writeText(command);
    copied.value = true;
    setTimeout(() => (copied.value = false), 1600);
  } catch { /* Clipboard unavailable */ }
}
</script>

<template>
  <section class="home-cta home-reveal">
    <div class="home-cta-panel">
      <h2>{{ zh ? '现在就把你的个人 Agent 工作台装进本机' : 'Put your personal Agent workbench on your machine' }}</h2>
      <p class="home-lead">
        {{ zh
          ? '免费开源、30 秒启动。先装桌面端，或在终端直接跑一条命令，随时按需加装 3D、设计、视频、图表、表格与文档插件。'
          : 'Free, open-source, and running in 30 seconds. Install the desktop app or run one command—then add 3D, Design, Video, Diagrams, Sheets, and Docs whenever you need them.' }}
      </p>
      <div class="home-cta-primary-row">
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
        </a>
        <div class="home-install-box home-cta-cmd-box">
          <span class="home-install-prompt" aria-hidden="true">$</span>
          <code>{{ command }}</code>
          <button type="button" :class="{ copied }" :aria-label="zh ? '复制命令' : 'Copy command'" @click="copy">
            <svg v-if="!copied" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H15"/></svg>
            <svg v-else viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>
            <span>{{ copied ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy') }}</span>
          </button>
        </div>
      </div>
      <p class="home-cta-meta">
        <span>pi v{{ manifest.version }} (build {{ manifest.build }}) · {{ zh ? '未签名测试版' : 'Unsigned test build' }} · {{ sourceNote }}</span>
        <span aria-hidden="true">·</span>
        <a :href="href('/desktop')">{{ zh ? '全部平台' : 'All platforms' }}</a>
        <span aria-hidden="true">·</span>
        <a :href="href('/getting-started')">{{ zh ? '快速开始' : 'Quick start' }}</a>
        <span aria-hidden="true">·</span>
        <a :href="href('/changelog')">{{ zh ? '更新日志' : 'Changelog' }}</a>
      </p>
    </div>
  </section>
</template>
