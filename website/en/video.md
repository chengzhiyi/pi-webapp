# Video with OpenFilm

This page shows how to install the optional Video plugin, prepare its toolchain, create a video with Pi, refine it in OpenFilm Studio, and render the final file.

Video is an official plugin built on **OpenFilm**. It is **not bundled and not installed automatically**. Pi creates and updates HTML-based film projects in your workspace, and you can open the embedded **OpenFilm Studio** beside the chat to adjust timing and layout directly—when Pi makes follow-up edits, Studio merges them without losing your manual changes.

## Prerequisites

- **ffmpeg and ffprobe** installed on the machine running pi-webapp:
  - macOS: `brew install ffmpeg`
  - Debian/Ubuntu: `sudo apt install ffmpeg`
  - Windows: `winget install ffmpeg`
- **Network access** on first use to download the plugin package (`@chengzhiyi/pi-video`), OpenFilm, and its headless browser (Chromium headless shell, about 130 MB total).

## 1. Install and enable the plugin

1. In the sidebar, click **Plugins**.
2. Under **Official plugins**, find **Video (Official)** (its status reads **Not installed · Disabled**) and click **Download**.
3. Wait for the status to change to **Installed · Disabled**, then turn on the switch at the right of the row so it becomes **Installed · Enabled**.

Enabling needs every chat to be idle. Click the row for details: the package name (`@chengzhiyi/pi-video`), the installed version, **Check updates**, and **Uninstall**.

## 2. Create and preview a video with Pi

Describe the video you want in the conversation. Pi reads OpenFilm's manual (`video_manual`), writes the project files (including `film.html`) in your workspace, opens the project (`video_open`), and checks frames (`video_look`) to verify layout and timing before rendering.

On the first run, pi-webapp prepares the OpenFilm toolchain and downloads its headless browser once into the host's toolchain cache. Later runs reuse that cache.

## 3. Refine multi-track cuts in OpenFilm Studio

Open the tool panel in the conversation and choose **Video** under **Drawing & design** (or click the tool panel entry). The embedded **OpenFilm Studio** lets you layer real 3D footage exported from [3D Stage](./3d), transparent HTML title and subtitle overlays, and locked audio tracks (`<section locked>`), scrubbing the timeline and adjusting fades or timing visually—including in fullscreen with the bottom-right Floating Chat bar open.

![Fullscreen OpenFilm Studio editing a multi-track 3D short film with transparent cinema title overlay, 3D video clips on V1, locked soundtrack on A1, and Properties inspector](/images/video-studio.webp)

Because Studio settles and merges external changes with your workspace edits, you can keep asking Pi to tweak animations, text, or pacing without wiping out adjustments you made in Studio.

## 4. Render the final video

Ask Pi to render the film (`video_render`), optionally specifying a time range, frame rate (`fps`), worker count, or 4K output. Rendered `.mp4`, `.mov`, or `.webm` files are written directly into your workspace.

## Good to know

- Disabling or uninstalling the plugin keeps the film files in your workspace.
- Studio runs on a local loopback service managed by pi-webapp and stops cleanly when the service shuts down.

Next: [Models and providers](./models).
