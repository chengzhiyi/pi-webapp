# pi-webapp Knowledge Index (Layer 1)

> Auto-generated from active L2 Markdown frontmatter (`docs/`, excluding `docs/archive/` and `docs/prototypes/`).
> Regenerate with `node scripts/verify/knowledge-guard.mjs --write` and verify with `--check`.

Total active documents: **46** (design: 3, architecture: 11, domain: 21, runbook: 10, guide: 1)

| ID | Layer | Title | Triggers | Path |
| --- | --- | --- | --- | --- |
| `design-guidelines` | design | UI Design Guidelines | ui, design, borderless, chrome, tokens, theme, layout | [docs/agent-knowledge/design/README.md](docs/agent-knowledge/design/README.md) |
| `design-window-shell-and-chrome` | design | Window Shell, Topbar, and Sidebar Rail Spec | window, topbar, sidebar, rail, fullscreen, traffic-lights, chrome | [docs/agent-knowledge/design/window-shell-and-chrome.md](docs/agent-knowledge/design/window-shell-and-chrome.md) |
| `adr-008-sidebar-dsh-alignment` | design | ADR-008: Sidebar Visual Alignment | adr, sidebar, design, ui | [docs/decisions/008-sidebar-dsh-alignment.md](docs/decisions/008-sidebar-dsh-alignment.md) |
| `system-architecture` | architecture | Source Ownership and Builtin Plugins | architecture, ownership, builtin, plugins, shared, server, client | [docs/architecture.md](docs/architecture.md) |
| `adr-001-session-terminals` | architecture | ADR-001: Session-Owned Interactive Terminals | adr, terminal, pty, session | [docs/decisions/001-session-terminals.md](docs/decisions/001-session-terminals.md) |
| `adr-002-workspace-git-review` | architecture | ADR-002: Read-Only Workspace Git Review | adr, git, review, workspace | [docs/decisions/002-workspace-git-review.md](docs/decisions/002-workspace-git-review.md) |
| `adr-003-conversation-scroll` | architecture | ADR-003: Reader-Controlled Conversation Scrolling | adr, conversation, scroll, ui | [docs/decisions/003-conversation-scroll.md](docs/decisions/003-conversation-scroll.md) |
| `adr-004-git-history` | architecture | ADR-004: Commit History and Branch Graph | adr, git, history, graph | [docs/decisions/004-git-history.md](docs/decisions/004-git-history.md) |
| `adr-005-git-write-actions` | architecture | ADR-005: Staging, Commits, and Local Branch Actions | adr, git, commit, staging, branch | [docs/decisions/005-git-write-actions.md](docs/decisions/005-git-write-actions.md) |
| `adr-006-inline-git-diffs` | architecture | ADR-006: Inline Git File Review | adr, git, diff, inline | [docs/decisions/006-inline-git-diffs.md](docs/decisions/006-inline-git-diffs.md) |
| `adr-007-shared-bridge-contract` | architecture | ADR-007: Shared Browser Bridge Contract | adr, bridge, contract, transport | [docs/decisions/007-shared-bridge-contract.md](docs/decisions/007-shared-bridge-contract.md) |
| `adr-009-target-directory-architecture` | architecture | ADR-009: Layered Directory Architecture and Dependency Boundaries | adr, directories, boundaries, architecture-test | [docs/decisions/009-target-directory-architecture.md](docs/decisions/009-target-directory-architecture.md) |
| `hosted-plugin-capabilities-rfc` | architecture | RFC: Hosted Plugin Capabilities | hosted, capabilities, secrets, network, scheduler, sessions, jobs | [docs/hosted/hosted-plugin-capabilities-rfc.md](docs/hosted/hosted-plugin-capabilities-rfc.md) |
| `initial-spec` | architecture | pi-webapp Initial Specification | spec, tui, bridge, overview | [docs/spec.md](docs/spec.md) |
| `hosted-domain-index` | domain | Hosted Plugin Host (Layer 1) | hosted, plugin, iframe, csp, capabilities, lifecycle, worker, recovery, official-catalog | [docs/agent-knowledge/hosted/README.md](docs/agent-knowledge/hosted/README.md) |
| `peers-domain-index` | domain | Multi-Machine Peers & Collaboration (Layer 1) | peers, fleet, delegation, remote-stage, materialize, jobs, coordination | [docs/agent-knowledge/peers/README.md](docs/agent-knowledge/peers/README.md) |
| `desktop-application` | domain | Desktop Application (Electron Shell) | desktop, electron, ipc, updater, runtime, compatibility | [docs/desktop.md](docs/desktop.md) |
| `privacy-first-diagnostics` | domain | Privacy-First Diagnostics (Pi Hub) | diagnostics, telemetry, pi-hub, privacy, scrubbing, sourcemaps | [docs/diagnostics.md](docs/diagnostics.md) |
| `excalidraw-plugin-guide` | domain | Optional Official Excalidraw Plugin | excalidraw, diagrams, hosted-plugin, backup | [docs/diagrams.md](docs/diagrams.md) |
| `hosted-github-plugin-workbench` | domain | GitHub Plugin Workbench Redesign Proposal | hosted, github-plugin, workbench, proposal | [docs/hosted/github-plugin-workbench.md](docs/hosted/github-plugin-workbench.md) |
| `hosted-agent-wiring` | domain | Long-Lived Hosted Tools (SDK 1.3.0) | hosted, sdk, tools, agent-wiring | [docs/hosted/hosted-agent-wiring.md](docs/hosted/hosted-agent-wiring.md) |
| `hosted-alpha-release` | domain | Hosted Excalidraw Alpha Integration | hosted, alpha, integration, activity | [docs/hosted/hosted-alpha-release.md](docs/hosted/hosted-alpha-release.md) |
| `hosted-confirmation-lifecycle` | domain | Real Removal Confirmation and Lost-View Reconciliation | hosted, confirmation, removal, reconciliation, lifecycle | [docs/hosted/hosted-confirmation-lifecycle.md](docs/hosted/hosted-confirmation-lifecycle.md) |
| `hosted-excalidraw-migration` | domain | Optional-Default Excalidraw Extraction and Migration | hosted, migration, excalidraw, legacy-checkpoints | [docs/hosted/hosted-excalidraw-migration.md](docs/hosted/hosted-excalidraw-migration.md) |
| `hosted-host-versions` | domain | Hosted Plugin Host Versions | hosted, versions, compatibility, alpha | [docs/hosted/hosted-host-versions.md](docs/hosted/hosted-host-versions.md) |
| `hosted-linked-update` | domain | Host-Linked Official Plugin Synchronization | hosted, linked-update, sync, official-catalog | [docs/hosted/hosted-linked-update.md](docs/hosted/hosted-linked-update.md) |
| `hosted-multiview-transport` | domain | Hosted Multi-View Transport | hosted, multiview, transport, ndjson, iframe | [docs/hosted/hosted-multiview-transport.md](docs/hosted/hosted-multiview-transport.md) |
| `hosted-paired-updater` | domain | Controlled Host / Official-Plugin Paired Updater (Superseded) | hosted, paired-updater, upgrade-transaction | [docs/hosted/hosted-paired-updater.md](docs/hosted/hosted-paired-updater.md) |
| `hosted-plugin-gc` | domain | Hosted Plugin Reference-Aware GC | hosted, gc, retention, cleanup | [docs/hosted/hosted-plugin-gc.md](docs/hosted/hosted-plugin-gc.md) |
| `hosted-plugin-installation` | domain | Hosted v2 Installation and Real-Package Integration | hosted, installation, sha512, archive, verification | [docs/hosted/hosted-plugin-installation.md](docs/hosted/hosted-plugin-installation.md) |
| `hosted-plugin-runtime` | domain | Hosted Plugin v2 Runtime | hosted, runtime, worker, csp, isolation | [docs/hosted/hosted-plugin-runtime.md](docs/hosted/hosted-plugin-runtime.md) |
| `hosted-plugin-ui-integration` | domain | Hosted UI and Window Barrier Integration | hosted, ui, view-barrier, shadow-dom | [docs/hosted/hosted-plugin-ui-integration.md](docs/hosted/hosted-plugin-ui-integration.md) |
| `hosted-production-bootstrap` | domain | Hosted Production Bootstrap | hosted, bootstrap, official-catalog | [docs/hosted/hosted-production-bootstrap.md](docs/hosted/hosted-production-bootstrap.md) |
| `hosted-tool-ui` | domain | Hosted Tool UI | hosted, tool-ui, declarative-view, iframe | [docs/hosted/hosted-tool-ui.md](docs/hosted/hosted-tool-ui.md) |
| `prompt-delivery-queue` | domain | Prompt Delivery and Queue Interaction | prompt, queue, steer, composer, delivery | [docs/prompt-delivery.md](docs/prompt-delivery.md) |
| `ci-verification-layout` | runbook | CI Verification Layout | ci, verification, matrix, smoke | [docs/ci/ci-verification.md](docs/ci/ci-verification.md) |
| `ci-verification-browsers` | runbook | CI Verification and Release Browsers | ci, github-actions, browser-matrix, verify, stress | [docs/ci/ci.md](docs/ci/ci.md) |
| `desktop-testing-guide` | runbook | macOS Small-Group Desktop Test Installation | desktop, macos, testing, unsigned, installation | [docs/desktop-testing.md](docs/desktop-testing.md) |
| `hosted-crash-safe-ownership` | runbook | Crash-Safe Runtime Ownership | hosted, ownership, runtime-lock, crash-recovery | [docs/hosted/hosted-crash-safe-ownership.md](docs/hosted/hosted-crash-safe-ownership.md) |
| `hosted-production-acceptance` | runbook | Hosted Excalidraw Production Integration Acceptance | hosted, acceptance, production, matrix | [docs/hosted/hosted-production-acceptance.md](docs/hosted/hosted-production-acceptance.md) |
| `hosted-restart-fix` | runbook | Drain Hosted Plugins Before Managed Update Restart | hosted, restart, drain, updater | [docs/hosted/hosted-restart-fix.md](docs/hosted/hosted-restart-fix.md) |
| `hosted-update-recovery` | runbook | Official Plugin Update Policy and Stopped-Owner Recovery | hosted, recovery, runtime-owned, lock, offline-recovery | [docs/hosted/hosted-update-recovery.md](docs/hosted/hosted-update-recovery.md) |
| `hosted-plugin-update-recovery-verification` | runbook | Plugin Download and Update Recovery Verification | hosted, update, download, verification | [docs/hosted/plugin-update-recovery-verification.md](docs/hosted/plugin-update-recovery-verification.md) |
| `hosted-plugin-update-recovery` | runbook | Plugin Lifecycle and Host Update Recovery | hosted, lifecycle, update-recovery, uninstall | [docs/hosted/plugin-update-recovery.md](docs/hosted/plugin-update-recovery.md) |
| `release-channels` | runbook | Release Channels (alpha / main / desktop) | release, alpha, main, npm, desktop, fingerprint | [docs/release-channels.md](docs/release-channels.md) |
| `web-plugins-guide` | guide | Web Plugins and Chat Controls | web-plugins, builtin, protocol, workbench, dev-roots | [docs/web-plugins.md](docs/web-plugins.md) |
