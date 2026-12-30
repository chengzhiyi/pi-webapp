import type { spawn } from "node:child_process";
import { BUILTIN_IDS, type PluginMetadata } from "#contracts/plugins.ts";
import type { PluginRequestContext, ServerPlugin } from "#server/plugins/registry/server-plugin.ts";
import {
  DEFAULT_HUB_URL,
  type HubAuthState,
  type HubDaemonStatus,
  type HubMachineView,
  type HubProvisionStatus,
  type HubStatusView,
  type LocalExposureState,
} from "../contract/types.ts";
import {
  HubAuthConflictError,
  HubAuthController,
  type HubRefreshResult,
} from "./auth-controller.ts";
import {
  type DaemonSupervisorSnapshot,
  HubDaemonSupervisor,
  type HubDaemonSupervisorOptions,
  redactHubSecrets,
} from "./daemon-supervisor.ts";
import { type BinaryResolution, PiLinkProvisioner } from "./pi-link-provisioner.ts";
import {
  type HubState,
  HubStateStore,
  type PiLinkConfig,
  resolveHubDir,
} from "./state-store.ts";

const HUB_ROUTE_PREFIX = "/api/hub";
const HUB_ACTIONS = [
  "status",
  "login-start",
  "login-import",
  "login-cancel",
  "logout",
  "capability-toggle",
  "machine-toggle",
  "machine-open",
] as const;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_UPGRADE_CHECK_COOLDOWN_MS = 60 * 60 * 1000;

export const metadata: PluginMetadata = {
  id: BUILTIN_IDS.hub,
  kind: "builtin",
  version: "1.0.0",
  icon: "hub",
  name: { zh: "Pi Hub", en: "Pi Hub" },
  description: {
    zh: "可选的 Pi Hub 账号连接器。未登录时不发起任何网络请求，也不创建 ~/.pi-hub/ 目录。",
    en: "Optional Pi Hub account connector. Sends no network requests and creates no ~/.pi-hub/ directory while logged out.",
  },
  scopeNote: {
    zh: "启用远程互联后，将按需下载并在本机托管 pi-link 后台进程；停用此插件会停止托管进程。",
    en: "When Remote Link is enabled, downloads and supervises a local pi-link daemon on demand. Disabling stops the managed daemon.",
  },
};

export interface HubPluginOptions {
  hubDir?: string;
  agentDir?: string;
  bridgePort?: number;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => Promise<boolean>;
  bundledBinaryPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  hostname?: () => string;
  spawnImpl?: typeof spawn;
  defaultHubUrl?: string;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  upgradeCheckCooldownMs?: number;
  onRemotePolicyChanged?: () => void;
  supervisorOptions?: Omit<HubDaemonSupervisorOptions, "agentDir" | "bridgePort" | "env" | "fetchImpl" | "spawnImpl">;
}

function idleProvision(): HubProvisionStatus {
  return {
    state: "idle",
    progressPercent: null,
    version: null,
    binaryPath: null,
    error: null,
  };
}

function mapDaemonStatus(
  snap: DaemonSupervisorSnapshot,
  redact: (text: string) => string,
  exposureOverride?: LocalExposureState,
): HubDaemonStatus {
  return {
    state: snap.state === "port_conflict" ? "error" : snap.state,
    pid: snap.pid,
    exposure: exposureOverride ?? snap.exposure,
    bridgeReachable: snap.bridgeReachable,
    error: snap.error ? redact(snap.error) : null,
  };
}

class HubPluginController {
  private readonly store: HubStateStore;
  private readonly auth: HubAuthController;
  private readonly provisioner: PiLinkProvisioner;
  private readonly supervisor: HubDaemonSupervisor;
  private readonly defaultHubUrl: string;
  private readonly upgradeCheckCooldownMs: number;
  private readonly onRemotePolicyChanged?: () => void;

  private closed = false;
  private lifecycleEpoch = 0;
  private reconcileEpoch = 0;
  private reconcileChain: Promise<void> = Promise.resolve();
  private inFlightRefresh: Promise<HubRefreshResult> | null = null;
  private lastUpgradeCheck: { manifestUrl: string; at: number } | null = null;
  private upgradeCheckInFlight = false;
  private revoked = false;
  private revokedError: string | null = null;
  private lastAuthError: string | null = null;
  private cachedMachines: HubMachineView[] = [];
  private cachedRelayUrls: string[] = [];
  private provisionStatus: HubProvisionStatus = idleProvision();
  private knownSecrets: string[] = [];

  constructor(options: HubPluginOptions = {}) {
    const env = options.env ?? process.env;
    const hubDir = options.hubDir ?? resolveHubDir(env);
    this.defaultHubUrl = options.defaultHubUrl ?? DEFAULT_HUB_URL;
    this.upgradeCheckCooldownMs = options.upgradeCheckCooldownMs ?? DEFAULT_UPGRADE_CHECK_COOLDOWN_MS;
    this.onRemotePolicyChanged = options.onRemotePolicyChanged;
    this.store = new HubStateStore(hubDir);
    this.provisioner = new PiLinkProvisioner({
      hubDir,
      env,
      bundledBinaryPath: options.bundledBinaryPath,
      platform: options.platform,
      arch: options.arch,
      fetchImpl: options.fetchImpl,
    });
    this.supervisor = new HubDaemonSupervisor({
      agentDir: options.agentDir,
      bridgePort: options.bridgePort,
      env,
      fetchImpl: options.fetchImpl,
      spawnImpl: options.spawnImpl,
      getSecrets: () => this.knownSecrets,
      ...options.supervisorOptions,
    });
    this.auth = new HubAuthController({
      store: this.store,
      fetchImpl: options.fetchImpl,
      openBrowser: options.openBrowser,
      defaultHubUrl: this.defaultHubUrl,
      platform: options.platform,
      arch: options.arch,
      hostname: options.hostname,
      sleep: options.sleep,
      onAuthenticated: ({ state, config }) => {
        if (this.closed) return;
        this.recordSecrets(config);
        this.revoked = false;
        this.revokedError = null;
        this.lastAuthError = null;
        this.inFlightRefresh = null;
        const epoch = ++this.lifecycleEpoch;
        if (state.capabilities?.remoteLink.enabled && state.autoStartRemoteLink) {
          void this.enqueueReconcile(state, config, epoch, false);
        }
        this.notifyRemotePolicyChanged();
      },
      onError: (message) => {
        if (this.closed) return;
        this.lastAuthError = this.redact(message);
      },
    });
  }

  async handle(context: PluginRequestContext): Promise<void> {
    const { path, body, json } = context;
    try {
      if (path === `${HUB_ROUTE_PREFIX}/status`) {
        json(200, await this.getStatus());
        return;
      }
      if (path === `${HUB_ROUTE_PREFIX}/login-start`) {
        const hubUrl = body.hubUrl === undefined ? undefined : typeof body.hubUrl === "string" ? body.hubUrl : null;
        const machineName = body.machineName === undefined ? undefined : typeof body.machineName === "string" ? body.machineName : null;
        if (hubUrl === null || machineName === null) {
          json(400, { error: "登录参数无效" });
          return;
        }
        try {
          this.lastAuthError = null;
          const view = await this.auth.startLogin({ hubUrl, machineName });
          json(200, view);
        } catch (error) {
          if (error instanceof HubAuthConflictError) {
            json(409, { error: this.redact(error.message) });
            return;
          }
          const message = this.redact(error instanceof Error ? error.message : String(error));
          const isValidation = /Invalid Hub URL|Hub URL must use|embedded credentials|query parameters/i.test(message);
          json(isValidation ? 400 : 502, { error: message });
        }
        return;
      }
      if (path === `${HUB_ROUTE_PREFIX}/login-import`) {
        await this.handleLoginImport(json);
        return;
      }
      if (path === `${HUB_ROUTE_PREFIX}/login-cancel`) {
        this.auth.cancelLogin();
        this.lastAuthError = null;
        json(200, await this.getStatus());
        return;
      }
      if (path === `${HUB_ROUTE_PREFIX}/logout`) {
        await this.logout();
        json(200, await this.buildUnauthenticatedStatus());
        return;
      }
      if (path === `${HUB_ROUTE_PREFIX}/capability-toggle`) {
        await this.handleCapabilityToggle(body, json);
        return;
      }
      if (path === `${HUB_ROUTE_PREFIX}/machine-toggle`) {
        await this.handleMachineToggle(body, json);
        return;
      }
      if (path === `${HUB_ROUTE_PREFIX}/machine-open`) {
        await this.handleMachineOpen(body, json);
        return;
      }
      json(404, { error: "Unknown hub route" });
    } catch (error) {
      json(500, { error: this.redact(error instanceof Error ? error.message : String(error)) });
    }
  }

  async disable(): Promise<void> {
    this.lifecycleEpoch += 1;
    this.reconcileEpoch += 1;
    this.resetTransientProvisionStatus();
    this.auth.cancelLogin();
    await this.runSerialized(async () => {
      await this.supervisor.stop();
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.disable();
  }

  private recordSecrets(config: PiLinkConfig): void {
    this.knownSecrets = [config.device_token, config.iroh_secret_key_hex].filter(Boolean);
  }

  private redact(text: string): string {
    return redactHubSecrets(text, this.knownSecrets);
  }

  private resetTransientProvisionStatus(): void {
    const s = this.provisionStatus.state;
    if (s === "checking" || s === "downloading" || s === "verifying" || s === "extracting") {
      this.provisionStatus = idleProvision();
    }
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.reconcileChain.then(fn, fn);
    this.reconcileChain = next.then(() => undefined, () => undefined);
    return next;
  }

  private async handleLoginImport(json: PluginRequestContext["json"]): Promise<void> {
    const stateRes = await this.store.readHubState();
    if (!stateRes.ok) {
      json(409, { error: this.redact(stateRes.error) });
      return;
    }
    if (stateRes.value?.configOwnership === "managed") {
      json(409, { error: "当前已存在由 pi-webapp 托管的 Pi Hub 登录配置，请先退出登录再导入 CLI 配置。" });
      return;
    }
    this.auth.cancelLogin();
    const imported = await this.auth.importCliConfig();
    if (!imported.ok) {
      json(400, { error: this.redact(imported.error) });
      return;
    }
    this.recordSecrets(imported.config);
    this.revoked = false;
    this.revokedError = null;
    this.lastAuthError = null;
    this.inFlightRefresh = null;
    this.lifecycleEpoch += 1;
    this.reconcileEpoch += 1;
    this.resetTransientProvisionStatus();
    this.notifyRemotePolicyChanged();
    json(200, await this.getStatus(true));
  }

  private notifyRemotePolicyChanged(): void {
    try {
      this.onRemotePolicyChanged?.();
    } catch {
      // Best-effort notification to refresh fleet subscribers.
    }
  }

  private decorateMachines(machines: readonly HubMachineView[], state: HubState): HubMachineView[] {
    const disabled = new Set((state.disabledMachineIds ?? []).map((id) => id.toLowerCase()));
    return machines.map((machine) => ({
      ...machine,
      enabled: machine.isCurrent ? true : !disabled.has(machine.id.toLowerCase()),
    }));
  }

  private syncDisabledPeerNodeIds(
    disabledMachineIds: readonly string[],
    existingNodeIds: readonly string[],
    machines: readonly HubMachineView[],
  ): string[] {
    const disabledSet = new Set(disabledMachineIds.map((id) => id.toLowerCase()));
    const knownByNode = new Map<string, string>();
    for (const machine of machines) {
      if (machine.irohNodeId) {
        knownByNode.set(machine.irohNodeId.toLowerCase(), machine.id.toLowerCase());
      }
    }
    const nextNodes: string[] = [];
    const seen = new Set<string>();
    const addNode = (nodeId: string) => {
      const trimmed = nodeId.trim();
      if (!trimmed) return;
      const key = trimmed.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      nextNodes.push(trimmed);
    };
    for (const existing of existingNodeIds) {
      const matchedMachineId = knownByNode.get(existing.toLowerCase());
      if (matchedMachineId && !disabledSet.has(matchedMachineId)) continue;
      if (disabledSet.size === 0) continue;
      addNode(existing);
    }
    for (const machine of machines) {
      if (machine.irohNodeId && disabledSet.has(machine.id.toLowerCase())) {
        addNode(machine.irohNodeId);
      }
    }
    return nextNodes;
  }

  private async handleCapabilityToggle(
    body: Record<string, unknown>,
    json: PluginRequestContext["json"],
  ): Promise<void> {
    if (typeof body.capability !== "string" || typeof body.enabled !== "boolean") {
      json(400, { error: "能力切换参数无效" });
      return;
    }
    if (body.capability !== "remote_link" && body.capability !== "diagnostics") {
      json(400, { error: body.capability === "model_gateway" ? "model_gateway 能力暂不支持切换" : "未知能力标识" });
      return;
    }

    const capability = body.capability;
    const enabled = body.enabled;
    const lifeEpoch = this.lifecycleEpoch;
    const outcome = await this.runSerialized(async (): Promise<{ ok: true } | { ok: false; status: number; error: string }> => {
      if (this.closed || lifeEpoch !== this.lifecycleEpoch) {
        return { ok: false, status: 409, error: "登录状态已变更，请重试" };
      }
      if (this.revoked) {
        return { ok: false, status: 409, error: this.revokedError ?? "此设备已被吊销，请重新登录" };
      }
      const stateRes = await this.store.readHubState();
      if (!stateRes.ok) return { ok: false, status: 409, error: this.redact(stateRes.error) };
      if (!stateRes.value) return { ok: false, status: 409, error: "请先登录 Pi Hub" };
      if (capability === "diagnostics") {
        const updated: HubState = { ...stateRes.value, diagnosticsEnabled: enabled };
        await this.store.writeHubState(updated);
        return { ok: true };
      }
      const cfgRes = await this.store.readPiLinkConfig();
      if (!cfgRes.ok) return { ok: false, status: 409, error: this.redact(cfgRes.error) };
      if (!cfgRes.value) return { ok: false, status: 409, error: "缺少 pi-link.json 配置" };
      this.recordSecrets(cfgRes.value);

      const updated: HubState = { ...stateRes.value, autoStartRemoteLink: enabled };
      await this.store.writeHubState(updated);
      const reconcileEpoch = ++this.reconcileEpoch;
      if (!enabled) {
        this.resetTransientProvisionStatus();
        await this.supervisor.stop({
          reclaimConfigPath: updated.configOwnership === "managed" ? this.store.piLinkConfigPath : undefined,
        });
      } else if (updated.capabilities?.remoteLink.enabled) {
        await this.reconcileRemoteLinkLocked(updated, cfgRes.value, lifeEpoch, reconcileEpoch, false);
      }
      return { ok: true };
    });

    if (!outcome.ok) {
      json(outcome.status, { error: outcome.error });
      return;
    }
    if (capability === "remote_link") {
      this.notifyRemotePolicyChanged();
    }
    json(200, await this.getStatus());
  }

  private async handleMachineToggle(
    body: Record<string, unknown>,
    json: PluginRequestContext["json"],
  ): Promise<void> {
    if (typeof body.machineId !== "string" || !UUID_RE.test(body.machineId) || typeof body.enabled !== "boolean") {
      json(400, { error: "远程机器开关参数无效" });
      return;
    }
    const targetMachineId = body.machineId;
    const enabled = body.enabled;
    const lifeEpoch = this.lifecycleEpoch;
    const outcome = await this.runSerialized(async (): Promise<{ ok: true } | { ok: false; status: number; error: string }> => {
      if (this.closed || lifeEpoch !== this.lifecycleEpoch) {
        return { ok: false, status: 409, error: "登录状态已变更，请重试" };
      }
      if (this.revoked) {
        return { ok: false, status: 409, error: this.revokedError ?? "此设备已被吊销，请重新登录" };
      }
      const stateRes = await this.store.readHubState();
      if (!stateRes.ok) return { ok: false, status: 409, error: this.redact(stateRes.error) };
      if (!stateRes.value) return { ok: false, status: 409, error: "请先登录 Pi Hub" };
      const cfgRes = await this.store.readPiLinkConfig();
      if (!cfgRes.ok) return { ok: false, status: 409, error: this.redact(cfgRes.error) };
      if (!cfgRes.value) return { ok: false, status: 409, error: "缺少 pi-link.json 配置" };
      if (cfgRes.value.machine_id.toLowerCase() === targetMachineId.toLowerCase()) {
        return { ok: false, status: 400, error: "无法停用本机" };
      }

      const targetLower = targetMachineId.toLowerCase();
      const prevDisabled = stateRes.value.disabledMachineIds ?? [];
      const nextDisabled = enabled
        ? prevDisabled.filter((id) => id.toLowerCase() !== targetLower)
        : prevDisabled.some((id) => id.toLowerCase() === targetLower)
          ? [...prevDisabled]
          : [...prevDisabled, targetMachineId];
      const nextDisabledNodes = this.syncDisabledPeerNodeIds(
        nextDisabled,
        stateRes.value.disabledPeerNodeIds ?? [],
        this.cachedMachines,
      );
      const updated: HubState = {
        ...stateRes.value,
        disabledMachineIds: nextDisabled,
        disabledPeerNodeIds: nextDisabledNodes,
      };
      await this.store.writeHubState(updated);
      return { ok: true };
    });

    if (!outcome.ok) {
      json(outcome.status, { error: outcome.error });
      return;
    }
    this.notifyRemotePolicyChanged();
    json(200, await this.getStatus());
  }

  private async handleMachineOpen(
    body: Record<string, unknown>,
    json: PluginRequestContext["json"],
  ): Promise<void> {
    if (typeof body.targetMachineId !== "string" || !UUID_RE.test(body.targetMachineId)) {
      json(400, { error: "目标机器 ID 无效" });
      return;
    }
    const targetMachineId = body.targetMachineId;
    if (this.revoked) {
      json(409, { error: this.revokedError ?? "此设备已被吊销，请重新登录" });
      return;
    }
    const stateRes = await this.store.readHubState();
    if (!stateRes.ok || !stateRes.value) {
      json(409, { error: "请先登录 Pi Hub" });
      return;
    }
    if (stateRes.value.autoStartRemoteLink === false) {
      json(409, { error: "请先开启多机远程互联" });
      return;
    }
    if ((stateRes.value.disabledMachineIds ?? []).some((id) => id.toLowerCase() === targetMachineId.toLowerCase())) {
      json(409, { error: "该远程机器已停用，请先启用后再打开" });
      return;
    }
    if (this.knownSecrets.length === 0) {
      const cfgRes = await this.store.readPiLinkConfig();
      if (cfgRes.ok && cfgRes.value) this.recordSecrets(cfgRes.value);
    }
    try {
      const opened = await this.supervisor.openRemoteMachine(targetMachineId);
      json(200, opened);
    } catch (error) {
      json(502, { error: this.redact(error instanceof Error ? error.message : String(error)) });
    }
  }

  private async logout(): Promise<void> {
    this.lifecycleEpoch += 1;
    this.reconcileEpoch += 1;
    this.auth.cancelLogin();
    this.revoked = false;
    this.revokedError = null;
    this.lastAuthError = null;
    this.cachedMachines = [];
    this.cachedRelayUrls = [];
    this.provisionStatus = idleProvision();
    this.inFlightRefresh = null;
    this.lastUpgradeCheck = null;
    await this.runSerialized(async () => {
      const stateRes = await this.store.readHubState();
      const reclaimConfigPath =
        stateRes.ok && stateRes.value?.configOwnership === "managed"
          ? this.store.piLinkConfigPath
          : undefined;
      await this.supervisor.stop({ reclaimConfigPath });
      await this.store.clearLogoutState();
    });
    this.notifyRemotePolicyChanged();
  }

  private async buildUnauthenticatedStatus(): Promise<HubStatusView> {
    const hasCliConfig = await this.store.hasCliPiLinkConfig();
    const pendingLogin = this.auth.getPendingLogin();
    const exposure = await this.supervisor.checkLocalExposure();
    const authState: HubAuthState = pendingLogin ? "authorizing" : this.lastAuthError ? "error" : "logged_out";
    return {
      authState,
      hubUrl: pendingLogin?.hubUrl ?? this.defaultHubUrl,
      configOwnership: null,
      hasCliConfig,
      user: null,
      currentMachine: null,
      machines: [],
      capabilities: null,
      pendingLogin,
      provision: this.provisionStatus,
      daemon: mapDaemonStatus(this.supervisor.snapshot(), (text) => this.redact(text), exposure),
      relayUrls: [],
      error: this.lastAuthError ? this.redact(this.lastAuthError) : null,
      lastSyncedAt: null,
    };
  }

  private async getStatus(explicitReconcile = false): Promise<HubStatusView> {
    const stateRes = await this.store.readHubState();
    if (!stateRes.ok) {
      const exposure = await this.supervisor.checkLocalExposure();
      return {
        authState: "error",
        hubUrl: this.defaultHubUrl,
        configOwnership: null,
        hasCliConfig: await this.store.hasCliPiLinkConfig(),
        user: null,
        currentMachine: null,
        machines: [],
        capabilities: null,
        pendingLogin: this.auth.getPendingLogin(),
        provision: this.provisionStatus,
        daemon: mapDaemonStatus(this.supervisor.snapshot(), (text) => this.redact(text), exposure),
        relayUrls: [],
        error: this.redact(stateRes.error),
        lastSyncedAt: null,
      };
    }

    const state = stateRes.value;
    if (!state) {
      // Strictly zero outbound network requests and zero directory creation when logged out.
      return this.buildUnauthenticatedStatus();
    }

    const cfgRes = await this.store.readPiLinkConfig();
    if (!cfgRes.ok || !cfgRes.value) {
      await this.runSerialized(() => this.supervisor.stop());
      const exposure = await this.supervisor.checkLocalExposure();
      return {
        authState: "error",
        hubUrl: state.hubUrl,
        configOwnership: state.configOwnership,
        hasCliConfig: false,
        user: state.user,
        currentMachine: null,
        machines: [],
        capabilities: state.capabilities,
        pendingLogin: this.auth.getPendingLogin(),
        provision: this.provisionStatus,
        daemon: mapDaemonStatus(this.supervisor.snapshot(), (text) => this.redact(text), exposure),
        relayUrls: this.cachedRelayUrls,
        error: this.redact(cfgRes.ok ? "Missing pi-link.json configuration." : cfgRes.error),
        lastSyncedAt: state.lastSyncedAt,
      };
    }

    const config = cfgRes.value;
    this.recordSecrets(config);
    const currentMachine = {
      id: config.machine_id,
      name: config.machine_name,
      irohNodeId: state.irohNodeId,
    };

    if (this.revoked) {
      const exposure = await this.supervisor.checkLocalExposure();
      return {
        authState: "revoked",
        hubUrl: state.hubUrl,
        configOwnership: state.configOwnership,
        hasCliConfig: false,
        user: state.user,
        currentMachine,
        machines: this.cachedMachines,
        capabilities: state.capabilities,
        pendingLogin: this.auth.getPendingLogin(),
        provision: this.provisionStatus,
        daemon: mapDaemonStatus(this.supervisor.snapshot(), (text) => this.redact(text), exposure),
        relayUrls: this.cachedRelayUrls,
        error: this.revokedError ? this.redact(this.revokedError) : null,
        lastSyncedAt: state.lastSyncedAt,
      };
    }

    const epoch = this.lifecycleEpoch;
    const refresh = await this.refreshAccountDeduped(config);

    // Discard stale refresh results if logout/disable/login happened mid-flight.
    if (this.closed || epoch !== this.lifecycleEpoch) {
      return this.buildUnauthenticatedStatus();
    }

    if (refresh.kind === "revoked") {
      this.revoked = true;
      this.revokedError = this.redact(refresh.error);
      this.reconcileEpoch += 1;
      this.resetTransientProvisionStatus();
      await this.runSerialized(async () => {
        await this.supervisor.stop({
          reclaimConfigPath: state.configOwnership === "managed" ? this.store.piLinkConfigPath : undefined,
        });
      });
      const exposure = await this.supervisor.checkLocalExposure();
      return {
        authState: "revoked",
        hubUrl: state.hubUrl,
        configOwnership: state.configOwnership,
        hasCliConfig: false,
        user: state.user,
        currentMachine,
        machines: this.cachedMachines,
        capabilities: state.capabilities,
        pendingLogin: this.auth.getPendingLogin(),
        provision: this.provisionStatus,
        daemon: mapDaemonStatus(this.supervisor.snapshot(), (text) => this.redact(text), exposure),
        relayUrls: this.cachedRelayUrls,
        error: this.revokedError,
        lastSyncedAt: state.lastSyncedAt,
      };
    }

    let effectiveState = state;
    let error: string | null = null;
    let authState: HubAuthState = "authenticated";

    if (refresh.kind === "ok") {
      this.cachedMachines = refresh.machines;
      this.cachedRelayUrls = refresh.relayUrls;
      const saved = await this.runSerialized(async () => {
        if (this.closed || this.revoked || epoch !== this.lifecycleEpoch) return null;
        const latestRes = await this.store.readHubState();
        if (!latestRes.ok || !latestRes.value) return null;
        const latestDisabled = latestRes.value.disabledMachineIds ?? [];
        const syncedDisabledNodes = this.syncDisabledPeerNodeIds(
          latestDisabled,
          latestRes.value.disabledPeerNodeIds ?? [],
          refresh.machines,
        );
        const merged: HubState = {
          hubUrl: state.hubUrl,
          configOwnership: latestRes.value.configOwnership,
          user: refresh.user,
          capabilities: refresh.capabilities,
          irohNodeId: state.irohNodeId,
          autoStartRemoteLink: latestRes.value.autoStartRemoteLink,
          diagnosticsEnabled: latestRes.value.diagnosticsEnabled ?? true,
          ...(latestDisabled.length > 0 ? { disabledMachineIds: latestDisabled } : {}),
          ...(syncedDisabledNodes.length > 0 ? { disabledPeerNodeIds: syncedDisabledNodes } : {}),
          lastSyncedAt: refresh.syncedAt,
        };
        await this.store.writeHubState(merged);
        if (merged.capabilities?.remoteLink.enabled && merged.autoStartRemoteLink) {
          await this.reconcileRemoteLinkLocked(merged, config, epoch, this.reconcileEpoch, !explicitReconcile);
        } else {
          this.reconcileEpoch += 1;
          this.resetTransientProvisionStatus();
          await this.supervisor.stop({
            reclaimConfigPath: merged.configOwnership === "managed" ? this.store.piLinkConfigPath : undefined,
          });
        }
        return merged;
      });
      if (saved) {
        effectiveState = saved;
      } else if (this.closed || epoch !== this.lifecycleEpoch) {
        return this.buildUnauthenticatedStatus();
      }
    } else {
      authState = "error";
      error = this.redact(refresh.error);
    }

    const remoteLinkEnabled = Boolean(effectiveState.capabilities?.remoteLink.enabled && effectiveState.autoStartRemoteLink);

    const exposure: LocalExposureState = remoteLinkEnabled
      ? await this.supervisor.checkLocalExposure()
      : "disabled";
    const daemon = mapDaemonStatus(this.supervisor.snapshot(), (text) => this.redact(text), exposure);
    return {
      authState,
      hubUrl: effectiveState.hubUrl,
      configOwnership: effectiveState.configOwnership,
      hasCliConfig: false,
      user: effectiveState.user,
      currentMachine,
      machines: this.decorateMachines(this.cachedMachines, effectiveState),
      capabilities: effectiveState.capabilities,
      pendingLogin: this.auth.getPendingLogin(),
      provision: this.provisionStatus,
      daemon,
      relayUrls: this.cachedRelayUrls,
      diagnosticsEnabled: effectiveState.diagnosticsEnabled ?? true,
      error,
      lastSyncedAt: effectiveState.lastSyncedAt,
    };
  }

  private refreshAccountDeduped(config: PiLinkConfig): Promise<HubRefreshResult> {
    if (this.inFlightRefresh) return this.inFlightRefresh;
    const job = this.auth.refreshAccount(config).finally(() => {
      if (this.inFlightRefresh === job) this.inFlightRefresh = null;
    });
    this.inFlightRefresh = job;
    return job;
  }

  private enqueueReconcile(state: HubState, config: PiLinkConfig, lifeEpoch: number, passive: boolean): Promise<void> {
    const recEpoch = this.reconcileEpoch;
    return this.runSerialized(() => this.reconcileRemoteLinkLocked(state, config, lifeEpoch, recEpoch, passive));
  }

  private async reconcileRemoteLinkLocked(
    state: HubState,
    config: PiLinkConfig,
    lifeEpoch: number,
    recEpoch: number,
    passive: boolean,
  ): Promise<void> {
    if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
      return;
    }
    const manifestUrl = state.capabilities?.remoteLink.downloadManifestUrl;
    if (!state.capabilities?.remoteLink.enabled || !state.autoStartRemoteLink || !manifestUrl) {
      return;
    }

    // 1. Reuse matching external daemon, reclaim stale same-config pi-link, or surface port conflict before resolving/downloading any binary.
    const existingBridge = await this.supervisor.attachOrDetectConflict(config.machine_id, {
      configPath: this.store.piLinkConfigPath,
    });
    if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
      if (existingBridge?.mode === "managed") await this.supervisor.stop();
      return;
    }
    if (existingBridge !== null) {
      if (
        (existingBridge.mode === "managed" || existingBridge.mode === "external") &&
        this.shouldCheckUpgrade(manifestUrl)
      ) {
        const existingBinary = await this.provisioner.resolveExistingBinary();
        if (
          existingBinary?.source === "cache" &&
          !this.closed &&
          !this.revoked &&
          lifeEpoch === this.lifecycleEpoch &&
          recEpoch === this.reconcileEpoch
        ) {
          this.maybeScheduleCachedUpgrade(manifestUrl, config, lifeEpoch, recEpoch, existingBinary);
        }
      }
      return;
    }

    // 2. If binary already exists locally, start/verify synchronously.
    const existingBinary = await this.provisioner.resolveExistingBinary();
    if (existingBinary) {
      this.provisionStatus = {
        state: "ready",
        progressPercent: 100,
        version:
          existingBinary.version ??
          (this.provisionStatus.binaryPath === existingBinary.path ? this.provisionStatus.version : null),
        binaryPath: existingBinary.path,
        error: null,
      };
      if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
        return;
      }
      await this.supervisor.ensureRunning(
        {
          binaryPath: existingBinary.path,
          configPath: this.store.piLinkConfigPath,
          machineId: config.machine_id,
        },
        { passive },
      );
      if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
        return;
      }
      this.maybeScheduleCachedUpgrade(manifestUrl, config, lifeEpoch, recEpoch, existingBinary);
      return;
    }

    // 3. Otherwise download in background so /api/hub/status returns progress without blocking.
    const provisionState = this.provisionStatus.state;
    if (
      provisionState === "checking" ||
      provisionState === "downloading" ||
      provisionState === "verifying" ||
      provisionState === "extracting"
    ) {
      return;
    }
    if (passive && (provisionState === "unsupported" || provisionState === "error")) {
      return;
    }
    this.provisionStatus = { state: "checking", progressPercent: null, version: null, binaryPath: null, error: null };
    void this.provisioner
      .ensureBinary(manifestUrl, (update) => {
        if (this.closed || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) return;
        this.provisionStatus = { ...update, error: update.error ? this.redact(update.error) : null };
      })
      .then(async (resolved) => {
        if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
          return;
        }
        await this.runSerialized(async () => {
          if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
            return;
          }
          this.provisionStatus = {
            state: "ready",
            progressPercent: 100,
            version: resolved.version,
            binaryPath: resolved.path,
            error: null,
          };
          await this.supervisor.ensureRunning(
            {
              binaryPath: resolved.path,
              configPath: this.store.piLinkConfigPath,
              machineId: config.machine_id,
            },
            { passive },
          );
        });
      })
      .catch((error) => {
        if (this.closed || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) return;
        if (this.provisionStatus.state !== "unsupported") {
          this.provisionStatus = {
            state: "error",
            progressPercent: null,
            version: this.provisionStatus.version,
            binaryPath: null,
            error: this.redact(error instanceof Error ? error.message : String(error)),
          };
        }
      });
  }

  private shouldCheckUpgrade(manifestUrl: string): boolean {
    if (this.upgradeCheckInFlight) return false;
    if (!this.lastUpgradeCheck || this.lastUpgradeCheck.manifestUrl !== manifestUrl) return true;
    return Date.now() - this.lastUpgradeCheck.at >= this.upgradeCheckCooldownMs;
  }

  private maybeScheduleCachedUpgrade(
    manifestUrl: string,
    config: PiLinkConfig,
    lifeEpoch: number,
    recEpoch: number,
    existingBinary: BinaryResolution,
  ): void {
    if (existingBinary.source !== "cache" || !this.shouldCheckUpgrade(manifestUrl)) {
      return;
    }
    this.lastUpgradeCheck = { manifestUrl, at: Date.now() };
    this.upgradeCheckInFlight = true;
    void this.provisioner
      .ensureBinary(manifestUrl, (update) => {
        if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
          return;
        }
        this.provisionStatus = {
          ...update,
          version: update.version ?? existingBinary.version,
          binaryPath: update.binaryPath ?? existingBinary.path,
          error: update.error ? this.redact(update.error) : null,
        };
      })
      .then(async (resolved) => {
        if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
          return;
        }
        this.provisionStatus = {
          state: "ready",
          progressPercent: 100,
          version: resolved.version,
          binaryPath: resolved.path,
          error: null,
        };
        if (!resolved.upgraded) return;
        await this.runSerialized(async () => {
          if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
            return;
          }
          if (this.supervisor.snapshot().mode !== "managed") return;
          await this.supervisor.stop();
          if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
            return;
          }
          await this.supervisor.ensureRunning(
            {
              binaryPath: resolved.path,
              configPath: this.store.piLinkConfigPath,
              machineId: config.machine_id,
            },
            { passive: false },
          );
        });
      })
      .catch((error) => {
        if (this.closed || this.revoked || lifeEpoch !== this.lifecycleEpoch || recEpoch !== this.reconcileEpoch) {
          return;
        }
        this.provisionStatus = {
          state: "error",
          progressPercent: null,
          version: this.provisionStatus.version ?? existingBinary.version,
          binaryPath: existingBinary.path,
          error: this.redact(error instanceof Error ? error.message : String(error)),
        };
      })
      .finally(() => {
        this.upgradeCheckInFlight = false;
      });
  }
}

export function createHubPlugin(options?: HubPluginOptions): ServerPlugin {
  const controller = new HubPluginController(options);
  return {
    metadata,
    routes: HUB_ACTIONS.map((action) => `${HUB_ROUTE_PREFIX}/${action}`),
    nonBlockingRoutes: [`${HUB_ROUTE_PREFIX}/status`],
    handle: (context) => controller.handle(context),
    disable: () => controller.disable(),
    close: () => controller.close(),
  };
}
