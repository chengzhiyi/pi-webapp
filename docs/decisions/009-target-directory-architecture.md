---
id: adr-009-target-directory-architecture
title: "ADR-009: Layered Directory Architecture and Dependency Boundaries"
layer: architecture
triggers: [adr, directories, boundaries, architecture-test]
updated: "2026-12-26"
status: active
---
# ADR 009: Layered Directory Architecture and Dependency Boundaries

## Context

Over rapid iteration across the browser workbench, Pi extension server, hosted plugin runtime, CLI launcher, and Electron desktop shell, the repository accumulated several structural issues:

1. **Packaging-driven reverse dependencies**: Because `desktop/builder.cjs` packaged `desktop/` directly as `app.asar`, shared cross-runtime modules (`release-version`, `managed-release`, `launcher-handoff`, `local-file-grant`, `stop-outcome`, `docs-links`, `native-file-actions`, `check-pty`) were placed under `desktop/` or `bin/`, forcing `src/`, `web/`, and `bin/` to import across shell boundaries with deep relative paths.
2. **Split frontend and bidirectional UI/client coupling**: Browser code was split between `web/src/ui/` and `src/host/client/`, with business components inside `web/src/ui/` importing back into `#host-client/*`.
3. **Flat "drawer" directories**: `src/host/client/` (49 files), `src/host/server/plugins/hosted/` (27 files), `desktop/` (36 files), `scripts/` (52 files), `docs/` (44 files), and `test/` (164 files) lacked domain-level subdirectories.

## Decision

We adopt a strict unidirectional layered layout inside the single npm package without introducing multi-package npm workspaces:

1. **Extract `shared/`** (`browser/`, `release/`, `security/`, `network/`, `native/`) for pure ESM cross-runtime modules shared by `src/`, `bin/`, and `desktop/`.
2. **Bundle Electron main (`desktop/src/main.mjs` → `desktop/dist/main.mjs`)** in `scripts/build/build.mjs` so `desktop/` can cleanly import `shared/` while keeping `app.asar` self-contained and organizing `desktop/src/` into `app/`, `preview/`, `native/`, and `updater/`. Organize `bin/` into `bin/pi-webapp.mjs` + `bin/lib/`.
3. **Unify frontend under `src/` with a strict one-way split**:
   - `src/ui/` holds only pure presentation primitives, theme, dockkit, layout, locale, and workbench chrome (zero dependencies on `src/client/`).
   - `src/client/` holds host business features organized into `app/`, `bridge/`, `conversation/`, `workspace/`, `settings/`, and `plugins/` (including `plugins/hosted/{runtime,views,ui}`).
   - `web/src/` remains a thin Vite HTML/asset entry (`index.html`, `main.tsx`, `assets/`).
4. **Promote `src/host/server/` → `src/server/`** and split `plugins/` into `registry/` and `hosted/{catalog,lifecycle,runtime,state,views,capabilities}/`.
5. **Group outer engineering directories by domain**: `scripts/{build,desktop,release,sentry,smoke,verify,docs}/`, `docs/{hosted,ci}/`, and `test/{architecture,server,client,plugins,hosted,shell,browser}/`.
6. **Enforce all boundaries in `test/architecture/architecture.test.ts`**:
   - Browser modules cannot reach Node/Pi, server, or non-browser `shared/` modules.
   - `src/ui/` cannot import `src/client/`.
   - `src/` and `web/src/` cannot import `desktop/` or `bin/` internals.
   - `desktop/` and `bin/` cannot import each other.
   - Host code cannot import private builtin plugin internals.

## Consequences

- Public distribution contracts (`dist/extension.js`, `dist/hosted-worker.js`, `web/dist/`, `bin/pi-webapp.mjs`, `desktop/builder.cjs`, Playwright browser test discovery) remain intact.
- `package.json#imports` maps 1:1 to architectural layers (`#shared/*`, `#contracts/*`, `#platform/*`, `#ui/*`, `#client/*`, `#server/*`, `#builtin/*`, `#web/*`).
- Any future boundary regression fails `test/architecture/architecture.test.ts` immediately.
