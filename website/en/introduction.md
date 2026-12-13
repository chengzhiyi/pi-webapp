# Introduction

This page explains what pi-webapp is, what it adds to Pi, and which of its three ways of running to pick.

## What pi-webapp is

**pi-webapp** is an open-source, local-first personal customizable Agent workbench built on [Pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent)—**you bring the craft, your Agent does the work.** It pairs a browser or desktop workspace with interactive plugins so you can co-create on real canvases (diagrams, UI design, video, spreadsheets, 3D stages, and local files) without losing manual edits.

Pi remains the execution core. It runs the agent, calls your model provider, executes tools, and stores session history. pi-webapp adds the personal workbench interface, session orchestration, and zero-intrusion plugin host—so your existing Pi models, skills, extensions, and saved sessions all carry over.

## What you get

| Capability | What it does |
| --- | --- |
| [Diagrams](./diagrams) | An optional Excalidraw plugin that turns ideas into editable diagrams and preserves your manual tweaks on follow-up Agent edits. |
| [UI design](./design) | An optional OpenPencil plugin: co-design screens on a real design canvas with layer locking, instant Undo, live preview, and local `.fig` saving. |
| [Video](./video) | An optional Video plugin built on OpenFilm: direct and render films with your Agent while refining timing and layout in Studio without losing manual edits. |
| [Spreadsheets](./sheets) | An optional Sheets plugin built on Univer Sheets: turn local CSV/XLSX files into live formula workbooks, lock hand-edited cells against silent AI overwrites, and export `.xlsx` locally. |
| [3D Stage](./3d) | An optional 3D Stage plugin built on Three.js: build or import interactive 3D scenes, play GLB animations, trigger part interactions, lock camera/objects, and export HD PNGs or MP4 clips for `pi-video`. |
| [Conversations](./conversation) | Streaming replies, expandable tool calls, token usage, a per-turn trajectory view, `/tree` branch navigation, file attachments, and a queue for messages you send while the Agent is busy. |
| [Sessions and workspaces](./sessions) | Every local folder is a workspace with its own saved chats. Chats run independently, so switching to another one does not interrupt the first. |
| [Files, terminal and Git](./workspace-tools) | Built-in workspace file browser and editor, real interactive shells, and a Git panel for reviewing diffs, staging, committing, and switching local branches. |
| [Models and providers](./models) | Sign in to a provider or add an API key (BYOK), pick models, and add your own OpenAI- or Anthropic-compatible endpoint. |
| [Packages, skills and plugins](./extensions) | Customize your own Agent by managing Pi packages, skills, built-in panels, and optional interactive plugins. |

## Three ways to run it

| Way | Command or download | Best for | How long it runs |
| --- | --- | --- | --- |
| **Web launcher** | `npx pi-webapp` | Most people. Needs only Node.js. | A background service that outlives the terminal and the browser tab, until you run `pi-webapp stop`. |
| **Inside the Pi terminal** | `pi install npm:pi-webapp`, then `/web` in Pi | You already work in Pi's terminal UI and want a browser view of the same session. | Tied to that Pi process; exiting Pi ends it. |
| **Desktop app** | A test build from GitHub Releases | You prefer a window to a browser tab and don't want to install Node. | Offers to keep the service running when you quit. |

Start with the [quick start](./getting-started), which covers the web launcher. The other two are in [Use it from the Pi terminal](./use-from-pi) and [Desktop app](./desktop).

## What you need

- **Node.js 22.19 or later** for the web launcher and for `/web`. The desktop app bundles its own.
- **A model you can use.** pi-webapp does not include one. You sign in to a provider, paste an API key, or point it at a compatible endpoint. A local interface does not mean offline inference: your messages go to whichever provider you choose.
- **Git**, if you want the Git panel.

## How it works, briefly

The launcher starts a small HTTP service on `127.0.0.1` (your own machine only) on a random port. The address it prints contains a random access token, and the page uses that token for every request. The service drives Pi, and Pi keeps its usual data under `~/.pi/agent`. pi-webapp has no cloud service of its own.

::: warning Not a sandbox
The agent and the terminal run with your own user permissions. A workspace is just a starting folder, not a restricted area. Read [Security and privacy](./security) before pointing the agent at anything sensitive.
:::

## Which version am I reading about?

These pages describe the source in this repository. Your installed version can be older or newer: open **Pi Settings → General** and look at **App updates → Current version**. Differences between versions are called out where they matter.

Next: [Quick start](./getting-started).
