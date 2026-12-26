import assert from "node:assert/strict";
import test from "node:test";
import type { HostedInvocation } from "@chengzhiyi/pi-web-protocol";
import { parseBridgeEvent } from "#contracts/bridge-events.ts";
import { SESSION_EVENTS_CAPABILITY, UI_OVERLAY_CAPABILITY, VOICE_BROKER_CAPABILITY } from "#contracts/voice-companion.ts";
import { CapabilityBroker } from "#server/plugins/hosted/capabilities/broker.ts";
import { parseDeclarations } from "#server/plugins/hosted/capabilities/declarations.ts";
import { MemorySecretStore } from "#server/plugins/hosted/capabilities/secrets.ts";
import { SessionActivityBus } from "#server/plugins/hosted/capabilities/session-activity.ts";
import { VoiceBrokerService } from "#server/plugins/hosted/capabilities/voice.ts";
import { HostedViewCoordinator } from "#server/plugins/hosted/views/views.ts";

const scope = { cwd: "/tmp/ws", workspaceId: "ws-1", sessionId: "sess-1" };
const inv = (action = "test"): HostedInvocation => ({ requestId: "req-1", generation: 1, scope, kind: "action", action, input: {} });

function makeFakeModelRuntime(config: {
  keys?: Record<string, string>;
  oauth?: string[];
}) {
  const keys = config.keys ?? {};
  const oauth = new Set(config.oauth ?? []);
  return {
    hasConfiguredAuth: (providerId: string) => Boolean(keys[providerId]) || oauth.has(providerId),
    isUsingOAuth: (providerId: string) => oauth.has(providerId),
    getAuth: async (providerId: string) => (keys[providerId] ? { auth: { apiKey: keys[providerId] } } : undefined),
  };
}

test("parseDeclarations parses ui.overlay, session.events, and voice.broker flags cleanly", () => {
  const empty = parseDeclarations({ capabilities: ["state"] });
  assert.equal(empty.overlay, false);
  assert.equal(empty.sessionEvents, false);
  assert.equal(empty.voice, false);

  const full = parseDeclarations({ capabilities: [UI_OVERLAY_CAPABILITY, SESSION_EVENTS_CAPABILITY, VOICE_BROKER_CAPABILITY] });
  assert.equal(full.overlay, true);
  assert.equal(full.sessionEvents, true);
  assert.equal(full.voice, true);
});

test("VoiceBrokerService reports capabilities accurately across API keys, OAuth-only, ADC, and local fallback", async () => {
  const onlyCodex = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({ oauth: ["openai-codex"] }),
    resolveGcloudAdc: async () => null,
  });
  const codexCaps = await onlyCodex.capabilities();
  assert.equal(codexCaps.recommendedTrack, "local");
  assert.equal(codexCaps.providers.find(p => p.provider === "openai")?.authState, "oauth_unsupported");
  assert.equal(codexCaps.providers.find(p => p.provider === "local")?.authState, "ready");

  const withGoogleAndAdc = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({ keys: { google: "AIza-SECRET-KEY-12345" } }),
    resolveGcloudAdc: async () => ({ accessToken: "ya29.SECRET-ADC-TOKEN", projectId: "demo-proj" }),
  });
  const fullCaps = await withGoogleAndAdc.capabilities();
  assert.equal(fullCaps.recommendedTrack, "realtime");
  assert.equal(fullCaps.providers.find(p => p.provider === "google")?.authState, "ready");
  assert.equal(fullCaps.providers.find(p => p.provider === "google-cloud-tts")?.authState, "ready");
  assert.equal(JSON.stringify(fullCaps).includes("SECRET"), false, "capabilities must never leak credentials");
});

test("VoiceBrokerService mints ephemeral tokens without leaking raw API keys and caches billing_depleted", async () => {
  const rawGoogleKey = "AIzaSy-SUPER-SECRET-GOOGLE-KEY";
  const rawOpenAiKey = "sk-SUPER-SECRET-OPENAI-KEY";
  let nowMs = 1_700_000_000_000;
  let mode: "google-ok" | "google-402" | "openai-ok" = "google-ok";

  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("auth_tokens")) {
      if (mode === "google-402") {
        return new Response(`Your prepayment credits are depleted for key ${rawGoogleKey}`, { status: 402 });
      }
      return new Response(JSON.stringify({ name: "auth_tokens/ephemeral-short-lived-1" }), { status: 200 });
    }
    if (url.includes("api.openai.com/v1/realtime/sessions")) {
      assert.equal((init?.headers as Record<string, string>)?.Authorization, `Bearer ${rawOpenAiKey}`);
      return new Response(JSON.stringify({ client_secret: { value: "ek_ephemeral_openai_1", expires_at: Math.floor(nowMs / 1000) + 60 } }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({ keys: { google: rawGoogleKey, openai: rawOpenAiKey } }),
    resolveGcloudAdc: async () => null,
    fetch: fakeFetch,
    now: () => nowMs,
  });

  const gTicket = await voice.mintRealtimeSession({ provider: "google" });
  assert.equal(gTicket.provider, "google");
  assert.equal(gTicket.transport, "websocket");
  assert.equal(gTicket.token, "auth_tokens/ephemeral-short-lived-1");
  assert.equal(JSON.stringify(gTicket).includes(rawGoogleKey), false);

  mode = "openai-ok";
  const oTicket = await voice.mintRealtimeSession({ provider: "openai", voice: "verse" });
  assert.equal(oTicket.provider, "openai");
  assert.equal(oTicket.transport, "webrtc");
  assert.equal(oTicket.token, "ek_ephemeral_openai_1");
  assert.equal(JSON.stringify(oTicket).includes(rawOpenAiKey), false);

  mode = "google-402";
  await assert.rejects(
    voice.mintRealtimeSession({ provider: "google" }),
    (err: Error & { code?: string; status?: number }) => {
      assert.equal(err.code, "voice_billing_depleted");
      assert.equal(err.status, 402);
      assert.equal(err.message.includes(rawGoogleKey), false);
      return true;
    },
  );
  const afterDepleted = await voice.capabilities();
  assert.equal(afterDepleted.providers.find(p => p.provider === "google")?.authState, "billing_depleted");
  assert.equal(afterDepleted.recommendedTrack, "realtime"); // OpenAI still ready!
});

test("VoiceBrokerService synthesize and transcribe validate inputs and scrub secrets on upstream errors", async () => {
  const adcToken = "ya29.SECRET-ADC-99999";
  const groqKey = "gsk_SECRET_GROQ_99999";
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.includes("texttospeech.googleapis.com")) {
      return new Response(JSON.stringify({ audioContent: Buffer.from("PCM_BYTES").toString("base64") }), { status: 200 });
    }
    if (url.includes("api.groq.com")) {
      return new Response(JSON.stringify({ text: "把表格里的安全库存改成三十五" }), { status: 200 });
    }
    return new Response(`upstream exploded with ${adcToken}`, { status: 500 });
  };

  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({ keys: { groq: groqKey } }),
    resolveGcloudAdc: async () => ({ accessToken: adcToken, projectId: "demo-proj" }),
    fetch: fakeFetch,
  });

  const synth = await voice.synthesize({ text: "好嘞，马上改好。", format: "pcm24k" });
  assert.equal(synth.provider, "google-cloud-tts");
  assert.equal(synth.mimeType, "audio/pcm;rate=24000");
  assert.equal(Buffer.from(synth.audioBase64, "base64").toString(), "PCM_BYTES");

  const stt = await voice.transcribe({ audioBase64: Buffer.from("RIFF").toString("base64"), mimeType: "audio/wav" });
  assert.equal(stt.provider, "groq");
  assert.equal(stt.text, "把表格里的安全库存改成三十五");

  await assert.rejects(voice.synthesize({ text: "   " }), /Invalid voice synthesis/);
  await assert.rejects(voice.transcribe({ audioBase64: "AA==", mimeType: "text/plain" }), /Invalid voice transcription/);
});

test("CapabilityBroker enforces voice.broker and session.events capability gates", async () => {
  const activity = new SessionActivityBus();
  activity.record(scope.sessionId, { type: "thinking" });
  activity.record(scope.sessionId, { type: "tool_start", toolName: "sheets_patch", toolCallId: "tc-1" });
  activity.record(scope.sessionId, { type: "assistant_delta", textPreview: "正在更新安全库存\x00..." });

  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({}),
    resolveGcloudAdc: async () => null,
  });
  const broker = new CapabilityBroker({ secrets: new MemorySecretStore(), voice, sessionActivity: activity });

  assert.equal(broker.handles("voice.capabilities"), true);
  assert.equal(broker.handles("session.activity"), true);

  // Undeclared plugin is denied with 403
  await assert.rejects(
    broker.call("p.other", { capabilities: ["state"] }, inv(), "voice.capabilities", {}),
    (err: Error & { code?: string; status?: number }) => err.code === "capability_denied" && err.status === 403,
  );
  await assert.rejects(
    broker.call("p.other", { capabilities: ["state"] }, inv(), "session.activity", {}),
    (err: Error & { code?: string; status?: number }) => err.code === "capability_denied" && err.status === 403,
  );

  // Declared plugin succeeds
  const caps = await broker.call("p.companion", { capabilities: [VOICE_BROKER_CAPABILITY] }, inv(), "voice.capabilities", {}) as { recommendedTrack: string };
  assert.equal(caps.recommendedTrack, "local");

  const snap = await broker.call("p.companion", { capabilities: [SESSION_EVENTS_CAPABILITY] }, inv(), "session.activity", { after: 0 }) as {
    events: Array<{ seq: number; type: string; textPreview?: string }>;
    currentState: string;
  };
  assert.equal(snap.currentState, "working");
  assert.equal(snap.events.length, 3);
  assert.equal(snap.events[2]?.textPreview, "正在更新安全库存...");

  // BridgeEvent parser accepts session_activity
  const parsed = parseBridgeEvent({ type: "session_activity", event: snap.events[1] });
  assert.equal(parsed.type, "session_activity");
});

test("HostedViewCoordinator admits overlay mounts without blocking document switch barriers", async () => {
  const coordinator = new HostedViewCoordinator("p.companion", 1);
  const reply = await coordinator.handle(
    { pluginId: "p.companion", sessionId: "s-1", generation: 1, mountId: "overlay-1", operation: "register", kind: "overlay" },
    { ownerId: "local:1", sessionId: "s-1", workspaceId: "ws-1" },
  );
  assert.ok(reply.viewToken);
  assert.equal(coordinator.hasBlockingViews(), false, "overlay mount must not block plugin switch barrier");
});
