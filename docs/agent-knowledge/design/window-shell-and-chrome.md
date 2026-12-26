---
id: design-window-shell-and-chrome
title: "Window Shell, Topbar, and Sidebar Rail Spec"
layer: design
triggers: [window, topbar, sidebar, rail, fullscreen, traffic-lights, chrome]
updated: "2026-12-26"
status: active
---
# 窗口壳体、顶栏与侧边栏设计规范

本文档定义 `pi-webapp` 在桌面端（macOS / Windows）与 Web 端的整体框架布局规范，核心目标是**消除顶部空间浪费**与**实现无边框一体融合感**。

---

## 1. 整体结构：L 型同色外壳 + 纯白内容画布

整个应用窗口分为两层视觉角色，**不使用硬分割线**：

- **外围控制外壳（Chrome）**
  - 组成：左侧边栏（展开态 / 折叠态）+ 中间顶栏 + 右侧工作区顶栏（Tab 条）+ 双画布之间的分栏槽。
  - 底色：统一使用侧边栏语义底色 `var(--dsw-specific-sidebar-fill)`（亮色 `#f9fafb` / 暗色 `#1b1b1c`），确保左、中、右三栏顶部连成一整条 `44px` 同色外壳。
  - 约束：侧边栏右边缘、顶栏下边缘、右侧面板左边缘**均不绘制硬边框**。
- **独立纯白内容画布（Content Canvases）**
  - 对话区（`.body`）与右侧工作区内容体（`.tabHostBody`）各自作为独立的纯白画布（`var(--dsw-alias-bg-base)`），使用利落小圆角 **`6px`**，**禁止**添加 `border` 或带描边感的 `box-shadow`。
  - **双画布分栏槽与拖动手柄**：当右侧工作区展开时，对话画布与工作区画布之间保留 **`8px` 浅灰外壳分栏槽**（各自呈现 `6px` 相对圆角），槽内居中放置一条克制的 `3px × 32px` 圆角胶囊拖动手柄（悬停/拖动时伸展至 `52px` 并亮起主题蓝），在不引入硬分割线的前提下清晰区分区域并提示可拖动调宽。

---

## 2. 单行融合顶栏（44px）

顶部所有控制元素整合为**单行 `44px` 高度**，不再叠放多层标题栏与独立 Tab 行：

- **桌面端窗口模式**
  - macOS：Electron `BrowserWindow` 启用 `titleBarStyle: 'hiddenInset'`，微调 `trafficLightPosition` 使红黄绿按钮在 `44px` 顶栏中垂直居中。
  - Windows：使用 `titleBarStyle: 'hidden'` 配合 `titleBarOverlay` 保持一致体验。
  - 拖拽交互：顶栏空白区域设置 `-webkit-app-region: drag`；所有可点击控件（按钮、分段切换、标题交互区等）显式设置 `-webkit-app-region: no-drag`。
- **信息排布（左 → 中 → 右）**
  - **左侧**：macOS 红黄绿交通灯 + 侧边栏折叠按钮（不重复展示 `pi` / `pi-webapp` 双重标题）。
  - **中部**：当前会话标题（单行截断 `text-overflow: ellipsis`）+ 轻量胶囊分段控件（`对话 / 轨迹`），替代原有独立下划线 Tab 行。
  - **右侧**：`/tree`（采用轻底色无硬描边样式）+ 右侧工作台面板开关 + 连接状态指示。

---

## 3. 侧边栏展开态与折叠态（56px Rail）衔接

侧边栏在展开态与 `56px` 折叠态切换时，必须保证**颜色连贯、无撞线、无跳动**：

- **展开态（默认宽度）**
  - 侧边栏顶部的 `44px` 区域与主顶栏齐平：macOS 桌面端窗口模式左侧留给红黄绿交通灯，紧邻交通灯右侧（`left: 80px`）由 `AppFrame` 固定渲染侧边栏折叠按钮；进入 macOS 原生全屏后交通灯收进系统菜单栏，按钮平滑前移至 `left: 14px` 与下方「新会话」左边缘对齐。Web/Windows 端则在侧边栏顶栏右侧放置折叠按钮。下方直接开始「新会话」等高频操作。
- **折叠态（`56px` Rail）**
  - **颜色一致**：`56px` 窄栏背景色保持与顶部外壳完全一致（`var(--dsw-specific-sidebar-fill)`），**不要切为纯白，也不要加右侧竖线**，让侧边与顶部连成完整的 L 型浅灰外壳。
  - **交通灯与固定按钮避让**：窗口模式下，由于 macOS 红黄绿交通灯与固定在 `left: 80px` 的展开按钮（右边缘 `108px`）宽于 `56px` Rail，折叠态及窄屏抽屉态下按钮保持原地不动，并由 `AppFrame` 为主顶栏动态补充左侧 `padding-left` 安全距（平滑过渡 `200ms`），彻底避免控件重叠与按钮跳动；进入 macOS 原生全屏后按钮前移至 `left: 14px`（正好水平居中落在 `56px` Rail 内），折叠态不再额外追加主顶栏与右侧全屏 Tab 条的左侧安全距，窄屏零宽态仅保留 `38px` 避让按钮本身。
  - **图标轻量化**：折叠态下的快捷图标（新会话、插件、搜索等）均采用无描边极简图标按钮，悬停时呈现柔和圆角底色。

---

## 4. Do / Don't 清单

| 应该做（Do） | 避免做（Don't） |
| --- | --- |
| 用浅灰外壳 vs 纯白画布的自然色差区分区域 | 用 `1px solid` 边框或 `0.5px` 描边阴影切割顶栏与侧边栏 |
| 侧边栏收起时保持侧边与顶部同色（L 型外壳） | 收起后侧边栏变色或出现割裂的竖向分割线 |
| 使用 `6px` 利落小圆角衔接内容画布 | 使用过大圆角（≥ `12px`）显得松散圆钝 |
| 桌面端单行 `44px` 融合顶栏承载标题与 `对话/轨迹` | 原生标题栏 + 标题行 + 独立 Tab 行三层叠放 |
| 仅在桌面端（`PiDesktop/`）启用红黄绿安全距与拖拽区 | 让 Web 浏览器端左上角出现莫名的大片留白 |

---

## 5. 相关代码锚点

实施或维护本规范时，重点关注以下文件：

- Electron 窗口配置与全屏态同步：[desktop/src/main.mjs](../../../desktop/src/main.mjs)、[desktop/src/app/window-state.mjs](../../../desktop/src/app/window-state.mjs)、[desktop/src/preview/web-preview-preload.cjs](../../../desktop/src/preview/web-preview-preload.cjs)（`new BrowserWindow`、`PiDesktop/` UA 注入与 `piDesktopWindow` 全屏状态桥接）
- 桌面端环境识别与全屏订阅：[src/ui/layout/desktop-client.ts](../../../src/ui/layout/desktop-client.ts)
- 三栏主框架布局：[src/ui/layout/AppFrame.tsx](../../../src/ui/layout/AppFrame.tsx)、[src/ui/layout/AppFrame.module.css](../../../src/ui/layout/AppFrame.module.css)
- 侧边栏壳体与折叠态：[src/client/workspace/sidebar/SidebarRoot.tsx](../../../src/client/workspace/sidebar/SidebarRoot.tsx)、[src/client/workspace/sidebar/SidebarRoot.module.css](../../../src/client/workspace/sidebar/SidebarRoot.module.css)
- 主题语义色板：[src/ui/shared/design-platform.css](../../../src/ui/shared/design-platform.css)
