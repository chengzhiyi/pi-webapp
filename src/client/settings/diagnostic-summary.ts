import { buildId, release } from "#contracts/build-info.ts";
import { scrub, type TelemetryConfig } from "#contracts/telemetry.ts";
import type { HostedPluginCatalog } from "#contracts/hosted-plugins.ts";
import { accessToken } from "#client/bridge/access-token.ts";

export interface DiagnosticSummaryInput {
  release: string;
  buildId: string;
  runningVersion?: string | null;
  platform?: string;
  browser?: string;
  telemetryEnabled?: boolean | null;
  plugins?: Array<{
    pluginId: string;
    version?: string | null;
    runningVersion?: string | null;
    availableVersion?: string | null;
    pendingVersion?: string | null;
    enabled?: boolean;
    phase?: string;
    errorCode?: string;
  }>;
  generatedAt?: string;
}

const SAFE_PLUGIN_ID_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;
const SAFE_BROWSER_RE = /^(?:Firefox|Edg|Chrome|Version)\/[\d.]{1,32}$/;

/** Build a PII-free, scrubbed Markdown summary safe to paste into public GitHub issues. */
export function formatDiagnosticSummary(input: DiagnosticSummaryInput): string {
  const clean = (value: unknown, fallback = "unknown"): string => {
    if (typeof value !== "string" || !value.trim()) return fallback;
    return scrub(value.trim()).slice(0, 160) || fallback;
  };
  const cleanBrowser = (value: unknown): string => {
    if (typeof value === "string" && SAFE_BROWSER_RE.test(value.trim())) return value.trim();
    return clean(value);
  };
  const lines: string[] = [
    "### pi-webapp Diagnostic Summary (Sanitized)",
    `- Release: \`${clean(input.release)}\` (build \`${clean(input.buildId)}\`)`,
  ];
  if (input.runningVersion) {
    lines.push(`- Running Version: \`${clean(input.runningVersion)}\``);
  }
  lines.push(
    `- Platform / Browser: \`${clean(input.platform)}\` / \`${cleanBrowser(input.browser)}\``,
    `- Pi Hub Telemetry: \`${input.telemetryEnabled === true ? "enabled" : input.telemetryEnabled === false ? "disabled (local-only)" : "unknown"}\``,
    `- Generated At: \`${clean(input.generatedAt ?? new Date().toISOString())}\``,
  );

  const plugins = Array.isArray(input.plugins) ? input.plugins : [];
  if (plugins.length > 0) {
    lines.push("- Installed Plugins:");
    for (const p of plugins.slice(0, 30)) {
      const id = SAFE_PLUGIN_ID_RE.test(p.pluginId) ? p.pluginId : clean(p.pluginId);
      const ver = clean(p.runningVersion ?? p.version ?? "none", "none");
      const extras: string[] = [p.enabled ? "enabled" : "disabled"];
      if (p.phase && p.phase !== "active" && p.enabled) extras.push(`phase=${clean(p.phase)}`);
      if (p.availableVersion && p.availableVersion !== ver) extras.push(`update=${clean(p.availableVersion)}`);
      if (p.pendingVersion) extras.push(`pending=${clean(p.pendingVersion)}`);
      if (p.errorCode) extras.push(`error=${clean(p.errorCode)}`);
      lines.push(`  - \`${id}\` v${ver} (${extras.join(", ")})`);
    }
  } else {
    lines.push("- Installed Plugins: none");
  }
  return lines.join("\n");
}

async function fetchJsonQuiet<T>(url: string, token: string): Promise<T | null> {
  try {
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

/** Collect a local, scrubbed diagnostic summary from the running host without uploading anything. */
export async function collectDiagnosticSummary(): Promise<string> {
  const token = accessToken();
  const browser = typeof navigator !== "undefined"
    ? navigator.userAgent.match(/(?:Firefox|Edg|Chrome|Version)\/[\d.]+/)?.[0] ?? "unknown"
    : "unknown";
  const platform = typeof navigator !== "undefined" ? navigator.platform || "unknown" : "unknown";

  const [telemetryCfg, versionInfo, catalog] = token
    ? await Promise.all([
        fetchJsonQuiet<TelemetryConfig>("/api/telemetry/config", token),
        fetchJsonQuiet<{ current?: string | null }>("/api/update/version", token),
        fetchJsonQuiet<HostedPluginCatalog>("/api/hosted-plugins", token),
      ])
    : [null, null, null];

  const installedPlugins = (catalog?.plugins ?? [])
    .filter(p => p.installed)
    .map(p => ({
      pluginId: p.pluginId,
      version: p.version,
      runningVersion: p.runningVersion,
      availableVersion: p.availableVersion,
      pendingVersion: p.pendingVersion,
      enabled: p.enabled,
      phase: p.phase,
      errorCode: p.errorCode ?? (p.updateDiagnostic?.status === "failed" ? p.updateDiagnostic.code : undefined),
    }));

  return formatDiagnosticSummary({
    release,
    buildId,
    runningVersion: versionInfo?.current ?? null,
    platform,
    browser,
    telemetryEnabled: typeof telemetryCfg?.enabled === "boolean" ? telemetryCfg.enabled : null,
    plugins: installedPlugins,
  });
}
