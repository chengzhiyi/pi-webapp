import { accessToken } from "../../../bridge/access-token.ts";
import { bridgeFetch } from "../../../app/telemetry/telemetry-fetch.ts";
import type { CommunityPluginDiscoveryResult, ExternalPluginInspection, HostedActionInput, HostedManageInput, HostedPluginCatalog, HostedPendingView, HostedViewInput, HostedViewReply } from "#contracts/hosted-plugins.ts";
import type { HostedRevisionListResponse, HostedRevisionRestoreApiInput, HostedRevisionRestoreApiResponse, RevisionScope } from "#contracts/revisions.ts";
export async function hostedRequest<T>(path: string, input?: unknown, signal?: AbortSignal, telemetry?: { expectedNetworkFailure?: boolean }): Promise<T> {
  const token = accessToken();
  const { response } = await bridgeFetch(`/api/hosted-plugins${path}`, { method: input === undefined ? "GET" : "POST", credentials: "same-origin", signal,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(input === undefined ? {} : { "Content-Type": "application/json" }) },
    body: input === undefined ? undefined : JSON.stringify(input) }, telemetry);
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error?.message ?? value.error ?? `Hosted plugin request failed (${response.status})`), { status: response.status, code: value.error?.code ?? value.errorCode, reason: value.error?.reason ?? value.reason });
  return value as T;
}
export const hostedApi = {
  catalog: (signal?: AbortSignal) => hostedRequest<HostedPluginCatalog>("", undefined, signal),
  discover: (params?: { q?: string; category?: string; source?: string; size?: number; from?: number; refresh?: boolean }, signal?: AbortSignal) => {
    const sp = new URLSearchParams();
    if (params?.q) sp.set("q", params.q);
    if (params?.category && params.category !== "all") sp.set("category", params.category);
    if (params?.source && params.source !== "all") sp.set("source", params.source);
    if (params?.size !== undefined) sp.set("size", String(params.size));
    if (params?.from !== undefined) sp.set("from", String(params.from));
    if (params?.refresh) sp.set("refresh", "1");
    const qs = sp.toString();
    return hostedRequest<CommunityPluginDiscoveryResult>(`/discover${qs ? `?${qs}` : ""}`, undefined, signal, { expectedNetworkFailure: true });
  },
  inspectExternal: (input: { pluginId: string; registry?: string }, signal?: AbortSignal) =>
    hostedRequest<ExternalPluginInspection>("/inspect-external", input, signal, { expectedNetworkFailure: true }),
  manage: (input: HostedManageInput) => hostedRequest<HostedPluginCatalog>("/manage", input),
  action: (input: HostedActionInput) => hostedRequest<unknown>("/action", input),
  revisionsList: (
    params: { sessionId: string; pluginId: string; entityId: string; scope?: RevisionScope; limit?: number; beforeSeq?: number },
    signal?: AbortSignal,
  ) => {
    const sp = new URLSearchParams({
      sessionId: params.sessionId,
      pluginId: params.pluginId,
      entityId: params.entityId,
    });
    if (params.scope) sp.set("scope", params.scope);
    if (params.limit !== undefined) sp.set("limit", String(params.limit));
    if (params.beforeSeq !== undefined) sp.set("beforeSeq", String(params.beforeSeq));
    return hostedRequest<HostedRevisionListResponse>(`/revisions?${sp.toString()}`, undefined, signal);
  },
  revisionsRestore: (input: HostedRevisionRestoreApiInput, signal?: AbortSignal) =>
    hostedRequest<HostedRevisionRestoreApiResponse>("/revisions/restore", input, signal),
  activateTools: (sessionId: string, pluginId: string) => hostedRequest<{ ok: true; activated: boolean }>("/activate-tools", { sessionId, pluginId }),
  decide: (id: string, decision: "allow" | "deny") => hostedRequest<HostedPluginCatalog>("/approvals", { id, decision }),
  secret: (pluginId: string, name: string, value: string | null) => hostedRequest<HostedPluginCatalog>("/secrets", { pluginId, name, value }),
  signIn: (input: { auth: "start"; pluginId: string; name: string } | { auth: "poll" | "cancel"; deviceId: string }) => hostedRequest<{ deviceId: string; userCode: string; verificationUri: string; interval: number; expiresIn: number } & { status?: "pending" | "denied" | "expired" | "granted" | "cancelled"; catalog?: HostedPluginCatalog }>("/secrets", input),
  pendingViews: (pluginId: string) => hostedRequest<{ views: HostedPendingView[] }>("/views", { operation: "list-pending", pluginId }),
  view: (input: HostedViewInput, signal?: AbortSignal) => hostedRequest<HostedViewReply>("/views", input, signal),
  /** Best-effort keepalive close/cancel during pagehide; server still rejects dirty/busy/barrier views. */
  closeViewKeepalive: (input: HostedViewInput) => {
    const token = accessToken();
    void fetch("/api/hosted-plugins/views", {
      method: "POST",
      keepalive: true,
      credentials: "same-origin",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    }).catch(() => {});
  },
};
