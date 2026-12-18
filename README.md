# pi-webapp

### You bring the craft. Your Agent does the work.

An open-source, local-first personal Agent workbench built on Pi. Add interactive plugins for the way you create—from diagrams, UI design, and video to software engineering—while your files, models, and edits stay in your hands.

[简体中文](README.zh-CN.md) · [Get started](#get-started) · [Interactive plugins](#shape-your-workbench-with-interactive-plugins) · [Download desktop](#desktop-downloads) · [Architecture](#architecture-highlights) · [User guide](website/en/introduction.md) · [npm](https://www.npmjs.com/package/pi-webapp)

**Desktop test build 22:** [macOS Apple Silicon DMG](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.68-b22/pi-0.1.68-desktop.22-mac-arm64.dmg) · [Intel, Windows & Linux downloads](#desktop-downloads) · [SHA-256 checksums](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.68-b22/SHA256SUMS). These are unsigned/unnotarized test packages. See [safe installation](docs/desktop-testing.md).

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

Most Agent extensions only add headless tools behind a chat box. In **pi-webapp**, optional plugins bring **both Agent actions and a full interactive workspace**—so you can switch from conversation to direct hands-on refinement without losing context.

### Excalidraw: turn ideas into editable diagrams

**Describe it → refine it → keep it.** Ask your Agent for an architecture diagram, flowchart, or concept sketch. The drawing appears in the conversation; **Edit** opens the native Excalidraw canvas—not a flattened image.

[![Fullscreen Excalidraw canvas showing a three-zone architecture diagram alongside the bottom-right Floating Chat window](assets/readme/excalidraw.png)](assets/readme/excalidraw.png)

*Real plugin UI with a seeded example, not a live model transcript. Click the image for full size.*

- **Create in context:** describe the visual right in your conversation, grounded in your local workspace files.
- **Make it yours:** move shapes, edit labels, adjust layout with native undo/redo—and when you ask the Agent to iterate afterward, review proposed changes side by side instead of overwriting your manual edits.
- **Keep the result:** save editable `.excalidraw` source to your workspace or export PNG/SVG directly from the canvas.

**Optional plugin:** explicitly install and enable `@chengzhiyi/pi-excalidraw` in **Plugins → Official plugins**, using an available compatible release. It is not bundled or auto-installed, and needs no drawing-service account. [Setup, saving & recovery](docs/diagrams.md).

### OpenPencil: design screens with your Agent on a real canvas

**Ask → see it land → undo or refine.** Ask for a landing screen, a dashboard, or a reusable component. Changes appear live on the [OpenPencil](https://github.com/open-pencil/open-pencil) canvas with modified frames selected and an instant **Undo** for the latest step.

[![Fullscreen OpenPencil canvas displaying three FinTech screens with the Undo toast and bottom-right Floating Chat window](assets/readme/openpencil.png)](assets/readme/openpencil.png)

*Real plugin UI with a scripted agent turn, not a live model transcript. Click the image for full size.*

- **A full design editor:** frames, auto layout, components, pen, text, boolean operations, pages and layers, plus Code (JSX / React + Tailwind / HTML) and Lint panels and PNG/JPG/WebP/SVG export.
- **Stay in charge:** the Agent sends typed design operations, never arbitrary overwrites. Lock layers or scope edits to your selection; undo, saving, and locking belong to you alone.
- **Preview it live:** **Preview** runs the design interactively on canvas—buttons, switches, sliders, tabs, and inputs all work as real controls.
- **Keep it local:** save designs as `.fig` files under `designs/` in your workspace so they version cleanly alongside everything else.

**Optional plugin:** install and enable `@chengzhiyi/pi-pencil` (**OpenPencil**) in **Plugins → Official plugins**. It is not bundled or auto-installed, runs locally, and needs no account; OpenPencil's own AI chat is left out because Pi handles that role. Not in a stable release yet. [Install, design & save](website/en/design.md).

### Video: direct and refine films with OpenFilm

**Pitch the story → fine-tune in Studio → keep iterating.** Ask your Agent to assemble a narrated or animated video in HTML, inspect frame previews, and render MP4/MOV/WebM. Open the embedded **OpenFilm Studio** to adjust pacing and layout yourself—subsequent Agent edits merge and preserve your manual tweaks.

[![Fullscreen OpenFilm Studio with dark-gradient teaser scenes, timeline strip, and bottom-right Floating Chat window](assets/readme/video.png)](assets/readme/video.png)

*Real OpenFilm Studio UI with a seeded two-scene teaser, not a live model transcript. Click the image for full size.*

- **Agent + Studio together:** your Agent generates and updates scenes while you direct timing and layout visually in Studio without losing edits.
- **Inspect and render:** capture frame previews (`video_look`) and run multi-worker renders up to 4K (`video_render`).
- **Workspace native:** film projects live directly in your local folder so you can iterate and version them on your own terms.

**Optional plugin:** install and enable `@chengzhiyi/pi-video` (**Video**) in **Plugins → Official plugins**. Requires `ffmpeg`/`ffprobe` on your system; OpenFilm and its headless browser (~130 MB) download automatically on first use. [Setup & workflow](website/en/video.md).

### Sheets: clean CSVs, compute live formulas, and never lose hand-edited cells

**Import CSV/XLSX → edit directly → merge without overwriting.** Let your Agent normalize local `.csv` or `.xlsx` files into multi-tab workbooks with real Excel formulas (`=SUMIF`, `=SUM`, `=IF`, cross-sheet references) on the [Univer Sheets](https://univer.ai/) canvas. Any cell you edit manually locks automatically, and follow-up Agent updates stop at a conflict banner so you can review and apply only non-conflicting changes before exporting formula-preserving `.xlsx` locally.

[![Fullscreen Sheets editor showing the conflict banner comparing Your value (protected) with Agent proposed and Apply non-conflicting changes button](assets/readme/sheets.png)](assets/readme/sheets.png)

*Real plugin UI with seeded demo data, not a live model transcript. Click the image for full size.*

- **Raw files stay local:** import workspace `.csv` / `.xlsx` / `.pisheet` files on disk without uploading raw spreadsheets to external cloud spreadsheet apps; all bundled assets load offline.
- **Protected manual edits:** hand-edited cells stay locked with an explicit **Apply non-conflicting changes / Keep original** diff banner and per-cell unlock controls (**N protected**).
- **Live formulas out:** export `.xlsx` (with live Excel formulas and cached values), `.csv`, or `.pisheet` back to `sheets/` in your workspace.

**Optional plugin:** install and enable `@chengzhiyi/pi-sheets` (**Sheets**) in **Plugins → Official plugins**. Built on Apache-2.0 Univer Sheets core and MIT ExcelJS; not bundled or auto-installed, single-user local workspace tool. [Setup & workflow](website/en/sheets.md).

### 3D Stage: build interactive 3D scenes, pose sub-parts, and export for `pi-video`

**Blank 3D studio → drop models or prompt → interact & lock → export HD PNG/MP4.** Start from a clean theme-synced Three.js canvas (`@chengzhiyi/pi-3d`): ask your Agent to build declarative 3D scenes, animations, and click-to-toggle interactions (such as opening car doors or lifting roofs), or drag and drop `.glb` / `.gltf` / `.obj` / `.stl` models straight into `scenes/`. Play embedded `.glb` animations, double-click named sub-parts to pose them directly, lock your camera or objects against overwrites, and export 1080p/4K PNGs or zero-drop-frame MP4/WebM clips into `@chengzhiyi/pi-video`.

- **Local-first & offline:** bundled Three.js stage with zero `eval` and zero external CDN requests; imports convert and commit cleanly into workspace `scenes/`.
- **Interactive parts & embedded animations:** toggle **Interact Mode (`I`)** to click doors/switches directly on canvas, switch `.glb` `AnimationClip` tracks, and animate sub-parts via `"<objectId>::<subNodeName>"`.
- **Human-priority locks:** lock camera poses or individual objects; conflicting Agent patches pause in a review banner (**Keep Mine / Apply Proposal**) instead of overwriting your adjustments.

**Optional plugin:** install and enable `@chengzhiyi/pi-3d` (**3D Stage**) in **Plugins → Official plugins**. Built on MIT Three.js; not bundled or auto-installed. [Setup & workflow](website/en/3d.md).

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
| **Models, skills, and interactive plugins** | Configure BYOK providers and models, manage Pi packages/extensions/skills, toggle built-in Files, Terminal, and Git panels, and install optional interactive plugins (**Excalidraw** diagrams, **OpenPencil** UI design, **Video** via OpenFilm, **Sheets** spreadsheets, **3D Stage** interactive Three.js scenes, and compatible third-party Web plugins). |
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
3. Open **Plugins → Official plugins** to install interactive plugins (**Excalidraw**, **OpenPencil**, **Video**, **Sheets**), or open the upper-right tool panel for built-in **Files**, **Terminal**, and **Git**.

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

**Latest desktop test release: [pi 0.1.68 · build 22](https://github.com/chengzhiyi/pi-webapp/releases/tag/desktop-v0.1.68-b22).** Download the installer for your operating system and CPU:

| Platform | Download |
| --- | --- |
| **macOS · Apple Silicon (arm64)** | [Download DMG](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.68-b22/pi-0.1.68-desktop.22-mac-arm64.dmg) |
| **macOS · Intel (x64)** | [Download DMG](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.68-b22/pi-0.1.68-desktop.22-mac-x64.dmg) |
| **Windows · x64** | [Download EXE installer](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.68-b22/pi-0.1.68-desktop.22-win-x64.exe) |
| **Linux · x64** | [Download AppImage](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.68-b22/pi-0.1.68-desktop.22-linux-x86_64.AppImage) |

[All releases](https://github.com/chengzhiyi/pi-webapp/releases) · [SHA256SUMS](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.68-b22/SHA256SUMS) · [Build/runtime metadata](https://github.com/chengzhiyi/pi-webapp/releases/download/desktop-v0.1.68-b22/desktop-release.json)

**Build 12 fixes desktop quit responsiveness.** Quit confirmations focus the main window, closing a loading window no longer opens a blocking error alert, and a failed backend stop offers a desktop-only exit. Existing background services remain available.

**Build 14 adds safe transfer from an old shared launcher.** Build 12 already supports preview updates, but attaching it to a build 10 backend preserves the old launcher's capabilities. With build 14 installed, first update the business package on Stable, then use **pi → 安全切换到当前桌面启动器…**. Handoff waits for idle chats, closed terminals and real drawing save confirmation, preserves the local address and recovery copies, and never force-stops the old owner. Then select Preview and update; the selected channel/release persist across restarts. Preview chooses the newer of npm’s `latest` and `alpha`; an older alpha is not offered as an upgrade. Current-window, launcher and business-package versions are shown separately. Existing npm 0.1.26/0.1.27 services remain available for attachment without taking over their tasks.

**Build 16 refreshes the bundled interface.** The native desktop menus and dialogs follow the selected language; text, links and editors get native right-click menus; workspaces and chats open their actions on right-click; copy controls fall back when clipboard permission is denied; stale model errors clear after a successful retry; and activity durations are human-readable.

**Build 17 bundles pi-webapp 0.1.52.** Errors appear as toasts and model errors as readable cards; chat markdown uses the shared renderer; streaming no longer re-renders settled history and the markdown renderer loads after startup; conversation titles use the available width; workspace sessions keep their Pi extensions; and activity elapsed time survives switching chats.

The **pi** desktop app bundles Node and Pi—no separate runtime installation needed. It can reuse a compatible Web service, open the same service in your browser, and let you choose whether background tasks continue after closing the app. Bring your own model credentials, Git/SSH setup, and project toolchains.

- **Install:** macOS: drag **pi.app** from the DMG into Applications. Windows: run the EXE installer. Linux: make the AppImage executable and run it; see the release notes for the FUSE alternative.
- **Verify:** compare the installer with `SHA256SUMS` from the same release. Confirm **build 22** in **pi → 关于 pi (About pi)**. Quit the old desktop before replacing it; do not delete `~/.pi`.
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

**Optional, not built in:** drawings belong to the official `@chengzhiyi/pi-excalidraw` plugin, UI designs to `@chengzhiyi/pi-pencil` (OpenPencil), video authoring to `@chengzhiyi/pi-video` (OpenFilm), and spreadsheets to `@chengzhiyi/pi-sheets` (Univer Sheets), each installed and enabled explicitly in Plugins. The host ships no editor/fonts and does not auto-install it on offline startup. Hosted plugins use a separate Node process for lifecycle management—not a security sandbox. Development protocol/plugin artifacts on this branch are verification-only, not a published release. See [drawing migration and recovery](docs/diagrams.md) for update behavior and preserved backups.

### Source map

| Directory | Responsibility |
| --- | --- |
| `web/src/ui/` · `src/host/client/` | Shared UI, conversation shell, workbench, and browser plugin management |
| `src/host/server/` | Transport, sessions, workspaces, model configuration, and plugin lifecycle |
| `src/adapters/pi/` | Thin Pi extension entry point |
| `src/plugins/builtin/` | Files, Git, Terminal, and desktop Web Preview; each owns server, client, and contracts |
| `src/contracts/` · `src/platform/telemetry/` | Wire contracts and shared diagnostics |
| `bin/` · `desktop/` | CLI launcher and Electron shell |

Read the [architecture and ownership guide](docs/architecture.md) or [Web plugin integration notes](docs/web-plugins.md) for lifecycle and extension details.

## Guides & development

- **New users:** [Quick start](website/en/getting-started.md) · [Conversations](website/en/conversation.md) · [Sessions and workspaces](website/en/sessions.md) · [Files, terminal and Git](website/en/workspace-tools.md) · [Diagrams](website/en/diagrams.md) · [UI design](website/en/design.md) · [Video](website/en/video.md)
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
