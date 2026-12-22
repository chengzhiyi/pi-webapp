# 用 Video（OpenFilm）做视频

本页说明如何安装可选的 Video 插件、准备运行环境、让 Pi 生成视频、在 OpenFilm Studio 里手动微调，以及渲染输出成片。

Video 是基于 **OpenFilm** 的官方插件，**不随应用内置，也不会自动安装**。Pi 会在你的工作区里编写基于 HTML 的视频工程，而你可以在对话旁打开内嵌的 **OpenFilm Studio** 手动调整细节；之后让 Pi 继续修改时，Studio 会合并改动，不会丢掉你手动改过的部分。

## 使用前提

- 运行 pi-webapp 的机器上需要已安装 **ffmpeg** 与 **ffprobe**：
  - macOS：`brew install ffmpeg`
  - Debian / Ubuntu：`sudo apt install ffmpeg`
  - Windows：`winget install ffmpeg`
- 首次下载插件（`@chengzhiyi/pi-video`）以及首次使用准备 OpenFilm 和无头浏览器（约 130 MB）时，需要能够访问网络。

## 1. 安装并启用插件

1. 在侧栏点击 **插件**。
2. 在 **官方插件** 下找到 **Video（官方）**（状态显示 **未安装 · 未启用**），点击 **下载**。
3. 等待状态变成 **已安装 · 未启用** 后，打开行末的开关，状态变为 **已安装 · 已启用**。

启用需要所有会话都处于空闲。点击这一行可以查看详情：包名（`@chengzhiyi/pi-video`）、已安装版本、**检查更新** 和 **卸载**。

## 2. 让 Pi 生成并检查视频

在正常对话里描述你想做的视频内容。Pi 会读取 OpenFilm 指南（`video_manual`），在工作区生成项目文件（包含 `film.html`），打开工程（`video_open`），并抽帧预览（`video_look`）检查排版和节奏。

首次运行时，pi-webapp 会把 OpenFilm 工具链及其无头浏览器一次性准备到宿主缓存目录中，之后可重复使用。

## 3. 在 OpenFilm Studio 里精细剪辑多轨影片

在对话里打开右侧工具面板，在 **绘图与设计** 分组下选择 **Video**。内嵌的 **OpenFilm Studio** 支持将 [3D Stage](./3d) 导出的 3D 渲染镜头、透明 HTML 片头/字幕叠层与锁定的原声配乐轨（`<section locked>`）放进同一条多轨时间轴，直接拖动微调切点、淡入淡出和画面排版；切到全屏后也能通过右下角悬浮对话条继续让 Pi 协作修改。

![全屏 OpenFilm Studio 正在剪辑三轨 3D 短片工程：V2 透明片头与字幕轨、V1 3D 实渲染视频轨、A1 锁定原声配乐轨与右侧属性检查器](/images/zh/video-studio.webp)

由于 Studio 会同步并合并工作区里的外部改动，你可以放心继续让 Pi 修改文案、动画或节奏，同时保留自己在 Studio 中调整好的结果。

## 4. 渲染导出成片

让 Pi 渲染视频（`video_render`），支持按需要指定时间片段、帧率（`fps`）、并发进程数或 4K 输出。导出的 `.mp4`、`.mov` 或 `.webm` 文件会直接保存在工作区里。

## 须知

- 停用或卸载插件不会删除工作区里的视频工程和成片文件。
- Studio 作为本地回环服务由 pi-webapp 托管运行，并在服务退出时一并停止。

下一页：[模型与提供方](./models)。
