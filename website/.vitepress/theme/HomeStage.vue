<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useData, withBase } from 'vitepress';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));
const p = computed(() => (zh.value ? '/zh' : ''));
const imgDir = computed(() => (zh.value ? '/images/zh/' : '/images/'));
const href = (path: string) => withBase(`${p.value}${path}`);

interface StudioSlide {
  id: '3d' | 'design' | 'video' | 'diagrams' | 'sheets';
  label: string;
  windowTitle: string;
  image: string;
  file?: string;
  accent: string;
  prompt: string;
  summary: string;
  link: string;
  linkText: string;
  icon: string;
}

const slides = computed<StudioSlide[]>(() => (zh.value
  ? [
      {
        id: '3d',
        label: '3D 舞台',
        windowTitle: '3D Stage · 《掌心的光》128 对象 · 98 条关键帧轨道',
        image: 'stage-3d',
        accent: 'indigo',
        prompt: '加载《掌心的光》4 个 GLB 角色，调好午夜冷暖光与关键帧动画并输出分镜。',
        summary: '内置 Three.js 实时舞台：导入 GLB/OBJ/STL、摆姿与交互触发、锁定镜头并导出高清图或 MP4。',
        link: '/3d',
        linkText: '了解 3D Stage',
        icon: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zm0 9l8-4.5M12 12v9M12 12L4 7.5',
      },
      {
        id: 'design',
        label: 'OpenPencil 设计',
        windowTitle: 'OpenPencil · LUMINA 04 品牌官网（桌面端 + 移动端）',
        image: 'openpencil',
        file: '/images/openpencil.webp',
        accent: 'violet',
        prompt: '设计一套 LUMINA 04 奢华声学硬件发布官网（1280×840）与同步响应式移动端落地页。',
        summary: '原生矢量画布、图层树与组件变体：Agent 批量搭建，你随时手工微调，一键撤销无顾虑。',
        link: '/design',
        linkText: '了解 OpenPencil',
        icon: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
      },
      {
        id: 'video',
        label: 'Video 剪辑',
        windowTitle: 'OpenFilm Studio · V2 透明字幕层 + V1 3D 渲染 + A1 音轨',
        image: 'video-studio',
        accent: 'cyan',
        prompt: '把 3D 舞台渲染出的两段短片剪进 V1，叠加 V2 电影片头与下三分之一标题并锁定音轨。',
        summary: '时间轴所见即所得：Agent 生成分镜、字幕与转场，锁定任意音画轨防误改，导出真实 MP4。',
        link: '/video',
        linkText: '了解 Video 剪辑',
        icon: 'M4 6h16v12H4zM8 6v12M16 6v12M4 10h4M16 10h4M4 14h4M16 14h4',
      },
      {
        id: 'diagrams',
        label: 'Excalidraw 图表',
        windowTitle: 'Excalidraw · 四区域本地优先 AI 工作台架构图',
        image: 'diagram-editor',
        accent: 'sky',
        prompt: '画出本地客户端、安全回环服务、插件宿主与模型提供方的四区域架构与 CAS 冲突闭环。',
        summary: '原生 Excalidraw 手绘风架构图与流程图：内置版本冲突守卫，手工拖拽布局永不被覆盖。',
        link: '/diagrams',
        linkText: '了解 Excalidraw',
        icon: 'M4 5h6v6H4zM14 13h6v6h-6zM10 8h5a2 2 0 0 1 2 2v3',
      },
      {
        id: 'sheets',
        label: 'Sheets 表格',
        windowTitle: 'Sheets · Q4 SaaS 营收与单位经济模型（实时公式 + 冲突审阅）',
        image: 'sheets-conflict',
        accent: 'emerald',
        prompt: '整理 Q4 SaaS 营收与单位经济多工作表模型，保留我手动修订的毛利假设并生成导出文件。',
        summary: 'Univer 原生多工作表与实时 Excel 公式：自动保护手改单元格，冲突逐项审阅再采纳。',
        link: '/sheets',
        linkText: '了解 Sheets',
        icon: 'M4 5h16v14H4zM4 10h16M4 15h16M10 5v14',
      },
    ]
  : [
      {
        id: '3d',
        label: '3D Stage',
        windowTitle: '3D Stage · Light in the Palm — 128 objects · 98 keyframe tracks',
        image: 'stage-3d',
        accent: 'indigo',
        prompt: 'Load all 4 GLB characters from Light in the Palm, dial in warm-key / cool-rim lighting, and keyframe the shot.',
        summary: 'Real-time Three.js studio: import GLB/OBJ/STL, pose sub-parts, lock camera & transforms, and export HD stills or MP4 clips.',
        link: '/3d',
        linkText: 'Explore 3D Stage',
        icon: 'M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3zm0 9l8-4.5M12 12v9M12 12L4 7.5',
      },
      {
        id: 'design',
        label: 'OpenPencil',
        windowTitle: 'OpenPencil · LUMINA 04 flagship website (Desktop + Mobile)',
        image: 'openpencil',
        file: '/images/openpencil.webp',
        accent: 'violet',
        prompt: 'Design the LUMINA 04 luxury architectural audio launch site (1280×840) beside a responsive mobile web artboard.',
        summary: 'Native vector frames, layer tree, and component variants—let your Agent draft fast while you polish pixel by pixel with instant Undo.',
        link: '/design',
        linkText: 'Explore OpenPencil',
        icon: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
      },
      {
        id: 'video',
        label: 'Video',
        windowTitle: 'OpenFilm Studio · V2 overlays + V1 3D renders + locked A1 score',
        image: 'video-studio',
        accent: 'cyan',
        prompt: 'Cut our two 3D Stage renders on V1, layer transparent cinema titles on V2, and keep the A1 music bed locked.',
        summary: 'Multi-track timeline with live preview: Agent drafts cuts, captions, and overlays; lock any track and render real MP4 files.',
        link: '/video',
        linkText: 'Explore Video',
        icon: 'M4 6h16v12H4zM8 6v12M16 6v12M4 10h4M16 10h4M4 14h4M16 14h4',
      },
      {
        id: 'diagrams',
        label: 'Excalidraw',
        windowTitle: 'Excalidraw · 4-zone local-first AI workbench architecture',
        image: 'diagram-editor',
        accent: 'sky',
        prompt: 'Map the 4-zone local-first architecture across browser client, loopback service, plugin host, and model providers with CAS guards.',
        summary: 'Native Excalidraw canvases with optimistic conflict review—rearrange nodes by hand without your Agent clobbering your layout.',
        link: '/diagrams',
        linkText: 'Explore Excalidraw',
        icon: 'M4 5h6v6H4zM14 13h6v6h-6zM10 8h5a2 2 0 0 1 2 2v3',
      },
      {
        id: 'sheets',
        label: 'Sheets',
        windowTitle: 'Sheets · Q4 SaaS Revenue & Unit Economics (live formulas + conflict review)',
        image: 'sheets-conflict',
        accent: 'emerald',
        prompt: 'Build the Q4 SaaS revenue & unit economics workbook with live formulas while flagging any cell I already edited by hand.',
        summary: 'Multi-sheet Univer spreadsheets with real Excel formulas, automatic cell protection, conflict diffing, and clean .xlsx export.',
        link: '/sheets',
        linkText: 'Explore Sheets',
        icon: 'M4 5h16v14H4zM4 10h16M4 15h16M10 5v14',
      },
    ]));

const slideSrc = (slide: StudioSlide) => withBase(slide.file ?? `${imgDir.value}${slide.image}.webp`);

const activeId = ref<StudioSlide['id']>('3d');
const current = computed(() => slides.value.find((s) => s.id === activeId.value) ?? slides.value[0]);
const targetSrc = computed(() => slideSrc(current.value));

// Keep the last fully decoded image on screen while the next tab decodes so switches never flash black.
const renderedSrc = ref(targetSrc.value);
const renderedAlt = ref(`${current.value.label} — ${current.value.windowTitle}`);
const isSwitching = ref(false);
const preloadCache = new Map<string, Promise<void>>();
let switchToken = 0;
let idleTimer: ReturnType<typeof setTimeout> | undefined;

function warmImage(url: string): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  const cached = preloadCache.get(url);
  if (cached) return cached;
  const task = new Promise<void>((resolve) => {
    const img = new Image();
    img.decoding = 'async';
    img.src = url;
    if (typeof img.decode === 'function') {
      img.decode().then(() => resolve(), () => resolve());
    } else {
      img.onload = () => resolve();
      img.onerror = () => resolve();
    }
  });
  preloadCache.set(url, task);
  return task;
}

watch(targetSrc, (nextUrl) => {
  const nextAlt = `${current.value.label} — ${current.value.windowTitle}`;
  if (typeof window === 'undefined' || nextUrl === renderedSrc.value) {
    renderedSrc.value = nextUrl;
    renderedAlt.value = nextAlt;
    isSwitching.value = false;
    return;
  }
  const token = ++switchToken;
  isSwitching.value = true;
  void warmImage(nextUrl).then(() => {
    if (token !== switchToken) return;
    renderedSrc.value = nextUrl;
    renderedAlt.value = nextAlt;
    isSwitching.value = false;
  });
});

onMounted(() => {
  // Let the initial hero LCP image finish first, then silently warm the remaining 4 compact WebP slides.
  const preloadRest = () => {
    for (const slide of slides.value) {
      if (slide.id !== activeId.value) void warmImage(slideSrc(slide));
    }
  };
  idleTimer = setTimeout(() => {
    const win = window as Window & { requestIdleCallback?: (cb: () => void) => number };
    if (typeof win.requestIdleCallback === 'function') {
      win.requestIdleCallback(preloadRest);
    } else {
      preloadRest();
    }
  }, 450);
});

onBeforeUnmount(() => {
  if (idleTimer !== undefined) clearTimeout(idleTimer);
});

function onKeydown(event: KeyboardEvent) {
  const list = slides.value;
  const idx = list.findIndex((s) => s.id === activeId.value);
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    activeId.value = list[(idx + 1) % list.length].id;
  } else if (event.key === 'ArrowLeft') {
    event.preventDefault();
    activeId.value = list[(idx - 1 + list.length) % list.length].id;
  }
}
</script>

<template>
  <section
    class="home-studio"
    :data-accent="current.accent"
    :aria-label="zh ? '官方交互式插件实拍预览' : 'Interactive official plugins live preview'"
  >
    <div class="studio-dock" role="tablist" @keydown="onKeydown">
      <button
        v-for="slide in slides"
        :key="slide.id"
        type="button"
        role="tab"
        :aria-selected="slide.id === activeId"
        :class="{ on: slide.id === activeId }"
        @click="activeId = slide.id"
        @pointerenter="warmImage(slideSrc(slide))"
        @focus="warmImage(slideSrc(slide))"
      >
        <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path :d="slide.icon" />
        </svg>
        <span>{{ slide.label }}</span>
      </button>
    </div>

    <div class="studio-frame">
      <div class="studio-bar">
        <div class="studio-lights" aria-hidden="true"><i></i><i></i><i></i></div>
        <span class="studio-win-title">{{ current.windowTitle }}</span>
        <a class="studio-win-link" :href="href(current.link)">{{ current.linkText }} →</a>
      </div>

      <div class="studio-viewport" :class="{ switching: isSwitching }">
        <div v-if="isSwitching" class="studio-loading-bar" aria-hidden="true"></div>
        <img
          :src="renderedSrc"
          :alt="renderedAlt"
          width="1800"
          height="1075"
          loading="eager"
          fetchpriority="high"
          decoding="async"
        />
      </div>

      <div class="studio-foot">
        <div class="studio-prompt">
          <span class="studio-prompt-tag">{{ zh ? '对话指令' : 'Prompt' }}</span>
          <p>{{ current.prompt }}</p>
        </div>
        <div class="studio-meta">
          <p>{{ current.summary }}</p>
        </div>
      </div>
    </div>
  </section>
</template>
