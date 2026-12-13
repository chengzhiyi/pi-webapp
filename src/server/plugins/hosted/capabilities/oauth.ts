import { randomUUID } from "node:crypto";
import { HostedPluginError } from "../runtime/errors.ts";
import type { HostedPluginPolicy } from "../catalog/plugin-policies.ts";

/** How the user can obtain one declared secret in a browser. Host-owned; plugin code never sees any of it. */
export interface SecretAuth {
  /** OAuth App client id (public, device flow enabled). Absent = browser sign-in unavailable. */
  clientId?: string;
  scope: string;
  /** Pre-filled "create a token" page, opened when browser sign-in is unavailable. */
  createUrl: string;
  /** RFC 8628 device authorization endpoint (defaults to GitHub's preset when omitted). */
  deviceUrl?: string;
  /** RFC 8628 token endpoint (defaults to GitHub's preset when omitted). */
  tokenUrl?: string;
  /** Expected verification URI origin (prevents phishing redirects; defaults to GitHub's preset when omitted). */
  verificationOrigin?: string;
}
/** Public client id of the pi-webapp GitHub OAuth App (Device Flow enabled; no client secret is used). `PI_WEBAPP_GITHUB_CLIENT_ID` overrides it for forks. */
export const GITHUB_CLIENT_ID = "Ov23limJmKiuu8cOP83E";
interface DeviceProviderPreset {
  deviceUrl: string;
  tokenUrl: string;
  verificationOrigin: string;
  defaultClientId(env: NodeJS.ProcessEnv): string | undefined;
}
const DEVICE_PROVIDERS: ReadonlyMap<string, DeviceProviderPreset> = new Map([
  ["github", {
    deviceUrl: "https://github.com/login/device/code",
    tokenUrl: "https://github.com/login/oauth/access_token",
    verificationOrigin: "https://github.com",
    defaultClientId: env => env.PI_WEBAPP_GITHUB_CLIENT_ID?.trim() || GITHUB_CLIENT_ID,
  }],
]);
/** Sign-in help for one secret comes only from the plugin's reviewed policy; the host names no plugin here. */
export function secretAuthFor(policy: Pick<HostedPluginPolicy, "secrets"> | undefined, name: string, env: NodeJS.ProcessEnv = process.env): SecretAuth | undefined {
  const declared = policy?.secrets && Object.hasOwn(policy.secrets, name) ? policy.secrets[name] : undefined;
  if (!declared) return undefined;
  const preset = DEVICE_PROVIDERS.get(declared.provider);
  if (preset) {
    return {
      clientId: declared.clientId || preset.defaultClientId(env),
      scope: declared.scope,
      createUrl: declared.createUrl,
    };
  }
  if (!declared.deviceUrl || !declared.tokenUrl || !declared.verificationOrigin) return undefined;
  return {
    clientId: declared.clientId,
    scope: declared.scope,
    createUrl: declared.createUrl,
    deviceUrl: declared.deviceUrl,
    tokenUrl: declared.tokenUrl,
    verificationOrigin: declared.verificationOrigin,
  };
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
export type DevicePoll = { status: "pending" | "denied" | "expired" } | { status: "granted"; token: string; pluginId: string; name: string };
interface Flow { pluginId: string; name: string; clientId: string; tokenUrl: string; deviceCode: string; expiresAt: number; interval: number; nextPoll: number }
const MAX_FLOWS = 8;

/** Generic RFC 8628 OAuth device flow. Device codes stay in host memory; the browser only gets the short user code. */
export class DeviceFlows {
  private readonly flows = new Map<string, Flow>();
  private readonly fetcher: Fetch;
  private readonly now: () => number;
  constructor(fetcher: Fetch = (url, init) => fetch(url, { ...init, signal: init.signal ?? AbortSignal.timeout(15_000) }), now: () => number = Date.now) {
    this.fetcher = fetcher;
    this.now = now;
  }
  private async post(url: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    let response: Awaited<ReturnType<Fetch>>;
    try { response = await this.fetcher(url, { method: "POST", headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded", "User-Agent": "pi-webapp" }, body: new URLSearchParams(params).toString() }); }
    catch { throw new HostedPluginError("oauth_unreachable", `Cannot reach ${new URL(url).hostname}. Check your network and retry.`, { status: 502 }); }
    const value = await response.json().catch(() => null);
    if (!value || typeof value !== "object" || (!response.ok && !("error" in value))) throw new HostedPluginError("oauth_failed", `OAuth sign-in failed (${response.status})`, { status: 502 });
    return value as Record<string, unknown>;
  }
  async start(pluginId: string, name: string, auth: SecretAuth): Promise<{ deviceId: string; userCode: string; verificationUri: string; interval: number; expiresIn: number }> {
    if (!auth.clientId) throw new HostedPluginError("oauth_unavailable", "Browser sign-in is not configured", { status: 503 });
    for (const [id, flow] of this.flows) if (flow.expiresAt <= this.now()) this.flows.delete(id);
    if (this.flows.size >= MAX_FLOWS) throw new HostedPluginError("oauth_busy", "Too many sign-ins in progress", { status: 429 });
    const deviceUrl = auth.deviceUrl ?? "https://github.com/login/device/code";
    const tokenUrl = auth.tokenUrl ?? "https://github.com/login/oauth/access_token";
    const verificationOrigin = auth.verificationOrigin ?? "https://github.com";
    const v = await this.post(deviceUrl, { client_id: auth.clientId, scope: auth.scope });
    const { device_code: deviceCode, user_code: userCode, verification_uri: uri } = v;
    const expiresIn = Number(v.expires_in), interval = Math.max(Number(v.interval) || 5, 1);
    const expectedPrefix = `${verificationOrigin.replace(/\/$/, "")}/`;
    if (typeof deviceCode !== "string" || typeof userCode !== "string" || typeof uri !== "string" || !uri.startsWith(expectedPrefix) || !Number.isFinite(expiresIn))
      throw new HostedPluginError("oauth_failed", typeof v.error_description === "string" ? v.error_description : "OAuth sign-in could not start. Check that Device Flow is enabled for the OAuth App.", { status: 502 });
    const deviceId = randomUUID();
    this.flows.set(deviceId, { pluginId, name, clientId: auth.clientId, tokenUrl, deviceCode, expiresAt: this.now() + expiresIn * 1000, interval, nextPoll: this.now() + interval * 1000 });
    return { deviceId, userCode, verificationUri: uri, interval, expiresIn };
  }
  async poll(deviceId: string): Promise<DevicePoll> {
    const flow = this.flows.get(deviceId);
    if (!flow || flow.expiresAt <= this.now()) { this.flows.delete(deviceId); return { status: "expired" }; }
    if (this.now() < flow.nextPoll) return { status: "pending" };
    flow.nextPoll = this.now() + flow.interval * 1000;
    const v = await this.post(flow.tokenUrl, { client_id: flow.clientId, device_code: flow.deviceCode, grant_type: "urn:ietf:params:oauth:grant-type:device_code" });
    if (typeof v.access_token === "string" && v.access_token) { this.flows.delete(deviceId); return { status: "granted", token: v.access_token, pluginId: flow.pluginId, name: flow.name }; }
    switch (v.error) {
      case "authorization_pending": return { status: "pending" };
      case "slow_down": flow.interval += 5; flow.nextPoll = this.now() + flow.interval * 1000; return { status: "pending" };
      case "access_denied": this.flows.delete(deviceId); return { status: "denied" };
      default: this.flows.delete(deviceId); return { status: "expired" };
    }
  }
  cancel(deviceId: string) { this.flows.delete(deviceId); }
}
