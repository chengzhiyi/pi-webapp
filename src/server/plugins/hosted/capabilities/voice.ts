import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { VOICE_REALTIME_WS_PATH, type VoiceRelayTarget } from "#server/transport/voice-ws-relay.ts";
import { environmentFetch } from "#shared/network/http-transport.mjs";
import {
  isHostedVoiceRealtimeInput,
  isHostedVoiceSynthesizeInput,
  isHostedVoiceTranscribeInput,
  type HostedVoiceCapabilitiesResult,
  type HostedVoiceProviderId,
  type HostedVoiceProviderStatus,
  type HostedVoiceRealtimeInput,
  type HostedVoiceRealtimeResult,
  type HostedVoiceSynthesizeInput,
  type HostedVoiceSynthesizeResult,
  type HostedVoiceTranscribeInput,
  type HostedVoiceTranscribeResult,
} from "#contracts/voice-companion.ts";
import { HostedPluginError } from "../runtime/errors.ts";

const execFileAsync = promisify(execFile);

export interface GcloudAdcCredentials {
  accessToken: string;
  projectId: string;
}

export interface VoiceModelRuntimeAuth {
  hasConfiguredAuth(providerId: string): boolean;
  isUsingOAuth(providerId: string): boolean;
  checkAuth?(providerId: string): Promise<{ type?: "api_key" | "oauth"; source?: string } | undefined>;
  getAuth(providerId: string): Promise<{ auth?: { apiKey?: string } } | undefined>;
}

export interface VoiceBrokerOptions {
  /** Lazily resolves Pi's ModelRuntime without exposing raw credentials to plugins. */
  getModelRuntime(): Promise<VoiceModelRuntimeAuth | null>;
  fetch?: typeof fetch;
  now?: () => number;
  /** Optional Google Cloud ADC credential resolver for fast Cloud WaveNet/Chirp3-HD TTS. */
  resolveGcloudAdc?: () => Promise<GcloudAdcCredentials | null>;
  /** Loopback HTTP origin of the local bridge (e.g. `http://127.0.0.1:4567`) for zero-key WS relay. */
  getLoopbackOrigin?: () => string | null;
  timeoutMs?: number;
}

const BILLING_COOLDOWN_MS = 5 * 60 * 1000;
const RELAY_TICKET_TTL_MS = 60 * 1000;
const MAX_AUDIO_DECODED_BYTES = 8 * 1024 * 1024;
const GOOGLE_LIVE_CONSTRAINED_WS = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained";
const GOOGLE_LIVE_DIRECT_WS = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";
const VERTEX_LIVE_WS = "wss://us-central1-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent";
const DEFAULT_GOOGLE_LIVE_MODEL = "models/gemini-3.1-flash-live-preview";
const DEFAULT_VERTEX_LIVE_MODEL = "publishers/google/models/gemini-live-2.5-flash-native-audio";
const DEFAULT_OPENAI_REALTIME_MODEL = "gpt-4o-realtime-preview";

function redactSecret(text: string, secrets: readonly (string | undefined)[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 6) out = out.split(secret).join("[redacted]");
  }
  return out.slice(0, 240);
}

function isBillingDepletedMessage(status: number, body: string): boolean {
  return status === 402 || /prepayment credits are depleted|insufficient_balance|insufficient_quota|spend[\s_-]*cap|billing/i.test(body);
}

const NON_SPEECH_PLACEHOLDER_PATTERN = /^(?:[\[\(<]?\s*(?:silence|silent|no[\s_-]*speech|inaudible|unintelligible|noise|background[\s_-]*noise|music|blank[\s_-]*audio|empty|none)\s*[\]\)>]?|""|''|\.{2,3})$/i;

function normalizeSttTranscript(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || NON_SPEECH_PLACEHOLDER_PATTERN.test(trimmed)) return "";
  return trimmed;
}

/**
 * Checks whether a full PCM16 WAV buffer is effectively silent / low ambient noise only,
 * preventing generative STT models (e.g. Gemini) from hallucinating phrases on silence.
 * Returns false for non-WAV or truncated headers so callers fall through normally.
 */
function isNearSilentPcm16Wav(buf: Buffer): boolean {
  if (buf.length < 44) return false;
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") return false;
  let offset = 12;
  let audioFormat = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    if (id === "fmt " && chunkStart + 16 <= buf.length) {
      audioFormat = buf.readUInt16LE(chunkStart);
      bitsPerSample = buf.readUInt16LE(chunkStart + 14);
    } else if (id === "data") {
      dataStart = chunkStart;
      dataSize = Math.min(size, buf.length - chunkStart);
      break;
    }
    offset = chunkStart + size + (size & 1);
  }
  if (audioFormat !== 1 || bitsPerSample !== 16 || dataStart < 0 || dataSize < 1600) return false;
  const samples = Math.floor(dataSize / 2);
  let sumSq = 0;
  let peak = 0;
  let activeSamples = 0;
  for (let i = 0; i < samples; i++) {
    const v = Math.abs(buf.readInt16LE(dataStart + i * 2)) / 32768;
    sumSq += v * v;
    if (v > peak) peak = v;
    if (v >= 0.008) activeSamples++;
  }
  const rms = Math.sqrt(sumSq / samples);
  return (rms < 0.004 && peak < 0.025) || activeSamples < 160;
}

async function defaultResolveGcloudAdc(): Promise<GcloudAdcCredentials | null> {
  try {
    const [{ stdout: tokenOut }, { stdout: projectOut }] = await Promise.all([
      execFileAsync("gcloud", ["auth", "application-default", "print-access-token"], { timeout: 4_000 }),
      execFileAsync("gcloud", ["config", "get-value", "project"], { timeout: 4_000 }),
    ]);
    const accessToken = tokenOut.trim();
    const projectId = projectOut.trim();
    if (!accessToken || !projectId || projectId === "(unset)") return null;
    return { accessToken, projectId };
  } catch {
    return null;
  }
}

/**
 * Host-owned voice broker for hosted plugins declaring `voice.broker`.
 * Reuses credentials already configured in `pi-webapp`'s `ModelRuntime` without ever
 * disclosing raw API keys to plugin processes.
 */
export class VoiceBrokerService {
  private readonly options: VoiceBrokerOptions;
  private readonly billingDepletedUntil = new Map<HostedVoiceProviderId, number>();
  private readonly relayTickets = new Map<string, { target: VoiceRelayTarget; expiresAt: number }>();
  private cachedAdc: { value: GcloudAdcCredentials | null; expiresAt: number } | null = null;

  constructor(options: VoiceBrokerOptions) {
    this.options = options;
  }

  /** Consumes a single-use loopback WS relay ticket; expired or replayed tickets return null. */
  consumeRelayTicket(ticket: string): VoiceRelayTarget | null {
    const now = this.now();
    for (const [k, v] of this.relayTickets) {
      if (now >= v.expiresAt) this.relayTickets.delete(k);
    }
    const entry = this.relayTickets.get(ticket);
    if (!entry) return null;
    this.relayTickets.delete(ticket);
    return now < entry.expiresAt ? entry.target : null;
  }

  private mintRelayTicket(target: VoiceRelayTarget): { ticket: string; expiresAt: string } {
    const ticket = `rt_${randomBytes(24).toString("base64url")}`;
    const expiresAtMs = this.now() + RELAY_TICKET_TTL_MS;
    this.relayTickets.set(ticket, { target, expiresAt: expiresAtMs });
    return { ticket, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private fetchFn(): typeof fetch {
    return this.options.fetch ?? environmentFetch;
  }

  private timeoutMs(): number {
    return this.options.timeoutMs ?? 20_000;
  }

  private isBillingDepleted(provider: HostedVoiceProviderId): boolean {
    const until = this.billingDepletedUntil.get(provider);
    if (!until) return false;
    if (this.now() >= until) {
      this.billingDepletedUntil.delete(provider);
      return false;
    }
    return true;
  }

  private markBillingDepleted(provider: HostedVoiceProviderId): void {
    this.billingDepletedUntil.set(provider, this.now() + BILLING_COOLDOWN_MS);
  }

  private async getAdc(): Promise<GcloudAdcCredentials | null> {
    const now = this.now();
    if (this.cachedAdc && now < this.cachedAdc.expiresAt) return this.cachedAdc.value;
    const resolver = this.options.resolveGcloudAdc ?? defaultResolveGcloudAdc;
    const value = await resolver().catch(() => null);
    this.cachedAdc = { value, expiresAt: now + (value ? 10 * 60 * 1000 : 60 * 1000) };
    return value;
  }

  private async resolveApiKey(provider: "google" | "google-vertex" | "openai" | "groq"): Promise<string | null> {
    const runtime = await this.options.getModelRuntime();
    if (!runtime) return null;
    const result = await runtime.getAuth(provider).catch(() => undefined);
    const key = typeof result?.auth?.apiKey === "string" ? result.auth.apiKey.trim() : "";
    return key || null;
  }

  async capabilities(): Promise<HostedVoiceCapabilitiesResult> {
    const runtime = await this.options.getModelRuntime();
    const providers: HostedVoiceProviderStatus[] = [];

    const checkApiProvider = async (
      id: "google" | "google-vertex" | "openai" | "groq",
      caps: { realtime: boolean; tts: boolean; stt: boolean; models: string[] },
      oauthFallbackProvider?: string,
    ): Promise<HostedVoiceProviderStatus> => {
      if (this.isBillingDepleted(id)) {
        return { provider: id, authState: "billing_depleted", ...caps, reason: "Provider billing credits depleted; fallback recommended" };
      }
      if (!runtime) {
        return { provider: id, authState: "unconfigured", ...caps };
      }
      const checked = await runtime.checkAuth?.(id).catch(() => undefined);
      const configured = checked !== undefined || runtime.hasConfiguredAuth(id);
      if (configured) {
        const oauth = checked ? checked.type === "oauth" : runtime.isUsingOAuth(id);
        if (oauth) {
          return { provider: id, authState: "oauth_unsupported", realtime: false, tts: false, stt: false, reason: "Subscription OAuth does not grant standalone voice API access" };
        }
        return { provider: id, authState: "ready", ...caps };
      }
      if (oauthFallbackProvider) {
        const fallbackChecked = await runtime.checkAuth?.(oauthFallbackProvider).catch(() => undefined);
        if (fallbackChecked !== undefined || runtime.hasConfiguredAuth(oauthFallbackProvider)) {
          return { provider: id, authState: "oauth_unsupported", realtime: false, tts: false, stt: false, reason: `${oauthFallbackProvider} OAuth is active for chat/tools but does not grant voice API access` };
        }
      }
      return { provider: id, authState: "unconfigured", ...caps };
    };

    providers.push(await checkApiProvider("google", {
      realtime: true,
      tts: false,
      stt: true,
      models: [DEFAULT_GOOGLE_LIVE_MODEL, "models/gemini-2.5-flash-native-audio-latest"],
    }));
    providers.push(await checkApiProvider("google-vertex", {
      realtime: true,
      tts: false,
      stt: true,
      models: [DEFAULT_VERTEX_LIVE_MODEL, "gemini-3-flash-preview"],
    }));
    providers.push(await checkApiProvider("openai", {
      realtime: true,
      tts: true,
      stt: true,
      models: [DEFAULT_OPENAI_REALTIME_MODEL, "gpt-4o-mini-tts", "gpt-4o-mini-transcribe"],
    }, "openai-codex"));
    providers.push(await checkApiProvider("groq", {
      realtime: false,
      tts: false,
      stt: true,
      models: ["whisper-large-v3-turbo"],
    }));

    const adc = await this.getAdc();
    providers.push({
      provider: "google-cloud-tts",
      authState: adc ? "ready" : "unconfigured",
      realtime: false,
      tts: Boolean(adc),
      stt: false,
      ...(adc ? { models: ["cmn-CN-Wavenet-A", "cmn-CN-Chirp3-HD-Puck"] } : {}),
    });

    providers.push({
      provider: "local",
      authState: "ready",
      realtime: false,
      tts: true,
      stt: false,
      reason: "Browser Web Speech / local offline fallback",
    });

    const hasRealtime = providers.some(p => p.authState === "ready" && p.realtime);
    const hasStreaming = providers.some(p => p.provider !== "local" && p.authState === "ready" && (p.tts || p.stt));
    const recommendedTrack = hasRealtime ? "realtime" : hasStreaming ? "streaming" : "local";

    return { recommendedTrack, providers };
  }

  async mintRealtimeSession(raw: unknown): Promise<HostedVoiceRealtimeResult> {
    if (!isHostedVoiceRealtimeInput(raw)) {
      throw new HostedPluginError("invalid_input", "Invalid realtime voice session request");
    }
    const input: HostedVoiceRealtimeInput = raw ?? {};
    const caps = await this.capabilities();
    const realtimeOrder: ReadonlyArray<"google" | "google-vertex" | "openai"> = ["google", "google-vertex", "openai"];
    const candidates: Array<"google" | "google-vertex" | "openai"> = input.provider
      ? [input.provider]
      : realtimeOrder.filter(id => caps.providers.some(p => p.provider === id && p.authState === "ready" && p.realtime));
    if (!candidates.length) {
      throw new HostedPluginError("voice_unavailable", "No realtime-capable voice provider is currently ready", { status: 412 });
    }

    let lastError: unknown = null;
    for (const provider of candidates) {
      try {
        return await this.mintSingleRealtimeSession(provider, input);
      } catch (err) {
        lastError = err;
        if (input.provider) throw err;
      }
    }
    throw lastError ?? new HostedPluginError("voice_unavailable", "No realtime-capable voice provider is currently ready", { status: 412 });
  }

  private async mintSingleRealtimeSession(
    provider: "google" | "google-vertex" | "openai",
    input: HostedVoiceRealtimeInput,
  ): Promise<HostedVoiceRealtimeResult> {
    if (this.isBillingDepleted(provider)) {
      throw new HostedPluginError("voice_billing_depleted", `${provider} billing credits are depleted`, { status: 402 });
    }

    const apiKey = await this.resolveApiKey(provider);
    if (!apiKey) {
      throw new HostedPluginError("voice_auth_unavailable", `No API key configured for ${provider}`, { status: 412 });
    }

    if (provider === "google-vertex") {
      const loopbackOrigin = this.options.getLoopbackOrigin?.();
      if (!loopbackOrigin) {
        throw new HostedPluginError("voice_unavailable", "Local loopback WebSocket relay origin is unavailable", { status: 503 });
      }
      const wsOrigin = loopbackOrigin.replace(/^http:\/\//, "ws://");
      const { ticket, expiresAt } = this.mintRelayTicket({
        upstreamUrl: `${VERTEX_LIVE_WS}?key=${encodeURIComponent(apiKey)}`,
      });
      return {
        provider: "google-vertex",
        transport: "websocket",
        url: `${wsOrigin}${VOICE_REALTIME_WS_PATH}`,
        token: ticket,
        authQueryParam: "ticket",
        model: input.model ?? DEFAULT_VERTEX_LIVE_MODEL,
        expiresAt,
      };
    }

    if (provider === "google") {
      // Prefer local loopback WS relay when available: eliminates extra auth_tokens HTTP round-trip
      // and routes wss:// through Node's env-proxy transport while keeping raw API keys server-side.
      const loopbackOrigin = this.options.getLoopbackOrigin?.();
      if (loopbackOrigin) {
        const wsOrigin = loopbackOrigin.replace(/^http:\/\//, "ws://");
        const { ticket, expiresAt } = this.mintRelayTicket({
          upstreamUrl: `${GOOGLE_LIVE_DIRECT_WS}?key=${encodeURIComponent(apiKey)}`,
        });
        return {
          provider: "google",
          transport: "websocket",
          url: `${wsOrigin}${VOICE_REALTIME_WS_PATH}`,
          token: ticket,
          authQueryParam: "ticket",
          model: input.model ?? DEFAULT_GOOGLE_LIVE_MODEL,
          expiresAt,
        };
      }
      const expireAt = new Date(this.now() + 30 * 60 * 1000).toISOString();
      const newSessionExpireAt = new Date(this.now() + 2 * 60 * 1000).toISOString();
      const response = await this.fetchFn()(`https://generativelanguage.googleapis.com/v1alpha/auth_tokens?key=${encodeURIComponent(apiKey)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uses: 1, expireTime: expireAt, newSessionExpireTime: newSessionExpireAt }),
        signal: AbortSignal.timeout(this.timeoutMs()),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        if (isBillingDepletedMessage(response.status, body)) {
          this.markBillingDepleted("google");
          throw new HostedPluginError("voice_billing_depleted", "Google AI Studio credits are depleted", { status: 402 });
        }
        if (response.status === 401 || response.status === 403) {
          throw new HostedPluginError("voice_auth_unavailable", "Google API key rejected for realtime token minting", { status: 401 });
        }
        if (response.status === 429) {
          throw new HostedPluginError("voice_rate_limited", "Google realtime token minting rate limited", { status: 429 });
        }
        throw new HostedPluginError("voice_upstream_error", `Google token mint failed (${response.status}): ${redactSecret(body, [apiKey])}`, { status: 502 });
      }
      const data = await response.json() as { name?: string };
      if (!data.name) throw new HostedPluginError("voice_upstream_error", "Google ephemeral token response missing token name", { status: 502 });
      return {
        provider: "google",
        transport: "websocket",
        url: GOOGLE_LIVE_CONSTRAINED_WS,
        token: data.name,
        authQueryParam: "access_token",
        model: input.model ?? DEFAULT_GOOGLE_LIVE_MODEL,
        expiresAt: expireAt,
      };
    }

    // OpenAI Realtime ephemeral client_secret for WebRTC
    const model = input.model ?? DEFAULT_OPENAI_REALTIME_MODEL;
    const response = await this.fetchFn()("https://api.openai.com/v1/realtime/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        ...(input.voice ? { voice: input.voice } : {}),
        ...(input.instructions ? { instructions: input.instructions } : {}),
      }),
      signal: AbortSignal.timeout(this.timeoutMs()),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      if (isBillingDepletedMessage(response.status, body)) {
        this.markBillingDepleted("openai");
        throw new HostedPluginError("voice_billing_depleted", "OpenAI billing credits are depleted", { status: 402 });
      }
      if (response.status === 401 || response.status === 403) {
        throw new HostedPluginError("voice_auth_unavailable", "OpenAI API key rejected for realtime session", { status: 401 });
      }
      if (response.status === 429) {
        throw new HostedPluginError("voice_rate_limited", "OpenAI realtime session rate limited", { status: 429 });
      }
      throw new HostedPluginError("voice_upstream_error", `OpenAI realtime session failed (${response.status}): ${redactSecret(body, [apiKey])}`, { status: 502 });
    }
    const data = await response.json() as { client_secret?: { value?: string; expires_at?: number } };
    const token = data.client_secret?.value;
    if (!token) throw new HostedPluginError("voice_upstream_error", "OpenAI realtime response missing client_secret", { status: 502 });
    const expiresAt = data.client_secret?.expires_at
      ? new Date(data.client_secret.expires_at * 1000).toISOString()
      : new Date(this.now() + 60 * 1000).toISOString();
    return {
      provider: "openai",
      transport: "webrtc",
      url: "https://api.openai.com/v1/realtime",
      token,
      model,
      expiresAt,
    };
  }

  async synthesize(raw: unknown): Promise<HostedVoiceSynthesizeResult> {
    if (!isHostedVoiceSynthesizeInput(raw)) {
      throw new HostedPluginError("invalid_input", "Invalid voice synthesis request");
    }
    const input: HostedVoiceSynthesizeInput = raw;
    const t0 = this.now();
    const format = input.format ?? "pcm24k";

    const adc = input.provider === "openai" ? null : await this.getAdc();
    const provider: "google-cloud-tts" | "openai" = input.provider ?? (adc ? "google-cloud-tts" : "openai");

    if (provider === "google-cloud-tts") {
      if (!adc) throw new HostedPluginError("voice_auth_unavailable", "Google Cloud ADC is not configured", { status: 412 });
      const voiceName = input.voice ?? "cmn-CN-Wavenet-A";
      const languageCode = input.languageCode ?? "cmn-CN";
      const response = await this.fetchFn()("https://texttospeech.googleapis.com/v1/text:synthesize", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${adc.accessToken}`,
          "x-goog-user-project": adc.projectId,
        },
        body: JSON.stringify({
          input: { text: input.text },
          voice: { languageCode, name: voiceName },
          audioConfig: format === "mp3"
            ? { audioEncoding: "MP3", sampleRateHertz: 24000 }
            : { audioEncoding: "LINEAR16", sampleRateHertz: 24000 },
        }),
        signal: AbortSignal.timeout(this.timeoutMs()),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new HostedPluginError("voice_upstream_error", `Cloud TTS failed (${response.status}): ${redactSecret(body, [adc.accessToken])}`, { status: 502 });
      }
      const data = await response.json() as { audioContent?: string };
      if (!data.audioContent) throw new HostedPluginError("voice_upstream_error", "Cloud TTS returned empty audio", { status: 502 });
      return {
        provider: "google-cloud-tts",
        mimeType: format === "mp3" ? "audio/mpeg" : "audio/pcm;rate=24000",
        sampleRateHz: 24000,
        audioBase64: data.audioContent,
        elapsedMs: Math.max(0, this.now() - t0),
      };
    }

    const apiKey = await this.resolveApiKey("openai");
    if (!apiKey) throw new HostedPluginError("voice_auth_unavailable", "OpenAI API key is not configured", { status: 412 });
    const response = await this.fetchFn()("https://api.openai.com/v1/audio/speech", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model: input.model ?? "gpt-4o-mini-tts",
        voice: input.voice ?? "alloy",
        input: input.text,
        response_format: format === "mp3" ? "mp3" : "pcm",
      }),
      signal: AbortSignal.timeout(this.timeoutMs()),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      if (isBillingDepletedMessage(response.status, body)) {
        this.markBillingDepleted("openai");
        throw new HostedPluginError("voice_billing_depleted", "OpenAI billing credits are depleted", { status: 402 });
      }
      throw new HostedPluginError("voice_upstream_error", `OpenAI TTS failed (${response.status}): ${redactSecret(body, [apiKey])}`, { status: 502 });
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      provider: "openai",
      mimeType: format === "mp3" ? "audio/mpeg" : "audio/pcm;rate=24000",
      sampleRateHz: 24000,
      audioBase64: bytes.toString("base64"),
      elapsedMs: Math.max(0, this.now() - t0),
    };
  }

  async transcribe(raw: unknown): Promise<HostedVoiceTranscribeResult> {
    if (!isHostedVoiceTranscribeInput(raw)) {
      throw new HostedPluginError("invalid_input", "Invalid voice transcription request");
    }
    const input: HostedVoiceTranscribeInput = raw;
    const decoded = Buffer.from(input.audioBase64, "base64");
    if (!decoded.length || decoded.length > MAX_AUDIO_DECODED_BYTES) {
      throw new HostedPluginError("invalid_input", "Audio payload exceeds 8 MiB limit");
    }
    const t0 = this.now();
    const caps = await this.capabilities();
    const sttOrder: ReadonlyArray<"groq" | "openai" | "google" | "google-vertex"> = ["groq", "openai", "google", "google-vertex"];
    const candidates: Array<"groq" | "openai" | "google" | "google-vertex"> = input.provider
      ? [input.provider]
      : sttOrder.filter(id => caps.providers.some(p => p.provider === id && p.authState === "ready" && p.stt));
    if (!candidates.length) {
      throw new HostedPluginError("voice_unavailable", "No speech-to-text provider is currently ready", { status: 412 });
    }
    if (input.mimeType === "audio/wav" && isNearSilentPcm16Wav(decoded)) {
      return { provider: candidates[0]!, text: "", elapsedMs: Math.max(0, this.now() - t0) };
    }

    let lastBillingError: HostedPluginError | null = null;
    for (const provider of candidates) {
      const apiKey = await this.resolveApiKey(provider);
      if (!apiKey) {
        if (input.provider || candidates.length === 1) {
          throw new HostedPluginError("voice_auth_unavailable", `No API key configured for ${provider}`, { status: 412 });
        }
        continue;
      }

      if (provider === "google" || provider === "google-vertex") {
        const model = input.model ?? "gemini-3-flash-preview";
        const url = provider === "google-vertex"
          ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`
          : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
        const langHint = input.language ? ` Expected language: ${input.language}.` : "";
        const sttPrompt = `Transcribe only clear human speech verbatim.${langHint} If the audio contains only silence, background noise, breathing, or unintelligible audio with no clear speech, output an empty string (nothing). Never invent, guess, apologize, or add commentary. Output only the raw transcript.`;
        const response = await this.fetchFn()(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            contents: [{
              role: "user",
              parts: [
                { text: sttPrompt },
                { inlineData: { mimeType: input.mimeType, data: input.audioBase64 } },
              ],
            }],
            generationConfig: {
              temperature: 0,
              maxOutputTokens: 256,
              thinkingConfig: { thinkingBudget: 0 },
            },
          }),
          signal: AbortSignal.timeout(this.timeoutMs()),
        });
        if (!response.ok) {
          const body = await response.text().catch(() => "");
          if (isBillingDepletedMessage(response.status, body)) {
            this.markBillingDepleted(provider);
            lastBillingError = new HostedPluginError("voice_billing_depleted", `${provider} billing credits are depleted`, { status: 402 });
            if (!input.provider) continue;
            throw lastBillingError;
          }
          throw new HostedPluginError("voice_upstream_error", `${provider} STT failed (${response.status}): ${redactSecret(body, [apiKey])}`, { status: 502 });
        }
        const data = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> };
        const text = normalizeSttTranscript(data.candidates?.[0]?.content?.parts?.map(p => p.text ?? "").join("") ?? "");
        return { provider, text, elapsedMs: Math.max(0, this.now() - t0) };
      }

      // OpenAI / Groq compatible multipart transcription endpoint
      const endpoint = provider === "groq"
        ? "https://api.groq.com/openai/v1/audio/transcriptions"
        : "https://api.openai.com/v1/audio/transcriptions";
      const model = input.model ?? (provider === "groq" ? "whisper-large-v3-turbo" : "gpt-4o-mini-transcribe");
      const form = new FormData();
      form.append("file", new Blob([decoded], { type: input.mimeType }), "audio.wav");
      form.append("model", model);
      if (input.language) form.append("language", input.language);

      const response = await this.fetchFn()(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs()),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        if (isBillingDepletedMessage(response.status, body)) {
          this.markBillingDepleted(provider);
          lastBillingError = new HostedPluginError("voice_billing_depleted", `${provider} billing credits are depleted`, { status: 402 });
          if (!input.provider) continue;
          throw lastBillingError;
        }
        throw new HostedPluginError("voice_upstream_error", `${provider} STT failed (${response.status}): ${redactSecret(body, [apiKey])}`, { status: 502 });
      }
      const data = await response.json() as { text?: string };
      return { provider, text: (data.text ?? "").trim(), elapsedMs: Math.max(0, this.now() - t0) };
    }

    if (lastBillingError) throw lastBillingError;
    throw new HostedPluginError("voice_unavailable", "No speech-to-text provider is currently ready", { status: 412 });
  }
}
