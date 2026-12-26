import { randomBytes } from "node:crypto";
import { type FileHandle, chmod, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { PeerAccessPolicy } from "#server/peers/peer-adapter-client.ts";
import type { HubCapabilityView, HubConfigOwnership, HubUserView } from "../contract/types.ts";

/** Exact wire format shared with the Rust `pi-link` CLI (`~/.pi-hub/pi-link.json`). */
export interface PiLinkConfig {
  hub_url: string;
  machine_id: string;
  user_id: string;
  machine_name: string;
  device_token: string;
  iroh_secret_key_hex: string;
  hub_ticket_public_key: string;
  relay_urls: string[];
  auto_start_pi_webapp: boolean;
  pi_webapp_start_cmd: string | null;
  agent_dir: string | null;
}

export interface HubState {
  hubUrl: string;
  configOwnership: HubConfigOwnership;
  user: HubUserView | null;
  capabilities: HubCapabilityView | null;
  irohNodeId: string | null;
  autoStartRemoteLink: boolean;
  diagnosticsEnabled?: boolean;
  disabledMachineIds?: string[];
  disabledPeerNodeIds?: string[];
  lastSyncedAt: string | null;
}

export type StateReadResult<T> = { ok: true; value: T | null } | { ok: false; error: string };

export function resolveHubDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PI_HUB_DIR?.trim() || join(homedir(), ".pi-hub");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function parseUserView(raw: unknown): HubUserView | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) return undefined;
  if (!isString(raw.id) || !isString(raw.email) || !isNullableString(raw.displayName) || !isString(raw.planTier) || !isString(raw.createdAt)) {
    return undefined;
  }
  return {
    id: raw.id,
    email: raw.email,
    displayName: raw.displayName,
    planTier: raw.planTier,
    createdAt: raw.createdAt,
  };
}

function parseCapabilityView(raw: unknown): HubCapabilityView | null | undefined {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw) || !isRecord(raw.remoteLink) || !isRecord(raw.modelGateway)) return undefined;
  if (typeof raw.remoteLink.enabled !== "boolean" || !isString(raw.remoteLink.downloadManifestUrl)) return undefined;
  if (typeof raw.modelGateway.enabled !== "boolean" || !isNullableString(raw.modelGateway.baseUrl)) return undefined;
  return {
    remoteLink: {
      enabled: raw.remoteLink.enabled,
      downloadManifestUrl: raw.remoteLink.downloadManifestUrl,
    },
    modelGateway: {
      enabled: raw.modelGateway.enabled,
      baseUrl: raw.modelGateway.baseUrl,
    },
  };
}

function parseStringList(raw: unknown): string[] | undefined {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || !raw.every(isString)) return undefined;
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }
  return normalized;
}

function parseHubState(raw: unknown): HubState | null {
  if (!isRecord(raw)) return null;
  if (!isString(raw.hubUrl)) return null;
  if (raw.configOwnership !== "managed" && raw.configOwnership !== "imported") return null;
  const user = parseUserView(raw.user);
  const capabilities = parseCapabilityView(raw.capabilities);
  if (user === undefined || capabilities === undefined) return null;
  if (raw.irohNodeId !== undefined && !isNullableString(raw.irohNodeId)) return null;
  if (raw.autoStartRemoteLink !== undefined && typeof raw.autoStartRemoteLink !== "boolean") return null;
  if (raw.diagnosticsEnabled !== undefined && typeof raw.diagnosticsEnabled !== "boolean") return null;
  const disabledMachineIds = parseStringList(raw.disabledMachineIds);
  const disabledPeerNodeIds = parseStringList(raw.disabledPeerNodeIds);
  if (disabledMachineIds === undefined || disabledPeerNodeIds === undefined) return null;
  if (raw.lastSyncedAt !== undefined && !isNullableString(raw.lastSyncedAt)) return null;
  return {
    hubUrl: raw.hubUrl,
    configOwnership: raw.configOwnership,
    user,
    capabilities,
    irohNodeId: raw.irohNodeId ?? null,
    autoStartRemoteLink: raw.autoStartRemoteLink ?? true,
    diagnosticsEnabled: raw.diagnosticsEnabled ?? true,
    ...(disabledMachineIds.length > 0 ? { disabledMachineIds } : {}),
    ...(disabledPeerNodeIds.length > 0 ? { disabledPeerNodeIds } : {}),
    lastSyncedAt: raw.lastSyncedAt ?? null,
  };
}

function parsePiLinkConfig(raw: unknown): PiLinkConfig | null {
  if (!isRecord(raw)) return null;
  if (
    !isString(raw.hub_url) ||
    !isString(raw.machine_id) ||
    !isString(raw.user_id) ||
    !isString(raw.machine_name) ||
    !isString(raw.device_token) ||
    !isString(raw.iroh_secret_key_hex) ||
    !isString(raw.hub_ticket_public_key)
  ) {
    return null;
  }
  if (!Array.isArray(raw.relay_urls) || !raw.relay_urls.every(isString)) return null;
  if (raw.auto_start_pi_webapp !== undefined && typeof raw.auto_start_pi_webapp !== "boolean") return null;
  if (raw.pi_webapp_start_cmd !== undefined && !isNullableString(raw.pi_webapp_start_cmd)) return null;
  if (raw.agent_dir !== undefined && !isNullableString(raw.agent_dir)) return null;
  return {
    hub_url: raw.hub_url,
    machine_id: raw.machine_id,
    user_id: raw.user_id,
    machine_name: raw.machine_name,
    device_token: raw.device_token,
    iroh_secret_key_hex: raw.iroh_secret_key_hex,
    hub_ticket_public_key: raw.hub_ticket_public_key,
    relay_urls: [...raw.relay_urls],
    auto_start_pi_webapp: raw.auto_start_pi_webapp ?? false,
    pi_webapp_start_cmd: raw.pi_webapp_start_cmd ?? null,
    agent_dir: raw.agent_dir ?? null,
  };
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && (error as NodeJS.ErrnoException).code === code;
}

async function writeFileAtomic(filePath: string, content: string, mode = 0o600): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let handle: FileHandle | undefined;
  try {
    handle = await open(tmpPath, "w", mode);
    await handle.writeFile(content, "utf8");
    await handle.sync();
    await handle.close();
    handle = undefined;
    await chmod(tmpPath, mode);
    await rename(tmpPath, filePath);
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

export class HubStateStore {
  readonly hubDir: string;
  readonly hubStatePath: string;
  readonly piLinkConfigPath: string;
  readonly binDir: string;

  constructor(hubDir: string = resolveHubDir()) {
    this.hubDir = hubDir;
    this.hubStatePath = join(hubDir, "hub-state.json");
    this.piLinkConfigPath = join(hubDir, "pi-link.json");
    this.binDir = join(hubDir, "bin");
  }

  async readHubState(): Promise<StateReadResult<HubState>> {
    return this.readJsonFile(this.hubStatePath, "hub-state.json", parseHubState);
  }

  async writeHubState(state: HubState): Promise<void> {
    await writeFileAtomic(this.hubStatePath, JSON.stringify(state, null, 2) + "\n", 0o600);
  }

  async readPiLinkConfig(): Promise<StateReadResult<PiLinkConfig>> {
    return this.readJsonFile(this.piLinkConfigPath, "pi-link.json", parsePiLinkConfig);
  }

  async writePiLinkConfig(config: PiLinkConfig): Promise<void> {
    await writeFileAtomic(this.piLinkConfigPath, JSON.stringify(config, null, 2) + "\n", 0o600);
  }

  async hasCliPiLinkConfig(): Promise<boolean> {
    const cfg = await this.readPiLinkConfig();
    if (!cfg.ok || cfg.value === null) return false;
    const state = await this.readHubState();
    return !(state.ok && state.value?.configOwnership === "managed");
  }

  async clearLogoutState(): Promise<{ deletedPiLinkConfig: boolean }> {
    const state = await this.readHubState();
    const shouldDeletePiLink = state.ok && state.value?.configOwnership === "managed";
    await rm(this.hubStatePath, { force: true });
    if (shouldDeletePiLink) {
      await rm(this.piLinkConfigPath, { force: true });
    }
    return { deletedPiLinkConfig: shouldDeletePiLink };
  }

  private async readJsonFile<T>(filePath: string, label: string, parse: (raw: unknown) => T | null): Promise<StateReadResult<T>> {
    let raw: string;
    try {
      raw = await readFile(filePath, "utf8");
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return { ok: true, value: null };
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Failed to read ${label}: ${message}` };
    }
    let decoded: unknown;
    try {
      decoded = JSON.parse(raw);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: `Corrupt ${label}: ${message}` };
    }
    const parsed = parse(decoded);
    if (parsed === null) {
      return { ok: false, error: `Invalid schema in ${label}` };
    }
    return { ok: true, value: parsed };
  }
}

/**
 * Builds a vendor-neutral `PeerAccessPolicy` backed by `hub-state.json`.
 * Remains permissive when `hub-state.json` is absent so standalone/CLI peer adapters continue working.
 */
export function createHubPeerAccessPolicy(hubDir?: string): PeerAccessPolicy {
  const store = new HubStateStore(hubDir);
  return {
    async isRemoteEnabled(): Promise<boolean> {
      const res = await store.readHubState();
      if (!res.ok || !res.value) return true;
      return res.value.autoStartRemoteLink !== false;
    },
    async isPeerDisabled(peer: { machineId?: string | null; nodeId?: string | null }): Promise<boolean> {
      const res = await store.readHubState();
      if (!res.ok || !res.value) return false;
      const disabledMachines = res.value.disabledMachineIds ?? [];
      const disabledNodes = res.value.disabledPeerNodeIds ?? [];
      if (disabledMachines.length === 0 && disabledNodes.length === 0) return false;
      const machineId = typeof peer.machineId === "string" ? peer.machineId.trim().toLowerCase() : "";
      const nodeId = typeof peer.nodeId === "string" ? peer.nodeId.trim().toLowerCase() : "";
      if (machineId && disabledMachines.some((id) => id.toLowerCase() === machineId)) return true;
      if (nodeId && (
        disabledNodes.some((id) => id.toLowerCase() === nodeId)
        || disabledMachines.some((id) => id.toLowerCase() === nodeId)
      )) {
        return true;
      }
      return false;
    },
  };
}
