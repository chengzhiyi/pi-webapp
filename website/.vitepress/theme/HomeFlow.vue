<script setup lang="ts">
import { computed } from 'vue';
import { useData } from 'vitepress';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));

const nodes = computed(() => zh.value
  ? [
      { id: 'browser', title: '浏览器 / 桌面窗口', sub: '同一个工作台界面', icon: 'M3 5h18v14H3zM3 9h18' },
      { id: 'service', title: '本地服务', sub: '127.0.0.1 · 随机端口 · 访问令牌', icon: 'M4 6h16v5H4zM4 13h16v5H4zM8 8.5h.01M8 15.5h.01' },
      { id: 'pi', title: 'Pi 智能体', sub: '插件 · 工具 · 会话 · 技能', icon: 'M12 3l2.2 5.3L20 9l-4.2 3.9L17 19l-5-2.9L7 19l1.2-6.1L4 9l5.8-.7z' },
      { id: 'model', title: '模型提供方', sub: '你自己选的 API 或本地模型', icon: 'M12 4a8 8 0 100 16 8 8 0 000-16zM4 12h16M12 4c2.5 2.3 3.8 5 3.8 8s-1.3 5.7-3.8 8c-2.5-2.3-3.8-5-3.8-8S9.5 6.3 12 4z' },
    ]
  : [
      { id: 'browser', title: 'Browser or desktop app', sub: 'The same workbench UI', icon: 'M3 5h18v14H3zM3 9h18' },
      { id: 'service', title: 'Local service', sub: '127.0.0.1 · random port · access token', icon: 'M4 6h16v5H4zM4 13h16v5H4zM8 8.5h.01M8 15.5h.01' },
      { id: 'pi', title: 'Pi agent', sub: 'Plugins · tools · sessions · skills', icon: 'M12 3l2.2 5.3L20 9l-4.2 3.9L17 19l-5-2.9L7 19l1.2-6.1L4 9l5.8-.7z' },
      { id: 'model', title: 'Model provider', sub: 'Any API or local model you pick', icon: 'M12 4a8 8 0 100 16 8 8 0 000-16zM4 12h16M12 4c2.5 2.3 3.8 5 3.8 8s-1.3 5.7-3.8 8c-2.5-2.3-3.8-5-3.8-8S9.5 6.3 12 4z' },
    ]);
const links = computed(() => zh.value ? ['本机+令牌', 'RPC', 'HTTPS'] : ['localhost+token', 'RPC', 'HTTPS']);
</script>

<template>
  <section class="home-flow home-reveal" :aria-label="zh ? '架构示意' : 'Architecture'">
    <div class="home-section-head">
      <h2>{{ zh ? '智能体留在你的机器上，只有模型请求会出门' : 'The agent stays on your machine. Only model requests leave.' }}</h2>
      <p class="home-lead">
        {{ zh
          ? '你的代码、3D 模型、设计稿、表格与视频素材全部留在本地磁盘，没有中转云服务，也没有账号绑定。'
          : 'Your code, 3D scenes, designs, spreadsheets, and video footage remain on local disk—no middleman cloud, no account lock-in.' }}
      </p>
    </div>

    <div class="flow">
      <div class="flow-local">
        <span class="flow-tag">{{ zh ? '你的机器' : 'your machine' }}</span>
        <template v-for="(n, i) in nodes.slice(0, 3)" :key="n.id">
          <div class="flow-node">
            <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="n.icon" /></svg>
            <strong>{{ n.title }}</strong>
            <span>{{ n.sub }}</span>
          </div>
          <div class="flow-link" aria-hidden="true"><em>{{ links[i] }}</em><i></i></div>
        </template>
      </div>
      <div class="flow-remote">
        <span class="flow-tag">{{ zh ? '你选的提供方' : 'your provider' }}</span>
        <div class="flow-node">
          <svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="nodes[3].icon" /></svg>
          <strong>{{ nodes[3].title }}</strong>
          <span>{{ nodes[3].sub }}</span>
        </div>
      </div>
    </div>
  </section>
</template>
