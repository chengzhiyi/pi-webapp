<script setup lang="ts">
import { computed, ref } from 'vue';
import { useData, withBase } from 'vitepress';

const { lang } = useData();
const zh = computed(() => lang.value.startsWith('zh'));
const dir = computed(() => (zh.value ? '/images/zh/' : '/images/'));

type Tab = { id: string; label: string; image: string; title: string; text: string; file?: string; fresh?: boolean };
const tabs = computed<Tab[]>(() => zh.value
  ? [
      { id: 'diagram', label: '图表', image: 'diagram-editor', title: '全屏原生 Excalidraw 画布 + 悬浮对话', text: '全屏精修三区域系统架构图，同时保留右下角悬浮对话窗与 Agent 实时接力修改。' },
      { id: 'design', label: '设计', image: 'openpencil', file: '/images/openpencil.webp', title: '全屏 OpenPencil 设计画布 + 悬浮对话', text: '全屏呈现多屏界面设计与图层树，撤销提示和悬浮对话窗浮于右上与右下。（截图为英文界面）' },
      { id: 'video', label: '视频', image: 'video-studio', fresh: true, title: '全屏 OpenFilm Studio + 悬浮对话', text: '全屏调试双分镜预览与时间轴轨道，在悬浮对话窗里直接让 Agent 修改节奏、字幕或配乐。' },
      { id: 'conversation', label: '对话', image: 'conversation', title: '44px 无边框一体工作台', text: '单行融合顶栏收拢对话/轨迹切换与 /tree 入口，流式回复与工具调用清晰呈现。' },
      { id: 'tree', label: '分支树', image: 'session-tree', fresh: true, title: '原生 /tree 对话分支导航', text: '可视浏览完整对话树、打书签标签、回溯编辑提示词，并在下方停靠预览 Markdown。' },
      { id: 'files', label: '文件', image: 'files-preview', title: '全屏浏览与编辑本地文件，悬浮对话随时协作', text: '全屏打开本地编辑器与目录树，在右下角悬浮对话窗里直接让 Agent 补充或修改内容。' },
      { id: 'git', label: 'Git', image: 'git-diff', title: '全屏逐行审阅，随时呼出对话检查', text: '全屏查看改动差异并分文件暂存，底部悬浮输入条随时让 Agent 核对改动与提交说明。' },
      { id: 'terminal', label: '终端', image: 'terminal', title: '全屏运行真实终端，悬浮窗直接跟进', text: '运行项目自己的测试命令，在右下角悬浮对话窗里让 Agent 直接根据测试结果继续工作。' },
      { id: 'trajectory', label: '轨迹', image: 'trajectory', title: '清楚地知道发生了什么', text: '按轮次查看每次工具调用的耗时和 token 用量。' },
    ]
  : [
      { id: 'diagram', label: 'Diagrams', image: 'diagram-editor', title: 'Fullscreen Excalidraw canvas with floating chat', text: 'Edit multi-zone architecture diagrams natively in fullscreen while keeping your Agent open in the floating corner.' },
      { id: 'design', label: 'Design', image: 'openpencil', file: '/images/openpencil.webp', title: 'Fullscreen OpenPencil studio with floating chat', text: 'Work across multi-screen app designs in fullscreen with instant Undo and the floating Chat window beside it.' },
      { id: 'video', label: 'Video', image: 'video-studio', fresh: true, title: 'Fullscreen OpenFilm Studio with floating chat', text: 'Scrub scenes and timelines in fullscreen OpenFilm Studio while asking your Agent to refine copy and pacing.' },
      { id: 'conversation', label: 'Conversation', image: 'conversation', title: 'Unified 44px borderless workbench', text: 'A single-row top bar brings Chat/Trajectory and /tree together with streaming replies and tool calls.' },
      { id: 'tree', label: 'Session tree', image: 'session-tree', fresh: true, title: 'Native /tree branch navigation', text: 'Explore branches, add bookmark labels, rewind and edit prompts, and inspect entries in the docked preview.' },
      { id: 'files', label: 'Files', image: 'files-preview', title: 'Fullscreen workspace editor with floating chat', text: 'Inspect and edit local files fullscreen with ? search while steering your Agent from the floating Chat window.' },
      { id: 'git', label: 'Git', image: 'git-diff', title: 'Fullscreen diff review with floating composer', text: 'Read diffs line by line, stage specific files, and ask your Agent to sanity-check changes before committing.' },
      { id: 'terminal', label: 'Terminal', image: 'terminal', title: 'Fullscreen terminal with floating chat', text: 'Run your project’s real commands and tests fullscreen while continuing the thread in the floating Chat box.' },
      { id: 'trajectory', label: 'Trajectory', image: 'trajectory', title: 'Know exactly what happened', text: 'See every tool call with its timing and token usage, turn by turn.' },
    ]);

const active = ref('diagram');
const current = computed(() => tabs.value.find((t) => t.id === active.value) ?? tabs.value[0]);
const alt = computed(() => `${current.value.label}: ${current.value.title}`);
</script>

<template>
  <section class="home-showcase home-reveal" :aria-label="zh ? '界面一览' : 'Interface overview'">
    <div class="home-section-head">
      <p class="home-eyebrow">{{ zh ? '真实界面' : 'the real thing' }}</p>
      <h2>{{ zh ? '构思 → 共创 → 精修 → 交付' : 'Create → refine → iterate → ship' }}</h2>
    </div>

    <div class="home-tabs" role="tablist">
      <button v-for="tab in tabs" :key="tab.id" type="button" role="tab" :aria-selected="tab.id === active" :class="{ on: tab.id === active }" @click="active = tab.id">
        {{ tab.label }}<sup v-if="tab.fresh">{{ zh ? '新' : 'new' }}</sup>
      </button>
    </div>

    <figure class="home-window">
      <div class="home-window-bar" aria-hidden="true"><i></i><i></i><i></i><span>pi-webapp</span></div>
      <img :key="current.image" :src="withBase(current.file ?? `${dir}${current.image}.png`)" :alt="alt" loading="lazy" />
    </figure>
    <p class="home-caption"><strong>{{ current.title }}</strong> {{ current.text }}</p>
  </section>
</template>
