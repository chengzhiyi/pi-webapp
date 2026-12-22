<script setup lang="ts">
import { computed } from 'vue';
import { useData, withBase } from 'vitepress';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));
const p = computed(() => (zh.value ? '/zh' : ''));
const href = (path: string) => withBase(`${p.value}${path}`);

const ways = computed(() => zh.value
  ? [
      { name: '原生桌面应用', code: 'pi.app / .exe / .AppImage', text: '自带 Node.js 与 Pi 运行时，双击即开，独立窗口运行并内置网页预览与直连镜像下载。', link: '/desktop', cta: '下载桌面版' },
      { name: '命令行 Web 启动器', code: 'npx pi-webapp', text: '一条命令在浏览器启动，后台常驻服务，关掉终端和标签页会话也不会中断。', link: '/getting-started', cta: '30 秒快速开始' },
      { name: '从 Pi 终端接入', code: '/web', text: '已经在用 Pi 的终端界面？直接输入 /web 在浏览器里无缝接管同一个会话。', link: '/use-from-pi', cta: '了解如何接入' },
    ]
  : [
      { name: 'Native desktop app', code: 'pi.app / .exe / .AppImage', text: 'Bundles Node.js and Pi out of the box—open a dedicated window with built-in Web Preview and fast CDN downloads.', link: '/desktop', cta: 'Download desktop' },
      { name: 'Web launcher', code: 'npx pi-webapp', text: 'Launch in your browser with one command. Runs as a background service even when you close the tab.', link: '/getting-started', cta: 'Quick start' },
      { name: 'Inside Pi CLI', code: '/web', text: 'Already working in Pi’s terminal interface? Type /web to open the exact same live session in the workbench.', link: '/use-from-pi', cta: 'How it works' },
    ]);

const facts = computed(() => zh.value
  ? [
      { k: '127.0.0.1', v: '仅监听本机回环地址' },
      { k: '访问令牌', v: '每个请求严格校验' },
      { k: '默认零遥测', v: '错误上报需手动开启' },
      { k: 'MIT 开源', v: '代码透明、无云锁定' },
    ]
  : [
      { k: '127.0.0.1', v: 'Listens on localhost only' },
      { k: 'Access token', v: 'Verified on every request' },
      { k: 'Zero telemetry', v: 'Error reporting is opt-in' },
      { k: 'MIT License', v: 'Open source, zero lock-in' },
    ]);
</script>

<template>
  <section class="home-ways home-reveal">
    <div class="home-section-head">
      <h2>{{ zh ? '三种方式，马上上手' : 'Three ways to start right now' }}</h2>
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
      {{ zh ? '智能体和终端以你自己的用户权限运行，并非系统级沙箱。' : 'The agent and terminal run with your own permissions; this is not an OS sandbox.' }}
      <a :href="href('/security')">{{ zh ? '阅读安全与隐私 →' : 'Read Security and privacy →' }}</a>
    </p>
  </section>
</template>
