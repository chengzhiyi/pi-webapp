---
layout: page
sidebar: false
title: Download pi for desktop
description: Download the pi desktop app for macOS (Apple Silicon and Intel), Windows x64, and Linux AppImage with Node.js and Pi bundled.
---

<DesktopDownloads />

<div class="desktop-docs-shell">
<div class="desktop-docs-inner vp-doc">

## How it differs from the web launcher {#differences}

The desktop app is called **pi**. It shows the same workbench in its own window and bundles Node.js and Pi, so you don't install either. You still bring your own model credentials, Git and SSH setup, and project toolchains.

- **Same data.** The desktop app uses the same Pi data folder (`~/.pi/agent`) as `npx pi-webapp` and the Pi terminal, so your sessions, models and credentials are all shared.
- **Reuses a running service.** If a compatible pi-webapp service is already running (started by `npx pi-webapp`, for example), the desktop window connects to it instead of starting a second one. Otherwise it starts its own.
- **Bundled runtime.** It runs the Node.js and Pi it ships with. A service it reuses keeps its own Pi version.
- **No browser needed**, though **Window → 在浏览器中打开** (Open in browser) opens the same service in your browser.

### Preview a website {#web-preview}

![Web Preview tab in fullscreen with a floating composer bar](/images/web-preview.webp)

Click an HTTP(S) link in the conversation to open it in a new **Web Preview** tab on the right, without replacing other pages. To use your system browser instead, hold `Command` (macOS) or `Ctrl` (Windows/Linux) while clicking.

Use **+ → Web Preview** in the workbench to add a blank preview tab. Enter an address such as `example.com`, `localhost:5173`, or `192.168.1.20:8080`, or type keywords and press Enter to search Google in the same panel. To search for something that looks like a URL, start with `? `, for example `? site:github.com pi-webapp`. Keywords are sent to Google only when you submit them.

Bare domains default to HTTPS; IPs, local domains and addresses with an explicit port default to HTTP. For a single-word network hostname, include `http://` or `https://`.

Use the toolbar to go back, go forward, reload, copy the current address, or open it in your system browser. Each tab has its own address and history. Collapsing the right sidebar or switching tabs keeps the page loaded; closing a tab releases only that page. In the fullscreen workbench, use the Chat button to show or hide the current conversation without leaving the page or losing your draft.

The preview is built into the desktop app. It does not share Pi's session or access Pi's server. Local files, popups and downloads are not supported; use your system browser for workflows that need them.

The desktop menus are currently in Chinese. The ones you are likely to use:

| Menu item | Meaning |
| --- | --- |
| **pi → 关于 pi** | About pi: shell version, build number, running version, app location, whether it owns the service |
| **pi → 检查桌面更新…** | Check for desktop updates |
| **pi → 取消桌面更新下载** | Cancel the update download |
| **pi → 安全切换到当前桌面启动器…** | Safely switch a running service to this desktop's launcher (see [Updates](./updates)) |
| **pi → 退出…** | Quit (**Cmd/Ctrl+Q**) |
| **窗口 → 重新加载界面** | Reload the window (**Cmd/Ctrl+R**) |
| **窗口 → 在浏览器中打开** | Open the service in your browser |
| **窗口 → 打开日志目录** | Open the folder with the service log |

Right-click selected text to copy it. Editable fields offer the standard undo, cut, copy, paste and select-all actions, and links offer **Copy Link Address**. Right-click a workspace or chat row to open the same actions menu as its **…** button.

Choose **始终在浏览器中打开** ("Always Open in Browser") in the external-link confirmation to open future links immediately. Restore confirmations at any time with **pi → 打开外部链接前询问** ("Ask Before Opening External Links").

## Quit

Quitting asks **是否同时停止后台服务？** ("Also stop the background service?"):

| Button | What happens |
| --- | --- |
| **取消** | Cancel; stay in the app. |
| **仅关窗口，后台继续** | Close the window only. The service, running chats and terminals keep going. Stop it later with `pi-webapp stop`, or reopen the app. |
| **停止服务并退出** | Stop the service and quit. This ends all running chats and terminals, and disconnects any browser using the service. |

If the app is connected to a service it didn't start, quitting closes the window directly without showing a confirmation dialog and leaves that existing service running.

## When the app can't connect to the existing service {#cannot-connect}

If a pi-webapp service is already running but doesn't pass the desktop's checks, the app shows **Cannot connect to the existing service** (**暂时无法连接已有服务**) instead of opening a window. The message says what went wrong:

| Message | Meaning |
| --- | --- |
| Did not answer its health check within 5 seconds | The service is running but stuck or very busy. |
| The connection was refused or closed | Nothing is answering at its address. It may have exited or still be starting. |
| Returned an unexpected health check response / invalid data | It answered, but not like a pi-webapp service the desktop can use. |

Under the message, the dialog names the service from `~/.pi/agent/pi-web/launcher.json`: its version, how it was started (`npm` for the web launcher or a development checkout, `desktop` for a desktop app), its process ID and its working directory. Use these to tell which copy it is, for example a development backend left running from another checkout.

**Check Again** only checks again. It never restarts, upgrades or stops the service.

The desktop app doesn't stop a service it didn't start, so a half-finished save in someone else's window can't be lost by a click here. When the service can be stopped, the dialog shows the exact stop command instead, and **Copy Stop Command** (**复制停止命令**) copies it. The command runs `pi-webapp stop` with the Node.js and launcher bundled in the app, so it works even if `pi-webapp` isn't installed. Paste it into a terminal:

1. Run the copied command. It asks the service to finish saving plugin views and exit, the same as `pi-webapp stop`.
2. If it keeps waiting or times out, run it again with ` --force` at the end. This skips plugin save confirmations, so **unsaved plugin edits may be lost**. If the service doesn't respond within 5 seconds, it ends the service and its child processes.
3. Back in the app, choose **Check Again**. With no service running, the app starts its own.

## Update the desktop app {#update-the-desktop-app}

The shell and the pi-webapp package inside it update separately:

- **Business package** (the pi-webapp version): update from **Pi Settings → General → App updates**, exactly as in [Updates](./updates). This doesn't replace the app.
- **Shell** (the installed app): **pi → 检查桌面更新…**. On macOS Apple Silicon it downloads and verifies the new build and hands it to Finder for a manual install; it never installs an ad-hoc build for you. On other platforms it opens the Releases page, where you pick the installer for your system.

Quit the old app and stop the backend it owns before replacing it. Leave a web service you still use running.

A shared service started by an older desktop keeps that desktop's capabilities. If **Pi Settings → General** says the safe handoff is available only from a newer desktop, first update the business package on **Stable**, then use **pi → 安全切换到当前桌面启动器…**. Handoff waits for idle chats, closed terminals and confirmed drawing saves, keeps the local address, and never force-stops the old service.

## Report a problem

Include your OS and chip, the desktop build number from **关于 pi**, what you did, and the exact error. Leave out access tokens, `auth.json`, private keys and full local paths.

</div>
</div>
