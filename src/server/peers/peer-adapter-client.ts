import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
  PeerFleetMachineView,
  PeerFleetResponse,
  PeerStageOpenInput,
  PeerStageOpenResult,
} from "#contracts/fleet.ts";
import type {
  PeerAdapterBlobFetchInput,
  PeerAdapterContract,
  PeerAdapterJobDispatchInput,
  PeerAdapterPeer,
  PeerAdapterRemoteOpenInput,
  PeerAdapterRemoteOpenResult,
  WorkflowJobView,
} from "#contracts/workspace-assets.ts";
import { HostedPluginError } from "../plugins/hosted/runtime/errors.ts";

const SHA256_RE = /^[a-f0-9]{64}$/;

export interface PeerAdapterClientOptions {
  env?: NodeJS.ProcessEnv;
  /** Optional override path for loopback peer-adapter discovery JSON (`{ url, token }`). */
  discoveryPath?: string;
  fetch?: typeof globalThis.fetch;
  timeoutMs?: number;
}

interface ResolvedEndpoint {
  baseUrl: string;
  token?: string;
}

function isLoopbackUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

export function defaultPeerAdapterDiscoveryPath(agentDir?: string): string {
  const root = agentDir || process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
  return join(root, "pi-web", "peer-adapter.json");
}

/**
 * Open, vendor-neutral loopback HTTP client for `PeerAdapterContract`.
 * Strictly inert (zero outbound calls) when neither `PI_PEER_ADAPTER_URL` nor a local
 * loopback discovery file is present.
 */
export class PeerAdapterClient implements PeerAdapterContract {
  private readonly env: NodeJS.ProcessEnv;
  private readonly discoveryPath: string;
  private readonly fetchImpl: typeof globalThis.fetch;
  private readonly timeoutMs: number;

  constructor(options: PeerAdapterClientOptions = {}) {
    this.env = options.env ?? process.env;
    this.discoveryPath = options.discoveryPath ?? this.env.PI_PEER_ADAPTER_FILE ?? defaultPeerAdapterDiscoveryPath(this.env.PI_CODING_AGENT_DIR);
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  private async resolveEndpoint(): Promise<ResolvedEndpoint | null> {
    const envUrl = this.env.PI_PEER_ADAPTER_URL;
    if (typeof envUrl === "string" && envUrl.trim()) {
      const origin = isLoopbackUrl(envUrl);
      if (!origin) return null;
      const token = typeof this.env.PI_PEER_ADAPTER_TOKEN === "string" && this.env.PI_PEER_ADAPTER_TOKEN.trim()
        ? this.env.PI_PEER_ADAPTER_TOKEN.trim()
        : undefined;
      return { baseUrl: origin, ...(token ? { token } : {}) };
    }
    try {
      const raw = await readFile(this.discoveryPath, "utf8");
      const parsed = JSON.parse(raw) as { url?: unknown; token?: unknown };
      if (typeof parsed.url !== "string") return null;
      const origin = isLoopbackUrl(parsed.url);
      if (!origin) return null;
      const token = typeof parsed.token === "string" && parsed.token.trim() ? parsed.token.trim() : undefined;
      return { baseUrl: origin, ...(token ? { token } : {}) };
    } catch {
      return null;
    }
  }

  async isConfigured(): Promise<boolean> {
    return (await this.resolveEndpoint()) !== null;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const endpoint = await this.resolveEndpoint();
    if (!endpoint) {
      throw new HostedPluginError("peer_unavailable", "No local peer adapter is configured", { status: 503 });
    }
    const headers = new Headers(init.headers);
    if (endpoint.token) headers.set("Authorization", `Bearer ${endpoint.token}`);
    if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${endpoint.baseUrl}${path}`, {
        ...init,
        headers,
        signal: controller.signal,
      });
      if (!response.ok) {
        const msg = await response.text().catch(() => response.statusText);
        throw new HostedPluginError("peer_request_failed", `Peer adapter ${path} failed (${response.status}): ${msg.slice(0, 300)}`, { status: response.status >= 400 && response.status < 600 ? response.status : 502 });
      }
      return response;
    } finally {
      clearTimeout(timer);
    }
  }

  async listPeers(): Promise<PeerAdapterPeer[]> {
    if (!(await this.isConfigured())) return [];
    const res = await this.request("/peer-adapter/peers", { method: "GET" });
    const body = (await res.json()) as { peers?: PeerAdapterPeer[] } | PeerAdapterPeer[];
    return Array.isArray(body) ? body : (Array.isArray(body?.peers) ? body.peers : []);
  }

  async fetchBlob(input: PeerAdapterBlobFetchInput): Promise<{ bytes: Uint8Array }> {
    if (!SHA256_RE.test(input.sha256)) {
      throw new HostedPluginError("invalid_input", "Invalid blob sha256", { status: 400 });
    }
    const res = await this.request("/peer-adapter/blobs/fetch", {
      method: "POST",
      body: JSON.stringify(input),
    });
    const bytes = new Uint8Array(await res.arrayBuffer());
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== input.sha256) {
      throw new HostedPluginError("integrity_error", `Fetched blob sha256 mismatch (expected ${input.sha256}, got ${actual})`, { status: 422 });
    }
    return { bytes };
  }

  async dispatchJob(input: PeerAdapterJobDispatchInput): Promise<WorkflowJobView> {
    const res = await this.request("/peer-adapter/jobs/dispatch", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (await res.json()) as WorkflowJobView;
  }

  async jobStatus(peerId: string, jobId: string): Promise<WorkflowJobView> {
    const res = await this.request(`/peer-adapter/jobs/${encodeURIComponent(jobId)}?peerId=${encodeURIComponent(peerId)}`, {
      method: "GET",
    });
    return (await res.json()) as WorkflowJobView;
  }

  async cancelJob(peerId: string, jobId: string): Promise<WorkflowJobView> {
    const res = await this.request(`/peer-adapter/jobs/${encodeURIComponent(jobId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({ peerId }),
    });
    return (await res.json()) as WorkflowJobView;
  }

  async resolveRemoteOpen(input: PeerAdapterRemoteOpenInput): Promise<PeerAdapterRemoteOpenResult> {
    const res = await this.request("/peer-adapter/remote-open", {
      method: "POST",
      body: JSON.stringify(input),
    });
    return (await res.json()) as PeerAdapterRemoteOpenResult;
  }

  async fetchFleet(options?: { includeOffline?: boolean }): Promise<PeerFleetResponse> {
    if (!(await this.isConfigured())) {
      return { machines: [], syncedAt: null };
    }
    const query = options?.includeOffline === undefined
      ? ""
      : `?includeOffline=${options.includeOffline ? "true" : "false"}`;
    const res = await this.request(`/peer-adapter/fleet${query}`, { method: "GET" });
    const body = (await res.json()) as { machines?: PeerFleetMachineView[]; syncedAt?: unknown };
    const machines = Array.isArray(body?.machines)
      ? body.machines.map(machine => ({
          ...machine,
          snapshot: machine.snapshot ?? null,
        }))
      : [];
    return {
      machines,
      syncedAt: typeof body?.syncedAt === "string" ? body.syncedAt : null,
    };
  }

  async openStage(input: PeerStageOpenInput): Promise<PeerStageOpenResult> {
    const res = await this.request("/peer-adapter/stage-open", {
      method: "POST",
      body: JSON.stringify(input),
    });
    const result = (await res.json()) as PeerStageOpenResult;
    if (
      typeof result?.origin !== "string"
      || typeof result?.url !== "string"
      || !isLoopbackUrl(result.origin)
      || !isLoopbackUrl(result.url)
    ) {
      throw new HostedPluginError(
        "peer_request_failed",
        "Peer adapter stage-open returned a non-loopback URL or origin",
        { status: 502 },
      );
    }
    return result;
  }
}
