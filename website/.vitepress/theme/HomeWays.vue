<script setup lang="ts">
import { computed } from 'vue';
import { useData, withBase } from 'vitepress';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));
const p = computed(() => (zh.value ? '/zh' : ''));
const href = (path: string) => withBase(`${p.value}${path}`);

const ways = computed(() => zh.value
  ? [
      { name: '桌面应用', code: 'pi.app', text: '开箱即用，自带 Node.js 与 Pi 运行时，独立窗口运行并内置网页预览。', link: '/desktop', cta: '下载桌面版' },
      { name: 'Web 启动器', code: 'npx pi-webapp', text: '一条命令在浏览器启动，后台常驻服务，关掉终端和标签页都不会停。', link: '/getting-started', cta: '快速开始' },
      { name: '在 Pi 终端里', code: '/web', text: '已经在用 Pi 的终端界面？在浏览器里直接查看同一个会话。', link: '/use-from-pi', cta: '了解如何使用' },
    ]
  : [
      { name: 'Desktop app', code: 'pi.app', text: 'Ready out of the box with Node.js and Pi bundled, in its own window with Web Preview.', link: '/desktop', cta: 'Download desktop' },
      { name: 'Web launcher', code: 'npx pi-webapp', text: 'One command in your terminal. Runs as a background service even when you close the tab.', link: '/getting-started', cta: 'Quick start' },
      { name: 'Inside Pi', code: '/web', text: 'Already in Pi’s terminal interface? Get a browser view of the same session.', link: '/use-from-pi', cta: 'How it works' },
    ]);

const facts = computed(() => zh.value
  ? [
      { k: '127.0.0.1', v: '只监听本机' },
      { k: '访问令牌', v: '每个请求都要校验' },
      { k: '默认无遥测', v: '错误上报需手动开启' },
      { k: 'MIT', v: '开源许可' },
    ]
  : [
      { k: '127.0.0.1', v: 'Listens on your machine only' },
      { k: 'Access token', v: 'Checked on every request' },
      { k: 'No telemetry', v: 'Error reporting is opt-in' },
      { k: 'MIT', v: 'Open source license' },
    ]);
</script>

<template>
  <section class="home-ways home-reveal">
    <div class="home-section-head">
      <p class="home-eyebrow">{{ zh ? '开始使用' : 'Get started' }}</p>
      <h2>{{ zh ? '选一种适合你的方式' : 'Pick the way that fits you' }}</h2>
    </div>
    <div class="home-ways-grid">
      <a v-for="w in ways" :key="w.name" class="home-way" :href="href(w.link)">
        <span class="home-way-name">{{ w.name }}</span>
        <code>{{ w.code }}</code>
        <span class="home-way-text">{{ w.text }}</span>
        <span class="home-way-cta">{{ w.cta }} →</span>
      </a>
    </div>
  </section>

  <section class="home-trust home-reveal">
    <div class="home-facts">
      <div v-for="f in facts" :key="f.k" class="home-fact">
        <strong>{{ f.k }}</strong>
        <span>{{ f.v }}</span>
      </div>
    </div>
    <p class="home-trust-note">
      {{ zh ? '智能体和终端以你自己的用户权限运行，不是沙箱。' : 'The agent and terminal run with your own permissions; this is not a sandbox.' }}
      <a :href="href('/security')">{{ zh ? '阅读安全与隐私 →' : 'Read Security and privacy →' }}</a>
    </p>
  </section>
</template>
