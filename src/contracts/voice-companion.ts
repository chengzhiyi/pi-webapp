/** Host-side wire contracts for generic overlay, read-only session activity, and voice broker capabilities. */

export const UI_OVERLAY_CAPABILITY = "ui.overlay" as const;
export const SESSION_EVENTS_CAPABILITY = "session.events" as const;
export const VOICE_BROKER_CAPABILITY = "voice.broker" as const;

export type HostedSessionActivityKind =
  | "idle"
  | "thinking"
  | "tool_start"
  | "tool_end"
  | "assistant_delta"
  | "interaction_pending"
  | "error";

export interface HostedSessionActivityEvent {
  seq: number;
  ts: number;
  sessionId: string;
  type: HostedSessionActivityKind;
  toolName?: string;
  toolCallId?: string;
  textPreview?: string;
  errorCode?: string;
}

export interface HostedSessionActivityQuery {
  after?: number;
  limit?: number;
}

export interface HostedSessionActivityResult {
  events: HostedSessionActivityEvent[];
  next: number;
  currentState: "idle" | "thinking" | "working" | "waiting_user" | "error";
}

export type HostedVoiceProviderId = "google" | "google-vertex" | "google-cloud-tts" | "openai" | "groq" | "local";
export type HostedVoiceAuthState = "ready" | "unconfigured" | "oauth_unsupported" | "billing_depleted" | "error";

export interface HostedVoiceProviderStatus {
  provider: HostedVoiceProviderId;
  authState: HostedVoiceAuthState;
  realtime: boolean;
  tts: boolean;
  stt: boolean;
  models?: string[];
  reason?: string;
}

export interface HostedVoiceCapabilitiesResult {
  recommendedTrack: "realtime" | "streaming" | "local";
  providers: HostedVoiceProviderStatus[];
}

export interface HostedVoiceRealtimeInput {
  provider?: "google" | "google-vertex" | "openai";
  model?: string;
  voice?: string;
  instructions?: string;
}

export interface HostedVoiceRealtimeResult {
  provider: "google" | "google-vertex" | "openai";
  transport: "webrtc" | "websocket";
  url: string;
  token: string;
  /** Query parameter name used when opening WebSocket (`access_token` for direct ephemeral token, `ticket` for loopback host relay). */
  authQueryParam?: "access_token" | "ticket";
  model: string;
  expiresAt: string;
}

export interface HostedVoiceSynthesizeInput {
  text: string;
  provider?: "google-cloud-tts" | "openai";
  voice?: string;
  languageCode?: string;
  model?: string;
  format?: "pcm24k" | "mp3";
}

export interface HostedVoiceSynthesizeResult {
  provider: "google-cloud-tts" | "openai";
  mimeType: string;
  sampleRateHz?: number;
  audioBase64: string;
  elapsedMs: number;
}

export interface HostedVoiceTranscribeInput {
  audioBase64: string;
  mimeType: string;
  provider?: "openai" | "groq" | "google" | "google-vertex";
  language?: string;
  model?: string;
}

export interface HostedVoiceTranscribeResult {
  provider: "openai" | "groq" | "google" | "google-vertex";
  text: string;
  elapsedMs: number;
}

export function isHostedVoiceRealtimeInput(value: unknown): value is HostedVoiceRealtimeInput {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return (v.provider === undefined || v.provider === "google" || v.provider === "google-vertex" || v.provider === "openai")
    && (v.model === undefined || (typeof v.model === "string" && v.model.length > 0 && v.model.length <= 160))
    && (v.voice === undefined || (typeof v.voice === "string" && v.voice.length > 0 && v.voice.length <= 80))
    && (v.instructions === undefined || (typeof v.instructions === "string" && v.instructions.length <= 4_000));
}

export function isHostedVoiceSynthesizeInput(value: unknown): value is HostedVoiceSynthesizeInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.text === "string" && v.text.trim().length > 0 && v.text.length <= 1_500
    && (v.provider === undefined || v.provider === "google-cloud-tts" || v.provider === "openai")
    && (v.voice === undefined || (typeof v.voice === "string" && v.voice.length > 0 && v.voice.length <= 80))
    && (v.languageCode === undefined || (typeof v.languageCode === "string" && /^[a-z]{2,3}-[A-Z]{2}$/.test(v.languageCode)))
    && (v.model === undefined || (typeof v.model === "string" && v.model.length > 0 && v.model.length <= 120))
    && (v.format === undefined || v.format === "pcm24k" || v.format === "mp3");
}

export function isHostedVoiceTranscribeInput(value: unknown): value is HostedVoiceTranscribeInput {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  return typeof v.audioBase64 === "string" && v.audioBase64.length > 0 && v.audioBase64.length <= 11_000_000
    && typeof v.mimeType === "string" && /^audio\/[a-z0-9.+-]+(?:;\s*[a-z0-9=.-]+)*$/i.test(v.mimeType)
    && (v.provider === undefined || v.provider === "openai" || v.provider === "groq" || v.provider === "google" || v.provider === "google-vertex")
    && (v.language === undefined || (typeof v.language === "string" && v.language.length > 0 && v.language.length <= 24))
    && (v.model === undefined || (typeof v.model === "string" && v.model.length > 0 && v.model.length <= 120));
}
