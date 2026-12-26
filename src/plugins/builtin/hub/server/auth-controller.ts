import { createPrivateKey, createPublicKey, randomBytes } from "node:crypto";
import { rm } from "node:fs/promises";
import { hostname as osHostname } from "node:os";
import { openWebPage } from "#shared/network/open-web-page.mjs";
import {
  DEFAULT_HUB_URL,
  type HubCapabilityView,
  type HubLoginStartView,
  type HubMachineView,
  type HubUserView,
} from "../contract/types.ts";
import type { HubState, HubStateStore, PiLinkConfig } from "./state-store.ts";

// RFC 8410 ASN.1 DER prefixes for raw 32-byte Ed25519 keys.
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const HEX_32_BYTES_RE = /^[0-9a-fA-F]{64}$/;
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const MAX_TRANSIENT_POLL_ERRORS = 5;

export class HubAuthConflictError extends Error {
  constructor(message = "A Pi Hub login flow is already in progress") {
    super(message);
    this.name = "HubAuthConflictError";
  }
}

export function deriveIrohEd25519PublicKeyHex(secretKeyHex: string): string {
  if (typeof secretKeyHex !== "string" || !HEX_32_BYTES_RE.test(secretKeyHex)) {
    throw new Error("Ed25519 secret key must be a 64-character hex string (32 bytes)");
  }
  const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(secretKeyHex, "hex")]);
  const privateKey = createPrivateKey({ key: pkcs8, format: "der", type: "pkcs8" });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  if (spki.length !== ED25519_SPKI_PREFIX.length + 32 || !spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    throw new Error("Unexpected Ed25519 SPKI output format");
  }
  return spki.subarray(ED25519_SPKI_PREFIX.length).toString("hex");
}

export function generateIrohEd25519Keypair(): { secretKeyHex: string; publicKeyHex: string } {
  const secretKeyHex = randomBytes(32).toString("hex");
  return {
    secretKeyHex,
    publicKeyHex: deriveIrohEd25519PublicKeyHex(secretKeyHex),
  };
}

function isAllowedHubOrigin(parsed: URL): boolean {
  if (parsed.username || parsed.password) return false;
  if (parsed.protocol === "https:") return true;
  return parsed.protocol === "http:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
}

export function validateHubUrl(raw: string): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new Error("Invalid Hub URL: value must be a non-empty string");
  }
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new Error(`Invalid Hub URL: ${raw}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("Invalid Hub URL: embedded credentials are not allowed");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Invalid Hub URL: query parameters and fragments are not allowed");
  }
  if (!isAllowedHubOrigin(parsed)) {
    throw new Error("Hub URL must use https:// (or http://127.0.0.1 / http://localhost for local development)");
  }
  return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
}

function validateVerificationUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Hub returned an invalid verification_url");
  }
  if (!isAllowedHubOrigin(parsed)) {
    throw new Error("Hub returned an unsafe verification_url protocol or host");
  }
  return parsed.toString();
}

function mapOsForHub(platform: NodeJS.Platform): string {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return platform;
}

function mapArchForHub(arch: string): string {
  if (arch === "arm64") return "aarch64";
  if (arch === "x64") return "x86_64";
  return arch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapUserDto(raw: unknown): HubUserView {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.email !== "string" || typeof raw.plan_tier !== "string" || typeof raw.created_at !== "string") {
    throw new Error("Invalid user payload from Pi Hub");
  }
  return {
    id: raw.id,
    email: raw.email,
    displayName: typeof raw.display_name === "string" ? raw.display_name : null,
    planTier: raw.plan_tier,
    createdAt: raw.created_at,
  };
}

function mapCapabilitiesDto(raw: unknown): HubCapabilityView | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw) || !isRecord(raw.remote_link) || !isRecord(raw.model_gateway)) {
    throw new Error("Invalid capabilities payload from Pi Hub");
  }
  if (typeof raw.remote_link.enabled !== "boolean" || typeof raw.remote_link.download_manifest_url !== "string") {
    throw new Error("Invalid remote_link capability payload from Pi Hub");
  }
  if (typeof raw.model_gateway.enabled !== "boolean") {
    throw new Error("Invalid model_gateway capability payload from Pi Hub");
  }
  return {
    remoteLink: {
      enabled: raw.remote_link.enabled,
      downloadManifestUrl: raw.remote_link.download_manifest_url,
    },
    modelGateway: {
      enabled: raw.model_gateway.enabled,
      baseUrl: typeof raw.model_gateway.base_url === "string" ? raw.model_gateway.base_url : null,
    },
  };
}

function mapMachineDto(raw: unknown, currentMachineId: string): HubMachineView {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.name !== "string" || typeof raw.os !== "string" || typeof raw.arch !== "string") {
    throw new Error("Invalid machine payload from Pi Hub");
  }
  return {
    id: raw.id,
    name: raw.name,
    os: raw.os,
    arch: raw.arch,
    hostname: typeof raw.hostname === "string" ? raw.hostname : null,
    irohNodeId: typeof raw.iroh_node_id === "string" ? raw.iroh_node_id : null,
    online: raw.online === true,
    piWebappRunning: raw.pi_webapp_running === true,
    piWebappVersion: typeof raw.pi_webapp_version === "string" ? raw.pi_webapp_version : null,
    lastSeenAt: typeof raw.last_seen_at === "string" ? raw.last_seen_at : null,
    revokedAt: typeof raw.revoked_at === "string" ? raw.revoked_at : null,
    tags: Array.isArray(raw.tags) ? raw.tags.filter((tag): tag is string => typeof tag === "string") : [],
    isCurrent: raw.id === currentMachineId,
  };
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(new DOMException("Aborted", "AbortError"));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface PendingLogin {
  view: HubLoginStartView;
  deviceCode: string;
  secretKeyHex: string;
  publicKeyHex: string;
  hubUrl: string;
  machineName: string;
  intervalMs: number;
  expiresAtMs: number;
  abortController: AbortController;
}

export type HubRefreshResult =
  | {
      kind: "ok";
      user: HubUserView;
      hubTicketPublicKey: string;
      relayUrls: string[];
      capabilities: HubCapabilityView | null;
      machines: HubMachineView[];
      syncedAt: string;
    }
  | { kind: "revoked"; error: string }
  | { kind: "error"; error: string };

export interface HubAuthControllerOptions {
  store: HubStateStore;
  fetchImpl?: typeof fetch;
  openBrowser?: (url: string) => Promise<boolean>;
  defaultHubUrl?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  hostname?: () => string;
  requestTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  onAuthenticated?: (result: { state: HubState; config: PiLinkConfig }) => void;
  onError?: (error: string) => void;
}

export class HubAuthController {
  private readonly store: HubStateStore;
  private readonly fetchImpl: typeof fetch;
  private readonly openBrowser: (url: string) => Promise<boolean>;
  private readonly defaultHubUrl: string;
  private readonly platform: NodeJS.Platform;
  private readonly arch: string;
  private readonly hostname: () => string;
  private readonly requestTimeoutMs: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly onAuthenticated?: (result: { state: HubState; config: PiLinkConfig }) => void;
  private readonly onError?: (error: string) => void;

  private starting = false;
  private startAbortController: AbortController | null = null;
  private pending: PendingLogin | null = null;

  constructor(options: HubAuthControllerOptions) {
    this.store = options.store;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.openBrowser = options.openBrowser ?? ((url) => openWebPage(url));
    this.defaultHubUrl = options.defaultHubUrl ?? DEFAULT_HUB_URL;
    this.platform = options.platform ?? process.platform;
    this.arch = options.arch ?? process.arch;
    this.hostname = options.hostname ?? osHostname;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? defaultSleep;
    this.onAuthenticated = options.onAuthenticated;
    this.onError = options.onError;
  }

  getPendingLogin(): HubLoginStartView | null {
    return this.pending ? this.pending.view : null;
  }

  cancelLogin(): void {
    if (this.startAbortController) {
      this.startAbortController.abort();
      this.startAbortController = null;
    }
    if (this.pending) {
      const current = this.pending;
      this.pending = null;
      current.abortController.abort();
    }
  }

  async startLogin(options: { hubUrl?: string; machineName?: string } = {}): Promise<HubLoginStartView> {
    if (this.starting || this.pending) {
      throw new HubAuthConflictError();
    }
    this.starting = true;
    const startController = new AbortController();
    this.startAbortController = startController;

    try {
      const hubUrl = validateHubUrl(options.hubUrl ?? this.defaultHubUrl);
      const machineName = (options.machineName?.trim() || this.hostname() || "pi-webapp").slice(0, 120);
      const keypair = generateIrohEd25519Keypair();

      const response = await this.fetchImpl(`${hubUrl}/api/v1/device-bind/start`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: machineName,
          os: mapOsForHub(this.platform),
          arch: mapArchForHub(this.arch),
          iroh_node_id: keypair.publicKeyHex,
        }),
        signal: AbortSignal.any([startController.signal, AbortSignal.timeout(this.requestTimeoutMs)]),
      });
      if (!response.ok) {
        throw new Error(`Pi Hub device binding start failed (HTTP ${response.status})`);
      }
      const payload = await response.json();
      if (
        !isRecord(payload) ||
        typeof payload.device_code !== "string" ||
        typeof payload.user_code !== "string" ||
        typeof payload.verification_url !== "string" ||
        typeof payload.expires_in_secs !== "number" ||
        typeof payload.interval_secs !== "number"
      ) {
        throw new Error("Invalid device-bind/start response from Pi Hub");
      }
      const verificationUrl = validateVerificationUrl(payload.verification_url);
      if (startController.signal.aborted) {
        throw new Error("Pi Hub login flow was cancelled");
      }
      const browserOpened = await this.openBrowser(verificationUrl).catch(() => false);
      if (startController.signal.aborted) {
        throw new Error("Pi Hub login flow was cancelled");
      }

      const intervalSecs = Math.max(1, Math.floor(payload.interval_secs));
      const expiresAtMs = this.now() + Math.max(1, payload.expires_in_secs) * 1000;
      const view: HubLoginStartView = {
        userCode: payload.user_code,
        verificationUrl,
        expiresAt: new Date(expiresAtMs).toISOString(),
        intervalSecs,
        machineName,
        hubUrl,
        browserOpened,
      };
      const pending: PendingLogin = {
        view,
        deviceCode: payload.device_code,
        secretKeyHex: keypair.secretKeyHex,
        publicKeyHex: keypair.publicKeyHex,
        hubUrl,
        machineName,
        intervalMs: intervalSecs * 1000,
        expiresAtMs,
        abortController: new AbortController(),
      };
      this.pending = pending;
      void this.runPollLoop(pending);
      return view;
    } finally {
      if (this.startAbortController === startController) {
        this.startAbortController = null;
      }
      this.starting = false;
    }
  }

  async importCliConfig(): Promise<{ ok: true; state: HubState; config: PiLinkConfig } | { ok: false; error: string }> {
    const readResult = await this.store.readPiLinkConfig();
    if (!readResult.ok) return { ok: false, error: readResult.error };
    if (!readResult.value) return { ok: false, error: "No existing pi-link CLI configuration found." };

    const config = readResult.value;
    let hubUrl: string;
    let irohNodeId: string;
    try {
      hubUrl = validateHubUrl(config.hub_url);
      irohNodeId = deriveIrohEd25519PublicKeyHex(config.iroh_secret_key_hex);
    } catch (error) {
      return { ok: false, error: `Invalid pi-link CLI configuration: ${errorMessage(error)}` };
    }

    const state: HubState = {
      hubUrl,
      configOwnership: "imported",
      user: null,
      capabilities: null,
      irohNodeId,
      autoStartRemoteLink: true,
      diagnosticsEnabled: true,
      lastSyncedAt: null,
    };
    await this.store.writeHubState(state);
    return { ok: true, state, config };
  }

  async refreshAccount(deviceConfig: PiLinkConfig): Promise<HubRefreshResult> {
    try {
      const hubUrl = validateHubUrl(deviceConfig.hub_url);
      const headers = { authorization: `Device ${deviceConfig.device_token}` };
      const signal = AbortSignal.timeout(this.requestTimeoutMs);
      const [meRes, machinesRes] = await Promise.all([
        this.fetchImpl(`${hubUrl}/api/v1/me`, { method: "GET", headers, signal }),
        this.fetchImpl(`${hubUrl}/api/v1/machines`, { method: "GET", headers, signal }),
      ]);
      if (meRes.status === 401 || machinesRes.status === 401) {
        return { kind: "revoked", error: "This device has been revoked or its token is no longer valid." };
      }
      if (!meRes.ok) {
        return { kind: "error", error: `Failed to fetch Pi Hub account (HTTP ${meRes.status}).` };
      }
      if (!machinesRes.ok) {
        return { kind: "error", error: `Failed to fetch Pi Hub machines (HTTP ${machinesRes.status}).` };
      }
      const meBody = await meRes.json();
      const machinesBody = await machinesRes.json();
      if (!isRecord(meBody) || typeof meBody.hub_ticket_public_key !== "string" || !Array.isArray(meBody.relay_urls)) {
        return { kind: "error", error: "Invalid /api/v1/me response from Pi Hub." };
      }
      if (!Array.isArray(machinesBody)) {
        return { kind: "error", error: "Invalid /api/v1/machines response from Pi Hub." };
      }
      return {
        kind: "ok",
        user: mapUserDto(meBody.user),
        hubTicketPublicKey: meBody.hub_ticket_public_key,
        relayUrls: meBody.relay_urls.filter((url): url is string => typeof url === "string"),
        capabilities: mapCapabilitiesDto(meBody.capabilities),
        machines: machinesBody.map((entry) => mapMachineDto(entry, deviceConfig.machine_id)),
        syncedAt: new Date(this.now()).toISOString(),
      };
    } catch (error) {
      return { kind: "error", error: `Failed to reach Pi Hub: ${errorMessage(error)}` };
    }
  }

  private async runPollLoop(pending: PendingLogin): Promise<void> {
    let transientErrors = 0;
    try {
      while (!pending.abortController.signal.aborted && this.now() < pending.expiresAtMs) {
        await this.sleep(pending.intervalMs, pending.abortController.signal);
        if (pending.abortController.signal.aborted) return;

        let response: Response;
        try {
          response = await this.fetchImpl(`${pending.hubUrl}/api/v1/device-bind/poll`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ device_code: pending.deviceCode }),
            signal: AbortSignal.any([pending.abortController.signal, AbortSignal.timeout(this.requestTimeoutMs)]),
          });
        } catch (error) {
          if (pending.abortController.signal.aborted) return;
          transientErrors += 1;
          if (transientErrors >= MAX_TRANSIENT_POLL_ERRORS) {
            this.failPending(pending, `Device binding poll failed: ${errorMessage(error)}`);
            return;
          }
          continue;
        }

        if (response.status >= 500 || response.status === 429) {
          transientErrors += 1;
          if (transientErrors >= MAX_TRANSIENT_POLL_ERRORS) {
            this.failPending(pending, `Pi Hub returned HTTP ${response.status} while polling device binding.`);
            return;
          }
          continue;
        }
        if (!response.ok) {
          this.failPending(pending, `Pi Hub device binding poll failed (HTTP ${response.status}).`);
          return;
        }

        transientErrors = 0;
        const payload = await response.json();
        if (!isRecord(payload) || typeof payload.status !== "string") {
          this.failPending(pending, "Invalid device-bind/poll response from Pi Hub.");
          return;
        }
        if (payload.status === "pending") continue;
        if (payload.status === "expired") {
          this.failPending(pending, "Device binding code expired. Please sign in again.");
          return;
        }
        if (payload.status === "approved") {
          if (
            typeof payload.machine_id !== "string" ||
            typeof payload.user_id !== "string" ||
            typeof payload.machine_name !== "string" ||
            typeof payload.device_token !== "string" ||
            typeof payload.hub_ticket_public_key !== "string" ||
            !Array.isArray(payload.relay_urls)
          ) {
            this.failPending(pending, "Invalid approved device-bind/poll response from Pi Hub.");
            return;
          }
          if (this.isPendingCancelled(pending)) return;

          const config: PiLinkConfig = {
            hub_url: pending.hubUrl,
            machine_id: payload.machine_id,
            user_id: payload.user_id,
            machine_name: payload.machine_name,
            device_token: payload.device_token,
            iroh_secret_key_hex: pending.secretKeyHex,
            hub_ticket_public_key: payload.hub_ticket_public_key,
            relay_urls: payload.relay_urls.filter((url): url is string => typeof url === "string"),
            auto_start_pi_webapp: false,
            pi_webapp_start_cmd: null,
            agent_dir: null,
          };
          const state: HubState = {
            hubUrl: pending.hubUrl,
            configOwnership: "managed",
            user: payload.user ? mapUserDto(payload.user) : null,
            capabilities: mapCapabilitiesDto(payload.capabilities),
            irohNodeId: pending.publicKeyHex,
            autoStartRemoteLink: true,
            diagnosticsEnabled: true,
            lastSyncedAt: new Date(this.now()).toISOString(),
          };

          const existingConfig = await this.store.readPiLinkConfig();
          const hadPriorPiLinkConfig = !existingConfig.ok || existingConfig.value !== null;
          if (this.isPendingCancelled(pending)) return;

          await this.store.writePiLinkConfig(config);
          if (this.isPendingCancelled(pending)) {
            await this.cleanupCancelledConfig(config, hadPriorPiLinkConfig);
            return;
          }

          await this.store.writeHubState(state);
          if (this.isPendingCancelled(pending)) {
            await this.cleanupCancelledState(pending.publicKeyHex);
            await this.cleanupCancelledConfig(config, hadPriorPiLinkConfig);
            return;
          }

          this.pending = null;
          this.onAuthenticated?.({ state, config });
          return;
        }
        this.failPending(pending, `Unexpected device-bind/poll status: ${payload.status}`);
        return;
      }

      if (!this.isPendingCancelled(pending)) {
        this.failPending(pending, "Device binding code expired. Please sign in again.");
      }
    } catch (error) {
      if (this.isPendingCancelled(pending)) return;
      this.failPending(pending, `Device binding failed: ${errorMessage(error)}`);
    }
  }

  private isPendingCancelled(pending: PendingLogin): boolean {
    return pending.abortController.signal.aborted || this.pending !== pending;
  }

  private async cleanupCancelledConfig(config: PiLinkConfig, hadPriorPiLinkConfig: boolean): Promise<void> {
    if (hadPriorPiLinkConfig) return;
    const current = await this.store.readPiLinkConfig();
    if (
      current.ok &&
      current.value?.device_token === config.device_token &&
      current.value?.iroh_secret_key_hex === config.iroh_secret_key_hex
    ) {
      await rm(this.store.piLinkConfigPath, { force: true }).catch(() => {});
    }
  }

  private async cleanupCancelledState(irohNodeId: string): Promise<void> {
    const current = await this.store.readHubState();
    if (
      current.ok &&
      current.value?.configOwnership === "managed" &&
      current.value?.irohNodeId === irohNodeId
    ) {
      await rm(this.store.hubStatePath, { force: true }).catch(() => {});
    }
  }

  private failPending(pending: PendingLogin, message: string): void {
    if (this.pending === pending) this.pending = null;
    this.onError?.(message);
  }
}
