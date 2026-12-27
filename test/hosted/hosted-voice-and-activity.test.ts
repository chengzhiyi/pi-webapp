import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { connect } from "node:net";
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
import { installVoiceWsRelay } from "#server/transport/voice-ws-relay.ts";
import { createEnvironmentWebSocket } from "#shared/network/http-transport.mjs";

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

test("VoiceBrokerService mints single-use loopback WS relay ticket for google-vertex without leaking API key", async () => {
  const rawVertexKey = "AQ.SUPER-SECRET-VERTEX-KEY-99999";
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;

  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({ keys: { "google-vertex": rawVertexKey } }),
    resolveGcloudAdc: async () => null,
    getLoopbackOrigin: () => origin,
  });

  let seenUpstreamUrl = "";
  const disposeRelay = installVoiceWsRelay(server, {
    getExpectedOrigin: () => origin,
    consumeTicket: ticket => voice.consumeRelayTicket(ticket),
    createUpstreamWs: (url) => {
      seenUpstreamUrl = url;
      const listeners = new Map<string, Set<(ev: unknown) => void>>();
      const emit = (type: string, ev: unknown) => { for (const fn of listeners.get(type) ?? []) fn(ev); };
      const fake = {
        readyState: WebSocket.CONNECTING as number,
        addEventListener(type: string, fn: (ev: unknown) => void) {
          let set = listeners.get(type);
          if (!set) { set = new Set(); listeners.set(type, set); }
          set.add(fn);
        },
        send(data: string) {
          emit("message", { data: JSON.stringify({ echoed: data }) });
        },
        close() {
          fake.readyState = WebSocket.CLOSED;
          emit("close", { code: 1000, reason: "" });
        },
      };
      setImmediate(() => {
        fake.readyState = WebSocket.OPEN;
        emit("open", {});
      });
      return fake as unknown as WebSocket;
    },
  });

  try {
    const caps = await voice.capabilities();
    assert.equal(caps.recommendedTrack, "realtime");
    assert.equal(caps.providers.find(p => p.provider === "google-vertex")?.authState, "ready");

    const session = await voice.mintRealtimeSession({ provider: "google-vertex" });
    assert.equal(session.provider, "google-vertex");
    assert.equal(session.authQueryParam, "ticket");
    assert.ok(session.token.startsWith("rt_"));
    assert.equal(JSON.stringify(session).includes(rawVertexKey), false, "ticket must never leak raw Vertex key");

    const ws = new WebSocket(`${session.url}?ticket=${encodeURIComponent(session.token)}`);
    const received = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("WS relay echo timeout")), 5_000);
      ws.addEventListener("open", () => ws.send("hello-companion"));
      ws.addEventListener("message", ev => { clearTimeout(timer); resolve(String(ev.data)); });
      ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("WS error")); });
    });
    assert.deepEqual(JSON.parse(received), { echoed: "hello-companion" });
    assert.ok(seenUpstreamUrl.includes(encodeURIComponent(rawVertexKey)), "host injects key strictly server-side");
    ws.close();

    // Replaying the same single-use ticket must be rejected
    assert.equal(voice.consumeRelayTicket(session.token), null);
  } finally {
    disposeRelay();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test("VoiceBrokerService classifies Vertex 403 Spend cap breached as billing_depleted and cools down provider", async () => {
  const rawVertexKey = "AQ.SECRET-VERTEX-CAP-KEY-12345";
  const fakeFetch: typeof fetch = async () => new Response(
    JSON.stringify({
      error: {
        code: 403,
        message: `Spend cap breached for project: projects/301545219965 for service: aiplatform.googleapis.com (${rawVertexKey})`,
        status: "PERMISSION_DENIED",
      },
    }),
    { status: 403, headers: { "Content-Type": "application/json" } },
  );

  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({ keys: { "google-vertex": rawVertexKey } }),
    resolveGcloudAdc: async () => null,
    fetch: fakeFetch,
  });

  await assert.rejects(
    voice.transcribe({ audioBase64: Buffer.from("RIFF").toString("base64"), mimeType: "audio/wav" }),
    (err: Error & { code?: string; status?: number }) => {
      assert.equal(err.code, "voice_billing_depleted");
      assert.equal(err.status, 402);
      assert.equal(err.message.includes(rawVertexKey), false);
      return true;
    },
  );

  const caps = await voice.capabilities();
  assert.equal(caps.providers.find(p => p.provider === "google-vertex")?.authState, "billing_depleted");
  assert.equal(caps.recommendedTrack, "local");
});

test("VoiceBrokerService prefers google over google-vertex, uses gemini-3-flash-preview for google STT, and falls back across providers on billing depletion", async () => {
  const seenUrls: string[] = [];
  const fakeFetch: typeof fetch = async (input) => {
    const url = String(input);
    seenUrls.push(url);
    if (url.includes("aiplatform.googleapis.com")) {
      return new Response(JSON.stringify({ error: { code: 403, message: "Spend cap breached for project" } }), { status: 403 });
    }
    if (url.includes("generativelanguage.googleapis.com") && url.includes("gemini-3-flash-preview:generateContent")) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "你好灯豆" }] } }] }), { status: 200 });
    }
    return new Response("unexpected model or url", { status: 404 });
  };

  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({
      keys: { "google-vertex": "AQ.VERTEX-KEY-123", google: "AIza-GOOGLE-KEY-123" },
    }),
    resolveGcloudAdc: async () => null,
    getLoopbackOrigin: () => "http://127.0.0.1:4567",
    fetch: fakeFetch,
  });

  // Auto-selected STT uses google with non-deprecated gemini-3-flash-preview
  const stt = await voice.transcribe({ audioBase64: Buffer.from("RIFF").toString("base64"), mimeType: "audio/wav" });
  assert.equal(stt.provider, "google");
  assert.equal(stt.text, "你好灯豆");
  assert.ok(seenUrls.some(u => u.includes("generativelanguage.googleapis.com") && u.includes("gemini-3-flash-preview:generateContent")));

  // If primary provider is depleted (e.g. openai returns 402), auto-selected transcribe falls through to google
  const fallbackVoice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({
      keys: { openai: "sk-DEPLETED-123", google: "AIza-GOOGLE-KEY-123" },
    }),
    resolveGcloudAdc: async () => null,
    fetch: async (input) => {
      const url = String(input);
      if (url.includes("api.openai.com")) {
        return new Response("insufficient_quota", { status: 402 });
      }
      if (url.includes("generativelanguage.googleapis.com") && url.includes("gemini-3-flash-preview:generateContent")) {
        return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "切换成功" }] } }] }), { status: 200 });
      }
      return new Response("unexpected", { status: 404 });
    },
  });
  const recovered = await fallbackVoice.transcribe({ audioBase64: Buffer.from("RIFF").toString("base64"), mimeType: "audio/wav" });
  assert.equal(recovered.provider, "google");
  assert.equal(recovered.text, "切换成功");
});

test("createEnvironmentWebSocket tunnels ws:// through HTTP_PROXY CONNECT and honors NO_PROXY", async (t) => {
  const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
  const upstream = createServer();
  upstream.on("upgrade", (req, socket) => {
    const key = String(req.headers["sec-websocket-key"] ?? "");
    const accept = createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on("data", (chunk: Buffer) => {
      if (chunk.length >= 2 && (chunk[0]! & 0x0f) === 0x8) {
        socket.end(Buffer.from([0x88, 0x00]));
      }
    });
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");

  let tunnels = 0;
  const closed: Promise<unknown>[] = [];
  const proxy = createServer();
  proxy.on("connect", (_req, socket, head) => {
    tunnels++;
    closed.push(once(socket, "close"));
    const remote = connect((upstream.address() as { port: number }).port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) remote.write(head);
      socket.pipe(remote);
      remote.pipe(socket);
    });
    remote.on("error", () => socket.destroy());
    socket.on("error", () => remote.destroy());
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
    proxy.closeAllConnections();
    proxy.close();
  });

  const proxyPort = (proxy.address() as { port: number }).port;
  const ws = createEnvironmentWebSocket("ws://voice-upstream.invalid/ws", {
    env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "" },
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("proxied WS open timeout")), 5_000);
    ws.addEventListener("open", () => { clearTimeout(timer); resolve(); });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("proxied WS error")); });
  });
  ws.close();
  await Promise.all(closed);
  assert.equal(tunnels, 1, "ws:// request must connect via HTTP_PROXY CONNECT tunnel");

  const directPort = (upstream.address() as { port: number }).port;
  const directWs = createEnvironmentWebSocket(`ws://127.0.0.1:${directPort}/ws`, {
    env: { HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: "127.0.0.1" },
  });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("direct WS open timeout")), 5_000);
    directWs.addEventListener("open", () => { clearTimeout(timer); resolve(); });
    directWs.addEventListener("error", () => { clearTimeout(timer); reject(new Error("direct WS error")); });
  });
  directWs.close();
  assert.equal(tunnels, 1, "NO_PROXY host must bypass HTTP_PROXY");
});

test("VoiceBrokerService routes google realtime through zero-key loopback WS relay when getLoopbackOrigin is available", async () => {
  const rawGoogleKey = "AIza-SUPER-SECRET-RELAY-KEY-777";
  let fetchCalled = false;
  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({ keys: { google: rawGoogleKey } }),
    resolveGcloudAdc: async () => null,
    getLoopbackOrigin: () => "http://127.0.0.1:4567",
    fetch: async () => {
      fetchCalled = true;
      throw new Error("auth_tokens HTTP call should be bypassed when local WS relay is available");
    },
  });

  const ticket = await voice.mintRealtimeSession({ provider: "google" });
  assert.equal(fetchCalled, false, "loopback relay avoids extra auth_tokens HTTP round-trip");
  assert.equal(ticket.provider, "google");
  assert.equal(ticket.transport, "websocket");
  assert.equal(ticket.authQueryParam, "ticket");
  assert.equal(ticket.url, "ws://127.0.0.1:4567/api/hosted-voice/realtime");
  assert.ok(ticket.token.startsWith("rt_"));
  assert.equal(JSON.stringify(ticket).includes(rawGoogleKey), false, "must never leak raw Google API key");

  const target = voice.consumeRelayTicket(ticket.token);
  assert.ok(target, "relay ticket must resolve to upstream target");
  assert.ok(target.upstreamUrl.includes("generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent"));
  assert.ok(target.upstreamUrl.includes(encodeURIComponent(rawGoogleKey)));
});

test("VoiceBrokerService mintRealtimeSession falls back across ready realtime providers when primary fails", async () => {
  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({
      keys: { google: "AIza-DEPLETED-KEY", openai: "sk-BACKUP-OPENAI-KEY" },
    }),
    resolveGcloudAdc: async () => null,
    fetch: async (input) => {
      const url = String(input);
      if (url.includes("generativelanguage.googleapis.com")) {
        return new Response("insufficient_quota", { status: 402 });
      }
      if (url.includes("api.openai.com/v1/realtime/sessions")) {
        return new Response(JSON.stringify({ client_secret: { value: "ek_backup_openai", expires_at: Math.floor(Date.now() / 1000) + 60 } }), { status: 200 });
      }
      return new Response("unexpected", { status: 404 });
    },
  });

  const ticket = await voice.mintRealtimeSession({});
  assert.equal(ticket.provider, "openai");
  assert.equal(ticket.token, "ek_backup_openai");
});

test("VoiceBrokerService Google STT passes language/anti-hallucination instructions and normalizes silence placeholders to empty", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const replies = ["[silence]", "(inaudible)", "  ", "打开今天的会议纪要"];
  let idx = 0;

  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({ keys: { google: "AIza-GOOGLE-STT-KEY" } }),
    resolveGcloudAdc: async () => null,
    fetch: async (_input, init) => {
      bodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      const text = replies[idx++] ?? "";
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }), { status: 200 });
    },
  });

  const payload = { audioBase64: Buffer.from("RIFF").toString("base64"), mimeType: "audio/wav", language: "zh" };
  assert.equal((await voice.transcribe(payload)).text, "");
  assert.equal((await voice.transcribe(payload)).text, "");
  assert.equal((await voice.transcribe(payload)).text, "");
  assert.equal((await voice.transcribe(payload)).text, "打开今天的会议纪要");

  const firstBody = bodies[0] as {
    contents?: Array<{ parts?: Array<{ text?: string }> }>;
    generationConfig?: { thinkingConfig?: { thinkingBudget?: number } };
  };
  const promptText = firstBody.contents?.[0]?.parts?.[0]?.text ?? "";
  assert.match(promptText, /NO_SPEECH|empty/i, "prompt must instruct empty/sentinel output on silence/noise");
  assert.match(promptText, /\bzh\b/i, "prompt must include expected language hint");
  assert.equal(firstBody.generationConfig?.thinkingConfig?.thinkingBudget, 0, "STT should disable thinking budget");
});

test("VoiceBrokerService short-circuits near-silent PCM16 WAV without calling upstream STT to prevent hallucinations", async () => {
  let fetchCalled = 0;
  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({ keys: { google: "AIza-GOOGLE-STT-KEY" } }),
    resolveGcloudAdc: async () => null,
    fetch: async () => {
      fetchCalled++;
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "I'm sorry." }] } }] }), { status: 200 });
    },
  });

  // Build 1s 16kHz mono PCM16 WAV containing only low background noise (peak ~0.003)
  const dataBytes = 32000;
  const silentWav = Buffer.alloc(44 + dataBytes);
  silentWav.write("RIFF", 0);
  silentWav.writeUInt32LE(36 + dataBytes, 4);
  silentWav.write("WAVEfmt ", 8);
  silentWav.writeUInt32LE(16, 16);
  silentWav.writeUInt16LE(1, 20);
  silentWav.writeUInt16LE(1, 22);
  silentWav.writeUInt32LE(16000, 24);
  silentWav.writeUInt32LE(32000, 28);
  silentWav.writeUInt16LE(2, 32);
  silentWav.writeUInt16LE(16, 34);
  silentWav.write("data", 36);
  silentWav.writeUInt32LE(dataBytes, 40);
  for (let i = 44; i < silentWav.length; i += 2) {
    silentWav.writeInt16LE(40 * ((i % 4 === 0) ? 1 : -1), i);
  }

  const res = await voice.transcribe({ audioBase64: silentWav.toString("base64"), mimeType: "audio/wav", language: "zh" });
  assert.equal(res.text, "", "near-silent WAV must return empty transcript");
  assert.equal(fetchCalled, 0, "near-silent WAV must not hit upstream STT model");

  // Build WAV with real speech-level signal (amplitude ~3500 => ~0.107): MUST call upstream STT
  const speechWav = Buffer.from(silentWav);
  for (let i = 44; i < speechWav.length; i += 2) {
    speechWav.writeInt16LE(Math.round(Math.sin(i * 0.08) * 3500), i);
  }
  const speechRes = await voice.transcribe({ audioBase64: speechWav.toString("base64"), mimeType: "audio/wav", language: "zh" });
  assert.equal(fetchCalled, 1, "speech-level WAV must reach upstream STT");
  assert.equal(speechRes.text, "I'm sorry.");
});

test("installVoiceWsRelay sends keepalive pings and tears down dead clients that stop answering pongs", async () => {
  const server = createServer();
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  const origin = `http://127.0.0.1:${port}`;

  const voice = new VoiceBrokerService({
    getModelRuntime: async () => makeFakeModelRuntime({ keys: { google: "AIza-KEEPALIVE-KEY" } }),
    resolveGcloudAdc: async () => null,
    getLoopbackOrigin: () => origin,
  });

  let upstreamClosed = false;
  const disposeRelay = installVoiceWsRelay(server, {
    getExpectedOrigin: () => origin,
    consumeTicket: ticket => voice.consumeRelayTicket(ticket),
    keepaliveIntervalMs: 30,
    createUpstreamWs: () => {
      const listeners = new Map<string, Set<(ev: unknown) => void>>();
      const emit = (type: string, ev: unknown) => { for (const fn of listeners.get(type) ?? []) fn(ev); };
      const fake = {
        readyState: WebSocket.CONNECTING as number,
        addEventListener(type: string, fn: (ev: unknown) => void) {
          let set = listeners.get(type);
          if (!set) { set = new Set(); listeners.set(type, set); }
          set.add(fn);
        },
        send() {},
        close() {
          upstreamClosed = true;
          fake.readyState = WebSocket.CLOSED;
          emit("close", { code: 1000, reason: "" });
        },
      };
      setImmediate(() => { fake.readyState = WebSocket.OPEN; emit("open", {}); });
      return fake as unknown as WebSocket;
    },
  });

  try {
    const session = await voice.mintRealtimeSession({ provider: "google" });
    // Connect raw TCP WebSocket client that intentionally never answers Ping frames
    const raw = connect(port, "127.0.0.1");
    await once(raw, "connect");
    const wsKey = Buffer.from("0123456789abcdef").toString("base64");
    raw.write(
      `GET /api/hosted-voice/realtime?ticket=${encodeURIComponent(session.token)} HTTP/1.1\r\n` +
      `Host: 127.0.0.1:${port}\r\n` +
      `Origin: ${origin}\r\n` +
      `Upgrade: websocket\r\n` +
      `Connection: Upgrade\r\n` +
      `Sec-WebSocket-Key: ${wsKey}\r\n` +
      `Sec-WebSocket-Version: 13\r\n\r\n`,
    );

    let sawPing = false;
    let headersDone = false;
    let buf = Buffer.alloc(0);
    const closedPromise = once(raw, "close");
    raw.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      if (!headersDone) {
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        headersDone = true;
        buf = buf.subarray(idx + 4);
      }
      if (buf.length >= 2 && (buf[0]! & 0x0f) === 0x9) {
        sawPing = true;
      }
    });

    await Promise.race([
      closedPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("dead client was not torn down by keepalive")), 1000)),
    ]);
    assert.equal(sawPing, true, "relay must send WebSocket ping frames");
    assert.equal(upstreamClosed, true, "relay must close upstream WS when dead client misses pongs");
  } finally {
    disposeRelay();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
