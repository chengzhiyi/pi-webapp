---
id: hosted-update-recovery
title: "Official Plugin Update Policy and Stopped-Owner Recovery"
layer: runbook
triggers: [hosted, recovery, runtime-owned, lock, offline-recovery]
updated: "2026-12-26"
status: active
---
# Official plugin update policy and stopped-owner recovery (ORI-33)

Bounded implementation on `feat/hosted-update-recovery`. No publication, push,
release merge, dependency installation or shared-alpha changes. This is not full
A01–A25 release acceptance. See [runtime](hosted-plugin-runtime.md),
[installation](hosted-plugin-installation.md), [GC](hosted-plugin-gc.md) and the
[historical production matrix](hosted-production-acceptance.md).

## Independent plugins and recoverable host updates (supersedes ORI-42)

Compatible plugins now evolve independently. Host startup and host update retain
an installed plugin's exact active code without querying the registry. Only an
actual host-range/protocol/capability conflict requires preparing a compatible
plugin combination. Explicit Check updates and Update remain available and keep
disabled plugins disabled; absent plugins are never installed implicitly.

Legacy policy records are still validated and migrated under the policy lock.
Protocol, resource integrity, permission and data-schema checks remain required.
Open editing realms must acknowledge a real checkpoint before activation; a
refresh or a newer drawing is never treated as proof that unsaved edits survived.

Host package preparation downloads and validates code and writes a candidate; it
never selects it. The launcher owns selection, health admission and rollback (see
the upgrade contract in [plugin lifecycle and host update recovery](plugin-update-recovery.md)).
`update-transaction.json` records downloading, validating, prepared,
restart-requested, committed and failed phases with the real failure cause;
`selecting`/`selected` appear only in records written by releases before 0.1.51.
Cancelled/failed/committed records remain in `update-history`. The launcher keeps
its own outcomes in `upgrade/history`. Host-pair records written by older hosts
remain on disk with a terminal cancelled/reconciled phase, never erased.

Settings exposes **Cancel unfinished update** through an authenticated same-session
endpoint. It aborts a running download or retires a prepared candidate (moved to
`upgrade/history`). Plugin active state, drawings, backups, ownership databases and
lock markers are not changed by cancellation. Once the launcher holds the restart
request, cancellation is refused: the launcher admits the new version or rolls back
by itself.

See [architecture and verification](plugin-update-recovery.md) for the new contract.
The ORI-42 reports below are historical evidence, not the current update policy.

## Offline operator recovery — no automatic stealing

The [ORI-54 crash-safe ownership follow-up](hosted-crash-safe-ownership.md)
introduces kernel-managed v2 mutexes. Exact v2 markers are reused only under
SQLite exclusive custody; neither their abandoned pathname nor their stable
`*.ownership.sqlite` inode is removed by startup or this recovery tool. Normal
owners remove their own marker on release. The following recovery procedure is
still required for **legacy or unknown** markers; upgrading never reclaims them.

Legacy `runtime.lock` and `transaction.lock` are never removed by startup, PID inference,
heartbeat timeout, UI or an HTTP endpoint. The utility below is **offline only**.
Its confirmation is an operator attestation, not an OS-enforced proof of dead
ownership. Filesystem rename is NOT an online compare-and-swap primitive.

Before invoking a mutation, the operator MUST:

1. Stop **all** host/bridge services and plugin child processes using this storage,
   including other desktop windows, terminals and machines sharing it. Disable
   service restart/watchdogs and retain exclusive filesystem custody. A missing
   PID (or reused PID) is insufficient evidence. Record the actual service-stop /
   process-tree evidence externally; do not merely close the browser.
2. Back up the complete hosted storage tree **and relevant workspace files** to a
   separate location and verify the copy. Never use an old snapshot as the active
   pointer when newer generation writes might have been accepted.
3. Inspect exact paths and byte hashes with the tool. Review active/previous,
   transition, fork and lock metadata against that backup. It lists hashes, not
   arbitrary file contents; inspect the named local JSON records with local tools.
4. Keep owners stopped throughout inspection, confirmation and repair. If external
   isolation cannot be established, **do not run recovery**. Escalate rather than
   trying to detect dead ownership from a PID.

The build ships `dist/hosted-recovery.js`. From source, substitute
`node --experimental-strip-types scripts/smoke/hosted-stopped-recovery.ts` for
`node dist/hosted-recovery.js`. It is a local CLI, not a new network/filesystem API.
Use a trusted installed/source checkout. `DATA_ROOT` is `<hosted root>/data` and
`BROKER_ROOT` is `DATA_ROOT/sha256(pluginId)` (the report root for that plugin).

```sh
CONFIRMATION=ALL_HOSTS_AND_PLUGIN_WORKERS_STOPPED_AND_BACKUP_VERIFIED
node dist/hosted-recovery.js inspect "$BROKER_ROOT"
# Review report; manually copy its exact fingerprint only AFTER the checks above.
node dist/hosted-recovery.js recover-locks "$BROKER_ROOT" "$FINGERPRINT" "$CONFIRMATION"
```

Every input file is included in the fingerprint. Changed bytes, unsafe links,
oversized/non-regular files, missing consent or old fingerprints refuse recovery.
Only root `runtime.lock` / `transaction.lock` are renamed to fingerprint-qualified
`recovered-*.json` audit records; an audit receipt is written. No active pointer,
state snapshot, journal or workspace bytes are removed by this operation. A crash
mid-recovery is inspectable and needs a fresh report. Never reuse a fingerprint.
The same lock operation can inspect/recover a known installer/policy root's
transaction lock, but it does not repair their unknown/corrupt journals.

### Activation transition / abandoned fork

After lock quarantine, refresh the report and fingerprint. A known activation
journal can be reconciled offline, using the **data parent** and exact plugin ID:

```sh
node dist/hosted-recovery.js inspect "$BROKER_ROOT"
node dist/hosted-recovery.js reconcile-transition "$DATA_ROOT" \
  '@chengzhiyi/pi-excalidraw' "$FINGERPRINT" "$CONFIRMATION"
```

The broker accepts only a journal whose complete before/next pointer matches the
actual active pointer. A committed transition completes previous-snapshot metadata;
an uncommitted transition never replaces the active pointer. Unknown/corrupt or
unrelated pointer/journal combinations preserve evidence and refuse recovery.

A crash before activation can leave `fork.json`. Startup deliberately will not
guess it away. Once transition reconciliation has completed, inspect **again**:

```sh
node dist/hosted-recovery.js inspect "$BROKER_ROOT"
node dist/hosted-recovery.js recover-fork "$DATA_ROOT" \
  '@chengzhiyi/pi-excalidraw' "$FINGERPRINT" "$CONFIRMATION"
```

Only a recognized, inactive fork not referenced by active/previous and with no
transition can be quarantined. Its snapshot bytes remain. Normal reference-aware
GC later validates any unreferenced snapshot before removal. A referenced or
unknown fork is refused even with confirmation. If recovery rejects anything,
keep the backup, stop and inspect; never bulk-delete journals/locks. Workspace
`*.excalidraw.lock` files and uncertain file intents are intentionally **not**
handled by this tool: reconcile the actual workspace save against expected/next
hashes with the operator before a separate scoped repair. No arbitrary file-lock
or file-write endpoint has been added.

Restart one owner only after recovery. Confirm inventory, enabled intent, active
version/generation and latest drawing revisions; compare workspace hashes to the
verified backup. The UI explains the offline recovery path for lock errors.

### Stale required-action pair journal (hosts up to 0.1.50)

Hosts up to 0.1.50 rewrite `host-pair/intent.json` as `required-action` on every
startup in which an enabled plugin fails to load (for example a developer source
missing from `installed.json`). Those hosts then refuse every update with
`Host pair selection pending (<version>, required-action)`, including updates that
contain the fix, and plugin management is refused too. Newer hosts store a settled
record as `reconciled` with `lifecyclePhase: "required-action"`, which no host fences.

With a desktop shell that has it, prefer the menu item *Reset Update State and Use
Bundled Version…*: it stops the backend, moves this journal (and every other upgrade
record) aside and starts the bundled version, no command line needed.

Otherwise, quit Pi completely, including its background launcher (`pi-webapp stop`,
or `pi-webapp stop --force` when a plugin view never confirms its save), back up the
hosted root (`~/.pi/agent/pi-web/hosted`), then run the recovery CLI from a newer
package or a source checkout:

```sh
node dist/hosted-recovery.js inspect "$HOSTED_ROOT/host-pair"
node dist/hosted-recovery.js settle-pair "$HOSTED_ROOT" "$FINGERPRINT" "$CONFIRMATION"
```

Only a `required-action` journal is settled; an in-flight `selecting`/`selected`/
`restart-requested` record is refused (use **Cancel unfinished update**). The original
record is kept as `history/<id>-settled-<fingerprint>.json`. No pointer, plugin code
or plugin data changes. The broken plugin stays unavailable on its card until it is
reinstalled or disabled, but it no longer blocks the update.

## Fault matrix and reproducible evidence

New `test/hosted-update-recovery.test.ts` runs 14 cases. SIGKILL cases use real
subprocesses and real on-disk locks. Injection is a constructor callback supplied
only by the test fixture; there is no environment-variable or HTTP kill switch.

| Fault / gate | Verified result | Remaining limit |
| --- | --- | --- |
| A12 network interrupted during archive | Existing immutable package digest unchanged; persisted failure | OS disk-full/fsync/device-failure and every download cancellation timing NOT exhaustively injected |
| A12 malformed archive/integrity/cancel | Existing installer negative tests pass | Not a packaged updater fault suite |
| health: candidate child SIGKILL | Old PID, active pointer, state and saved file hash unchanged; old runtime callable | Arbitrary native/plugin hangs not exhaustively covered |
| forked: host killed after snapshot copy | Old active pointer/write set survives; orphan reservation blocks GC until explicit fingerprinted recovery; retry works | Requires external offline fencing |
| prepared: killed after transition journal | Before pointer authoritative; same controlled fork recovery and retry | No automatic lock stealing |
| committed: killed after active rename, before cleanup | Next pointer authoritative; old-generation writes rejected; recovery then new writes remain after repeat recovery | Power loss/directory fsync behavior per OS NOT certified |
| cleaned: killed after metadata cleanup | Next pointer only; workspace hash unchanged; new writes retained | Same platform caveat |
| unknown journal vs active | Refuse without deleting journal or replacing pointer | Manual forensic restoration required |
| active/previous referenced fork | Refuse even with confirmation | Never resolves ambiguity by rollback |
| A15 schema differs after latest accepted writes | Explicit migration-required rejection; latest state/pointer preserved | No cross-schema migration or rollback implementation |
| A17 independent check / linked default / automatic / pinned / absent / disabled | Actual manager transport counters, persisted diagnostics, no newer release and no-compatible explanations | New UI compiles/builds; no new browser policy-control interaction run |
| A18 failed vs successful startup | Failure retries on next startup; success checks once per host version | Full paired application/plugin updater remains out of scope |

Validation on this worktree:

- `npm run check`: PASS.
- `npm run build`: PASS; existing chunk-size / source-map proxy default-export
  warnings (including the new CLI entry), not runtime/test failures.
- Full `npm test` with exact external archive: Node **374 passed, 1 Windows-only
  skipped**; desktop Node **90 passed**. **464 passed, 1 skipped** in total.
- All focused hosted tests: **60 passed, zero skipped** (includes exact archive).
- Bundled CLI invalid-argument usage exits 2, without modifying storage.
- Exact external archive SHA256:
  `6eee13fe4dab6d68b20d17a0fe68741eba79dc085097149e609678b667c09f31`.

```sh
npm run check
npm run build
HOSTED_EXCALIDRAW_TGZ=/absolute/path/to/chengzhiyi-pi-excalidraw-0.1.0.tgz npm test
HOSTED_EXCALIDRAW_TGZ=/absolute/path/to/chengzhiyi-pi-excalidraw-0.1.0.tgz \
  node --import ./test/setup-env.mjs --experimental-strip-types --test \
  --test-concurrency=4 test/hosted-*.test.ts
```

The counts above are the historical ORI-33 milestone; see the ORI-36 report for current validation.

The strict CSP, third-party font/code prohibition, generation/CAS broker,
parent/session identity and native undo lifecycle are unchanged. No generic
frontend frame-lifecycle files or browser tests changed. Real packaged
macOS/Windows/Linux recovery, power-loss/fsync, disk-full, signed provenance,
cross-schema migration and coordinated desktop host/plugin upgrades remain
explicit release gates, not claims of this patch.
