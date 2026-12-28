---
id: privacy-first-diagnostics
title: "Privacy-First Diagnostics (Pi Hub)"
layer: domain
triggers: [diagnostics, telemetry, pi-hub, privacy, scrubbing, sourcemaps]
updated: "2026-12-26"
status: active
---
# Privacy-First Diagnostics (Pi Hub)

`pi-webapp` includes zero third-party telemetry SDKs (no Sentry, no analytics).

## Local-First Guarantee

- **Signed out of Pi Hub (default)**: Diagnostics are strictly disabled and `pi-webapp` makes **zero** outbound telemetry requests.
- **Signed in to Pi Hub** (`~/.pi-hub/pi-link.json` present): Anonymized error diagnostics are enabled by default and can be turned off at any time with a single switch in **Settings → Pi Hub → Anonymous Diagnostics**, or force-disabled via environment variable `PI_WEB_TELEMETRY_ENABLED=false`.

## Architecture & Privacy Boundaries

1. **Same-Origin Browser Isolation**: The browser bundle never holds any `pi-hub` device token and keeps `Content-Security-Policy: connect-src 'self'`. Browser errors are scrubbed client-side and posted to loopback `POST /api/telemetry/report` (Bearer + Origin authenticated).
2. **Allowlist Scrubbing**: Both browser and Node host scrub error messages, stacks, and breadcrumbs against a strict allowlist before batching. Prompts, code contents, request bodies, local user directories (`/Users/...`, `C:\Users\...`), email addresses, and bearer/API tokens are stripped before leaving the process.
3. **Node Forwarding**: The Node host forwards bounded, scrubbed batches (`POST ${hub_url}/api/v1/diagnostics/events` with `Authorization: Device <device_token>`) using a 3-second timeout and lossy queue so diagnostics never block or interrupt the workbench.
4. **Private Source Maps**: `npm run build` archives private `.map` files locally under `.diagnostics-maps/<buildId>/` for offline symbolication and strips all `.map` files from public `dist/` and `web/dist/` before packaging.
5. **User Control**: Signed-in users can view or delete their own reported diagnostic history at any time via Pi Hub (`GET`/`DELETE /api/v1/diagnostics/events`).
6. **Runtime Performance Signals**: Both browser (`PerformanceObserver` long tasks, boot duration, `localStorage` key bloat) and Node (`monitorEventLoopDelay`, slow `/api/*` routes, oversized SSE broadcasts, sustained heap growth) emit cooldown-throttled `level: "warning"`, `stage: "perf"` events containing only numeric metrics and canonical route names (zero user content or paths). Authenticated local inspection is available via `GET /api/runtime/perf`.
