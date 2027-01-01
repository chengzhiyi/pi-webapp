export interface TelemetryConfig {
  enabled: boolean;
  environment: string;
  release: string;
  buildId: string;
}

export interface ErrorCorrelation {
  errorId?: string;
  requestId?: string;
  operationId?: string;
}

export type ToolFailureKind =
  | "cancelled"
  | "blocked"
  | "validation"
  | "not_found"
  | "permission"
  | "timeout"
  | "process_exit"
  | "unknown";

export const builtinToolNames = new Set(["bash", "powershell", "read", "write", "edit", "grep", "find", "ls"]);
const failureKinds = new Set<ToolFailureKind>([
  "cancelled",
  "blocked",
  "validation",
  "not_found",
  "permission",
  "timeout",
  "process_exit",
  "unknown",
]);

export interface DiagnosticFields extends Record<string, unknown> {
  requestId?: string;
  operationId?: string;
  errorId?: string;
  pluginId?: string;
}

export interface ToolDiagnosticFields extends DiagnosticFields {
  toolName: string;
  toolId?: string;
  toolCallId: string;
  failureKind?: ToolFailureKind;
  errorCode?: string;
  exitCode?: number;
  timeoutMs?: number;
  durationMs?: number;
  diagnosticSource?: "tool_execution_end" | "message_end";
  originalStackAvailable?: boolean;
  errorSummary?: string;
  summaryOmitted?: boolean;
  summaryOmittedReason?: string;
  level?: "warning" | "error";
}

export interface DiagnosticBreadcrumb {
  timestamp: number;
  category: string;
  data: DiagnosticFields;
}

export interface DiagnosticEventPayload {
  event_id: string;
  fingerprint: string;
  side: "browser" | "node";
  level: "error" | "warning";
  stage?: string;
  plugin_id?: string;
  release: string;
  build_id: string;
  error_name: string;
  error_code?: string;
  error_message: string;
  stack?: string;
  diagnostic: DiagnosticFields;
  breadcrumbs: DiagnosticBreadcrumb[];
  repeats: number;
  occurred_at: string;
}

export const privateDataCollection = {
  userInfo: false,
  cookies: false,
  httpHeaders: false,
  httpBodies: [],
  urlQueryParams: false,
  genAI: { inputs: false, outputs: false },
  graphQL: { document: false, variables: false },
  databaseQueryData: false,
  queues: false,
  stackFrameVariables: false,
  frameContextLines: 0,
} as const;

const fields = new Set([
  "stage",
  "route",
  "method",
  "status",
  "durationMs",
  "connection",
  "idle",
  "model",
  "thinkingLevel",
  "messageCount",
  "attachmentCount",
  "session",
  "requestId",
  "operationId",
  "errorId",
  "pluginId",
  "repeats",
  "dropped",
  "componentStack",
  "eventType",
  "sequence",
  "nodeVersion",
  "piVersion",
  "platform",
  "browser",
  "buildId",
  "code",
  "toolName",
  "toolId",
  "toolCallId",
  "failureKind",
  "errorCode",
  "exitCode",
  "timeoutMs",
  "diagnosticSource",
  "originalStackAvailable",
  "errorSummary",
  "summaryOmitted",
  "summaryOmittedReason",
  "level",
  "networkKind",
  "networkStage",
  "causeCodes",
  "perfKind",
  "longTaskMs",
  "tbtMs",
  "eventLoopLagMs",
  "heapMb",
  "rssMb",
  "payloadBytes",
  "storageKeys",
  "bootMs",
]);

const routes = new Set([
  "/api/workspace/git/control",
  "/api/workspace/git/write",
  "/api/workspace/git/status",
  "/api/workspace/git/diff",
  "/api/workspace/git/history",
  "/api/workspace/git/commit-detail",
  "/api/workspace/git/commit-diff",
  "/api/workspace/files/list",
  "/api/workspace/files/preview",
  "/api/workspace/files/raw",
  "/api/workspace/files/write",
  "/api/workspace/files/status",
  "/api/workspace/files/search",
  "/api/plugins",
  "/api/plugin-action",
  "/api/plugin-interaction",
  "/api/resume",
  "/api/update",
  "/api/update/version",
  "/api/update/channel",
  "/api/runtime/activity",
  "/api/runtime/perf",
  "/api/provider/models",
  "/api/provider/logout",
  "/api/provider/login/active",
  "/api/telemetry/config",
  "/api/telemetry/report",
  "/api/image",
  "/api/attachment",
  "/api/attachment/remove",
  "/api/session",
  "/api/providers",
  "/api/models",
  "/api/config",
  "/api/workspaces",
  "/api/commands",
  "/api/events",
  "/api/message",
  "/api/prompt-queue",
  "/api/abort",
  "/api/compact",
  "/api/new-session",
  "/api/model",
  "/api/thinking-level",
  "/api/provider/login",
  "/api/provider/login/respond",
  "/api/provider/login/cancel",
  "/api/provider/custom",
  "/api/workspace/add",
  "/api/workspace/quick-chat",
  "/api/workspace/select",
  "/api/workspace/new-session",
  "/api/workspace/remove",
  "/api/session/select",
  "/api/directory/capability",
  "/api/directory/list",
  "/api/directory/create",
  "/api/directory/pick",
]);

/** These handlers may throw errors that contain conversations, plugin input or credentials. */
export function isContentOperation(route: string): boolean {
  return (
    route === "/api/message" ||
    route === "/api/prompt-queue" ||
    route.startsWith("/api/provider/") ||
    route.startsWith("/api/workspace/files/") ||
    route.startsWith("/api/workspace/git/") ||
    ["/api/plugin-action", "/api/plugin-interaction", "/api/resume", "/api/compact"].includes(route)
  );
}

export function createEventId(): string {
  const bytes = new Uint8Array(16);
  if (typeof globalThis.crypto?.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let hex = "";
  for (const b of bytes) hex += b.toString(16).padStart(2, "0");
  return hex;
}

export function scrub(value: string): string {
  return value
    .slice(0, 8192)
    .replace(/-----BEGIN [^-\n]+-----[\s\S]*?(?:-----END [^-\n]+-----|$)/g, "[redacted]")
    .replace(/(["'`])[\s\S]*?\1/g, "[quoted]")
    .replace(/(?:(?:Bearer|Device)\s+\S+|(?:api[_-]?key|token|password|secret|authorization)\s*[=:]\s*\S+)/gi, "[redacted]")
    .replace(/\b(?:sk-|ghp_|gho_|ghu_|ghs_|xox[bp]-|sntrys_|eyJ)[A-Za-z0-9_.-]+/g, "[redacted]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .replace(/https?:\/\/[^\s)]+/gi, "[url]")
    .replace(/(?:file:\/\/)?(?:\/[\w.~-]+){2,}(?::\d+(?::\d+)?)?/g, "[path]")
    .replace(/[A-Za-z]:\\[^\s)]+/g, "[path]")
    .replace(/(?:^|\s)(?:\.\.?[\\/]|~[\\/])[^\s)]+/g, " [path]")
    .replace(/\b(?:[\w.-]+[\\/])+[\w.-]+/g, "[path]")
    .replace(/\{[^\n]*\}/g, "[object]")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "[redacted]")
    .slice(0, 1024);
}

export function safeFields(input: DiagnosticFields): DiagnosticFields {
  const output: DiagnosticFields = {};
  for (const key of fields) {
    const value = input[key];
    if (key === "toolName") {
      if (typeof value === "string" && (builtinToolNames.has(value) || value === "custom")) output[key] = value;
    } else if (key === "failureKind") {
      if (failureKinds.has(value as ToolFailureKind)) output[key] = value;
    } else if (key === "level") {
      if (value === "warning" || value === "error") output[key] = value;
    } else if (key === "diagnosticSource") {
      if (value === "tool_execution_end" || value === "message_end") output[key] = value;
    } else if (key === "errorCode") {
      if (typeof value === "string" && /^(?:E[A-Z0-9]{1,20}|nonzero_exit|timeout|cancelled|blocked|invalid_arguments|tool_not_found|edit_text_not_found|edit_text_ambiguous|edit_no_change|edit_overlap|unknown)$/.test(value)) {
        output[key] = value;
      }
    } else if (key === "toolId") {
      if (typeof value === "string" && /^[a-f0-9]{16}$/.test(value)) output[key] = value;
    } else if (key === "pluginId") {
      if (typeof value === "string" && /^[@\w./-]{1,100}$/.test(value)) output[key] = value;
    } else if (key === "route" && typeof value === "string") {
      output[key] = routes.has(value.split("?")[0]!) ? value.split("?")[0] : "[route]";
    } else if (key === "model" && typeof value === "string" && /^[\w.-]+\/[\w.-]+$/.test(value)) {
      output[key] = value.split("/").map(scrub).join("/");
    } else if (typeof value === "string") {
      output[key] =
        ["requestId", "operationId", "errorId", "session", "buildId", "toolId", "toolCallId"].includes(key) && /^[\w-]{1,80}$/.test(value)
          ? value
          : scrub(value).slice(0, key === "errorSummary" ? 512 : 1024);
    } else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) || value === null) {
      output[key] = value;
    }
  }
  return output;
}

/** Stable bundle/source locations without user directories, URL tokens or query strings. */
export function safeFilename(filename: string): string {
  const path = filename.replace(/\\/g, "/").split(/[?#]/)[0]!;
  if (path.startsWith("node:")) return path.slice(0, 150);
  const suffix =
    path.match(/(?:^|\/)((?:web\/src|src|extension|shared|dist|assets)\/[^\s:)]+)$/)?.[1] ??
    path.split("/").pop() ??
    "unknown";
  return `app:///${suffix.replace(/[^\w./-]/g, "_").slice(-200)}`;
}

export function sanitizeStack(rawStack: string | undefined): string | undefined {
  if (!rawStack) return undefined;
  const lines = rawStack.split("\n");
  const head = scrub(lines[0] ?? "");
  const frames = lines.slice(1, 31).map((line) => {
    const location = line.match(/((?:file:\/\/|https?:\/\/|app:\/\/\/|node:|\/|[A-Za-z]:\\)[^\s()]+):(\d+):(\d+)(\)?)$/);
    if (location) {
      const prefix = scrub(line.slice(0, location.index));
      const cleanPath = safeFilename(location[1]!);
      return `${prefix}${cleanPath}:${location[2]}:${location[3]}${location[4]}`;
    }
    return scrub(line);
  });
  return [head, ...frames].join("\n").slice(0, 4000);
}

export function sanitizeError(cause: unknown, depth = 0): Error {
  const original = cause instanceof Error ? cause : new Error(typeof cause === "string" ? cause : "Non-Error rejection");
  const error = new Error(scrub(original.message));
  error.name = scrub(original.name).slice(0, 100) || "Error";
  if (original.stack) {
    error.stack = sanitizeStack(`${error.name}: ${error.message}\n${original.stack.split("\n").slice(1).join("\n")}`);
  } else {
    error.stack = undefined;
  }
  if (depth < 3 && original.cause !== undefined) {
    error.cause = sanitizeError(original.cause, depth + 1);
  }
  return error;
}

export function opaqueError(cause: unknown, label: string): Error {
  const error = new Error(label);
  if (cause instanceof Error) {
    error.name = cause.name;
    if (cause.stack) error.stack = `${error.name}: ${label}\n${cause.stack.split("\n").slice(1).join("\n")}`;
  }
  return error;
}

/** Result-only errors have no failure stack; group by stable, allowlisted diagnostic identity. */
export function toolFingerprint(context: DiagnosticFields): string[] | undefined {
  if (context.stage !== "tool" || context.originalStackAvailable !== false || !context.toolName || !context.failureKind) return;
  return [
    "pi-webapp-tool-result",
    String(context.toolName),
    String(context.toolId ?? "builtin"),
    String(context.failureKind),
    String(context.errorCode ?? "unknown"),
  ];
}

function stableHash(input: string): string {
  // Deterministic 64-bit FNV-1a pair (browser + Node zero-dependency).
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i), 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function formatErrorStackWithCauses(error: Error): string | undefined {
  const parts: string[] = [];
  let current: unknown = error;
  let depth = 0;
  while (current instanceof Error && depth < 4) {
    if (current.stack) {
      parts.push(depth === 0 ? current.stack : `Caused by: ${current.stack}`);
    } else if (depth > 0) {
      parts.push(`Caused by: ${current.name}: ${current.message}`);
    }
    current = current.cause;
    depth++;
  }
  const combined = parts.join("\n").trim();
  return combined ? combined.slice(0, 4000) : undefined;
}

function extractTopFrame(stack: string | undefined): string {
  if (!stack) return "";
  for (const line of stack.split("\n").slice(1)) {
    const trimmed = line.trim();
    if (trimmed.startsWith("at ") || trimmed.includes("app:///")) return trimmed.slice(0, 200);
  }
  return "";
}

function normalizeFrameForFingerprint(frame: string | undefined): { value: string; bundled: boolean } {
  const trimmed = (frame ?? "").trim();
  if (!trimmed) return { value: "", bundled: false };
  const bundleMatch = trimmed.match(/app:\/\/\/((?:dist|assets)\/[^\s):]+)/);
  if (!bundleMatch) return { value: trimmed, bundled: false };
  const rawAsset = bundleMatch[1]!.replace(/:\d+(?::\d+)?$/, "");
  const stableAsset = rawAsset.replace(/-[A-Za-z0-9_-]{6,}(?=\.(?:m?js|cjs)$)/, "");
  return { value: `bundle:app:///${stableAsset}`, bundled: true };
}

export function computeDiagnosticFingerprint(params: {
  side: "browser" | "node";
  stage?: string;
  pluginId?: string;
  errorName: string;
  errorCode?: string;
  topFrame?: string;
  errorMessage: string;
  diagnostic: DiagnosticFields;
}): string {
  const toolGroup = toolFingerprint(params.diagnostic);
  if (toolGroup) {
    return `tool:${toolGroup.slice(1).join(":")}`;
  }
  const normalizedFrame = normalizeFrameForFingerprint(params.topFrame);
  const route = typeof params.diagnostic.route === "string" ? params.diagnostic.route : "-";
  const key = normalizedFrame.bundled
    ? [
        params.side,
        params.stage ?? "-",
        params.pluginId ?? "-",
        route,
        params.errorName,
        params.errorCode ?? "-",
        normalizedFrame.value,
        params.errorMessage.slice(0, 120),
      ].join("|")
    : [
        params.side,
        params.stage ?? "-",
        params.pluginId ?? "-",
        params.errorName,
        params.errorCode ?? "-",
        normalizedFrame.value || params.errorMessage.slice(0, 120),
      ].join("|");
  return `fp_${stableHash(key)}`;
}

/** Rebuild a diagnostic payload strictly from allowlisted fields. No arbitrary user/body/path context can escape. */
export function sanitizeDiagnosticEvent(
  raw: unknown,
  defaults: { side: "browser" | "node"; release: string; buildId: string },
): DiagnosticEventPayload | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const diagnostic = safeFields((typeof record.diagnostic === "object" && record.diagnostic !== null ? record.diagnostic : {}) as DiagnosticFields);
  const errorName = scrub(typeof record.error_name === "string" ? record.error_name : "Error").slice(0, 100) || "Error";
  const errorMessage = scrub(typeof record.error_message === "string" ? record.error_message : "").slice(0, 400);
  if (!errorMessage && !record.stack) return undefined;

  const stack = typeof record.stack === "string" ? sanitizeStack(record.stack) : undefined;
  const stage = typeof record.stage === "string" ? scrub(record.stage).slice(0, 80) : typeof diagnostic.stage === "string" ? diagnostic.stage : undefined;
  const pluginId =
    typeof record.plugin_id === "string" && /^[@\w./-]{1,100}$/.test(record.plugin_id)
      ? record.plugin_id
      : typeof diagnostic.pluginId === "string"
        ? diagnostic.pluginId
        : undefined;
  const errorCode =
    typeof record.error_code === "string" && /^[\w.-]{1,64}$/.test(record.error_code)
      ? record.error_code
      : typeof diagnostic.errorCode === "string"
        ? diagnostic.errorCode
        : typeof diagnostic.code === "string"
          ? diagnostic.code
          : undefined;
  const level: "error" | "warning" = record.level === "warning" || diagnostic.level === "warning" ? "warning" : "error";
  const repeats = typeof record.repeats === "number" && Number.isFinite(record.repeats) ? Math.max(1, Math.min(1000, Math.round(record.repeats))) : 1;
  const eventId = typeof record.event_id === "string" && /^[a-f0-9]{32}$/.test(record.event_id) ? record.event_id : createEventId();
  const occurredAt =
    typeof record.occurred_at === "string" && !Number.isNaN(Date.parse(record.occurred_at))
      ? new Date(record.occurred_at).toISOString()
      : new Date().toISOString();

  const breadcrumbs: DiagnosticBreadcrumb[] = Array.isArray(record.breadcrumbs)
    ? record.breadcrumbs.slice(-30).flatMap((entry): DiagnosticBreadcrumb[] => {
        if (typeof entry !== "object" || entry === null) return [];
        const b = entry as Record<string, unknown>;
        return [
          {
            timestamp: typeof b.timestamp === "number" && Number.isFinite(b.timestamp) ? b.timestamp : Date.now() / 1000,
            category: scrub(typeof b.category === "string" ? b.category : "app").slice(0, 64),
            data: safeFields((typeof b.data === "object" && b.data !== null ? b.data : {}) as DiagnosticFields),
          },
        ];
      })
    : [];

  const fingerprint = computeDiagnosticFingerprint({
    side: defaults.side,
    stage,
    pluginId,
    errorName,
    errorCode,
    topFrame: extractTopFrame(stack),
    errorMessage,
    diagnostic,
  });

  return {
    event_id: eventId,
    fingerprint,
    side: defaults.side,
    level,
    ...(stage ? { stage } : {}),
    ...(pluginId ? { plugin_id: pluginId } : {}),
    release: typeof record.release === "string" && /^[\w@.+/-]{1,120}$/.test(record.release) ? record.release : defaults.release,
    build_id: typeof record.build_id === "string" && /^[\w-]{1,80}$/.test(record.build_id) ? record.build_id : defaults.buildId,
    error_name: errorName,
    ...(errorCode ? { error_code: errorCode } : {}),
    error_message: errorMessage || errorName,
    ...(stack ? { stack } : {}),
    diagnostic,
    breadcrumbs,
    repeats,
    occurred_at: occurredAt,
  };
}

export class BreadcrumbBuffer {
  private items: Array<{ item: DiagnosticBreadcrumb; size: number }> = [];
  private bytes = 0;
  private encoder = new TextEncoder();
  add(category: string, data: DiagnosticFields = {}): void {
    const item: DiagnosticBreadcrumb = { timestamp: Date.now() / 1000, category: scrub(category), data: safeFields(data) };
    const size = this.encoder.encode(JSON.stringify(item)).byteLength + 1;
    this.items.push({ item, size });
    this.bytes += size;
    while (this.items.length > 100 || this.bytes > 64 * 1024 - 2) this.bytes -= this.items.shift()!.size;
  }
  snapshot(): DiagnosticBreadcrumb[] {
    return this.items.map(({ item }) => item);
  }
}

export class ErrorBudget {
  private windowAt = -1;
  private total = 0;
  private seen = new Map<string, { at: number; repeats: number }>();
  take(fingerprint: string, now = Date.now()): { repeats: number } | undefined {
    if (this.windowAt < 0 || now - this.windowAt >= 60_000) {
      this.windowAt = now;
      this.total = 0;
    }
    const previous = this.seen.get(fingerprint);
    if (previous && now - previous.at < 60_000) {
      previous.repeats++;
      return;
    }
    if (this.total >= 20) return;
    this.total++;
    if (this.seen.size >= 64 && !previous) this.seen.delete(this.seen.keys().next().value!);
    this.seen.set(fingerprint, { at: now, repeats: 0 });
    return { repeats: previous?.repeats ?? 0 };
  }
}

const expectedMessages = new Set([
  "目录路径必须是绝对路径",
  "父目录路径必须是绝对路径",
  "文件夹名称无效",
  "请输入完整的目录路径",
  "路径不是目录",
  "工作区目录不可用，请恢复目录或从列表移除后重新添加",
  "工作区记录正被其他 Pi 服务保存，请稍后重试",
  "会话已切换",
  "Pi 正在运行，请等待当前回复结束",
  "请等待当前回复结束",
  "请等待当前回复结束再切换工作区",
  "请等待当前回复结束再切换会话",
  "请先切换到其他工作区",
  "新会话已取消",
  "已有登录正在进行",
  "模型不可用",
  "模型提供方未配置认证",
  "当前模型不支持此推理强度",
  "其他提供方的登录正在进行，请先完成或取消当前登录",
  "当前会话没有暂停的任务",
  "请先完成当前交互或审批",
  "请先选择模型",
  "请先连接当前模型",
  "插件未启用",
  "会话运行实例已切换",
  "提供方已存在",
  "文件超过 20 MB",
  "请求内容过大",
  "会话不属于该工作区",
  "推理强度无效",
  "会话名称过长",
  "没有活动会话",
  "会话不存在",
  "插件会话不能重命名或删除",
  "该会话正在 Pi 终端中使用，请在终端里切换到其他会话后再删除",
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
  "下载完成；当前聊天仍在运行，请结束任务后再升级",
]);

const BROWSER_EXTENSION_SCHEME_RE = /(?:^|[\s(@])(?:chrome|moz|safari|safari-web|ms-browser)-extension:/i;
const OWNED_APP_FRAME_RE = /(?:\/(?:assets|src|web\/src|dist)\/|app:\/\/\/(?:assets|src|web\/src|dist)\/)/i;

export function isThirdPartyBrowserExtensionError(cause: unknown, filename?: string): boolean {
  if (typeof filename === "string" && BROWSER_EXTENSION_SCHEME_RE.test(filename.trim())) {
    return true;
  }
  const stack =
    cause instanceof Error
      ? cause.stack
      : typeof cause === "object" && cause !== null && "stack" in cause && typeof (cause as { stack?: unknown }).stack === "string"
        ? (cause as { stack: string }).stack
        : undefined;
  if (!stack || !BROWSER_EXTENSION_SCHEME_RE.test(stack)) {
    return false;
  }
  const frames = stack.split("\n").slice(1);
  if (frames.some((frame) => OWNED_APP_FRAME_RE.test(frame))) {
    return false;
  }
  return frames.some((frame) => BROWSER_EXTENSION_SCHEME_RE.test(frame));
}

export function isExpectedError(cause: unknown): boolean {
  return cause instanceof Error && (cause.name === "AbortError" || expectedMessages.has(cause.message));
}

export class ErrorReporter {
  private readonly budget = new ErrorBudget();
  readonly breadcrumbs: BreadcrumbBuffer;
  private readonly seen = new WeakSet<object>();
  private state: DiagnosticFields = {};
  private readonly side: "browser" | "node";
  private readonly release: string;
  private readonly buildId: string;
  private readonly onEvent: (event: DiagnosticEventPayload) => void;

  constructor(
    side: "browser" | "node",
    release: string,
    buildId: string,
    onEvent: (event: DiagnosticEventPayload) => void,
    breadcrumbs = new BreadcrumbBuffer(),
  ) {
    this.side = side;
    this.release = release;
    this.buildId = buildId;
    this.onEvent = onEvent;
    this.breadcrumbs = breadcrumbs;
  }

  setState(state: DiagnosticFields): void {
    this.state = safeFields(state);
  }

  capture(cause: unknown, context: DiagnosticFields = {}, eventId?: string): string | undefined {
    try {
      if (isExpectedError(cause)) return;
      if (this.side === "browser" && isThirdPartyBrowserExtensionError(cause)) return;
      if (typeof cause === "object" && cause !== null) {
        if (this.seen.has(cause)) return;
        this.seen.add(cause);
      }
      const error = sanitizeError(cause);
      const diagnostic = safeFields({ ...this.state, ...context });
      const stack = formatErrorStackWithCauses(error);
      const stage = typeof diagnostic.stage === "string" ? diagnostic.stage : undefined;
      const pluginId = typeof diagnostic.pluginId === "string" ? diagnostic.pluginId : undefined;
      const errorCode =
        typeof diagnostic.errorCode === "string"
          ? diagnostic.errorCode
          : typeof diagnostic.code === "string"
            ? diagnostic.code
            : undefined;
      const fingerprint = computeDiagnosticFingerprint({
        side: this.side,
        stage,
        pluginId,
        errorName: error.name,
        errorCode,
        topFrame: extractTopFrame(stack),
        errorMessage: error.message,
        diagnostic,
      });
      const allowed = this.budget.take(fingerprint);
      if (!allowed) return;
      const id = eventId && /^[a-f0-9]{32}$/.test(eventId) ? eventId : createEventId();
      const payload: DiagnosticEventPayload = {
        event_id: id,
        fingerprint,
        side: this.side,
        level: diagnostic.level === "warning" ? "warning" : "error",
        ...(stage ? { stage } : {}),
        ...(pluginId ? { plugin_id: pluginId } : {}),
        release: this.release,
        build_id: this.buildId,
        error_name: error.name,
        ...(errorCode ? { error_code: errorCode } : {}),
        error_message: error.message || error.name,
        ...(stack ? { stack } : {}),
        diagnostic: { ...diagnostic, repeats: allowed.repeats },
        breadcrumbs: this.breadcrumbs.snapshot().slice(-30),
        repeats: allowed.repeats + 1,
        occurred_at: new Date().toISOString(),
      };
      this.onEvent(payload);
      return id;
    } catch {
      return;
    }
  }

  ignore(cause: object): void {
    this.seen.add(cause);
  }
}
