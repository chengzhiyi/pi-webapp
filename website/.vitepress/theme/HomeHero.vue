<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useData } from 'vitepress';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));

const titleLead = computed(() => (zh.value ? '你负责创意，' : 'You bring the craft.'));
const titleAccent = computed(() => (zh.value ? 'Agent 负责落地。' : 'Your Agent does the work.'));
const prefix = computed(() => (zh.value ? '让专属 Agent 直接' : 'Let your personal Agent '));
const meta = computed(() => (zh.value
  ? '开源、本地优先的个人可定制 Agent 工作台——自带任意模型，用真实可编辑插件协同创作与研发。'
  : 'An open-source, local-first personal Agent workbench. Pair your own models with real interactive studios—manual edits never overwritten.'));

const phrases = computed(() => (zh.value
  ? [
      '导演 Three.js 3D 动画舞台',
      '设计 OpenPencil 桌面与移动界面',
      '剪辑多轨 OpenFilm 短片',
      '建模实时公式 Sheets 电子表格',
      '共创无损 Markdown 协作文档 Docs',
      '绘制 Excalidraw 系统架构图',
      '编写代码、跑终端与审阅 Git',
    ]
  : [
      'direct Three.js 3D stages',
      'design UI in OpenPencil',
      'cut multi-track OpenFilm videos',
      'model live formulas in Sheets',
      'co-author Markdown in Docs',
      'sketch Excalidraw architectures',
      'write code, run tests & review Git',
    ]));

// SSR renders the complete first phrase so there is no empty flash before hydration.
const displayed = ref(phrases.value[0]);
const phase = ref<'hold' | 'typing' | 'deleting'>('hold');

let alive = true;
let runId = 0;
let timer: ReturnType<typeof setTimeout> | undefined;

const clearTimer = () => {
  if (timer !== undefined) {
    clearTimeout(timer);
    timer = undefined;
  }
};

const sleep = (ms: number) => new Promise<void>((resolve) => {
  clearTimer();
  timer = setTimeout(() => {
    timer = undefined;
    resolve();
  }, ms);
});

async function loop(id: number) {
  const list = phrases.value;
  let index = 0;
  displayed.value = list[0];
  phase.value = 'hold';

  await sleep(2400);
  if (!alive || id !== runId) return;

  while (alive && id === runId) {
    phase.value = 'deleting';
    const current = Array.from(displayed.value);
    for (let i = current.length - 1; i >= 0; i--) {
      displayed.value = current.slice(0, i).join('');
      await sleep(zh.value ? 34 : 20);
      if (!alive || id !== runId) return;
    }

    phase.value = 'hold';
    await sleep(240);
    if (!alive || id !== runId) return;

    index = (index + 1) % list.length;
    const next = Array.from(list[index]);
    phase.value = 'typing';
    for (let i = 1; i <= next.length; i++) {
      const ch = next[i - 1];
      displayed.value = next.slice(0, i).join('');
      const base = zh.value ? 82 : 40;
      const pause = ch === ' ' || ch === '&' ? 24 : (i * 17) % 22;
      await sleep(base + pause);
      if (!alive || id !== runId) return;
    }

    phase.value = 'hold';
    await sleep(2400);
    if (!alive || id !== runId) return;
  }
}

function start() {
  runId++;
  clearTimer();
  displayed.value = phrases.value[0];
  phase.value = 'hold';
  if (typeof window === 'undefined') return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  if (document.hidden) return;
  void loop(runId);
}

const onVisibility = () => {
  if (document.hidden) {
    runId++;
    clearTimer();
  } else {
    start();
  }
};

onMounted(() => {
  start();
  document.addEventListener('visibilitychange', onVisibility);
});

watch(zh, () => {
  start();
});

onBeforeUnmount(() => {
  alive = false;
  runId++;
  clearTimer();
  document.removeEventListener('visibilitychange', onVisibility);
});
</script>

<template>
  <div class="home-hero-copy">
    <h1 class="home-hero-title">
      <span>{{ titleLead }}</span><br v-if="!zh" class="home-hero-br" /><span class="home-hero-accent">{{ titleAccent }}</span>
    </h1>
    <p class="home-hero-type" :aria-label="`${prefix}${phrases[0]}`">
      <span class="home-type-prefix">{{ prefix }}</span>
      <span class="home-type-dynamic">
        <span class="home-type-text">{{ displayed }}</span>
        <span class="home-type-caret" :class="{ blink: phase === 'hold' }" aria-hidden="true"></span>
      </span>
    </p>
    <p class="home-hero-meta">{{ meta }}</p>
  </div>
</template>
