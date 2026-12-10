<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useData } from 'vitepress';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));

const title = computed(() => (zh.value ? 'Pi 本地智能体工作台' : 'The local workbench for Pi'));
const prefix = computed(() => (zh.value ? '让智能体直接' : 'Let your agent '));
const meta = computed(() => (zh.value
  ? '浏览器与原生桌面端 · 本地运行 · 自带任意模型'
  : 'Browser & native desktop · Local-first · Bring your own models'));

const phrases = computed(() => (zh.value
  ? [
      '编写代码与审阅 Git',
      '设计 OpenPencil 界面',
      '绘制 Excalidraw 架构图',
      '创作 OpenFilm 视频',
      '运行真实终端与测试',
    ]
  : [
      'write code & review Git diffs',
      'design UI in OpenPencil',
      'sketch Excalidraw diagrams',
      'direct OpenFilm videos',
      'run real terminals & tests',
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

  // Hold the initial SSR phrase briefly before beginning the cycle.
  await sleep(2200);
  if (!alive || id !== runId) return;

  while (alive && id === runId) {
    // Delete current phrase quickly with crisp cadence.
    phase.value = 'deleting';
    const current = Array.from(displayed.value);
    for (let i = current.length - 1; i >= 0; i--) {
      displayed.value = current.slice(0, i).join('');
      await sleep(zh.value ? 36 : 22);
      if (!alive || id !== runId) return;
    }

    phase.value = 'hold';
    await sleep(260);
    if (!alive || id !== runId) return;

    // Type next phrase with subtle organic per-character rhythm.
    index = (index + 1) % list.length;
    const next = Array.from(list[index]);
    phase.value = 'typing';
    for (let i = 1; i <= next.length; i++) {
      const ch = next[i - 1];
      displayed.value = next.slice(0, i).join('');
      const base = zh.value ? 88 : 44;
      const pause = ch === ' ' || ch === '&' ? 28 : (i * 17) % 24;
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
    <h1 class="home-hero-title">{{ title }}</h1>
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
