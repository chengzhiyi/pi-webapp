# pi-webapp

### You bring the craft. Your Agent does the work.

An open-source, local-first personal Agent workbench built on Pi. Add interactive plugins for the way you create—from diagrams, UI design, and video to software engineering—while your files, models, and edits stay in your hands.

[简体中文](README.zh-CN.md) · [Website](https://pi.emath.top) · [Get started](#get-started) · [Interactive plugins](#shape-your-workbench-with-interactive-plugins) · [Download desktop](#desktop-downloads) · [Architecture](#architecture-highlights) · [User guide](https://pi.emath.top/introduction) · [npm](https://www.npmjs.com/package/pi-webapp)

**Desktop test build 24:** [Direct download page](https://pi.emath.top/desktop) · [macOS Apple Silicon DMG](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/pi-0.1.73-desktop.24-mac-arm64.dmg) · [Intel, Windows & Linux downloads](#desktop-downloads) · [SHA-256 checksums](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/SHA256SUMS). These are unsigned/unnotarized test packages. See [safe installation](docs/desktop-testing.md).

[![Pi workbench with project sessions, an agent conversation, and a highlighted file preview](assets/readme/workbench.png)](assets/readme/workbench.png)

*Follow your personal Agent and inspect local workspace files side by side. Real UI, seeded demo data—not a live model transcript.*

```bash
npx pi-webapp
```

**One command for the Web. A bundled runtime for desktop. One personal Agent underneath, powered by Pi.**

## Why pi-webapp?

- **Human taste, Agent execution.** AI shouldn't turn you into a prompt slot-machine operator. You set the direction, make the creative calls, and refine the details; your Agent handles drafting, research, repetitive edits, and execution—with transparent reasoning, tool traces, and `/tree` idea branching.
- **Co-create on real canvases, never overwrite.** Go beyond plain chat bubbles. Work side by side with your Agent on real editable surfaces—diagrams, design canvases, video timelines, and local files. Your manual edits always take precedence; the Agent proposes reviewable changes instead of silently wiping out your craft.
- **Shape your own Agent with plugins.** No single monolithic app fits how everyone works. Keep a lightweight core and install interactive plugins on demand—combining Agent capabilities with dedicated visual interfaces—while keeping Pi's models, skills, and extension ecosystem intact.
- **Local-first, yours to own.** MIT licensed, running locally in your browser or desktop app, with bring-your-own-keys (BYOK) models and plain files saved right in your workspace. Run independent tasks across multiple projects without interrupting background work.

## Shape your workbench with interactive plugins

Most Agent extensions only add headless tools behind a chat box. In **pi-webapp**, optional plugins bring **both Agent actions and a full interactive workspace**—so you can direct 3D scenes, design real software interfaces, edit multi-track videos, sketch architectures, and model spreadsheets right beside your conversation, switching seamlessly from prompting to direct hands-on craft without losing context.

### 3D Stage: direct interactive 3D scenes, character animations, and video exports

**Start from a blank canvas or bundled 3D film → prompt or drop `.glb` models → pose & lock → export HD PNG/MP4.** Powered by MIT Three.js (`@chengzhiyi/pi-3d`), 3D Stage lets you co-create declarative 3D stages, 98-track keyframe animations, and click-to-toggle part interactions—or drag and drop local `.glb` / `.gltf` / `.obj` / `.stl` models straight into `scenes/`. Open the bundled **Light in the Palm · 3D Film** or **EV Concept Showroom** starter examples in one click to explore real 3D character animation and interactive doors right out of the box.

[![Fullscreen 3D Stage running the bundled Light in the Palm 3D animated short scene with 128 objects, timeline readout, and bottom-right Floating Chat bar](assets/readme/stage-3d.png)](assets/readme/stage-3d.png)

*Real 3D Stage plugin UI rendering the bundled **Light in the Palm** 3D short-film example (128 objects, 4 GLB models, 98 keyframe tracks) with a scripted prompt, not a live model transcript. Click for full size.*

- **100% local & offline:** bundled Three.js stage with zero `eval` and zero external CDN requests; models and exports commit cleanly into workspace `scenes/`.
- **Built-in animations, sub-parts & interactions:** play embedded `.glb` `AnimationClip` tracks, double-click named sub-nodes to pose them with `W`/`E`/`R` gizmos, or press **`I`** (Interact Mode) to click doors, hoods, and switches directly on canvas.
- **Human-priority locks:** lock camera poses or individual objects; conflicting Agent patches pause in a review banner (**Keep Mine / Apply Proposal**) instead of overwriting your framing.
- **Direct `pi-video` handoff:** export 1080p/4K PNGs or deterministic, zero-drop-frame MP4/WebM clips straight into `@chengzhiyi/pi-video`.

**Optional plugin:** install and enable `@chengzhiyi/pi-3d` (**3D Stage**) in **Plugins → Official plugins**. Built on MIT Three.js; not bundled or auto-installed. [Setup, bundled examples & 3D-to-video workflow](website/en/3d.md).

### OpenPencil: design real desktop & mobile software with your Agent

**Prompt the product → watch screens land live → lock layers, preview interactively, or undo.** Ask for a full desktop SaaS dashboard, a companion mobile app, or an interactive component set. Changes appear live on the [OpenPencil](https://github.com/open-pencil/open-pencil) canvas with auto-layout frames, live component variants, an instant **Undo** toast, and an **Agent** access panel where you control exactly which layers Pi may touch.

[![Fullscreen OpenPencil canvas displaying the LUMINA 04 luxury dark editorial product website desktop landing page and synchronized mobile web artboard alongside Agent revision history and layer lock controls](assets/readme/openpencil.png)](assets/readme/openpencil.png)

*Real OpenPencil plugin UI displaying a desktop SaaS dashboard (`1080 × 700`) and companion mobile app (`360 × 700`) with scripted turns, not a live model transcript. Click for full size.*

- **Production-grade design editor:** frames, auto layout, reusable component variants, pen, text, boolean operations, pages & layers, **Code** (JSX / React + Tailwind / HTML) and **Lint** panels, plus PNG/JPG/WebP/SVG export.
- **Stay in charge:** the Agent sends typed design operations, never arbitrary overwrites. Lock layers or scope edits to your selection in the **Agent** tab; undo, saving, and locking belong to you alone.
- **Interactive live Preview:** press **Preview** to run buttons, switches, sliders, tabs, and inputs as real working controls right on the canvas.
- **Local `.fig` workflow:** import `.fig`, `.jam`, `.pen`, or `.drawio` files and save back to `designs/` in your workspace so designs version cleanly alongside code.

**Optional plugin:** install and enable `@chengzhiyi/pi-pencil` (**OpenPencil**) in **Plugins → Official plugins**. Not bundled or auto-installed, runs locally with WebAssembly, needs no account; OpenPencil's own AI chat is left out because Pi handles that role. Not in a stable release yet. [Install, design & save](website/en/design.md).

### Video: direct and edit multi-track films with OpenFilm Studio

**Cut real footage & motion graphics → lock audio tracks → refine in Studio → render up to 4K.** Assemble real 3D renders exported from `pi-3d`, animated HTML title cards, lower-third captions, and locked soundtrack tracks on an embedded **OpenFilm Studio** timeline. Adjust cuts, fades, timing, or layout visually in Studio—subsequent Agent edits merge cleanly and preserve your manual tweaks and locked tracks.

[![Fullscreen OpenFilm Studio editing a multi-track 3D short film with transparent cinema title overlay, 3D video clips on V1, locked soundtrack on A1, and Properties inspector](assets/readme/video.png)](assets/readme/video.png)

*Real OpenFilm Studio UI editing a multi-track 3D film project (V2 transparent title/caption overlays, V1 3D rendered clips, A1 locked soundtrack) with a seeded workspace, not a live model transcript. Click for full size.*

- **True multi-track co-creation:** layer HTML motion titles, subtitles, 3D/MP4 footage, and locked audio tracks (`<section locked>`) in declarative `film.html` while tweaking visually in Studio.
- **Inspect before you render:** let Pi visually verify frames (`video_look`) and run multi-worker renders up to 4K MP4/MOV/WebM (`video_render`).
- **Workspace native:** every scene, asset, and `film.html` lives inside your local project directory for clean versioning and iteration.

**Optional plugin:** install and enable `@chengzhiyi/pi-video` (**Video**) in **Plugins → Official plugins**. Requires `ffmpeg`/`ffprobe` on your system; OpenFilm and its headless browser (~130 MB) download automatically on first use. [Setup & multi-track workflow](website/en/video.md).

### Excalidraw: turn complex architectures into editable diagrams

**Describe the system → refine by hand → keep the `.excalidraw` source.** Ask your Agent for a layered architecture diagram, workflow map, or concept sketch grounded in your local repository. The drawing appears right in chat; **Edit** opens the full native Excalidraw canvas—never a flattened image.

[![Fullscreen Excalidraw canvas showing a four-zone local-first AI workbench architecture diagram with CAS conflict guard loop and bottom-right Floating Chat bar](assets/readme/excalidraw.png)](assets/readme/excalidraw.png)

*Real Excalidraw plugin UI with a seeded four-zone architecture diagram, not a live model transcript. Click for full size.*

- **Create in context:** generate structured diagrams directly from your codebase or design conversation without leaving the workbench.
- **Make it yours:** rearrange boxes, re-route arrows, and tweak copy with native undo/redo—follow-up Agent iterations present a side-by-side candidate diff instead of overwriting manual changes.
- **Keep editable files:** save `.excalidraw` source or export 1×/2×/3× PNG and SVG locally.

**Optional plugin:** install and enable `@chengzhiyi/pi-excalidraw` in **Plugins → Official plugins**. Not bundled or auto-installed, needs no drawing-service account. [Setup, saving & recovery](website/en/diagrams.md).

### Sheets: model live Excel formulas and protect hand-edited cells

**Import CSV/XLSX → compute real formulas → merge updates without overwriting.** Turn raw local `.csv` or `.xlsx` files into structured multi-tab financial or operational models with real Excel formulas (`=SUM`, `=SUMIF`, `=IF`, cross-sheet rollups) on the [Univer Sheets](https://univer.ai/) canvas. Any cell you edit locks automatically; follow-up Agent batches pause in a centered conflict review modal (with a compact toolbar badge to reopen anytime) so you can merge safe updates without crowding the grid.

[![Fullscreen Sheets editor showing a 12-line Q4 SaaS Revenue and Unit Economics model with live MRR and margin formulas plus the centered floating conflict review modal protecting two hand-edited cells](assets/readme/sheets.png)](assets/readme/sheets.png)

*Real Sheets plugin UI with a seeded Q4 SaaS Revenue & Unit Economics model and floating conflict review modal, not a live model transcript. Click for full size.*

- **Raw files stay local:** import workspace `.csv` / `.xlsx` / `.pisheet` files without uploading sensitive spreadsheets to cloud spreadsheet apps; all bundled assets load offline.
- **Protected manual edits:** hand-edited cells lock automatically with a centered **Conflict Review Modal** (**Apply non-conflicting changes / Keep original**), a compact toolbar conflict pill, and per-cell unlock controls (**N protected**).
- **Formula-preserving export:** export `.xlsx` (retaining live Excel formulas and cached values), `.csv`, or `.pisheet` back to `sheets/` in your workspace.

**Optional plugin:** install and enable `@chengzhiyi/pi-sheets` (**Sheets**) in **Plugins → Official plugins**. Built on Apache-2.0 Univer Sheets core and MIT ExcelJS; not bundled or auto-installed, single-user local workspace tool. [Setup & workflow](website/en/sheets.md).

### Docs: co-author Markdown in a distraction-free paper canvas

**Open `.md` or start from a template → highlight for 1-click AI rewrites → review red/green diffs → auto-save cleanly.** Built on BlockNote/Tiptap (`@chengzhiyi/pi-docs`), Docs separates a dedicated Docs Home from a focused single-column paper canvas with default-closed drawers, floating right-edge outline, and live `π` orb selection context.

- **Never silently overwrites your prose:** Agent edits (`doc_patch`) queue as inline red/green suggestions alongside comment threads, so you accept or dismiss each change explicitly.
- **Lossless workspace `.md` sync:** preserves YAML frontmatter, leading H1 headings, and Callout blocks (`NOTE` / `TIP` / `WARNING` / `CAUTION`) with silent auto-save and external disk-conflict recovery.

**Optional plugin:** install and enable `@chengzhiyi/pi-docs` (**Docs**) in **Plugins → Official plugins**. Built on BlockNote/Tiptap; all assets bundle offline, not bundled or auto-installed, single-user local workspace tool. [Setup & workflow](website/en/docs.md).

### 3D Companion: swappable local 3D voice companion overlay

**Bring your own `.vrm`/`.glb` avatar → float transparently on desktop or in-page → talk with low-latency BYOK voice → watch live emotion & lip-sync.** Powered by MIT Three.js and generic host capabilities (`ui.overlay`, `session.events`, `voice.broker`), `@chengzhiyi/pi-companion` integrates cleanly with zero host special-casing:

- **Zero-chrome floating overlay:** transparent click-through desktop companion window with global wake shortcut (`Alt+Space`), hover micro-dock, and compact popover for avatar import/switching and mini/compact/standard sizing (plus draggable in-page web overlay).
- **Resilient dual-track voice:** connects via the host's zero-key loopback WebSocket relay for realtime voice (with `sessionResumption`/`goAway` auto-reconnect, mute, `< 10 ms` barge-in, response watchdog, and `dispatch_to_agent` background handoff), with streaming STT/TTS and local speech fallback.
- **Explicit permissions & local credentials:** reuses BYOK model keys configured in `pi-webapp` strictly server-side; microphone capture begins only after explicit user action and permission grant.

**Optional plugin:** discover and install compatible hosted v2 plugins (including `@chengzhiyi/pi-companion`) on demand from **Plugins → Discover**. Not bundled or auto-installed.

## Built-in workspace tools for engineering

Alongside visual and creative plugins, **pi-webapp** ships with built-in **Files**, **Terminal**, and **Git** panels (plus multi-tab **Web Preview** in the desktop app) for software engineering workflows—so inspecting files, reviewing diffs, and running tests stay right beside your conversation.

| Review before committing | Verify in a real terminal |
| --- | --- |
| [![Git panel showing staged tests and the highlighted free-shipping boundary fix](assets/readme/git-review.png)](assets/readme/git-review.png) | [![Integrated terminal running the demo project's tests with two passes and zero failures](assets/readme/terminal.png)](assets/readme/terminal.png) |
| Inspect the diff and stage only what you intend to commit. | Run project commands without losing the conversation. |

*Click any image for full size. Screenshots use an isolated demo repository. The terminal really runs its two regression tests; no provider credentials or private project data are used. [How these images are made](assets/readme/README.md).*

## Core features

| Capability | What you can do |
| --- | --- |
| **Live personal Agent** | Send messages and image/file attachments; pause, steer, and continue tasks; switch models, thinking levels, and project folders before the first message; run Pi extension `/` commands and skills. Render Markdown, code, math, reasoning, and tool results in context. |
| **Models, skills, and interactive plugins** | Configure BYOK providers and models, manage Pi packages/extensions/skills, toggle built-in Files, Terminal, and Git panels, install optional official plugins (**Excalidraw**, **OpenPencil**, **Video**, **Sheets**, **Docs**, **3D Stage**), or browse and install compatible npm hosted v2 plugins (such as **3D Companion**) via **Plugins → Discover**. |
| **Session trees & multi-project workspaces** | Discover saved Pi sessions, nest subagent task histories, switch between independently running chats, and explore alternatives with native **`/tree` branch navigation** (bookmark labels, filters, rewind-and-edit, and docked Markdown preview). |
| **Flexible co-creation layout** | Work in a unified 44px shell with a `Chat / Trajectory` switcher, split or fullscreen plugin canvases, a draggable floating message box in fullscreen, and multi-tab **Web Preview** in the desktop app. |
| **Local files beside the conversation** | Browse the workspace, search by name or content (`?`), follow file links from chat, **edit and save Markdown/text/code directly** (with disk-conflict protection), preview images, and open items with system apps on macOS/Windows. |
| **Integrated terminals & Git workflow** | Run interactive shells with Ctrl+C and command approval, keep processes alive when switching chats, review inline diffs, stage/commit changes, switch branches, and browse commit history. |
| **Browser and desktop entry points** | Launch locally with `npx pi-webapp`, open `/web` from Pi's terminal, or run the Electron desktop app with bundled Node/Pi and Web Preview. |

> Chats run independently, but files and Git changes in the same worktree are shared. Switching chats does not stop work; stopping the service ends its background tasks. Terminals and agent tools run with your system permissions, not in a sandbox.

## Get started

### Web: run one command

Requires **Node.js 22.19+** and npm. Run in your workspace directory:

```bash
npx pi-webapp
```

The launcher starts a local background service with the package's pinned **Pi SDK 1.3.0** and opens your browser. No global Pi installation is needed or changed. Run the command again to reopen the existing service.

On headless machines, it prints the local address. Set `PI_WEBAPP_AUTO_OPEN=0` to disable automatic browser opening.

1. Open **Settings → Models** to configure a provider and choose a model you have access to.
2. Select or add a local workspace folder, then start a conversation.
3. Open **Plugins → Official plugins** to install interactive plugins (**3D Stage**, **OpenPencil**, **Video**, **Excalidraw**, **Sheets**, **Docs**), or open the upper-right tool panel for built-in **Files**, **Terminal**, and **Git**.

Model access is required separately; a local interface does not mean offline inference. Keep token-bearing local URLs private and do not expose the service directly to the public internet.

```bash
npx pi-webapp status   # Show the running service address
npx pi-webapp stop     # Stop the service after active work finishes
```

Prefer a global command? Run `npm install -g pi-webapp`, then `pi-webapp`.

**Updates:** npm-launcher installations support **Settings → General → App updates → Update and restart**, with rollback if the new service fails to start. Finish active work first. Source checkouts and terminal `/web` sessions show version information but cannot restart from the page. See the [update guide](website/en/updates.md).

### Already using Pi in a terminal?

```bash
pi install npm:pi-webapp
pi
```

Enter **`/web`** inside Pi. The browser stays synchronized with that terminal session; Pi continues to own the agent, tools, and session storage. Exiting that Pi process ends its service.

## Desktop downloads

**Latest desktop test release: [pi 0.1.73 · build 24](https://github.com/chengzhiyi/pi-webapp/releases/tag/desktop-v0.1.73-b24)** (direct mirror: [pi.emath.top/desktop](https://pi.emath.top/desktop)). Download the installer for your operating system and CPU:

| Platform | Download |
| --- | --- |
| **macOS · Apple Silicon (arm64)** | [Download DMG](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/pi-0.1.73-desktop.24-mac-arm64.dmg) |
| **macOS · Intel (x64)** | [Download DMG](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/pi-0.1.73-desktop.24-mac-x64.dmg) |
| **Windows · x64** | [Download EXE installer](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/pi-0.1.73-desktop.24-win-x64.exe) |
| **Linux · x64** | [Download AppImage](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/pi-0.1.73-desktop.24-linux-x86_64.AppImage) |

[All releases](https://github.com/chengzhiyi/pi-webapp/releases) · [SHA256SUMS](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/SHA256SUMS) · [Build/runtime metadata](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.73-b24/desktop-release.json)

**Build 24 (bundles pi-webapp 0.1.73) highlights:** adds generic transparent desktop overlays (`ui.overlay`) with global wake shortcut and macOS audio-input permissions, zero-key loopback realtime voice relay (`voice.broker`), live `session.events` activity streaming, and unified npm plugin discovery. See the full [Changelog](website/en/changelog.md).

**Build 12 fixes desktop quit responsiveness.** Quit confirmations focus the main window, closing a loading window no longer opens a blocking error alert, and a failed backend stop offers a desktop-only exit. Existing background services remain available.

**Build 14 adds safe transfer from an old shared launcher.** Build 12 already supports preview updates, but attaching it to a build 10 backend preserves the old launcher's capabilities. With build 14 installed, first update the business package on Stable, then use **pi → 安全切换到当前桌面启动器…**. Handoff waits for idle chats, closed terminals and real drawing save confirmation, preserves the local address and recovery copies, and never force-stops the old owner. Then select Preview and update; the selected channel/release persist across restarts. Preview chooses the newer of npm’s `latest` and `alpha`; an older alpha is not offered as an upgrade. Current-window, launcher and business-package versions are shown separately. Existing npm 0.1.26/0.1.27 services remain available for attachment without taking over their tasks.

**Build 16 refreshes the bundled interface.** The native desktop menus and dialogs follow the selected language; text, links and editors get native right-click menus; workspaces and chats open their actions on right-click; copy controls fall back when clipboard permission is denied; stale model errors clear after a successful retry; and activity durations are human-readable.

**Build 17 bundles pi-webapp 0.1.52.** Errors appear as toasts and model errors as readable cards; chat markdown uses the shared renderer; streaming no longer re-renders settled history and the markdown renderer loads after startup; conversation titles use the available width; workspace sessions keep their Pi extensions; and activity elapsed time survives switching chats.

The **pi** desktop app bundles Node and Pi—no separate runtime installation needed. It can reuse a compatible Web service, open the same service in your browser, and let you choose whether background tasks continue after closing the app. Bring your own model credentials, Git/SSH setup, and project toolchains.

- **Install:** macOS: drag **pi.app** from the DMG into Applications. Windows: run the EXE installer. Linux: make the AppImage executable and run it; see the release notes for the FUSE alternative.
- **Verify:** compare the installer with `SHA256SUMS` from the same release. Confirm **build 24** in **pi → 关于 pi (About pi)**. Quit the old desktop before replacing it; do not delete `~/.pi`.
- **Test-release limits:** these are opt-in prereleases, not publisher-signed stable distributions. macOS uses ad-hoc signatures without Apple notarization and may be blocked by Gatekeeper; follow the [macOS test installation guide](docs/desktop-testing.md) and stop if verification fails. Windows/Linux packages are unsigned. Never disable system security globally. Desktop shell updates require manual installation; business-package updates use the app's Settings. Windows ARM and Linux ARM are not included.

## Architecture highlights

**Shared React workbench → local Node host → Pi execution.** This is a local, modular application—not a microservice cluster. Pi owns agent execution and session persistence; pi-webapp adds the personal workbench interface, session orchestration, and zero-intrusion plugin host.

[![Five-layer system architecture: Launchers & Shells, Browser Workbench, Host Server Core, Capability Plugins & Contracts (with optional Hosted Workers), and Runtime & Ecosystem](assets/readme/architecture-en.png)](assets/readme/architecture-en.png)

*Data and control flow from Browser/Electron and CLI/Pi launchers down through the shared React workbench, Loopback HTTP/NDJSON transport, local Node host, built-in and hosted plugins, and Pi SDK/system resources. Peers within a layer do not imply sequential calls. Click to view full size.*

| Design choice | Why it matters |
| --- | --- |
| **Thin Pi adapter, separate host** | Agent integration stays small; server orchestration, browser UI, and workspace capabilities have explicit ownership instead of growing inside one extension entry point. |
| **Typed, validated cross-boundary contracts** | Browser code uses wire DTOs rather than Node/Pi runtime objects. HTTP actions and NDJSON events keep commands and live state updates explicit. |
| **Plugin-owned capabilities** | Built-in Git, Files, and Terminal each own their server/client/contracts and cleanup. A registry dispatches requests; the host workbench manages tabs, docking, focus, and session identity. |
| **Lifecycle-aware sessions** | Background sessions retain progress and pending interactions when you navigate away. Switching a chat preserves tool resources; closing a tab disposes its resource. |
| **Guardrails at the host boundary** | Loopback transport uses token/origin checks; file previews enforce workspace and symlink boundaries. Git writes reject stale state and coordinate known chats sharing the worktree. These checks are not an OS sandbox. |
| **One UI across entry points** | React + TypeScript power the workbench, Vite/esbuild bundle the app, and Electron provides the desktop shell without a separate conversation UI. |

**Optional, not built in:** 3D stages belong to `@chengzhiyi/pi-3d` (3D Stage), UI designs to `@chengzhiyi/pi-pencil` (OpenPencil), video authoring to `@chengzhiyi/pi-video` (OpenFilm), drawings to `@chengzhiyi/pi-excalidraw` (Excalidraw), spreadsheets to `@chengzhiyi/pi-sheets` (Univer Sheets), and collaborative Markdown documents to `@chengzhiyi/pi-docs` (Docs), each installed and enabled explicitly in Plugins. The host ships no editor/fonts and does not auto-install them on offline startup. Hosted plugins use a separate Node process for lifecycle management—not a security sandbox. Development protocol/plugin artifacts on this branch are verification-only, not a published release. See [drawing migration and recovery](docs/diagrams.md) for update behavior and preserved backups.

### Source map

| Directory | Responsibility |
| --- | --- |
| `web/src/ui/` · `src/host/client/` | Shared UI, conversation shell, workbench, and browser plugin management |
| `src/host/server/` | Transport, sessions, workspaces, model configuration, and plugin lifecycle |
| `src/adapters/pi/` | Thin Pi extension entry point |
| `src/plugins/builtin/` | Files, Git, Terminal, and desktop Web Preview; each owns server, client, and contracts |
| `src/contracts/` · `src/platform/telemetry/` | Wire contracts and shared diagnostics |
| `bin/` · `desktop/` | CLI launcher and Electron shell |

Read the [architecture and ownership guide](docs/architecture.md) or [Web plugin integration notes](docs/web-plugins.md) for lifecycle and extension details. For the broader design rationale behind stateful UI plugins, `CLI + SKILL` context economics, and unified canvas revisions—or to run the exact same Hosted Protocol v2 plugins from Claude Code, Codex, Antigravity, Gemini CLI, or Cursor—see **[Beyond Chat and MCP: Local Visual Co-Creation Guide](https://github.com/chengzhiyi/colayer/blob/main/docs/guides/visual-co-creation.md)** and [CoLayer](https://github.com/chengzhiyi/colayer).

## Guides & development

- **New users:** [Quick start](website/en/getting-started.md) · [Conversations](website/en/conversation.md) · [Sessions and workspaces](website/en/sessions.md) · [Files, terminal and Git](website/en/workspace-tools.md) · [3D Stage](website/en/3d.md) · [UI design](website/en/design.md) · [Video](website/en/video.md) · [Diagrams](website/en/diagrams.md) · [Spreadsheets](website/en/sheets.md)
- **Configuration:** [Overview](website/en/configuration.md) · [Models and providers](website/en/models.md) · [Packages, skills and plugins](website/en/extensions.md) · [Updates](website/en/updates.md) · [Security and privacy](website/en/security.md)
- **Help and reference:** [Troubleshooting](website/en/troubleshooting.md) · [FAQ](website/en/faq.md) · [Command line](website/en/reference/cli.md) · [Environment variables](website/en/reference/environment.md)
- **Contributors:** [Architecture](docs/architecture.md) · [Web plugins](docs/web-plugins.md) · [Desktop builds](docs/desktop.md) · [Developers](website/en/developers.md)

The guides are also built as a searchable site with `npm run docs:build` (preview it with `npm run docs:dev`, after `npm --prefix website ci`). They are written as VitePress pages under `website/en/` (Chinese in `website/zh/`) and published at <https://pi.emath.top>.

The guides follow the source tree; installed versions may differ. For desktop availability, use the verified release links above and their release notes.

### Develop locally

Before opening a pull request, read [CONTRIBUTING.md](CONTRIBUTING.md).

```bash
npm ci
npm run lint
npm run check
npm test
npm run start   # Build and launch the local service
```

`npm run start` builds and launches the background service. After changing extension code, run `npm run stop` and `npm run start`; reloading the browser alone does not replace the bridge. With `pi -e .`, rebuild and enter `/reload`, then `/web` in Pi.

For desktop development: `npm run desktop:prepare` → `npm run desktop:start`. `npm run desktop:package` creates a host-native installer in `desktop-release/`. For trusted local plugin development, see `PI_WEBAPP_PLUGIN_DEV_ROOTS` in the [plugin notes](docs/web-plugins.md).

---

[Report a bug or request a feature](https://github.com/chengzhiyi/pi-webapp/issues) · [Star on GitHub](https://github.com/chengzhiyi/pi-webapp)

MIT licensed. See [LICENSE](LICENSE).
