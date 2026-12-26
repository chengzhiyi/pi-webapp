---
id: desktop-application
title: "Desktop Application (Electron Shell)"
layer: domain
triggers: [desktop, electron, ipc, updater, runtime, compatibility]
updated: "2026-12-26"
status: active
---
# Desktop application

The desktop application **pi** is an optional Electron host for the existing Web UI.
The `npx pi-webapp` and Pi `/web` entry points remain available. There is no
second implementation of chat, files, terminals, Git or session storage.

## Build and run

Build on the target OS and architecture (macOS/Linux/Windows, x64 or arm64):

```bash
npm ci
npm run check
npm test
npm run desktop:prepare
npm run desktop:start
```

`desktop:prepare` builds the UI/extension, downloads **Node 22.23.3** from
nodejs.org, verifies the archive against the official HTTPS SHA-256 manifest,
and installs the pinned production dependencies from
`desktop/runtime-manifest/package-lock.json`. It verifies the bundled Pi version
and actually starts an interactive PTY, answers terminal queries, and checks its
output and clean exit before declaring success. Linux compiles only the pinned
`node-pty` lifecycle with the bundled Node and archive headers (the package has
no Linux prebuild); Windows stages its pinned ConPTY DLL/helper payload. No
Electron-ABI addon or host build is reused. Linux builders need Python and a C++
toolchain; end users do not need these to run the packaged PTY.
Internet is required while
building, not to install Node/Pi on the end user's machine. Model calls,
authorization and package installation can still require internet.

The staging directory is `.desktop/runtime/`:

- `node/`: standalone Node and npm, including their upstream license.
- `backend/`: pi-webapp assets, extension, launcher and locked dependencies,
  including Pi. It is outside ASAR, so Node and native PTY helpers run normally.
- `build-info.json`: app/runtime versions, platform, architecture and Node checksum.

Electron's renderer has no Node integration. It loads the same loopback HTTP
page as a browser, with sandboxing, context isolation, normal CSP, and the
existing bearer-token authentication. Its preload exposes narrow desktop controls,
with sender checks in the main process:

- `window.piDesktopWindow` (`getState` / `onChange`, implemented in
  `desktop/src/app/window-state.mjs` and `desktop/src/preview/web-preview-preload.cjs`):
  main-frame-only read-only window state (`{ fullscreen: boolean }`) driven by
  `BrowserWindow`'s `enter-full-screen` / `leave-full-screen` events and
  `isFullScreen()`, verified against the active trusted main frame and backend
  URL. On macOS, `AppFrame` uses this signal to slide the top-left sidebar
  toggle from `left: 80px` to `left: 14px` and relax topbar/dock leading insets
  when native fullscreen hides the traffic lights; when a newer business package
  runs inside an older desktop shell without `piDesktopWindow`, `desktop-client.ts`
  falls back to `matchMedia("(display-mode: fullscreen)")`.

Previewed pages run in a
separate, in-memory session without that bridge. They can load HTTP(S) resources
and WebSockets, but the Pi backend port is reserved across hostnames and URL
aliases. The preview uses Chromium's normal network and certificate checks;
popups, downloads and permission requests are blocked. The Pi workbench's
external HTTP(S) links still go to the default browser.

On macOS and Windows, select a local workspace file or folder and use **Open**
in the top-right toolbar. Its arrow lists available apps from the system's file
associations and includes Finder or File Explorer. Choosing an app changes the
button without launching it or changing the operating system's default; Pi
remembers the choice by file extension, with a separate preference for folders.
Some types and folders only offer the file manager. For files that action
selects the file; for folders it opens the directory. Right-click and the
workspace's sidebar menu remain available. A browser opened by the local Pi
launcher (or **Window → Open in Browser**) has the same actions, without
installing the desktop app. A manually copied status URL, an SSH-forwarded
session, or a headless or Linux host does not grant access to system apps.

After `npm run desktop:prepare`, run `npm run desktop:smoke:web-preview` on a
machine with a GUI to exercise the preview in a real Electron window using a
temporary profile and a local development server. The omnibox smoke verifies
query routing and result navigation with a fixture. Set `PI_WEB_PREVIEW_SMOKE_PUBLIC=1`
to check a live public page, or `PI_WEB_PREVIEW_SMOKE_GOOGLE=1` to check live
access to Google (which depends on your system network and Google's response).

## Create an installer

```bash
npm run desktop:package             # DMG / NSIS installer / AppImage on this host
npm run desktop:package -- --dir    # unpacked application for QA
```

Output is in `desktop-release/`. The macOS bundle is **pi.app**, the native menu
and window name are **pi**, and installer names include a desktop build number,
e.g. `pi-0.1.20-desktop.5-mac-arm64.dmg`. “pi → 关于 pi” shows the build number
and executable location, so different desktop rebuilds are distinguishable even
when their shared backend stays at the same npm version. `desktop/release.json`
is the single source for the desktop name/build; increment its build number for
each delivered rebuild. The CFBundleVersion / Windows file version also changes. AppImage filenames use
electron-builder's Linux deployment spelling `x86_64`; the runner/runtime
architecture and release target ID remain `x64` / `linux-x64`.

Cross-platform/architecture flags are
intentionally rejected by the wrapper: using the current machine's Node/native
modules in another platform's installer would create a broken application. Use
native runners for each target. `desktop.yml` remains a manual cross-platform
packaging/artifact workflow. The separate `desktop-release.yml` below handles
verified four-platform prereleases, not every main push.

The embedded runtime never automatically launches a second browser for its Web
page: the shared browser opener honors `PI_WEBAPP_AUTO_OPEN=0` and desktop runtime
identity. In particular, startup does not await a long-lived `xdg-open` browser
before announcing backend readiness. The explicit native “在浏览器中打开” menu and
confirmed connection-recovery actions remain available.

The application embeds Node and Pi. Git, SSH, project compilers and other system
tools are **not** bundled. Missing tools must be installed by the user. Model
accounts/API credentials must still be configured in the existing settings UI.

### Signing and updates / “签名更新”

These are two separate release responsibilities:

- **Code signing** identifies the publisher and protects the application from
  undetected modification. macOS public distribution normally also needs Apple
  notarization. Windows signing reduces unknown-publisher warnings. These require
  the publisher's own credentials/certificates and, potentially, paid accounts.
- **Safe updates** verify an update's publisher/integrity and replace a compatible
  application/runtime without destroying user data.

Starting with desktop build 7, default macOS packages use **complete ad-hoc
signatures, without publisher identity or notarization**, for opt-in small-group
testing. No certificate is needed: `mac.identity` defaults to `-`; an authorized
operator may explicitly select `CSC_NAME` for Developer ID signing. Certificate
discovery stays disabled. Windows/Linux's unsigned release paths are unchanged.

Electron-builder signs nested code before creating the DMG/ZIP. Packaging verifies
the app, the read-only mounted DMG, and the extracted ZIP; release preparation requires deep/strict
verification and a complete resource seal on both macOS architectures. macOS
receipts record `signing: { type: "ad-hoc" | "developer-id", verified: true }`;
`unsigned: true` means **no publisher identity**, including valid ad-hoc signatures.

**Ad-hoc is not Developer ID.** Gatekeeper can still block the download. Follow
the [tester installation and trust instructions](desktop-testing.md): verify the
checksum and signature, stop on verification failure, and only use a conscious,
manual, app-scoped trust exception for a known test build. Never disable OS
security globally. Public distribution needs authorized signing/notarization;
local packaging success is not proof of downloaded first-launch acceptance.

Use **pi → 检查桌面更新…** (also available in connection recovery). Checks run
once after a successful connection unless `PI_WEBAPP_DESKTOP_UPDATE_CHECK=manual`.
The native updater uses the latest 100 official GitHub Releases, including labeled
prereleases, not npm's `latest`. Drafts, downgrades, and other architectures are
rejected. Schema-1 receipts and schema-2 four-platform bundles are supported;
aggregate metadata must agree with the selected macOS arm64 receipt and its assets.

- Downloads need consent, are streamed into private temporary files, are bounded
  to 2 GiB / 15 minutes, and verify the exact byte count and SHA-256. Only fixed
  official GitHub URLs and release-asset redirects are accepted. Progress uses
  the OS window indicator; **取消桌面更新下载** aborts and cleans partial files.
- Without a matching Developer ID update ZIP, this menu downloads a checked DMG
  and reveals it in Finder for **manual installation**. Checksums alone do not
  prove publisher identity. See the separate opt-in test updater below.
- A publisher-signed current app and target ZIP still require a separate
  **安装并重启** confirmation before Squirrel.Mac sees an update. The native
  updater verifies the installed signing identity; a token-bound private loopback
  feed serves only the checked ZIP. Deferring consent does not stage a native
  update. Native failure/timeout requires restarting the desktop before retrying.
- A live bundled runtime (owned or attached), unknown backend, or startup in
  progress blocks installation. Finish all tasks and terminals, stop the bundled
  service from its original entry, and retry from the still-open desktop. The
  updater never stops tasks or writes launcher/restart metadata. External npm
  backends stay running and are checked again for replacement before installation.
  A staged native update is guarded on normal exit too, because Squirrel may
  apply it then. Failed checks leave the original app and background work intact.

The Squirrel updater is limited to publisher-signed macOS arm64 applications;
Intel macOS, Windows/Linux, and source runs open official Releases instead.
Actual Developer ID replacement needs signed old/new applications and separate
release QA; ad-hoc tests do not certify it. Public signing and notarization
remain separate from project signing.

#### Auto-update on quit (macOS Apple Silicon test builds)

Install a test build with the project's update public key manually once. Open
`pi.app` from a writable `/Applications` or `~/Applications`, then enable
**pi → Auto-Update Desktop on Quit (Test Builds)** (off by default).
It downloads only project-authenticated test releases, verifies the Ed25519
signature on the release manifest and the DMG's size and SHA-256, then stages
and checks the app without running it. The regular Check for Desktop Updates
menu is still available for manual installation.

When the menu shows **Desktop Test Update Ready**, finish work and quit normally.
The updater never stops a service itself. If you leave a bundled service
running, an installation is deferred; a known external npm service can keep
running. After the shell and its bundled processes are gone, a helper swaps the
bundles on the same volume without admin privileges. It keeps the old app and
does not touch `~/.pi` or relaunch the desktop. Filesystem or verification
failures leave the installed app alone. Test builds are not Apple-notarized:
quarantine remains active and macOS may ask you to explicitly allow the new app.
See [test release setup and Finder recovery](desktop-testing.md#opt-in-desktop-updates-by-the-project).
### Business-package updates (independent of the desktop shell)

Capable desktop shells set `PI_WEBAPP_DESKTOP_PACKAGE_UPDATES=1`. In these shells,
**Settings → App updates → Update and restart** uses npm to update `pi-webapp`,
just like the browser launcher. This does **not** replace Electron, standalone
Node, app icons or any files inside `pi.app`. Those still use the desktop installer
channel above. Settings shows the running business-package version and labels
`desktopShell` as the shell **at backend startup**. An existing shared backend
retains its launcher environment after a newer desktop attaches; this field is
not the current window’s installed shell identity. Use **pi → 关于 pi** for that
window’s actual desktop version/build.

- An exact npm release is installed into a fresh private directory under
  `~/.pi/agent/pi-web/releases/<version>-<unique-id>/`. npm integrity checking and
  engine requirements apply; dependency lifecycle scripts remain disabled.
- The currently tested Pi SDK pair is explicitly pinned. The exact matching
  `node-pty` payload is copied from the current runtime and tested with the same
  standalone Node using an interactive PTY probe. A changed native dependency,
  incompatible Node engine or failed probe aborts the update before selection;
  these may require a new shell installer. No compiler or new SDK is silently installed.
- A separate `desktop-update.json` selects the desktop business package, with one
  previous selection for rollback; the npm launcher's `update.json` is untouched.
  The shell validates the selected path, package identity and files before launch.
  On a failed startup, it tries the previous selection, then its bundled fallback.
- Updating is blocked while any retained chat is running or any terminal is open.
  New mutations are locked during download/restart, so another browser cannot
  start work while the update is being installed. Finish tasks and close terminals
  first; do not update silently during an active session.
- A supervised restart preserves the authenticated loopback address, allowing both
  desktop and browser to reconnect. The shell follows only its authenticated desktop
  successor for shutdown ownership; merely attaching to a shared service never claims it.
- Shell/backend compatibility uses `package.json`'s `piWebappDesktopProtocol` plus an
  explicitly versioned desktop protocol in launcher state and the authenticated
  version response, not equal npm versions. An incompatible package is rejected
  before it is selected.
  Unknown protocols are rejected; older unmarked services retain their existing
  exact-version/legacy checks. Breaking that protocol requires a shell update.

**Migration:** published build 8/9 shells do not advertise this capability and must
be replaced once with build 10 or a newer capable desktop shell. Build 10 can attach
to genuine npm 0.1.26/0.1.27 services with bridge-v1 metadata but no desktop protocol
marker: it verifies their exact known identity, then probes authenticated session and
initial event-snapshot schemas using GET only. It never stops or claims that service;
existing chats and terminals survive the attachment. Unknown versions/protocols still
fail closed. Once all work is idle, use the existing Web update UI to move that npm
service to a protocol-marked release. All four native release jobs verify this
migration against the genuine npm 0.1.27 package before publication. Updating npm alone
cannot add it to an already installed shell. Older shells continue to reject npm
updates rather than accidentally modifying their bundled runtime. A desktop window
attached to an existing npm-managed backend preserves that backend's update behavior.

### Upgrading from the former “Pi Webapp” app

1. Quit the old desktop process first. A running old instance cannot be replaced
   in memory by dragging a new app into Applications. Keep an external Web
   backend running; an attached desktop's exit never stops it.
2. Open the **new build-numbered** DMG and drag **pi.app** into Applications.
   If pi.app already exists, confirm Replace. The formerly named Pi Webapp.app
   is a separate Finder item and is not silently deleted or overwritten.
3. Explicitly open `/Applications/pi.app`, not the old Dock shortcut, an older
   mounted disk image, or Pi Webapp.app. Verify the expected build in **pi → 关于 pi**.
4. Remove the old pinned Dock shortcut and pin the new pi.app. Once verified,
   the old Pi Webapp.app may be removed manually; do not delete `~/.pi`.

The bundle ID remains `dev.pi.webapp`. The old Electron profile/instance-lock
location (`appData/Pi Webapp`) is retained so the rename does not reset UI
preferences or allow a second independent desktop instance. Explicit
`--user-data-dir` overrides are respected for testing. Pi configuration and
sessions still live in their existing directory. The shared Web document/CLI
keeps its existing name; this rename is for the native desktop application.

## GitHub desktop prereleases

Download builds from **[GitHub Releases](https://github.com/chengzhiyi/pi-webapp/releases)**,
not the npm package, source ZIP or an expired Actions artifact. The current
[build 22 release](https://github.com/chengzhiyi/pi-webapp/releases/tag/desktop-v0.1.68-b22) offers macOS arm64/Intel, Windows x64, and Linux x64 test installers. Build 12 fixes quit responsiveness, loading-window shutdown alerts and backend-stop recovery. It also supports persistent stable/preview business-package updates from Settings; older build 10 shells need this one-time installer upgrade.
Use each release's actual asset list and acceptance notes, not matrix configuration
alone, to determine support.

`.github/workflows/desktop-release.yml` supports:

- **On-demand release after `main` merges (`workflow_run`)**: automatically runs
  after `CI and npm publish` succeeds on `main` (rejecting PRs, forks, failed CI,
  and superseded `main` commits). Its `detect` job computes the deterministic
  desktop shell fingerprint (`scripts/release/package-fingerprint.mjs`) covering
  `desktop/src/**`, `desktop/icons/**`, `desktop/builder.cjs`,
  `desktop/runtime-manifest/**`, `shared/**`, Electron/Pi runtime pins, and desktop
  packaging scripts (excluding `desktop/test/**` and business-only Web/Server code
  that hot-updates via npm). If the shell is unchanged since the latest published
  `desktop-release.json`, the four native runners are skipped immediately. If the
  shell changed, CI derives `version = npm latest` (or a higher committed base)
  and `buildNumber = max(latestPublishedBuild, repoBuildNumber - 1) + 1` in the
  isolated checkout (no bot commits back to Git), runs full four-platform packaging
  and smoke gates, creates `desktop-v<version>-b<build>`, publishes the signed
  GitHub Prerelease, and syncs Cloudflare R2 (`https://dl.emath.top/latest/`).
- **Tag push**: `desktop-v<backend-version>-b<desktop-build>`, such as
  `desktop-v0.1.20-b5`. The tag must match `package.json` and `desktop/release.json`
  at that exact source commit; mismatches fail before installation/build.
- **Manual build only** (default): `gh workflow run desktop-release.yml --ref main`.
  This produces checksummed Actions artifacts without a public release.
- **Explicit manual publication**: add `-f publish=true`. The workflow pins the
  dispatch commit, derives the next safe tag if needed, and only creates a missing
  tag at that same commit. Existing tags pointing elsewhere are never moved.

Release notes resolve in priority order: `{#build-N}` in `website/en/changelog.md`,
then `{#vX-Y-Z}` for the release version, and finally a commit-subject summary for
automated `main` desktop builds. For explicit manual preparation, `npm run desktop:prepare-build`
increments `desktop/release.json` and reuses npm `latest` when the runtime package
fingerprint matches `latest` (or bumps to the next unreleased base when bundling
unreleased backend code). `--check-source` still rejects any build whose version is
older than npm `latest`.

The release pipeline uses four **native** targets:

| Target | Runner | Installer payload tested |
| --- | --- | --- |
| macOS arm64 | macos-15 | Read-only mounted DMG / pi.app |
| macOS x64 | macos-15-intel | Read-only mounted DMG / pi.app |
| Windows x64 | windows-2022 | NSIS silently installed pi.exe on disposable CI runner |
| Linux x64 | ubuntu-22.04 | Extracted AppImage AppRun under Xvfb, without requiring FUSE |

Each uses locked dependencies, standalone Node/Pi, full unit tests and actual
installer-payload desktop/browser/PTY smoke. The smoke reads the installed Pi
package and requires the same pinned version. Certificate discovery and Sentry
are disabled; macOS ad-hoc signing and strict integrity checks are required from
build 7. ARM Windows/Linux and other targets are not implicitly supported.

A read-only aggregation job requires **all four** verified receipts from the
same source/version/build/Pi pair. It collects four installers, SHA256SUMS,
`desktop-release.json` (schema 2, per-target runtime and smoke evidence), optional
macOS arm64 updater ZIP, and release-notes.md. Updater menu smoke is required on
every target; the download/handoff smoke is required only on supported macOS arm64. A missing/failed target prevents the complete release; matrix
entries alone are not an acceptance claim. Build-only runs also exercise this
aggregation, but never create a public Release.

Only the final Ubuntu publish job gets `contents: write`, with no npm installation
or app execution. It checks the bundle, creates a **draft prerelease**, uploads
four installers, any declared updater ZIP, checksums and metadata, downloads all
declared assets to verify their bytes, then publishes with `latest=false`. An interrupted upload stays a
draft; retries may repair it. Published assets are never clobbered: a retry only
succeeds if every downloaded file is byte-identical. Conflicting source/tag or
bytes fail rather than replacing a public download.

The original public build 5 remains macOS-arm64-only with Pi 0.87.1. Build 8
provides four-platform installers with Pi 1.3.0. Never advertise a new candidate's
support or download URLs until native jobs pass and it has actually been published.

The packing wrapper deliberately retains `--publish never`: explicit CI Release
upload owns publication. The manual cross-platform package workflow remains
artifact-only. npm/Web publishing is unchanged and independent.

## Application icon

The desktop uses an original deep-teal rounded tile with an ivory **π** monogram
and a mint **>_** terminal prompt. Editable artwork lives in
`desktop/icons/icon.svg`; the checked-in `icon.png` (1024px, transparent),
`icon.icns` (standard/Retina macOS sizes), and `icon.ico` (16–256px Windows sizes)
are generated from it. Packaging explicitly selects an icon for each platform;
the window and macOS development Dock also use this artwork instead of Electron's.

To regenerate after editing the SVG:

```bash
npx playwright install chromium   # only needed to regenerate artwork
npm run desktop:icons
# Or use installed Google Chrome: PI_WEB_TEST_CHROME=true npm run desktop:icons
npm run test:desktop
npm run desktop:package
```

Normal packaging uses the committed images and does not need a browser or an
image-conversion dependency. Installing a rebuilt app replaces its icon; quit
the old app first and replace it in Applications. A stale pinned Dock shortcut
may need to be removed and re-added. Do not modify an installed application's
bundle to change its icon, and do not delete Pi user data to refresh an icon.

## Service ownership and shared state

The existing launcher state directory and exclusive lock are reused under
`~/.pi/agent/pi-web/` (or `PI_CODING_AGENT_DIR`). Model credentials and Pi sessions
stay in Pi's existing data directory, not inside the application bundle.

- The desktop checks a live launcher's bridge version, token and authenticated
  desktop protocol before attaching. Marked compatible backends may run a different
  business-package version; unmarked backends require the exact app version except
  the explicitly probed npm 0.1.26/0.1.27 migration allowlist. The released **0.1.19**
  Web launcher predates these metadata fields: when they are absent, the desktop
  also checks the authenticated session schema (v1) and the initial NDJSON
  snapshot event before attaching. This is a narrow, tested legacy allowlist,
  not cross-version compatibility or unconditional acceptance of missing fields.
- Legacy detection uses only GET requests, cancels its temporary event stream,
  bounds response size/time, and never rewrites launcher state or claims service
  ownership. A service replaced during a handshake is rechecked.
- Explicit incompatible protocols/versions, bad authentication, and failed health
  checks remain errors with distinct messages. A native dialog offers retry,
  opening the authenticated existing service in a browser when safe, or exiting.
  It never stops, upgrades, or migrates an external service automatically. A truly
  incompatible backend must be switched from its original entry point after
  finishing tasks; a compatible old Web backend does **not** need to be stopped.
- If there is no running service, the desktop starts the shared launcher with its
  bundled Node/Pi. A racing launcher still has to acquire the same exclusive lock.
- A desktop application is single-instance. Launching it again focuses its window.
- Closing the window or choosing Quit asks whether to stop the owned service or
  leave it running. Stopping ends **all** sessions and terminals on that service,
  including those used by a browser. Cancel leaves the application open.
- Desktop-only exit does not wait for backend health checks. A confirmed stop
  allows the same 40-second drain budget as the CLI, and distinguishes a plugin
  save/release refusal from a pending drain. If stopping fails, choose to return
  and save/close the affected views, or explicitly exit only the desktop. This
  never forces a failed plugin flush or kills its service. A pending stop request
  may still complete after the desktop exits; staged native updates still require
  their installation safety checks.
- Navigation cancellation or renderer termination during a quit request never
  opens a synchronous native error alert, which could otherwise block shutdown
  while the window is still loading. Quit confirmations are attached to and
  focus the main window.
- An attached service is never stopped by closing the desktop window.
- “Window → Open in browser” opens the same backend, not another Pi process.
- After choosing to leave the service running, reopening the desktop attaches to
  it. To stop it later, use the Web launcher's `pi-webapp stop` command (or
  `npm run stop` from this checkout); a new attached desktop does not claim ownership.

The initial workspace is the user's home directory; add/select project workspaces
using the existing UI. No shell login scripts are executed merely to construct a
PATH. The bundled Node directory is prepended to the GUI process's environment;
Git/SSH/toolchain PATH differences on desktop launch should be checked explicitly.

## Tests

```bash
npm run test:desktop
npm run desktop:smoke
npm run desktop:smoke -- --packaged
# Reproduce the original bug against an installed, pre-desktop 0.1.19 npm release:
npm run desktop:smoke:legacy -- --packaged --legacy-package /path/to/node_modules/pi-webapp
```

Smoke testing requires a graphical session (Linux can use Xvfb) and Playwright
Chromium (`npx playwright install chromium`). Set `PI_WEB_TEST_CHROME=true` to
use an installed Chrome instead. Build the unpacked application before the
`--packaged` test. The smoke test uses a temporary HOME/Pi directory and a PATH
without global Node/Pi. It tests renderer isolation, real PTY interaction,
authentication, file listing, desktop update protection, a browser connected to
the same service, and confirmed shutdown/process cleanup. It does **not** submit
a paid model request, log in to a provider, or use the user's saved credentials.
Screenshots/results are written to `artifacts/desktop/`. CI also persists a
secret-free phase receipt before each major step, bounds installer smoke to six
minutes, and bounds cleanup of its exact isolated Electron child. Failures retain
only bounded, redacted tails of that fixture's launcher log and Electron stderr,
plus allowlisted launcher metadata (never the URL, nonce, auth files or user
sessions). Locale is seeded before navigation; the first UI must become usable
before a real reload is tested, avoiding interruption of initial bootstrap.
The locale seed touches only the actual HTTP loopback root, not opaque/error
pages; real loopback storage errors still fail the test. Smoke opts into
`PI_WEBAPP_STARTUP_TRACE=1`: the launcher records fixed RPC startup milestones,
never RPC payloads, command bodies, URLs or access/control tokens. POSIX SDK and
shell/Git integration tests run on macOS/Linux. Windows runs portable SDK/launcher
boundaries, desktop/release invariants, an interactive native cmd PTY test, and
the actual installed-payload GUI smoke; Unix executable fixtures are not treated
as Windows tests. All four installer receipts remain mandatory for assembly.

The legacy smoke uses a temporary HOME/agent directory and copies the old package
without changing its launcher or extension JavaScript. It prepares node-pty's
macOS helper executable bit **only in its fixture copy** (as normal installation
would), leaving the original installed release and live service untouched. It
starts the genuine old Web backend first, opens a working browser PTY, attaches
the desktop to the same chat, and verifies that the same PTY and backend survive
both attachment and desktop exit. The complementary regular smoke covers the
opposite order: desktop first, then browser. No model request is sent.

If the local harness wraps Git with a forced author, the existing Git history test
may observe that author instead of its fixture author. Run tests with the normal
system Git in PATH in an isolated test environment; do not change global Git
configuration to make a fixture pass.

## Why the bundled Pi may not be the latest upstream version

The build-6 candidate pins **Pi 1.3.0**, the upstream latest checked on
2026-10-20. The previously published build 5 bundles **Pi 0.87.1**. A source
upgrade does not mutate that old download or a running external Web service. `package.json` and `desktop/runtime-manifest/package-lock.json`
pin both `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` together.
The standalone Node runtime and native PTY are verified as part of that unit.
The app version, desktop build number and bundled Pi version are separate.

The public npm `latest` for both Pi packages was **1.3.0 when checked on
2026-10-20**. Thus the older build's 0.87.1 is **not** the latest Pi. The candidate upgrade
has passed typechecks and existing tests; native package gates still decide
whether it may be offered as a new public download.
Moving from the tested 0.x SDK to 1.x needs API/type compatibility review, paired
lockfile updates, authentication/plugin/session regressions, native PTY checks,
and packaged desktop/Web smoke tests before publishing a new installer.

Do not replace the signed/packaged runtime in place or install `latest` on every
startup. Bundled Node/Pi upgrades still require a new tested desktop build, recording
the exact Pi version in `desktop-release.json` and release notes. Business-package
updates are opt-in, installed outside the bundle, and retain the current tested SDK
pair and native PTY. This prevents silently changing a user's running tasks.

## Updating runtime dependencies

When production dependencies or pinned Pi versions in the root manifest change:

```bash
npm run desktop:sync-runtime
# Review and commit desktop/runtime-manifest/package{,-lock}.json.
npm run desktop:prepare
```

The sync command seeds resolutions from the main lockfile and generates a separate
production-only lockfile. Preparation refuses to proceed when these dependencies
are out of sync. Electron and electron-builder are development dependencies only;
they do not enter the published npm package's runtime dependencies.

## Verification scope of the initial delivery

macOS arm64 is the local implementation/QA target. Windows/Linux installer
configuration is provided but must be tested on their own runners before promising
support. Custom icons are configured for all platforms; the icon replacement
has only been verified in a packaged macOS arm64 app.
Formal signing, automatic desktop updates, tray integration, completion
notifications and cross-platform end-to-end QA are not included in this delivery.

### Existing shared launchers and safe handoff (build 14)

Installing a newer shell preserves a running shared backend; it does not change
that launcher's environment. A build 10 launcher can therefore keep reporting
`PI_WEBAPP_DESKTOP_RELEASE_CHANNELS=0` after build 12 attaches. Package restarts
inherit that environment. Installing build 12 again cannot resolve this.

Build 14 adds **pi → 安全切换到当前桌面启动器…** and a Settings action.
First update the old backend's stable business package to a release advertising
handoff protocol 1. The new shell then authenticates the exact owner and requests
`POST /api/desktop/handoff`. The bridge refuses current/background chats,
terminals, authentication or update activity, closes new mutation admission,
and acquires the real hosted save/worker-drain lease. Only then may it write a
request-bound private handoff journal. A failed save restores admission and
preserves the original backend.

The supervisor closes Pi's RPC input after that drain and records completion
only after the child exits successfully. This path has **no force-stop timer**.
The new shell waits for the exact receipt and old supervisor PID to disappear;
a missing state file alone is insufficient. It validates the selected business
package before draining, preserves the exact URL/token (and therefore the local
storage origin), and launches that same package with its own Node/runtime and
channel capabilities. Replacement owners and mismatched receipts are never
claimed as successful handoffs. A private native intent preserves the original
address across interruption; recovery requires the same stopped receipt, a dead
old supervisor, and the exact selected package, followed by the same authenticated
successor capability checks. Completed/cancelled intents retain the known origin
on subsequent ordinary starts without reviving an old handoff. Unsupported predecessors are directed to stable
package bootstrap, rather than repeated installation of the already installed
shell. An unresolved exit/launch failure leaves diagnostic receipts for recovery;
it does not authorize killing an old owner or clearing its lock.

Settings separately identifies the current window (a display-only UA marker),
the backend launcher and its real capabilities, the shell at backend startup,
and the business package. The UA marker grants no capability. Native **About pi**
remains authoritative for the app location/version/build.

When returning from Preview to Stable, the running supervisor must validate
downgrade consent against `PI_WEBAPP_DESKTOP_VERSION` (the native bundle), not
its own selected npm version. The updater binds consent to that exact bundle;
the supervisor preserves that binding when admitting the restart and choosing
the successor's independent Pi dependency. A mismatched fallback, stale nonce,
invalid package or incompatible data format still refuses the restart. This
supervisor correction ships in the business package; build 14 can obtain it
through a Stable bootstrap without another desktop installation.

If an earlier supervisor has already left a Stable return at
`restart-requested`, keep its selected package and recovery journal. Once all
chats and terminals are idle and drawings are protected, use the native normal
**退出 → 停止服务并退出**, then reopen the installed desktop. Its bundled
selection validator starts the already verified Stable package. Do not delete
the state/lock or restart marker, edit a receipt, or kill the old owner to clear
this condition. A refused stop requires resolving the reported save/drain issue.
Fixed supervisors archive only their own unaccepted restart request under
`pi-web/restart-history/` after a successful natural normal stop, before releasing
their owner claim. Foreign-owner requests, nonzero exits and forced exits remain
untouched. When recovering an older binary that already left a request, retain
the original bytes in the recovery backup; an operator may archive it only after
verifying the exact old supervisor and Pi processes have exited naturally and
the authenticated replacement is already running that request's selected target.
