<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useData, withBase } from 'vitepress';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));
const p = computed(() => (zh.value ? '/zh' : ''));
const dir = computed(() => (zh.value ? '/images/zh/' : '/images/'));
const href = (path: string) => withBase(`${p.value}${path}`);

interface SpotlightCard {
  id: string;
  tag: string;
  title: string;
  text: string;
  image: string;
  file?: string;
  link: string;
  linkText: string;
  span: 'wide' | 'tall' | 'third';
}

const spotlights = computed<SpotlightCard[]>(() => (zh.value
  ? [
      {
        id: 'stage-3d-interact',
        tag: '3D Stage · PBR 超跑展厅',
        title: '影棚级 PBR 材质与真实铰链交互，车门与矩阵车灯一键开关',
        text: '内置《掌心的光》与 GT Concept 超跑 PBR 展厅双示例。锁定手调 3/4 机位后，Agent 只调你放行的灯光与参数，绝不打乱构图。',
        image: 'stage-3d-interact.thumb',
        link: '/3d',
        linkText: '查看 3D 舞台指南',
        span: 'wide',
      },
      {
        id: 'video-pipeline',
        tag: 'OpenFilm Studio',
        title: '3D 片段直通多轨剪辑，锁定音轨调字幕',
        text: '在 V1 拼装真实素材，V2 叠加透明标题与包装，A1 锁定配乐——边看时间轴预览边通过悬浮对话微调节奏。',
        image: 'video-studio.thumb',
        link: '/video',
        linkText: '查看视频指南',
        span: 'tall',
      },
      {
        id: 'openpencil-ui',
        tag: 'OpenPencil',
        title: '直接设计可交付的品牌官网与响应式移动端',
        text: '真实多画板矢量设计、图层树与 Agent 修订护栏；Agent 批量搭建，手工微调随时一键撤销。',
        image: 'openpencil.thumb',
        file: '/images/openpencil.thumb.webp',
        link: '/design',
        linkText: '查看设计指南',
        span: 'third',
      },
      {
        id: 'sheets-model',
        tag: 'Sheets · Univer',
        title: '实时 Excel 公式 + 冲突审阅弹框保护',
        text: '多工作表自动联动公式，你手动修改过的假设单元格自动加锁保护，冲突以居中弹框逐项审阅，不挤占表格画布。',
        image: 'sheets-conflict.thumb',
        link: '/sheets',
        linkText: '查看表格指南',
        span: 'third',
      },
      {
        id: 'excalidraw-arch',
        tag: 'Excalidraw',
        title: '四区域系统架构图与 CAS 防覆盖闭环',
        text: '让 Agent 梳理系统边界与时序流转，自己拖顺连线后继续对话迭代，架构图始终可控。',
        image: 'diagram-editor.thumb',
        link: '/diagrams',
        linkText: '查看图表指南',
        span: 'third',
      },
    ]
  : [
      {
        id: 'stage-3d-interact',
        tag: '3D Stage · PBR Supercar Studio',
        title: 'Studio-grade clearcoat PBR with real door-hinge interactions',
        text: 'Ships with Light in the Palm and a GT Concept Coupe PBR showroom. Swing doors open, ignite headlights, and lock your 3/4 camera against overwrites.',
        image: 'stage-3d-interact.thumb',
        link: '/3d',
        linkText: 'Read 3D Stage guide',
        span: 'wide',
      },
      {
        id: 'video-pipeline',
        tag: 'OpenFilm Studio',
        title: 'Cut 3D renders on a real multi-track timeline',
        text: 'Combine V1 clips, V2 transparent overlays, and locked A1 audio while steering pacing and copy from floating chat.',
        image: 'video-studio.thumb',
        link: '/video',
        linkText: 'Read Video guide',
        span: 'tall',
      },
      {
        id: 'openpencil-ui',
        tag: 'OpenPencil',
        title: 'Design real flagship websites & responsive mobile UI',
        text: 'Vector artboards, layer hierarchies, and Agent access guardrails—Agent drafts fast, you refine pixels with instant Undo.',
        image: 'openpencil.thumb',
        file: '/images/openpencil.thumb.webp',
        link: '/design',
        linkText: 'Read Design guide',
        span: 'third',
      },
      {
        id: 'sheets-model',
        tag: 'Sheets · Univer',
        title: 'Live Excel formulas with conflict review modal',
        text: 'Multi-sheet models recalculate live while hand-edited cells stay protected behind a focused conflict modal without crowding the grid.',
        image: 'sheets-conflict.thumb',
        link: '/sheets',
        linkText: 'Read Sheets guide',
        span: 'third',
      },
      {
        id: 'excalidraw-arch',
        tag: 'Excalidraw',
        title: 'Multi-zone architecture diagrams with CAS guards',
        text: 'Draft system diagrams with your Agent and hand-tune spacing without losing manual layout work.',
        image: 'diagram-editor.thumb',
        link: '/diagrams',
        linkText: 'Read Diagrams guide',
        span: 'third',
      },
    ]));

type WorkbenchTab = { id: string; label: string; image: string; title: string; text: string; link: string };
const workbenchTabs = computed<WorkbenchTab[]>(() => (zh.value
  ? [
      { id: 'conversation', label: '对话工作台', image: 'conversation', title: '44px 无边框一体工作台', text: '单行融合顶栏收拢对话/轨迹切换与 /tree 入口，流式回复与工具调用卡片清晰呈现。', link: '/conversation' },
      { id: 'tree', label: '/tree 分支', image: 'session-tree', title: '原生 /tree 对话分支导航', text: '可视化浏览完整对话树、打书签标签、回溯编辑提示词并分叉探索不同方案。', link: '/sessions' },
      { id: 'files', label: '本地文件', image: 'files-preview', title: '全屏浏览与编辑本地源码', text: '快速全文检索与编辑本地项目文件，右下角悬浮对话随时让 Agent 补齐改动。', link: '/workspace-tools' },
      { id: 'git', label: 'Git 差异', image: 'git-diff', title: '逐行审阅差异并分文件暂存', text: '在提交前逐行核对 Agent 改动，按文件暂存并在悬浮输入条直接核验提交说明。', link: '/workspace-tools' },
      { id: 'terminal', label: '真实终端', image: 'terminal', title: '内置真实 PTY 终端与命令确认', text: '运行项目自己的构建与测试命令，在悬浮窗里把终端结果直接交回 Agent 继续排障。', link: '/workspace-tools' },
      { id: 'trajectory', label: '轮次轨迹', image: 'trajectory', title: '每一次工具调用与 Token 耗时一目了然', text: '按轮次完整回放工具参数、执行耗时与 Token 消耗，Agent 做了什么完全透明。', link: '/conversation' },
    ]
  : [
      { id: 'conversation', label: 'Conversation', image: 'conversation', title: 'Unified 44px borderless workbench', text: 'A single top bar brings Chat/Trajectory and /tree together with streaming replies and structured tool cards.', link: '/conversation' },
      { id: 'tree', label: '/tree branches', image: 'session-tree', title: 'Native /tree branch navigation', text: 'Browse the full session tree, bookmark milestones, rewind prompts, and fork alternate paths safely.', link: '/sessions' },
      { id: 'files', label: 'Files', image: 'files-preview', title: 'Fullscreen local file editor', text: 'Search and edit local project files fullscreen while steering your Agent from the floating corner.', link: '/workspace-tools' },
      { id: 'git', label: 'Git diff', image: 'git-diff', title: 'Line-by-line diff review & staging', text: 'Inspect Agent changes line by line, stage individual files, and verify commit messages before pushing.', link: '/workspace-tools' },
      { id: 'terminal', label: 'Terminal', image: 'terminal', title: 'Real PTY terminal beside your Agent', text: 'Run your project’s real test and build commands and hand output straight back to your Agent.', link: '/workspace-tools' },
      { id: 'trajectory', label: 'Trajectory', image: 'trajectory', title: 'Transparent turn-by-turn audit trail', text: 'Inspect every tool call, payload, duration, and token count so agent work is never a black box.', link: '/conversation' },
    ]));

const wbSrc = (tab: WorkbenchTab) => withBase(`${dir.value}${tab.image}.webp`);

const activeWb = ref('conversation');
const currentWb = computed(() => workbenchTabs.value.find((t) => t.id === activeWb.value) ?? workbenchTabs.value[0]);
const targetWbSrc = computed(() => wbSrc(currentWb.value));

const renderedWbSrc = ref(targetWbSrc.value);
const renderedWbAlt = ref(`${currentWb.value.label}: ${currentWb.value.title}`);
const isSwitchingWb = ref(false);
const wbPreloadCache = new Map<string, Promise<void>>();
let wbSwitchToken = 0;

function warmWbImage(url: string): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  const cached = wbPreloadCache.get(url);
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
  wbPreloadCache.set(url, task);
  return task;
}

watch(targetWbSrc, (nextUrl) => {
  const nextAlt = `${currentWb.value.label}: ${currentWb.value.title}`;
  if (typeof window === 'undefined' || nextUrl === renderedWbSrc.value) {
    renderedWbSrc.value = nextUrl;
    renderedWbAlt.value = nextAlt;
    isSwitchingWb.value = false;
    return;
  }
  const token = ++wbSwitchToken;
  isSwitchingWb.value = true;
  void warmWbImage(nextUrl).then(() => {
    if (token !== wbSwitchToken) return;
    renderedWbSrc.value = nextUrl;
    renderedWbAlt.value = nextAlt;
    isSwitchingWb.value = false;
  });
});
</script>

<template>
  <section class="home-bento home-reveal" :aria-label="zh ? '官方插件深度能力' : 'Official plugin capabilities'">
    <div class="home-section-head">
      <h2>{{ zh ? '五大官方插件，全部真实可编辑' : 'Five official studios. Every canvas stays yours.' }}</h2>
      <p class="home-lead">
        {{ zh
          ? '不是一次性生成的静态截图——每一帧 3D、每一条轨道、每一个组件、每一格公式都能直接动手精修，再让 Agent 接着推进。'
          : 'Not one-shot dead outputs. Every 3D rig, video track, UI layer, diagram node, and formula cell stays editable by hand alongside your Agent.' }}
      </p>
    </div>

    <div class="bento-grid">
      <a
        v-for="item in spotlights"
        :key="item.id"
        class="bento-card"
        :class="`span-${item.span}`"
        :href="href(item.link)"
      >
        <div class="bento-media">
          <img
            :src="withBase(item.file ?? `${dir}${item.image}.webp`)"
            :alt="item.title"
            width="960"
            height="573"
            loading="lazy"
            decoding="async"
          />
        </div>
        <div class="bento-body">
          <span class="bento-tag">{{ item.tag }}</span>
          <h3>{{ item.title }}</h3>
          <p>{{ item.text }}</p>
          <span class="bento-link">{{ item.linkText }} →</span>
        </div>
      </a>
    </div>
  </section>

  <section class="home-showcase home-reveal" :aria-label="zh ? '内置工程工作台' : 'Built-in engineering workbench'">
    <div class="home-section-head">
      <h2>{{ zh ? '从创作画布到代码、Git 与真实终端，全在同一个窗口' : 'Creative canvases beside Files, Git, Terminal, and /tree' }}</h2>
      <p class="home-lead">
        {{ zh
          ? '不必在十几个工具之间切来切去——原生文件编辑器、逐行 Git 暂存、PTY 终端与轮次轨迹全部开箱内置。'
          : 'No jumping between ten apps. Local files, line-level Git staging, a real PTY terminal, and full execution trajectories ship built in.' }}
      </p>
    </div>

    <div class="home-tabs" role="tablist">
      <button
        v-for="tab in workbenchTabs"
        :key="tab.id"
        type="button"
        role="tab"
        :aria-selected="tab.id === activeWb"
        :class="{ on: tab.id === activeWb }"
        @click="activeWb = tab.id"
        @pointerenter="warmWbImage(wbSrc(tab))"
        @focus="warmWbImage(wbSrc(tab))"
      >
        {{ tab.label }}
      </button>
    </div>

    <figure class="home-window" :class="{ switching: isSwitchingWb }">
      <div class="home-window-bar" aria-hidden="true">
        <i></i><i></i><i></i>
        <span>pi-webapp · {{ currentWb.label }}</span>
      </div>
      <div class="home-window-stage">
        <div v-if="isSwitchingWb" class="studio-loading-bar" aria-hidden="true"></div>
        <img
          :src="renderedWbSrc"
          :alt="renderedWbAlt"
          width="1800"
          height="1075"
          loading="lazy"
          decoding="async"
        />
      </div>
    </figure>
    <p class="home-caption">
      <strong>{{ currentWb.title }}</strong>
      {{ currentWb.text }}
      <a :href="href(currentWb.link)">{{ zh ? '查看文档 →' : 'Read docs →' }}</a>
    </p>
  </section>
</template>
