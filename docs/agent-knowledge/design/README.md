---
id: design-guidelines
title: "UI Design Guidelines"
layer: design
triggers: [ui, design, borderless, chrome, tokens, theme, layout]
updated: "2026-12-26"
status: active
---
# UI 设计规范（Design Guidelines）

本目录沉淀 `pi-webapp` 的核心视觉与交互设计共识。所有桌面端与 Web 端的界面迭代、重构及新功能页面均应遵循以下原则。

## 核心设计原则

1. **无边框融合优先（Borderless by Default）**
   - 优先通过柔和的明度/色差建立区域层次，尽量避免使用硬分割线（`1px border`）或模拟边框的描边阴影（如 `0 0 0 0.5px` 的 `box-shadow`）。
2. **L 型同色外壳包裹内容画布**
   - 外围导航与控制区域（左侧边栏 + 顶部控制栏，以及展开的右侧面板）统一共享外壳浅灰底色；中间核心阅读/编辑区域为纯白画布，配利落小圆角（`6px`），依靠自然色差区分“控制区”与“内容区”。
   - 侧边栏收起与展开时，侧边与顶部颜色始终保持一致，禁止出现局部变色或竖线割裂感。
3. **顶部空间克制与单行化**
   - 杜绝“原生标题栏 + 标题操作行 + Tab 行”多层叠放。桌面端隐藏冗余系统标题栏，将窗口控制、会话标题、视图切换与右侧操作整合进单行融合顶栏，把垂直空间留给内容本身。
4. **复用既有 Design Tokens**
   - 所有颜色、字体、圆角与动效优先复用 [src/ui/shared/design-platform.css](../../../src/ui/shared/design-platform.css) 中的语义变量，确保亮色/暗色主题一致，不散落硬编码色值。
5. **桌面端与 Web 端协同**
   - 桌面端专属能力（如 macOS 红黄绿交通灯安全距、原生全屏态前移自适配、窗口拖拽区）通过桌面端运行时标识与只读窗口状态桥接按需启用，不破坏纯浏览器访问时的布局均衡，并在旧桌面壳下保持渐进兜底。

---

## 专题规范索引（按需阅读）

| 专题 | 适用场景 | 文档 |
| --- | --- | --- |
| **窗口壳体、顶栏与侧边栏** | 改动桌面窗口标题栏、macOS 原生全屏态、主栏顶部、侧边栏展开/折叠态（56px Rail）、右侧面板衔接、圆角与无边框层次时 | [window-shell-and-chrome.md](window-shell-and-chrome.md) |

> 后续扩展建议：可按需在此目录下补充 `tokens-and-theme.md`（色板与暗色适配）、`components.md`（按钮/胶囊/浮层控件规范）、`motion.md`（折叠与面板动效规范）并在上表登记。
