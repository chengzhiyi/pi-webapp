# Changelog

What's new in each release, newest first. Check **Pi Settings → General** for the version you're running, and **pi → About pi** for the desktop build.

pi-webapp ships two ways. The npm package (the web launcher, and the service inside the desktop app) is published on every release, and **Update and restart** installs it in both; see [Updates](./updates). The desktop app gets a new installer build less often. Each entry below is either a desktop build or an npm release with notable changes, and lists everything since the entry before it. **Unreleased** is what the [preview channel](./updates#channels) has that no stable release has yet.

## Unreleased {#unreleased}

Ready on the `alpha` preview channel and queued for the next stable release:

- **Desktop overlay autoplay & floating microphone prompt (`#271`).** Enabled non-gesture audio playback in the desktop shell and ensured overlay microphone permission dialogs stay visible even when the main window is in the background.
- **Realtime voice relay keepalive & silence hallucination guard (`#271`).** Added RFC 6455 Ping/Pong keepalive and `setNoDelay` to the loopback WebSocket voice relay, plus a server-side PCM16 WAV near-silence gate and stricter anti-hallucination instructions for Gemini STT.
- **Telemetry & test reliability fixes (`#269`, `#270`).** Classified `stopReason=error` as warning, filtered expected no-active-session noise, and fixed workspace asset test teardown races.

## pi 0.1.73 · desktop build 24 · 2026-12-27 {#v0-1-73}

Stable npm release and desktop test build 24. Install the service update with **Update and restart** in the web launcher or desktop app, or download build 24 on [Desktop app](./desktop).

### Highlights

- **Generic transparent overlays & realtime voice host foundation (`#255`, `#266`).** Added zero-intrusion Hosted v2 capabilities `ui.overlay` (transparent click-through desktop companion window with global wake shortcut and in-page web overlay), `session.events` (live sanitized session activity stream), and `voice.broker` (zero-key loopback WebSocket realtime relay with provider failover and streaming STT/TTS) powering plugins such as `@chengzhiyi/pi-companion`.
- **Unified npm plugin discovery (`#265`, `#268`).** Refreshed Plugins into a minimalist two-tab Installed / Discover experience to search, inspect, and install compatible hosted v2 npm plugins on demand.

### Improvements and fixes

- **macOS microphone permissions & non-blocking overlay lifecycle.** Added macOS audio-input entitlement and OS permission checks, treated overlay mounts as non-authoring views so hot-reload and shutdown never hit `view_barrier`, and added a pause-updates guard for local desktop builds.

## pi 0.1.71 · 2026-12-26 {#v0-1-71}

Stable npm release (with updated desktop installers when shell inputs change). Install it with **Update and restart** in the web launcher or desktop app, or download the latest desktop build on [Desktop app](./desktop).

### Highlights

- **Multi-machine collaboration (Phases 1–3).** Added the unified multi-machine sidebar with embedded remote stage (`#239`), cross-machine `@machine` task delegation with approvals and `CoordinationPanel` (`#245`), and deterministic compute offload for long-running workflow jobs with incremental content-addressed blob transfer, verified remote asset materialization, and live job progress/cancel controls (`#248`).
- **Calm first-run onboarding & hero starters.** Streamlined first-run model setup and added minimalist empty-conversation hero starter tiles that install/enable offline-ready official plugins inline and pre-activate deferred tools (`#249`).
- **Optional local Blender toolchain & official plugin catalog sync.** Extended hosted `ToolchainDefinition` / `HostedJobRunner` with plugin-agnostic system-binary toolchains and SHA-256 verified bridge scripts (`#250`), and updated official catalog baselines to `@chengzhiyi/pi-3d@0.1.14` (pluggable `RenderBackend` with optional local Blender Cycles/EEVEE bridge) and `@chengzhiyi/pi-video@0.1.6` (async `workflow.jobs` progress & render node selector).
- **Generic selection, version & edit-boundary references.** Added cryptographically verified selection, version, and edit-boundary references so interactive plugins can pass exact human selections into agent turns without losing scope (`#238`).

### Improvements and fixes

- **Durable, cross-service workspace registry locking & clean shutdown.** Serialized `workspaces.json` writes with a kernel-managed SQLite `BEGIN EXCLUSIVE` lock (`409` conflict handling, zero stale lock files on crash), fsynced atomic writes, and drained in-flight mutations on shutdown (`#244`, `#246`).
- **Diagnostics, reload & cross-platform hardening.** Guarded `workspaceList` against concurrent TUI reload races, carried host path separators on directory listings, stopped reporting warning-level tool failures as Hub errors, and hardened launcher/test timeouts (`#240`, `#243`, `#247`).

## pi 0.1.70 · 2026-12-23 {#v0-1-70}

Stable npm release. Install it with **Update and restart** in the web launcher or desktop app. This updates the service, not the desktop installer.

### Highlights

- **Lazy-loaded hosted plugin tools (`tool_search`).** Hosted plugin tool schemas are now exposed on demand via deferred loading and `tool_search`, reducing prompt token overhead while keeping background plugin controllers deferred until opened.
- **Direct `.glb` file handler in 3D Stage.** Clicking a `.glb` file in the workspace file tree now opens directly in **3D Stage** (`@chengzhiyi/pi-3d@0.1.11`) with automatic camera framing.
- **Official plugin catalog synced to latest releases.** Updated recommended catalog baselines to `@chengzhiyi/pi-docs@0.1.0` (now published on npm), `@chengzhiyi/pi-3d@0.1.11`, `@chengzhiyi/pi-excalidraw@0.1.15`, `@chengzhiyi/pi-pencil@0.0.10`, `@chengzhiyi/pi-video@0.1.4`, and `@chengzhiyi/pi-sheets@0.1.4`.

### Improvements and fixes

- **macOS fullscreen sidebar toggle & opt-in diagnostics.** Unified macOS fullscreen sidebar toggle behavior, Pi Hub anonymous opt-in diagnostics, and hosted plugin audit fixes.
- **Static web asset inventory refresh.** Server static asset inventory now refreshes automatically after atomic `web/dist` rebuilds, eliminating stale bundle references.
- **Release reliability & documentation cover refresh.** Guarded npm release verification against async registry indexing races and refreshed the capability matrix and Midnight Desk 3D Stage cover artwork.

## pi 0.1.69 · 2026-12-22 {#v0-1-69}

Stable npm release. Install it with **Update and restart** in the web launcher or desktop app. This updates the service, not the desktop installer.

### Highlights

- **Docs plugin (optional).** Install `@chengzhiyi/pi-docs` from **Plugins → Official plugins** for a distraction-free block Markdown workbench built on BlockNote/Tiptap: single-column paper canvas, Docs Home with templates, lossless YAML frontmatter/H1/Callout roundtrip, silent workspace `.md` auto-save with disk-conflict recovery, live `π` orb selection context, 1-click AI rewrites, inline comments, and reviewable red/green suggestions. See [Collaborative Markdown with Docs](./docs).
- **Direct file handlers & floating workspace file drawer.** Installed plugins can now register interactive file handlers (`.excalidraw`, `.fig`, `.xlsx`/`.pisheet`, `.pi3d`, `.pidoc`, and **Open With** for `.md`/`.csv`) directly from the workspace file tree, paired with a quick floating file drawer in fullscreen canvases.
- **Multi-tab side chats & hosted command prompts.** Open multiple independent side-chat tabs with automatic titling, prioritized side tools in the `/` command menu, and hosted plugin command prompts.

### Improvements and fixes

- **Atomic browser builds (`web/dist`).** Browser bundles now stage and swap atomically so rebuilding locally never serves 404 blank pages while the service is running.
- **Graceful clean-view release on `pagehide`.** Clean, idle hosted plugin views now send a keepalive `close` when closing or reloading a window so stale ghost views do not block subsequent plugin updates, while dirty views retain strict explicit recovery.
- **Workspace assets & external disk sync.** Added host `workspace.assets` broker support and improved external disk-change conflict handling across hosted plugins.

## Desktop build 22 · pi 0.1.68 · 2026-12-18 {#build-22}

- **One-click recovery for unresponsive backends.** When startup encounters a hung or I/O-stalled local service, the desktop app shows a single-step **Restart Backend & Open** dialog (no terminal commands or multi-step prompts) that cleanly escalates to force cleanup and reopens immediately.
- **Automatic background self-healing and idle-quit cleanup.** The launcher now runs a health watchdog that detects stalled idle Pi processes and restarts them on the same loopback address; desktop quit automatically stops completely idle owned backends so empty daemons do not linger across sleep/wake cycles, and macOS sleep/resume refreshes backend tracking.
- **Runtime hardening & branding refresh.** Bundles `0.1.67+` runtime fixes (`UV_THREADPOOL_SIZE=16`, bounded dev plugin watcher shutdown, `io_stalled` health detection, `stop --force` escalation with `SIGKILL` fallback) and the unified U2 Monolith Ink Porcelain icon set.

## Desktop build 21 · pi 0.1.64 · 2026-12-14 {#build-21}

- Bundles the `pi-webapp` service from `0.1.62+`, including the **Sheets** and **3D Stage** official plugin catalog integrations, HTML/SVG/Mermaid markdown code previews, and persisted model and thinking-level defaults.
- Adds an Electron subframe navigation guard for isolated HTML code preview frames, keeps `desktop/check-pty.cjs` compatibility for older upgraders, and mirrors desktop installers to Cloudflare R2 for faster direct downloads on the [Desktop app](./desktop) page.

## pi 0.1.62 · 2026-12-14 {#v0-1-62}

Stable npm release. Install it with **Update and restart** in the web launcher or desktop app. This updates the service, not the desktop installer.

### Highlights

- **Sheets plugin (optional).** Install `@chengzhiyi/pi-sheets` from **Plugins → Official plugins** to turn local `.csv` or `.xlsx` files into multi-sheet Univer workbooks with live Excel formulas, automatic protection of hand-edited cells with conflict review, and `.xlsx`/`.csv`/`.pisheet` export. See [Spreadsheets with Sheets](./sheets).
- **3D Stage plugin (optional).** Install `@chengzhiyi/pi-3d` from **Plugins → Official plugins** to build interactive Three.js 3D scenes, import `.glb`/`.gltf`/`.obj`/`.stl` models, play embedded GLB animations, pose or click sub-parts, lock manual camera and object transforms, and export HD PNGs, `.glb`, or video clips for OpenFilm. See [3D Stage with Three.js](./3d).
- **HTML, SVG, and Mermaid previews in chat.** Render Mermaid diagrams, SVG images (with zoom and download), and HTML previews inside an isolated zero-network sandbox directly from markdown code blocks.

### Improvements and fixes

- Remember the selected model and thinking level across new chats, history switches, restarts, and blank TUI/SDK switches.
- Preserve conversation auto-follow across layout shrinks and scroll anchoring.
- Restore the `desktop/check-pty.cjs` shim for clean upgrades from `<= 0.1.61`.

### For plugin developers

- Decouple host plugin internals with declarative UI views and external plugin registry support.

## Desktop build 20 · pi 0.1.60 · 2026-12-07 {#build-20}

- On Apple Silicon, a project-signed desktop test build can **automatically update on normal quit** when you opt in. It keeps the previous build for rollback and requires an installer with the project's update key.

## pi 0.1.59 · 2026-12-04 {#v0-1-59}

Stable npm release. Install it with **Update and restart** in the web launcher or desktop app. This updates the service, not the desktop installer.

### Highlights

- **Video workspace (optional).** Ask Pi to create a video with OpenFilm, adjust it in Studio, and let Pi continue without losing your edits. The separately published **Video** plugin is installed from **Plugins → Official plugins** once available. It requires `ffmpeg` and downloads OpenFilm and its browser (about 130 MB) on first use.
- **Multiple Web Preview tabs.** In a compatible desktop build, conversation links open in separate preview tabs by default, each with its own history. In fullscreen, use **Chat** to return to the current conversation without closing the page or losing your draft. See [Preview a website](./desktop#web-preview).
- **Choose the project before you send.** In a new chat, use the project name below the message box to switch workspaces or browse for another directory when available. See [Choose a project directory](./sessions#choose-project-directory).

### Improvements and fixes

- The `/` menu in Web workspaces shows the Pi extension commands registered in the current session. Select a command or type it directly; commands that require terminal UI still need the terminal. Skills and extension commands now use the same style of badge in the message box.
- With pi-webapp installed as a Pi package, set a fixed listening port for `/web` or automatic startup. If the configured port is invalid or occupied, the Web service won't start, but Pi keeps running. See [Fixed ports and Docker](./use-from-pi#fixed-ports-and-docker).

## pi 0.1.58 · 2026-11-28 {#v0-1-58}

Stable npm release. Install it with **Update and restart** in the web launcher or desktop app. This updates the service, not the desktop installer; see [Desktop build 18](#build-18) for the separate test installer.

### Highlights

- **Subagent tasks under their parent chat.** Expand the parent in the session list or search by task name to see the saved task's status, result, and trajectory. The task history is read-only, and you can jump back to the parent chat. See [View subagent tasks](./sessions#view-subagent-tasks).
- **Check for updates and manage the service from the CLI.** Use `pi-webapp update --check` to check for a stable update without installing it. Use `logs`, `doctor`, and `restart` to inspect logs, diagnose startup issues, or restart a supported background service. See the [CLI reference](./reference/cli).

### Improvements and fixes

- If closing a plugin tab fails to save, the tab stays open and can still respond to later save requests from plugin updates or uninstall.
- The workbench **Start** tab uses compact cards grouped by tool type. Cards reflow when you resize or split the pane, and **Web Preview** appears only where the desktop preview is available.
- From a browser opened by the local Pi launcher, use the file **Open** menu to open workspace files in system apps or reveal them in the file manager on macOS and Windows.
- Open conversation navigation from the sidebar toggle without leaving the fullscreen workspace.

### For plugin developers

- Launcher entries can set `category` to `workspace` or `design`. Existing entries without a category appear under **Other tools**.

## Desktop build 18 · pi 0.1.58 · 2026-11-28 {#build-18}

### Highlights

- **Web Preview** opens sites and local development servers and searches Google right in the desktop workbench. See [Web Preview](./desktop#web-preview).
- **Open workspace items with system apps.** On macOS and Windows, use the **Open** menu to choose a compatible app or reveal the item in Finder or File Explorer.

### Improvements and fixes

- In the Git panel, adding pi-webapp as a co-author is now optional and off by default. The diff toolbar stays visible in short panes.
- Start `pi-webapp` with `--port` to use a fixed listening port, and opt in to `--host 0.0.0.0` for local Docker port mappings. See [Fixed ports and Docker](./reference/cli#fixed-ports-and-docker).
- **Open design files in OpenPencil.** **File → Open…** (⌘/Ctrl+O), or dropping a file onto the editor, opens a Figma (`.fig`), FigJam (`.jam`), Pencil (`.pen`) or draw.io (`.drawio`) file from your computer as a new design, up to 32 MB. Before, OpenPencil answered that this pi-webapp version couldn't open files yet. See [Open a file from your computer](./design#open-files).
- The **Plugins** page is quieter. Unsaved drafts left by closed plugin views are a single line below the list, not a banner above it, when they block nothing. The warning that does block updates and uninstalls is unchanged.
- When the desktop app can't connect to an existing service, it now says whether the service timed out or couldn't be reached, shows which one it is (version, how it was started, process ID, working directory), and offers its exact stop command to copy. See [Desktop app](./desktop#cannot-connect).

### For plugin developers

- A plugin running from a development folder shows a **Dev directory** tag on its row, with the path on hover and under **Source** on its detail page. Only problems with the development configuration stay above the list, in one box.
- A development folder without a `package.json` is called a parent folder only when one of its subfolders holds a package. Otherwise the hint asks whether the right branch is checked out.

## pi 0.1.55 · 2026-11-08 {#v0-1-55}

npm release. Install it with **Update and restart**, in the web launcher or the desktop app.

### Highlights

- **OpenPencil plugin (optional).** UI design on [OpenPencil](https://github.com/open-pencil/open-pencil), installed from **Plugins → Official plugins**. Ask Pi to design a screen and its changes appear on the canvas as it makes them; **Undo** reverts the latest one. Pi can build components that work as live controls, and **Preview** runs the design on the canvas. You can lock layers or limit Pi to a selection, and save designs into the workspace as `.fig` files. OpenPencil follows pi's theme and language. See [UI design with OpenPencil](./design).

### Improvements and fixes

- Plugins can download JPG and WebP images, as well as PNG and SVG.
- When a plugin refuses `pi-webapp stop` because of unsaved work, your other plugins keep running and the next stop works. Before, every later stop failed until `stop --force`.

### For plugin developers

- A plugin that isn't official yet can be developed from a local folder: it describes itself in a `piWebappCatalog` block in its `package.json` (name, description and reviewed policy, the same shape as an official catalog entry) and is never labelled Official. Package archives are for official plugins only.
- Hosted plugins can ship WebAssembly (with `browser.wasm`), bind binary workspace files, set their own invoke timeout, and return images with tool results.
- Repeated failed switches to a development build no longer use up the plugin's version budget, and a switch that meets an editor in the middle of saving waits and tries again.

## pi 0.1.54 · 2026-11-07 {#v0-1-54}

npm release. Install it with **Update and restart**, in the web launcher or the desktop app.

### Highlights

- **Floating message box.** When the tool panel is fullscreen and covers the conversation, the message box floats over the panel. It shares its draft, attachments, queue and slash commands with the normal one. Collapse it to an icon that shows what Pi is doing, drag it where you like, or toggle it with ⌘/Ctrl+J. Messages you send from it tell Pi which tab you're looking at, and from the file browser, which file and lines you've selected. While Pi works it shows progress, then the reply; expand it to read the conversation or answer a pending approval.
- **Pi can use your terminals.** Ask Pi to run something in a terminal tab ("run the tests in this terminal"). It can read a terminal's recent output on its own, but every command it wants to type is shown to you first and waits for **Allow** or **Deny**. See [Terminal](./workspace-tools#terminal).

### Improvements and fixes

- Updates that nothing can start any more are deleted automatically, about a minute after startup. Each one took around 400 MB. Only versions that aren't running, aren't selected and are more than 24 hours old are removed, and nothing is removed while an update is in progress.
- The file editor's line-number gutter no longer turns transparent when you scroll sideways.
- Plugin recovery warnings no longer appear for records that block nothing.

### For plugin developers

- A local development folder or a package archive can stand in for an official hosted plugin.

## pi 0.1.53 · 2026-11-05 {#v0-1-53}

npm release. Install it with **Update and restart**, in the web launcher or the desktop app.

### Highlights

- **File browser with editing.** **Workspace files** now shows the preview on the left and the folder tree on the right, with a clickable path to jump between folders. Search files by name, or start with `?` to search inside them. In a Git repository, changed, new and conflicted files are coloured and marked with a dot. Code, text and Markdown files open in an editor with syntax highlighting and find; save with ⌘/Ctrl+S. If the file changed on disk while you were editing, you choose whether to reload or overwrite. See [Files](./workspace-tools#files).

## Desktop build 17 · pi 0.1.52 · 2026-11-04 {#build-17}

### Highlights

- **Clearer errors.** Temporary errors appear as notifications at the top of the window, some with a one-click fix, instead of pushing the layout around. A model error in the conversation is broken down into message, status, type and request ID, with a button to copy the details.
- **Better-looking replies.** Chat replies use the same Markdown renderer as file previews: tables and other GitHub-style Markdown, math, and highlighted code, and long replies stream more smoothly.
- **Arch Linux package.** An AUR recipe for the desktop app; see [Desktop app](./desktop#install).

### Improvements and fixes

- Conversation titles use the full width available.
- The elapsed-time counter of a running reply is kept when you switch chats and back.
- Pi extensions keep working in workspace sessions.
- The "an update is already in progress" error is translated.

## Desktop build 16 · pi 0.1.39 · 2026-11-03 {#build-16}

### Highlights

- **Rename and delete chats.** From a chat's **…** menu. Empty chats are no longer listed. See [Rename or delete a chat](./sessions#rename-or-delete-a-chat).
- **Right-click menus in the desktop app.** Copy selected text, the usual edit actions in text fields, **Copy Link Address** on links, and the **…** actions on a workspace or chat row. The native menus follow the interface language.
- **Images in Markdown previews.** Images that a workspace Markdown file links with a relative path now show in its preview.
- **Help links to this guide.** The desktop app's **Help** menu opens this site in your language.

### Improvements and fixes

- `pi-webapp stop --force` stops a service that won't stop by itself; see [Command line](./reference/cli).
- Copy buttons work even when the browser refuses clipboard access.
- Selected text in a terminal is visible in light and dark themes, and ⌘/Ctrl+C copies it.
- An old model error disappears once a retry succeeds.
- A plugin can no longer block an app update; you're asked to confirm instead.

### For plugin developers

- Hosted plugins can declare secrets, network access, scheduled jobs, sessions and workspace-scoped state. Secrets can be set by signing in to GitHub in the browser.
- Development-folder mode switches to your local plugin build automatically.

## Desktop builds 12–14 · pi 0.1.39 · 2026-10-31 {#build-14}

Desktop reliability fixes:

- Quitting stays responsive while a page is loading or the service has failed.
- Unsaved drawings can be recovered across desktop windows.
- A service shared with the web launcher is handed over safely to the newest desktop app.
- An uncertain launcher state on Windows waits instead of failing.

## Desktop build 11 · pi 0.1.39 · 2026-10-30 {#build-11}

### Highlights

- **Diagrams with Excalidraw.** Ask Pi for an architecture diagram or a flowchart and edit it by hand on an Excalidraw canvas. The plugin is optional; see [Diagrams](./diagrams).
- **Stable or preview updates.** Choose under **Update preference** whether to follow stable releases only, or preview releases too. See [Stable or preview](./updates#channels).
- **Edit the queue.** Messages waiting in **Pending prompts** can be edited, deleted or sent as a steer. See [Send while Pi is working](./conversation#send-while-pi-is-working).

### Improvements and fixes

- While you wait for a reply, an indicator shows that Pi is working and for how long.
- Error reporting is off by default.
- Plugins run isolated from the app: a failing plugin doesn't take the app down, and plugin and app updates can be rolled back.
- A draft restored after a reload shows as a small notice instead of a large panel.

## Desktop build 10 · pi 0.1.28 · 2026-10-24 {#build-10}

- The desktop app can update its service from inside the app, without a new installer. Earlier installs are migrated automatically.

## Desktop build 9 · pi 0.1.26 · 2026-10-23 {#build-9}

- **Steer Pi while it works.** Send a follow-up for later, or a steer that reaches Pi at its next opportunity. See [Send while Pi is working](./conversation#send-while-pi-is-working).
- **Resize the tool panel** by dragging its edge, and widen it without losing the sidebar.
- The desktop app checks for updates and installs them only with your consent, after verifying them.

## Desktop builds 5–8 · pi 0.1.20–0.1.24 · 2026-10-20 to 2026-10-21 {#build-8}

- **The first desktop app**, for macOS (Apple Silicon and Intel), Windows x64 and Linux x64, with Node.js and Pi bundled. See [Desktop app](./desktop).

## Before the desktop app

Highlights of the npm releases up to pi 0.1.19:

- A workspace sidebar with a file tree and previews, real terminals that keep running in the background, and Git history with inline diff review. See [Files, terminal and Git](./workspace-tools).
- Chats in different workspaces run independently in the background. See [Sessions and workspaces](./sessions).
- A sidebar shortcut that appears when an update is available and installs it in one click.
