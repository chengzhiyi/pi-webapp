<script setup lang="ts">
import { computed, ref } from 'vue';
import { useData, withBase } from 'vitepress';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));
const href = (path: string) => withBase(`${zh.value ? '/zh' : ''}${path}`);
const copied = ref(false);
const command = 'npx pi-webapp';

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
      <a class="home-btn primary" :href="href('/getting-started')">{{ zh ? '快速开始' : 'Get started' }}</a>
      <a class="home-btn secondary" :href="href('/desktop')">{{ zh ? '下载桌面版' : 'Desktop app' }}</a>
      <div class="home-install-box">
        <span class="home-install-prompt" aria-hidden="true">$</span>
        <code>{{ command }}</code>
        <button type="button" :aria-label="zh ? '复制命令' : 'Copy command'" @click="copy">
          <svg v-if="!copied" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2.5"/><path d="M5 15V6.5A2.5 2.5 0 0 1 7.5 4H15"/></svg>
          <svg v-else viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>
          <span>{{ copied ? (zh ? '已复制' : 'Copied') : (zh ? '复制' : 'Copy') }}</span>
        </button>
      </div>
    </div>
  </div>
</template>
