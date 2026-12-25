import assert from "node:assert/strict";
import { mkdtemp, mkdir, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { WebInteraction } from "@chengzhiyi/pi-web-protocol";
import { ExecuteApprovals } from "../../src/server/plugins/hosted/capabilities/execute-approvals.ts";
import { PeerHostDelegationService } from "../../src/server/peers/peer-host-delegation.ts";
import { InteractionAlreadyResolvedError } from "../../src/server/sessions/workspace-sessions.ts";
import { WorkspaceRegistry, workspaceRegistryPath } from "../../src/server/workspaces/workspaces.ts";

async function withTempDirs(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "pi-peer-host-delegation-"));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function makeInteraction(overrides: Partial<WebInteraction> = {}): WebInteraction {
  return {
    requestId: "req-int-1",
    sessionId: "sess-1",
    pluginId: "builtin.terminal",
    kind: "terminal_send",
    data: { title: "Send command", summary: "npm test" },
    ...overrides,
  };
}

test("PeerHostDelegationService.delegate enforces workspace whitelist and defaults to scratch workspace", async () => {
  await withTempDirs(async (root) => {
    const agentDir = join(root, "agent");
    const allowedDir = join(root, "allowed");
    const outsideDir = join(root, "outside");
    const scratchDir = join(root, "scratch");
    const escapeLink = join(allowedDir, "escape-link");
    const validAlias = join(root, "allowed-alias");
    await Promise.all([
      mkdir(agentDir, { recursive: true }),
      mkdir(allowedDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
      mkdir(scratchDir, { recursive: true }),
    ]);
    await symlink(outsideDir, escapeLink);
    await symlink(allowedDir, validAlias);

    const registry = new WorkspaceRegistry(workspaceRegistryPath(agentDir));
    await registry.load();
    const allowedWs = await registry.add(allowedDir, false);
    const canonicalAllowed = await realpath(allowedDir);
    const canonicalScratch = await realpath(scratchDir);

    const calls: Array<{ cwd: string; options: unknown }> = [];
    const service = new PeerHostDelegationService({
      workspaces: registry,
      sessions: {
        async openDelegated(cwd, options) {
          calls.push({ cwd, options });
          return {
            sessionId: `delegated-${calls.length}`,
            workspaceId: options.workspaceId ?? "",
            workspacePath: cwd,
            title: `[委派] ${options.title ?? "Task"}`,
            status: "running",
            createdAt: "2026-12-25T00:00:00.000Z",
          };
        },
        delegatedSessionStatus: () => null,
        abortDelegated: async () => null,
        resolveInteraction: () => {},
      },
      hostedApprovals: new ExecuteApprovals(),
      ensureScratchWorkspace: async () => canonicalScratch,
    });

    // Unregistered directory -> 403 unregistered_workspace
    await assert.rejects(
      () => service.delegate({
        workspacePath: outsideDir,
        prompt: "run ls",
        fromMachineName: "macbook",
      }),
      (error: { status?: number; errorCode?: string }) => {
        assert.equal(error.status, 403);
        assert.equal(error.errorCode, "unregistered_workspace");
        return true;
      },
    );

    // Symlink escaping registered workspace -> 403 unregistered_workspace
    await assert.rejects(
      () => service.delegate({
        workspacePath: escapeLink,
        prompt: "read secret",
        fromMachineName: "macbook",
      }),
      (error: { status?: number; errorCode?: string }) => {
        assert.equal(error.status, 403);
        assert.equal(error.errorCode, "unregistered_workspace");
        return true;
      },
    );

    // Unknown workspaceId -> 403 unregistered_workspace
    await assert.rejects(
      () => service.delegate({
        workspaceId: "ws-does-not-exist",
        prompt: "hi",
        fromMachineName: "macbook",
      }),
      (error: { status?: number; errorCode?: string }) => {
        assert.equal(error.status, 403);
        assert.equal(error.errorCode, "unregistered_workspace");
        return true;
      },
    );

    // Mismatched workspaceId + workspacePath -> 403 unregistered_workspace
    await assert.rejects(
      () => service.delegate({
        workspaceId: allowedWs.id,
        workspacePath: outsideDir,
        prompt: "hi",
        fromMachineName: "macbook",
      }),
      (error: { status?: number; errorCode?: string }) => {
        assert.equal(error.status, 403);
        assert.equal(error.errorCode, "unregistered_workspace");
        return true;
      },
    );

    assert.equal(calls.length, 0);

    // Valid workspaceId -> succeeds
    const byId = await service.delegate({
      workspaceId: allowedWs.id,
      prompt: "run tests",
      title: "Run tests",
      fromMachineName: "macbook",
      parentSessionId: "parent-1",
    });
    assert.equal(byId.workspaceId, allowedWs.id);
    assert.equal(byId.workspacePath, canonicalAllowed);

    // Valid canonical workspacePath (and symlink resolving to registered workspace) -> succeeds
    const byPath = await service.delegate({
      workspacePath: validAlias,
      prompt: "check status",
      fromMachineName: "macbook",
    });
    assert.equal(byPath.workspaceId, allowedWs.id);
    assert.equal(byPath.workspacePath, canonicalAllowed);

    // Omitting both workspaceId and workspacePath defaults to scratch workspace registered in WorkspaceRegistry
    const byScratch = await service.delegate({
      prompt: "quick remote task",
      fromMachineName: "macbook",
    });
    assert.equal(byScratch.workspacePath, canonicalScratch);
    const scratchEntry = registry.list().find(item => item.path === canonicalScratch);
    assert.ok(scratchEntry, "scratch workspace must be registered in WorkspaceRegistry");
    assert.equal(byScratch.workspaceId, scratchEntry.id);
    assert.equal(calls.length, 3);
  });
});

test("PeerHostDelegationService.status and abort return 404 when missing and propagate existing results", async () => {
  const service = new PeerHostDelegationService({
    workspaces: { list: () => [], get: () => undefined, add: async () => { throw new Error("unused"); } },
    sessions: {
      openDelegated: async () => { throw new Error("unused"); },
      delegatedSessionStatus: (sessionId) => sessionId === "sess-ok"
        ? {
            sessionId: "sess-ok",
            state: "running",
            summary: "working",
            pendingApprovals: [],
            updatedAt: "2026-12-25T00:00:00.000Z",
          }
        : null,
      abortDelegated: async (sessionId) => sessionId === "sess-ok"
        ? { ok: true, state: "aborted" }
        : null,
      resolveInteraction: () => {},
    },
    hostedApprovals: new ExecuteApprovals(),
    ensureScratchWorkspace: async () => "/tmp/unused",
  });

  assert.equal(service.status("sess-ok").state, "running");
  assert.deepEqual(await service.abort("sess-ok"), { ok: true, state: "aborted" });

  assert.throws(
    () => service.status("missing"),
    (error: { status?: number; errorCode?: string }) => error.status === 404 && error.errorCode === "session_not_found",
  );
  await assert.rejects(
    () => service.abort("missing"),
    (error: { status?: number; errorCode?: string }) => error.status === 404 && error.errorCode === "session_not_found",
  );
});

test("PeerHostDelegationService.approve routes interaction and hosted_execute approvals and maps races to 409 already_resolved", async () => {
  const resolvedSdk: Array<{ sessionId: string; pluginId: string; requestId: string; value: unknown }> = [];
  const resolvedTui: Array<{ sessionId: string; pluginId: string; requestId: string; value: unknown }> = [];
  const sdkPending = [makeInteraction({ requestId: "int-1", sessionId: "sess-sdk", pluginId: "builtin.terminal" })];
  const tuiPending = [makeInteraction({ requestId: "int-tui", sessionId: "sess-tui", pluginId: "plugin.custom" })];

  const approvals = new ExecuteApprovals({ describe: id => `Session ${id}` });
  await assert.rejects(() => approvals.authorize("pi-3d", "sess-exec-1"));
  await assert.rejects(() => approvals.authorize("pi-video", "sess-exec-other"));
  const [execApproval] = approvals.pending().filter(item => item.sessionId === "sess-exec-1");
  assert.ok(execApproval);

  const service = new PeerHostDelegationService({
    workspaces: { list: () => [], get: () => undefined, add: async () => { throw new Error("unused"); } },
    sessions: {
      openDelegated: async () => { throw new Error("unused"); },
      delegatedSessionStatus: () => null,
      abortDelegated: async () => null,
      pendingInteractions: () => sdkPending,
      resolveInteraction: (sessionId, pluginId, requestId, value) => {
        const idx = sdkPending.findIndex(item => item.sessionId === sessionId && item.pluginId === pluginId && item.requestId === requestId);
        if (idx < 0) throw new InteractionAlreadyResolvedError();
        sdkPending.splice(idx, 1);
        resolvedSdk.push({ sessionId, pluginId, requestId, value });
      },
    },
    foregroundInteractions: {
      pending: (sessionId) => tuiPending.filter(item => item.sessionId === sessionId),
      resolve: (sessionId, pluginId, requestId, value) => {
        const idx = tuiPending.findIndex(item => item.sessionId === sessionId && item.pluginId === pluginId && item.requestId === requestId);
        if (idx < 0) throw new Error("Interaction expired or session changed");
        tuiPending.splice(idx, 1);
        resolvedTui.push({ sessionId, pluginId, requestId, value });
      },
    },
    hostedApprovals: approvals,
    ensureScratchWorkspace: async () => "/tmp/unused",
  });

  // Interaction with default { allow } payload and omitted pluginId (resolved from pendingInteractions)
  assert.deepEqual(
    await service.approve("sess-sdk", {
      approvalKind: "interaction",
      requestId: "int-1",
      allow: true,
    }),
    { ok: true },
  );
  assert.deepEqual(resolvedSdk, [{
    sessionId: "sess-sdk",
    pluginId: "builtin.terminal",
    requestId: "int-1",
    value: { allow: true },
  }]);

  // Second concurrent resolve -> 409 already_resolved
  await assert.rejects(
    () => service.approve("sess-sdk", {
      approvalKind: "interaction",
      pluginId: "builtin.terminal",
      requestId: "int-1",
      allow: false,
    }),
    (error: { status?: number; errorCode?: string }) => {
      assert.equal(error.status, 409);
      assert.equal(error.errorCode, "already_resolved");
      return true;
    },
  );

  // Foreground TUI interaction with explicit custom value
  assert.deepEqual(
    await service.approve("sess-tui", {
      approvalKind: "interaction",
      pluginId: "plugin.custom",
      requestId: "int-tui",
      allow: true,
      value: { allow: true, trustForSession: true },
    }),
    { ok: true },
  );
  assert.deepEqual(resolvedTui, [{
    sessionId: "sess-tui",
    pluginId: "plugin.custom",
    requestId: "int-tui",
    value: { allow: true, trustForSession: true },
  }]);

  // Cross-session hosted_execute approval rejected with 403
  await assert.rejects(
    () => service.approve("sess-exec-other", {
      approvalKind: "hosted_execute",
      requestId: execApproval.id,
      allow: true,
    }),
    (error: { status?: number; errorCode?: string }) => error.status === 403,
  );

  // Cross-plugin hosted_execute approval rejected with 403
  await assert.rejects(
    () => service.approve("sess-exec-1", {
      approvalKind: "hosted_execute",
      requestId: execApproval.id,
      pluginId: "pi-docs",
      allow: true,
    }),
    (error: { status?: number; errorCode?: string }) => error.status === 403,
  );

  // Valid hosted_execute approval succeeds
  assert.deepEqual(
    await service.approve("sess-exec-1", {
      approvalKind: "hosted_execute",
      requestId: execApproval.id,
      pluginId: "pi-3d",
      allow: true,
    }),
    { ok: true },
  );
  assert.equal(await approvals.authorize("pi-3d", "sess-exec-1"), true);

  // Re-deciding already resolved hosted_execute -> 409 already_resolved (mapped from unknown_approval 404)
  await assert.rejects(
    () => service.approve("sess-exec-1", {
      approvalKind: "hosted_execute",
      requestId: execApproval.id,
      allow: false,
    }),
    (error: { status?: number; errorCode?: string }) => {
      assert.equal(error.status, 409);
      assert.equal(error.errorCode, "already_resolved");
      return true;
    },
  );
});
