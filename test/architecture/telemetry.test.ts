import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BreadcrumbBuffer,
  computeDiagnosticFingerprint,
  ErrorBudget,
  isExpectedError,
  safeFields,
  sanitizeDiagnosticEvent,
  sanitizeError,
  type DiagnosticEventPayload,
} from "../../src/contracts/telemetry.ts";
import { NodeTelemetry, readTelemetryConfig } from "../../src/platform/telemetry/telemetry.ts";
import { verifyDisabledTelemetryRelease } from "../../src/platform/telemetry/diagnostics-verification.ts";
import { ProviderLoginController } from "../../src/server/models/provider-login.ts";
import { WorkspaceUnavailableError } from "../../src/server/workspaces/workspaces.ts";

const TEST_TARGET = { hubUrl: "https://hub.example.com", deviceToken: "dev-token-123" };

test("unavailable workspace errors are not sent while filesystem failures remain reportable", async () => {
  const events: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: TEST_TARGET,
    monitor: false,
    transport: async (batch) => {
      events.push(...batch);
      return true;
    },
  });
  try {
    telemetry.capture(new WorkspaceUnavailableError(), { stage: "workspace_sessions" });
    await telemetry.flush();
    assert.equal(events.length, 0);
    telemetry.capture(Object.assign(new Error("workspace permission denied"), { code: "EACCES" }), { stage: "workspace_sessions" });
    await telemetry.flush();
    assert.equal(events.length, 1);
    assert.equal(events[0]?.side, "node");
  } finally {
    await telemetry.close();
  }
});

test("diagnostics are disabled when logged out, enabled by default when logged into Pi Hub, and toggleable", async () => {
  const hubDir = await mkdtemp(join(tmpdir(), "pi-hub-telemetry-cfg-"));
  try {
    // 1. Not logged in: strictly disabled.
    const loggedOut = readTelemetryConfig({ PI_HUB_DIR: hubDir });
    assert.equal(loggedOut.node.enabled, false);
    assert.equal(loggedOut.browser.enabled, false);

    // 2. Logged in (pi-link.json present): enabled by default.
    await writeFile(
      join(hubDir, "pi-link.json"),
      JSON.stringify({
        hub_url: "https://hub.example.com",
        device_token: "device-secret-token",
        machine_id: "00000000-0000-0000-0000-000000000001",
      }),
    );
    const loggedIn = readTelemetryConfig({ PI_HUB_DIR: hubDir });
    assert.equal(loggedIn.node.enabled, true);
    assert.equal(loggedIn.browser.enabled, true);

    // 3. Hard env override disables even when logged in.
    assert.equal(readTelemetryConfig({ PI_HUB_DIR: hubDir, PI_WEB_TELEMETRY_ENABLED: "false" }).node.enabled, false);
    assert.equal(readTelemetryConfig({ PI_HUB_DIR: hubDir, PI_WEB_SENTRY_ENABLED: "false" }).browser.enabled, false);

    // 4. User toggle off in hub-state.json disables diagnostics.
    await writeFile(
      join(hubDir, "hub-state.json"),
      JSON.stringify({
        hubUrl: "https://hub.example.com",
        configOwnership: "managed",
        user: null,
        capabilities: null,
        diagnosticsEnabled: false,
      }),
    );
    const toggledOff = readTelemetryConfig({ PI_HUB_DIR: hubDir });
    assert.equal(toggledOff.node.enabled, false);
    assert.equal(toggledOff.browser.enabled, false);

    // 5. User toggle back on re-enables diagnostics.
    await writeFile(
      join(hubDir, "hub-state.json"),
      JSON.stringify({
        hubUrl: "https://hub.example.com",
        configOwnership: "managed",
        user: null,
        capabilities: null,
        diagnosticsEnabled: true,
      }),
    );
    assert.equal(readTelemetryConfig({ PI_HUB_DIR: hubDir }).node.enabled, true);
  } finally {
    await rm(hubDir, { recursive: true, force: true });
  }
});

test("disabled release verification succeeds and confirms zero outbound delivery when logged out", async () => {
  const result = await verifyDisabledTelemetryRelease();
  assert.equal(result.browser.enabled, false);
  assert.ok(result.release.startsWith("pi-webapp@"));
});

test("outgoing events exclude bodies, credentials, source lines and personal paths, retaining stack locations", () => {
  const original = new Error(
    'failed token=super-secret-token email=jane@example.com file /Users/jane/private/project.txt "prompt contents"',
  );
  original.stack = `${original.message}\n    at send (file:///Users/jane/project/dist/extension.js:20:4)`;
  const clean = sanitizeError(original);
  const event = sanitizeDiagnosticEvent(
    {
      error_name: clean.name,
      error_message: clean.message,
      stack: clean.stack,
      diagnostic: { stage: "http", requestId: "abc", text: "prompt contents", prompt: "private-secret" },
      breadcrumbs: [{ timestamp: 1, category: "http", data: { route: "/api/message?token=private", prompt: "secret" } }],
    },
    { side: "node", release: "pi-webapp@0.1.0+abc", buildId: "abc" },
  );
  assert.ok(event);
  const wire = JSON.stringify(event);
  for (const secret of ["super-secret-token", "jane", "prompt contents", "private-secret", "Authorization"]) {
    assert.ok(!wire.includes(secret), secret);
  }
  assert.match(wire, /app:\/\/\/dist\/extension\.js:20:4/);
  assert.deepEqual(safeFields({ stage: "http", text: "private", attachments: ["private"] }), { stage: "http" });
  assert.equal(safeFields({ route: "/api/message?token=private-secret" }).route, "/api/message");
  assert.equal(safeFields({ route: "/api/private/workspace" }).route, "[route]");
});

test("rate limiting bounds distinct errors and carries repeat counts into the next window", () => {
  const budget = new ErrorBudget();
  assert.deepEqual(budget.take("same", 0), { repeats: 0 });
  assert.equal(budget.take("same", 1), undefined);
  for (let i = 0; i < 19; i++) assert.ok(budget.take(`other-${i}`, 2));
  assert.equal(budget.take("overflow", 3), undefined);
  assert.deepEqual(budget.take("same", 60_001), { repeats: 1 });
});

test("tool result payloads retain warning severity and stable grouping without an observer stack", async () => {
  const events: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: TEST_TARGET,
    monitor: false,
    transport: async (batch) => {
      events.push(...batch);
      return true;
    },
  });
  const context = {
    stage: "tool",
    code: "tool_failed",
    toolName: "bash",
    failureKind: "process_exit",
    errorCode: "nonzero_exit",
    exitCode: 2,
    level: "warning",
    originalStackAvailable: false,
    diagnosticSource: "tool_execution_end",
    summaryOmitted: false,
    errorSummary: "Command exited with code 2",
    toolCallId: "anonymous-call",
  };
  try {
    const failure = new Error("bash: process_exit (nonzero_exit)");
    failure.stack = undefined;
    telemetry.capture(failure, context);
    const duplicate = new Error(failure.message);
    duplicate.stack = undefined;
    telemetry.capture(duplicate, { ...context, operationId: "other-operation", errorSummary: "different safe summary" });
    const other = new Error("read: not_found (ENOENT)");
    other.stack = undefined;
    telemetry.capture(other, { ...context, toolName: "read", failureKind: "not_found", errorCode: "ENOENT" });
    await telemetry.flush();
  } finally {
    await telemetry.close();
  }
  assert.equal(events.length, 2);
  assert.equal(events[0]?.level, "warning");
  assert.equal(events[0]?.diagnostic.exitCode, 2);
  assert.equal(events[0]?.diagnostic.toolCallId, "anonymous-call");
  assert.equal(events[0]?.diagnostic.errorSummary, "Command exited with code 2");
  assert.equal(events[0]?.stack, undefined);
  assert.ok(events[0]?.fingerprint.includes("process_exit"));
  assert.notEqual(events[0]?.fingerprint, events[1]?.fingerprint);
});

test("breadcrumbs remain bounded and discard fields outside the allowlist", () => {
  const buffer = new BreadcrumbBuffer();
  for (let i = 0; i < 500; i++) buffer.add("request", { stage: "upload", text: "private-content", durationMs: i });
  const items = buffer.snapshot();
  assert.equal(items.length, 100);
  assert.ok(Buffer.byteLength(JSON.stringify(items)) <= 64 * 1024);
  assert.ok(!JSON.stringify(items).includes("private-content"));
  for (let i = 0; i < 500; i++) buffer.add("unicode", { componentStack: "组件".repeat(1000) });
  assert.ok(Buffer.byteLength(JSON.stringify(buffer.snapshot())) <= 64 * 1024);
});

test("isolated Node capture emits sanitized correlated events with cause chain and preserves host handlers", async () => {
  const events: DiagnosticEventPayload[] = [];
  const handlers = process.listeners("uncaughtException");
  const beforeExit = process.listenerCount("beforeExit");
  const telemetry = new NodeTelemetry({
    env: {},
    target: TEST_TARGET,
    monitor: false,
    transport: async (batch) => {
      events.push(...batch);
      return true;
    },
  });
  try {
    const error = new Error("operation failed token=private-secret", {
      cause: new Error("underlying failure password=cause-secret"),
    });
    assert.ok(telemetry.capture(error, { requestId: "request-a", operationId: "operation-a", stage: "http", text: "private-input" }));
    assert.equal(telemetry.capture(error), undefined);
    telemetry.capture(new Error("会话已切换"));
    await telemetry.flush();
  } finally {
    await telemetry.close();
  }
  assert.equal(events.length, 1);
  assert.equal(events[0]?.diagnostic.operationId, "operation-a");
  assert.ok(!JSON.stringify(events).includes("private-secret"));
  assert.ok(!JSON.stringify(events).includes("private-input"));
  assert.ok(!JSON.stringify(events).includes("cause-secret"));
  assert.match(events[0]?.stack ?? "", /Caused by:/);
  assert.deepEqual(process.listeners("uncaughtException"), handlers);
  assert.equal(process.listenerCount("beforeExit"), beforeExit);
});

test("login failures retain correlation without capturing provider prompts or credential-bearing messages", async () => {
  const errors: Array<{ cause: unknown; context: unknown }> = [];
  const login = new ProviderLoginController((cause, context) => {
    errors.push({ cause, context });
    return "a".repeat(32);
  });
  const started = login.start(
    "example",
    "api_key",
    async () => {
      throw new Error("provider echoed a private unquoted API key");
    },
    undefined,
    { requestId: "request-login" },
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(login.get(started.id)?.errorId, "a".repeat(32));
  assert.equal(errors.length, 1);
  assert.equal((errors[0]?.context as { requestId?: string } | undefined)?.requestId, "request-login");
  assert.ok(!JSON.stringify(errors).includes("private unquoted API key"));
  const cancelled = login.start("example", "oauth", async (_id, _method, interaction) => {
    await interaction.prompt({ type: "text", message: "private prompt" });
  });
  login.cancel(cancelled.id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(errors.length, 1);
  assert.equal((errors[0]?.context as { requestId?: string } | undefined)?.requestId, "request-login");
  login.close();
});

test("unbuilt development and test runtimes do not fall back to ~/.pi-hub unless explicitly opted in", async () => {
  const fakeHome = await mkdtemp(join(tmpdir(), "pi-hub-default-home-"));
  const defaultHubDir = join(fakeHome, ".pi-hub");
  const previousHome = process.env.HOME;
  try {
    await mkdir(defaultHubDir, { recursive: true });
    await writeFile(
      join(defaultHubDir, "pi-link.json"),
      JSON.stringify({
        hub_url: "https://hub.example.com",
        device_token: "device-secret-token",
        machine_id: "00000000-0000-0000-0000-000000000001",
      }),
    );
    process.env.HOME = fakeHome;

    // Without explicit PI_HUB_DIR or PI_WEB_TELEMETRY_ENABLED=true, dev/test runtimes must stay disabled.
    const implicit = readTelemetryConfig({});
    assert.equal(implicit.node.enabled, false);
    assert.equal(implicit.browser.enabled, false);

    // Explicit PI_HUB_DIR or PI_WEB_TELEMETRY_ENABLED=true still opts in cleanly.
    assert.equal(readTelemetryConfig({ PI_HUB_DIR: defaultHubDir }).node.enabled, true);
    assert.equal(readTelemetryConfig({ PI_WEB_TELEMETRY_ENABLED: "true" }).node.enabled, true);
    assert.equal(readTelemetryConfig({ PI_WEB_TELEMETRY_ENABLED: "1" }).node.enabled, true);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test("computeDiagnosticFingerprint stays stable across minified builds while separating distinct errors", () => {
  const nodeBuildA = computeDiagnosticFingerprint({
    side: "node",
    stage: "http",
    errorName: "Error",
    topFrame: "at _n.add (app:///dist/extension.js:412:3911)",
    errorMessage: "Workspace add failed",
    diagnostic: { route: "/api/workspace/add", status: 400 },
  });
  const nodeBuildB = computeDiagnosticFingerprint({
    side: "node",
    stage: "http",
    errorName: "Error",
    topFrame: "at Cn.add (app:///dist/extension.js:457:38100)",
    errorMessage: "Workspace add failed",
    diagnostic: { route: "/api/workspace/add", status: 400 },
  });
  const nodeDifferentRoute = computeDiagnosticFingerprint({
    side: "node",
    stage: "http",
    errorName: "Error",
    topFrame: "at Cn.add (app:///dist/extension.js:457:38100)",
    errorMessage: "Workspace add failed",
    diagnostic: { route: "/api/config", status: 400 },
  });
  const nodeDifferentMessage = computeDiagnosticFingerprint({
    side: "node",
    stage: "http",
    errorName: "Error",
    topFrame: "at Cn.add (app:///dist/extension.js:457:38100)",
    errorMessage: "Different error",
    diagnostic: { route: "/api/workspace/add", status: 400 },
  });
  assert.equal(nodeBuildA, nodeBuildB);
  assert.notEqual(nodeBuildA, nodeDifferentRoute);
  assert.notEqual(nodeBuildA, nodeDifferentMessage);

  const browserBuildA = computeDiagnosticFingerprint({
    side: "browser",
    stage: "network",
    errorName: "TypeError",
    topFrame: "at tL (app:///assets/bootstrap-BHxQzsv1.js:70:22262)",
    errorMessage: "Failed to fetch",
    diagnostic: { route: "/api/update" },
  });
  const browserBuildB = computeDiagnosticFingerprint({
    side: "browser",
    stage: "network",
    errorName: "TypeError",
    topFrame: "at kM (app:///assets/bootstrap-Zz99AA11.js:73:24100)",
    errorMessage: "Failed to fetch",
    diagnostic: { route: "/api/update" },
  });
  assert.equal(browserBuildA, browserBuildB);
});

test("safeFields preserves edit diagnostic error codes so distinct edit failures keep distinct fingerprints", () => {
  for (const code of ["edit_text_not_found", "edit_text_ambiguous", "edit_no_change", "edit_overlap"]) {
    assert.equal(safeFields({ errorCode: code }).errorCode, code);
  }
  const notFound = computeDiagnosticFingerprint({
    side: "node",
    stage: "tool",
    errorName: "ToolResultFailure",
    errorCode: "edit_text_not_found",
    errorMessage: "edit: validation (edit_text_not_found)",
    diagnostic: safeFields({ stage: "tool", toolName: "edit", failureKind: "validation", errorCode: "edit_text_not_found", originalStackAvailable: false }),
  });
  const ambiguous = computeDiagnosticFingerprint({
    side: "node",
    stage: "tool",
    errorName: "ToolResultFailure",
    errorCode: "edit_text_ambiguous",
    errorMessage: "edit: validation (edit_text_ambiguous)",
    diagnostic: safeFields({ stage: "tool", toolName: "edit", failureKind: "validation", errorCode: "edit_text_ambiguous", originalStackAvailable: false }),
  });
  assert.equal(notFound, "tool:edit:builtin:validation:edit_text_not_found");
  assert.equal(ambiguous, "tool:edit:builtin:validation:edit_text_ambiguous");
});

test("expected provider/session user validation errors are not captured as diagnostic events", async () => {
  const events: DiagnosticEventPayload[] = [];
  const telemetry = new NodeTelemetry({
    env: {},
    target: TEST_TARGET,
    monitor: false,
    transport: async (batch) => {
      events.push(...batch);
      return true;
    },
  });
  const expectedValidationMessages = [
    "没有活动会话",
    "该提供方没有已保存的认证",
    "请先切换当前使用的模型",
    "当前项目尚未受信任，无法修改项目设置",
    "子任务记录为只读",
    "当前有待发送队列，请先处理队列后再切换分支",
    "目标节点不存在",
    "更新目标或偏好已变化，请重新检查更新",
    "升级准备正在进行中",
    "升级已完成，正在重启",
    "升级取消正在进行中",
    "升级或偏好保存正在进行中",
    "当前已是最新版本",
    "切回较低版本需明确确认，请在设置中选择稳定版后重试",
    "源码目录不能通过网页升级",
    "当前页面无法自动重启 Pi",
    "已在桌面菜单中暂停自动更新，当前保留本地内置业务包",
    "当前桌面应用不支持业务包在线更新，请先安装新版桌面应用",
  ];
  try {
    for (const msg of expectedValidationMessages) {
      assert.equal(isExpectedError(new Error(msg)), true, msg);
      assert.equal(telemetry.capture(new Error(msg), { stage: "http" }), undefined, msg);
    }
    await telemetry.flush();
    assert.equal(events.length, 0);
  } finally {
    await telemetry.close();
  }
});
