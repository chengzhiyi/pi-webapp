# pi-webapp

### 你负责创意，Agent 负责落地。

开源、本地优先的个人可定制 Agent 工作台。以 Pi 为执行内核，通过交互式专业插件把你的想法、画布与本地文件连成一体——无论构思画图、界面设计、视频制作还是软件工程，组装真正属于你自己的 Agent。

[English](README.md) · [官网](https://pi.emath.top/zh/) · [快速开始](#快速开始) · [交互式插件](#用交互式插件组装你的工作台) · [下载桌面端](#桌面端下载) · [项目架构](#技术架构亮点) · [使用指南](https://pi.emath.top/zh/getting-started) · [npm](https://www.npmjs.com/package/pi-webapp)

**桌面测试版 build 24：** [官方直连下载页](https://pi.emath.top/zh/desktop) · [macOS Apple 芯片 DMG](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/pi-0.1.73-desktop.24-mac-arm64.dmg) · [Intel、Windows 与 Linux 下载](#桌面端下载) · [SHA-256 校验文件](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/SHA256SUMS)。测试包未签名或未公证，详见[安全安装说明](docs/desktop-testing.md)。

[![Pi 工作台：左侧项目会话，中间 Agent 对话，右侧本地文件预览](assets/readme/workbench.png)](assets/readme/workbench.png)

*一边与你的个人 Agent 对话，一边查看和审阅本地工作区文件。截图来自真实界面，使用英文演示数据，并非真实模型执行记录。*

```bash
npx pi-webapp
```

**Web 一条命令启动，桌面端自带运行时，底层由熟悉的 Pi 驱动。**

## 为什么选择 pi-webapp？

- **创意属于人，执行交给 Agent。** AI 不该把你变成对话框里的“抽卡员”。你把握方向、做出审美与决策，Agent 扛下起草、查证、整理与反复迭代；配合流式推理、工具轨迹与 `/tree` 思路分支，每一步都清晰可控。
- **并肩共创，永不覆写你的心血。** 不止于聊天气泡——在真实可编辑的专业画布（白板、UI 设计、视频时间轴与本地文件）上和 Agent 同屏接力。你的每一次手工微调都高于 AI 生成，系统只给出可审阅的修改，绝不静默覆盖手稿。
- **让工具长成你的样子。** 没有一套臃肿软件能适合所有人。以轻量宿主连接 Pi 的模型、技能与扩展，像拼乐高一样按需装入**带交互界面的专业插件**，拼出只属于你的个人 Agent。
- **所有资产，始终握在你手里。** MIT 开源、本地运行、自备模型（BYOK）、源文件直落本机目录。浏览器与桌面端共用一套工作台，多个项目独立并行，切换工作区不会打断正在执行的任务。

## 用交互式插件组装你的工作台

大多数 Agent 扩展只是在聊天框背后挂载无头工具；在 **pi-webapp** 里，可选插件把 **Agent 执行能力与完整交互界面**融为一体——让你在同一个本地工作台里导演 3D 场景、设计真实软件界面、剪辑多轨视频、绘制架构图并构建实时公式电子表格，随时从对话无缝切入专业画布亲手精修，又不丢失上下文。

### 3D Stage：本地交互式 3D 舞台、角色动画与视频导出

**空白舞台或内置 3D 短片起步 → 对话搭景或拖入 `.glb` 模型 → 交互调姿与机位锁定 → 导出高清图/MP4。** 基于 MIT Three.js 构建（`@chengzhiyi/pi-3d`），支持自然语言编排声明式 3D 舞台、多轨关键帧动画与可点击交互部件，也支持直接拖入本地 `.glb` / `.gltf` / `.obj` / `.stl` 模型至工作区 `scenes/`。开箱内置 **《掌心的光》3D 动画短片**（128 个场景对象、4 套 GLB 模型、98 条关键帧轨道）与 **概念超跑交互展厅** 精选示例，一键即可体验 3D 叙事动画与点击开关车门。

[![全屏 3D Stage 实时渲染内置示例《掌心的光》3D 动画短片，展示 128 个场景对象、时间轴与右下角悬浮对话条](assets/readme/stage-3d.png)](assets/readme/stage-3d.png)

*真实 3D Stage 插件界面渲染内置《掌心的光》示例场景（128 个对象、4 套 GLB 与 98 条轨道），提示词为预设演示，并非现场模型运行记录。点击查看大图。*

- **全离线本地优先：** 随包离线打包 Three.js 与 Studio 光影环境，零 `eval`、零外网 CDN 请求，模型与导出资产统一落在工作区 `scenes/`。
- **内置动画、子部件操控与点击交互：** 支持播放 `.glb` 内置 `AnimationClip`、双击命名子部件附着 `W`/`E`/`R` 变换轴独立摆位，或按 **`I`** 进入交互模式直接点击车门/引擎盖/灯光触发平滑动画。
- **手调锁定防覆盖：** 锁定主相机或单个物体后，Agent 后续修改绝不静默覆盖，冲突项通过顶部审阅横幅交由你决定 **保留手调 / 应用建议**。
- **无缝对接 `pi-video`：** 一键导出 1080p/4K PNG（支持透明底）或确定性零掉帧 MP4/WebM 视频，直接交给 `@chengzhiyi/pi-video` 合片。

**可选插件：** 在「**插件 → 官方插件**」中安装并启用 `@chengzhiyi/pi-3d`（**3D Stage**）。基于 MIT Three.js 构建；不随宿主内置或自动安装。[安装、内置示例与 3D 导视频流程](website/zh/3d.md)。

### OpenPencil：和 Agent 在真正的设计画布上设计桌面与移动软件

**描述产品界面 → 画布实时落稿 → 锁定图层、交互预览或一键撤销。** 让 Agent 设计一套完整的品牌官网、桌面端应用或响应式移动端界面，改动会在 [OpenPencil](https://github.com/open-pencil/open-pencil) 画布上实时落地：支持自动布局、真实组件变体、即时撤销，并在右侧 **Agent** 面板里精确掌控 Pi 的修改权限与修订记录。

[![全屏 OpenPencil 画布展示 LUMINA 04 黑金质感品牌官网桌面端与同步响应式移动端画板，以及右侧 Agent 修订历史与图层锁定护栏](assets/readme/openpencil.png)](assets/readme/openpencil.png)

*真实 OpenPencil 插件界面展示桌面端应用（`1080 × 700`）与配套移动端（`360 × 700`），Agent 回合为脚本预设，并非现场模型运行记录。点击查看大图。*

- **完整专业设计编辑器：** 画框、自动布局、组件变体、钢笔、文字、布尔运算、页面与图层，另有 **代码**（JSX / React + Tailwind / HTML）与 **Lint** 检查面板，可导出 PNG/JPG/WebP/SVG。
- **主动权始终在你手里：** Agent 发送带类型的设计操作而非粗暴覆盖。可在 **Agent** 标签页锁定图层或将修改限定在选区内；撤销、保存与锁定只属于你。
- **实时交互预览：** 点击 **预览** 直接在画布上运行设计稿，按钮、开关、滑块、标签页与输入框均可真实交互。
- **本地 `.fig` 资产闭环：** 支持直接打开 `.fig` / `.jam` / `.pen` / `.drawio` 文件，并将成果保存至工作区 `designs/` 随项目版本管理。

**可选插件：** 在「**插件 → 官方插件**」中安装并启用 `@chengzhiyi/pi-pencil`（**OpenPencil**）。不随宿主内置，基于 WebAssembly 本地运行、无需账号；不包含 OpenPencil 自带 AI 对话，由 Pi 统一负责。尚未进入稳定版。[安装、设计与保存](website/zh/design.md)。

### Video：基于 OpenFilm Studio 与 Agent 协同剪辑多轨影片

**编排真实镜头与动效 → 锁定音轨 → 在 Studio 精细剪辑 → 渲染最高 4K 成片。** 将 `pi-3d` 导出的 3D 动画片段、透明 HTML 电影片头与字幕叠层、以及锁定的原声配乐统一编排进内嵌的 **OpenFilm Studio** 多轨时间轴。你可以直接在时间轴微调切点、淡入淡出和画面排版——Agent 后续迭代会自动合并，完整保留你的手工修改与锁定轨道。

[![全屏 OpenFilm Studio 正在剪辑三轨 3D 短片工程：V2 透明片头与字幕轨、V1 3D 实渲染视频轨、A1 锁定原声配乐轨与右侧属性检查器](assets/readme/video.png)](assets/readme/video.png)

*真实 OpenFilm Studio 界面展示三轨 3D 短片剪辑工程（V2 透明标题/字幕、V1 3D 渲染镜头、A1 锁定配乐轨），使用预设演示工作区，并非现场模型运行过程。点击查看大图。*

- **真正的多轨人机协同：** 在声明式 `film.html` 中组合 3D/MP4 镜头、HTML 动效标题、字幕与锁定音轨（`<section locked>`），同时在 Studio 直观精修。
- **抽帧质检与 4K 渲染：** 支持让 Agent 自动抽帧检查画面（`video_look`）及多 Worker 并发导出最高 4K MP4/MOV/WebM（`video_render`）。
- **扎根本地工作区：** 所有素材、分镜 HTML 与 `film.html` 都在本机目录内，随时复剪、复用和版本管理。

**可选插件：** 在「**插件 → 官方插件**」中安装并启用 `@chengzhiyi/pi-video`（**Video**）。需要本机已安装 `ffmpeg`/`ffprobe`；首次使用时会自动下载 OpenFilm 及无头浏览器（约 130 MB）。[安装与多轨剪辑流程](website/zh/video.md)。

### Excalidraw：把复杂系统架构变成可编辑的手绘图稿

**说出架构思路 → 亲手精修细节 → 保留 `.excalidraw` 源文件。** 让 Agent 基于本地代码库或设计讨论绘制分层架构图、流程图或概念草图，图稿直接呈现在对话中；点击 **编辑** 即可进入完整原生 Excalidraw 画布，而不是只能看一张静态图。

[![全屏 Excalidraw 原生画布展示四区域本地优先 AI 工作台端到端架构图、CAS 冲突保护回路与右下角悬浮对话条](assets/readme/excalidraw.png)](assets/readme/excalidraw.png)

*真实 Excalidraw 插件界面与预设四区域系统架构图示例，并非实时模型生成记录。点击查看大图。*

- **在上下文中起稿：** 基于本地工作区内容自然语言出图，无需另开在线绘图工具。
- **亲手精修、互不覆盖：** 自由移动节点、改文案、重连箭头（支持原生撤销/重做）；手改后再让 Agent 补充调整，会弹出候选对比供你审阅。
- **保留可编辑源文件：** 保存 `.excalidraw` 源文件，或导出 1×/2×/3× PNG 与 SVG。

**可选插件：** 在「**插件 → 官方插件**」中安装并启用 `@chengzhiyi/pi-excalidraw`。不随宿主内置或自动安装，无需绘图服务账号。[安装、保存与恢复说明](website/zh/diagrams.md)。

### Sheets：本地构建实时 Excel 公式模型，手改单元格绝不覆盖

**导入 CSV/XLSX → 编写实时公式 → 增量合并不覆写手改。** 让 Agent 把本地 `.csv` 或 `.xlsx` 整理为多表业务与财务模型，在 [Univer Sheets](https://univer.ai/) 画布中写入真实 Excel 公式（`=SUM`、`=SUMIF`、`=IF` 及跨表汇总）。你在表格里手改的任意数值都会自动加锁保护；后续 Agent 批量更新一旦触及手改格，立即弹出居中悬浮冲突审阅弹框（顶部同步保留紧凑待审阅胶囊按钮，不挤占表格画布），让你一键只合入非冲突改动。

[![全屏 Sheets 编辑器展示 12 条产品线的 Q4 SaaS 收入与毛利模型、实时公式计算以及保护两处手改单价的居中悬浮冲突审阅弹框](assets/readme/sheets.png)](assets/readme/sheets.png)

*真实 Sheets 插件界面与预设 Q4 SaaS 收入毛利模型及居中冲突审阅弹框，并非现场模型运行记录。点击查看大图。*

- **原始数据不离本机：** 直接读写工作区 `.csv` / `.xlsx` / `.pisheet`，无需上传敏感报表至第三方云端；所有资源完全离线加载。
- **手改数字自动锁定：** 人工调整后自动上锁，冲突时以居中弹框提供 **应用非冲突修改 / 保留原表** 逐格对比，并配工具栏冲突徽章与 **已保护 N 格** 管理入口。
- **带真实公式导出：** 支持导出 `.xlsx`（完整保留多表实时 Excel 公式与计算缓存值）、`.csv` 与 `.pisheet` 回工作区 `sheets/` 目录。

**可选插件：** 在「**插件 → 官方插件**」中安装并启用 `@chengzhiyi/pi-sheets`（**Sheets**）。基于 Apache-2.0 Univer Sheets 内核与 MIT ExcelJS 构建；不随宿主内置或自动安装，单人本地工作区工具。[安装与使用指南](website/zh/sheets.md)。

### Docs：在纯净纸面画布里与 Agent 协作写文档

**打开本地 `.md` 或模板起步 → 划词一键 AI 改写 → 审阅红绿修订 → 静默无损自动保存。** 基于 BlockNote/Tiptap 构建（`@chengzhiyi/pi-docs`），Docs 将首页与专注单列纸面编辑分离，默认收起侧边抽屉，提供右侧浮动大纲，并与悬浮 `π` 球实时同步文档与选区上下文。

- **绝不静默覆盖你的文字：** Agent 通过 `doc_patch` 提出的改动会以正文红绿对比修订和批注线程呈现，逐条采纳或忽略由你决定。
- **无损同步工作区 `.md`：** 完整保留 YAML Frontmatter、首行 H1 标题与 4 种 Callout 块，支持静默自动保存与外部磁盘冲突恢复。

**可选插件：** 在「**插件 → 官方插件**」中安装并启用 `@chengzhiyi/pi-docs`（**Docs**）。基于 BlockNote/Tiptap 构建，资源完全离线随包打包；不随宿主内置或自动安装，单人本地工作区工具。[安装与使用指南](website/zh/docs.md)。

### 3D Companion：可换形象的本地 3D 悬浮语音搭档

**支持 `.vrm`/`.glb` 自定义形象 → 桌面透明悬浮窗或页内浮窗 → 复用已有模型凭据低延迟语音对讲 → 随 Agent 状态驱动情绪与口型。** 基于 MIT Three.js 与通用宿主能力（`ui.overlay`、`session.events`、`voice.broker`）构建（`@chengzhiyi/pi-companion`），不修改宿主核心、零特判接入：

- **零打扰悬浮交互：** 桌面端支持透明点击穿透浮窗、`Alt+Space` 全局唤起、悬停微工具栏与快捷弹窗（更换形象、小/中/大尺寸切换）；浏览器端支持可拖拽页内浮窗。
- **双轨语音与容错自愈：** 优先通过本机零密钥 Loopback WebSocket 中继连接实时语音（支持 `sessionResumption`/`goAway` 断线自动重连、静音、`<10ms` 打断与 `dispatch_to_agent` 派发后台任务），并在不支持实时通道时自动降级为流式识别/合成与系统语音回退。
- **按需授权与隐私边界：** 复用 `pi-webapp` 已配置的自备模型凭据（BYOK），原始 API Key 始终留在本地宿主不暴露给插件；仅在你主动发起语音并授权麦克风后采集音频。

**可选插件：** 在「**插件 → 发现**」中可按包名发现并按需安装托管 v2 社区/官方插件（含 `@chengzhiyi/pi-companion`）。不随宿主内置或自动安装。

## 内置软件工程工作流

除了交互式创作插件，**pi-webapp** 也内置了 **文件**、**终端** 与 **Git** 面板（桌面端另有内置多标签 **网页预览**），覆盖软件研发闭环——看文件、审差异、跑测试都可以直接留在对话旁边完成。

| 提交前，看清每一处改动 | 不离开对话，直接运行验证 |
| --- | --- |
| [![Git 面板：已暂存的测试，以及包邮门槛修复的红绿差异](assets/readme/git-review.png)](assets/readme/git-review.png) | [![内置终端：实际运行演示项目测试，2 项通过、0 项失败](assets/readme/terminal.png)](assets/readme/terminal.png) |
| 对照差异审查，按需暂存要提交的文件。 | 在项目目录执行命令，保留当前对话上下文。 |

*点击图片可查看原图。截图使用隔离的演示仓库，终端实际运行了两项回归测试；不使用提供方凭据或私有项目数据。[图片生成与维护说明](assets/readme/README.md)。*

## 核心功能

| 能力 | 你可以做什么 |
| --- | --- |
| **实时个人 Agent 对话** | 发送消息与图片/文件附件，暂停、插话引导（Steer）与继续任务；在首条消息前切换工作区目录、模型及思考级别，使用 Pi 扩展 `/` 命令与技能；在上下文中阅读 Markdown、代码、数学公式、推理和工具结果。 |
| **模型、技能与交互式插件** | 配置自备模型（BYOK）与提供方，管理 Pi 软件包/扩展/技能，启停内置文件、终端与 Git；按需安装官方交互式插件（**Excalidraw** 图表、**OpenPencil** UI 设计、**Video** OpenFilm 视频、**Sheets** 电子表格、**Docs** 协作文档、**3D Stage** 交互式 Three.js 3D 舞台）或在「**插件 → 发现**」检索安装兼容的 npm 托管 v2 插件（如 **3D Companion** 悬浮语音搭档）。 |
| **会话树与多项目工作区** | 发现已有 Pi 会话、嵌套展示子代理任务历史、在独立运行的聊天之间切换，并用原生的 **`/tree` 会话分支树**探索不同创意路径（带书签标签、过滤、回溯编辑和停靠式 Markdown 预览）。 |
| **灵活的共创工作台布局** | 统一的 44px 无边框外壳与 `对话 / 轨迹` 切换控件，支持分栏、全屏画布与可拖拽悬浮输入框；桌面端内置多标签 **网页预览**，全屏专注时也能随时唤出对话。 |
| **对话旁的本地文件浏览与编辑** | 浏览工作区目录、按文件名或 `?` 全文搜索、点击聊天路径直达文件，**直接编辑并保存 Markdown/文本/代码**（含磁盘冲突保护）、预览图片，并在 macOS/Windows 上用系统应用打开。 |
| **内置交互式终端与 Git 审查** | 在工作区启动真实 shell（支持 Ctrl+C 与命令确认、切换聊天保留进程）；查看内联差异、逐文件暂存与提交、切换本地分支并浏览分支关系图。 |
| **浏览器与桌面入口** | 用 `npx pi-webapp` 一行启动 Web，从 Pi 终端输入 `/web`，或运行自带 Node/Pi 与网页预览的 Electron 桌面应用。 |

> 聊天独立运行，但同一工作树中的文件和 Git 改动是共享的。切换聊天不会停止任务；停止服务会结束其后台任务。终端与 Agent 工具使用你的系统权限，不是沙箱环境。

## 快速开始

### Web：一条命令启动

需要 **Node.js 22.19+** 和 npm。在你的工作目录运行：

```bash
npx pi-webapp
```

启动器使用随包锁定的 **Pi SDK 1.3.0** 启动本地后台服务，并打开浏览器；无需安装或修改全局 Pi。再次运行命令即可打开已有服务。

无图形界面时显示本地地址；设置 `PI_WEBAPP_AUTO_OPEN=0` 可关闭浏览器自动打开。

1. 进入「**设置 → 模型**」，配置提供方并选择有权使用的模型。
2. 选择或添加本地工作区目录，开始一次对话。
3. 前往「**插件 → 官方插件**」按需安装交互式插件（**3D Stage**、**OpenPencil**、**Video**、**Excalidraw**、**Sheets**、**Docs**），或打开右上角工具面板使用内置的「**文件**」「**终端**」「**Git 改动**」。

模型访问权限需自行配置；本地界面不等于离线推理。请勿分享带访问令牌的本地 URL，也不要把服务直接暴露到公网。

```bash
npx pi-webapp status   # 查看运行中的服务地址
npx pi-webapp stop     # 完成当前任务后停止服务
```

习惯全局命令？先运行 `npm install -g pi-webapp`，再运行 `pi-webapp`。

**升级：** 通过 npm 后台启动器运行时，可在「设置 → 通用设置 → 应用更新」中「升级并重启」；新版启动失败会回退。请先结束活跃任务。源码运行和 Pi 终端 `/web` 页面仅显示版本信息，不能从网页重启。详见[更新指南](website/zh/updates.md)。

### 已经在终端使用 Pi？

```bash
pi install npm:pi-webapp
pi
```

在 Pi 中输入 **`/web`** 即可。浏览器与该终端会话保持同步，Agent、工具和会话存储继续由 Pi 管理；退出该 Pi 进程会结束其服务。

## 桌面端下载

**最新桌面测试版：[pi 0.1.73 · build 24](https://github.com/chengzhiyi/pi-webapp/releases/tag/desktop-v0.1.73-b24)**（国内推荐通过[官方直连下载页](https://pi.emath.top/zh/desktop)下载）。请按系统与芯片选择安装包：

| 平台 | 下载 |
| --- | --- |
| **macOS · Apple 芯片（arm64）** | [下载 DMG](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/pi-0.1.73-desktop.24-mac-arm64.dmg) |
| **macOS · Intel（x64）** | [下载 DMG](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/pi-0.1.73-desktop.24-mac-x64.dmg) |
| **Windows · x64** | [下载 EXE 安装包](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/pi-0.1.73-desktop.24-win-x64.exe) |
| **Linux · x64** | [下载 AppImage](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/pi-0.1.73-desktop.24-linux-x86_64.AppImage) |

[全部版本](https://github.com/chengzhiyi/pi-webapp/releases) · [SHA256SUMS 校验文件](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/SHA256SUMS) · [构建与运行时信息](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/desktop-release.json)

**build 24（内置 pi-webapp 0.1.73）亮点：** 新增通用桌面透明悬浮窗（`ui.overlay`）、全局唤醒快捷键与 macOS 音频输入权限支持，配套零密钥 Loopback 实时语音中继（`voice.broker`）、实时会话活动事件流（`session.events`）以及统一 npm 插件发现卡片界面。完整版本变更见 [更新日志](website/zh/changelog.md)。

**build 12 修复桌面退出无响应。** 退出确认会显示在主窗口前方；加载中关闭不再弹出阻塞警告；后台停止失败时可以选择“仅退出桌面”。已有后台服务和任务可继续运行。

**build 14 新增旧共享后台的安全启动器交接。** build 12 本身支持体验版，但附加到 build 10 启动的后台后，旧启动器能力仍会保留。安装 build 14 后，先在稳定版通道升级业务包，再使用「pi → 安全切换到当前桌面启动器…」。交接会等待聊天空闲、终端关闭和真实图稿保存确认，保留原本地地址与恢复副本，不会强制停止旧进程；之后再切换体验版并在线升级。通道和所选版本在重启后保持；体验版选择 npm `latest` 与 `alpha` 中较新的版本，不会把旧 alpha 当作升级。界面分别显示当前窗口、后台启动器和业务包版本。已有 npm 0.1.26/0.1.27 后台仍可安全连接，不接管其任务。

**build 16 更新内置界面。** 桌面原生菜单和对话框跟随所选语言；文本、链接与编辑区提供原生右键菜单；右键工作区和聊天可直接打开操作菜单；剪贴板权限被拒绝时复制按钮会自动降级；重试成功后清除过期的模型错误；活动耗时以易读格式显示。

**build 17 内置 pi-webapp 0.1.52。** 错误改为轻提示显示，模型错误显示为易读卡片；聊天 Markdown 使用共享渲染器；流式输出时不再重绘已完成的历史，Markdown 渲染器在启动后再加载；会话标题占满可用宽度；工作区会话保留 Pi 扩展；切换聊天后活动耗时不再丢失。

桌面应用名为 **pi**，自带 Node 和 Pi，无需另装运行时。支持复用兼容的 Web 服务、在浏览器中打开同一服务，以及退出时选择是否保留后台任务。模型凭据、Git/SSH 配置和项目工具链仍需自行准备。

- **安装：** macOS 从 DMG 将 **pi.app** 拖入“应用程序”；Windows 运行 EXE；Linux 为 AppImage 添加执行权限后运行，不支持 FUSE 时可参考该版本发布说明中的替代方式。
- **核对：** 对照同一 Release 的 `SHA256SUMS` 校验安装包，在「pi → 关于 pi」确认 **build 24**。替换前先退出旧桌面，不要删除 `~/.pi`。
- **测试版边界：** 当前为自愿参与的预发布测试包，不是具有发布者签名的稳定发行版。macOS 使用 ad-hoc 临时签名、未经过 Apple 公证，可能被 Gatekeeper 拦截；请按 [macOS 测试安装说明](docs/desktop-testing.md)核验，失败就停止。Windows/Linux 安装包未签名。不要全局关闭系统安全保护。桌面外壳更新仍需手动安装，业务包更新在应用设置中进行；暂不包含 Windows ARM 和 Linux ARM。

## 技术架构亮点

**共享 React 工作台 → 本地 Node 宿主 → Pi 执行能力。** 这是本地运行的模块化应用，不是微服务集群。Pi 负责 Agent 执行与会话持久化；pi-webapp 负责个人工作台界面、会话编排与零侵入插件宿主。

[![五层系统架构图：启动入口与运行外壳、前端工作台、宿主服务端内核、能力插件与跨端契约（含独立 Hosted Worker），以及底层运行时与外部生态](assets/readme/architecture-zh.png)](assets/readme/architecture-zh.png)

*展示从 Browser/Electron 与 CLI/Pi 入口出发，经共享 React 工作台、Loopback HTTP/NDJSON 传输、本地 Node 宿主、内置与托管插件到 Pi SDK 及底层资源的分层边界；同层组件为并列能力，不表示串行调用。点击图片可查看原图。*

| 设计 | 带来的价值 |
| --- | --- |
| **薄 Pi 适配层，独立宿主职责** | Agent 接入保持轻量，服务编排、浏览器 UI 与工作区能力各有归属，避免所有逻辑挤进单一扩展入口。 |
| **类型化、可校验的跨端契约** | 浏览器只依赖传输 DTO，不直接耦合 Node/Pi 运行时对象；HTTP 动作与 NDJSON 事件明确划分命令和实时状态更新。 |
| **能力插件化，而非页面堆叠** | Git、文件和终端分别拥有 server/client/contracts 与清理逻辑，由注册表分发请求；标签、停靠、专注模式和会话身份交给宿主工作台。 |
| **面向生命周期的会话管理** | 离开聊天仍保留后台进度与待处理交互；切换聊天保留工具资源，关闭标签则释放对应资源。 |
| **宿主边界上的操作保护** | 本地传输校验令牌与请求来源；文件预览限制工作区及符号链接范围；Git 写入拒绝过期状态，并协调同工作树的已知聊天。这些检查不等于操作系统沙箱。 |
| **多入口复用同一套界面** | React + TypeScript 构建工作台，Vite/esbuild 完成打包，Electron 提供桌面外壳，无需另维护一套桌面对话 UI。 |

**3D 舞台、UI 设计、视频、绘图、表格与文档为可选扩展，而非内置能力：** 在插件管理中显式安装、启用官方 `@chengzhiyi/pi-3d`（3D Stage）、`@chengzhiyi/pi-pencil`（OpenPencil UI 设计）、`@chengzhiyi/pi-video`（OpenFilm 视频）、`@chengzhiyi/pi-excalidraw`（绘图）、`@chengzhiyi/pi-sheets`（Univer 电子表格）或 `@chengzhiyi/pi-docs`（Docs 协作文档）。宿主不携带编辑器和专用字体，首次离线启动不会自动安装。Hosted 插件使用独立 Node 子进程管理生命周期，但不是安全沙箱。本分支开发协议和插件产物仅用于验证，并非已发布版本。更新行为、旧图稿及备份保留方式见[绘图迁移与恢复](docs/diagrams.md)。

### 源码导航

| 目录 | 职责 |
| --- | --- |
| `web/src/ui/` · `src/host/client/` | 共享 UI、对话外壳、工作台与浏览器插件管理 |
| `src/host/server/` | 传输、会话、工作区、模型配置与插件生命周期 |
| `src/adapters/pi/` | 轻量 Pi 扩展入口 |
| `src/plugins/builtin/` | 文件、Git、终端与桌面端网页预览，各自拥有服务端、客户端和契约 |
| `src/contracts/` · `src/platform/telemetry/` | 跨端数据契约与共享诊断 |
| `bin/` · `desktop/` | CLI 启动器与 Electron 外壳 |

深入了解：[架构与职责划分](docs/architecture.md) · [Web 插件接入与生命周期](docs/web-plugins.md) · [后 MCP 时代的本地视觉共创层设计指南（英文）](https://github.com/chengzhiyi/colayer/blob/main/docs/guides/visual-co-creation.md)（同一套 Hosted Protocol v2 插件也可通过 [CoLayer](https://github.com/chengzhiyi/colayer) 直接运行在 Claude Code / Codex / Antigravity / Gemini CLI / Cursor 等现有 Agent 中）。

## 使用指南与开发

- **新用户：** [快速开始](website/zh/getting-started.md) · [对话](website/zh/conversation.md) · [会话与工作区](website/zh/sessions.md) · [文件、终端与 Git](website/zh/workspace-tools.md) · [3D 舞台](website/zh/3d.md) · [UI 设计](website/zh/design.md) · [视频](website/zh/video.md) · [图表](website/zh/diagrams.md) · [电子表格](website/zh/sheets.md)
- **配置：** [配置概览](website/zh/configuration.md) · [模型与提供方](website/zh/models.md) · [包、技能与插件](website/zh/extensions.md) · [更新](website/zh/updates.md) · [安全与隐私](website/zh/security.md)
- **帮助与参考：** [排错](website/zh/troubleshooting.md) · [常见问题](website/zh/faq.md) · [命令行](website/zh/reference/cli.md) · [环境变量](website/zh/reference/environment.md)
- **参与开发：** [架构说明](docs/architecture.md) · [Web 插件](docs/web-plugins.md) · [桌面构建](docs/desktop.md) · [开发者](website/zh/developers.md)

这些指南也会构建成可搜索的站点：先运行 `npm --prefix website ci`，再用 `npm run docs:dev` 预览、`npm run docs:build` 构建。站点发布在 <https://pi.emath.top>。

指南随源码演进，可能与你安装的版本不同；桌面端支持范围以上方已核实的下载链接及对应版本发布说明为准。

### 本地开发

提交 Pull Request 前，请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)。

```bash
npm ci
npm run lint
npm run check
npm test
npm run start   # 构建并启动本地服务
```

`npm run start` 会构建并启动后台服务。修改扩展代码后，运行 `npm run stop` 再运行 `npm run start`；仅刷新网页不会替换桥接代码。使用 `pi -e .` 开发时，重新构建后在 Pi 中输入 `/reload`，再输入 `/web`。

桌面开发：`npm run desktop:prepare` → `npm run desktop:start`；`npm run desktop:package` 在 `desktop-release/` 生成当前系统的安装包。可信本地插件联调可参考[插件说明](docs/web-plugins.md)中的 `PI_WEBAPP_PLUGIN_DEV_ROOTS`。

---

[提交问题或功能建议](https://github.com/chengzhiyi/pi-webapp/issues) · [在 GitHub 上 Star 项目](https://github.com/chengzhiyi/pi-webapp)

基于 MIT 许可证开源。详见 [LICENSE](LICENSE)。
