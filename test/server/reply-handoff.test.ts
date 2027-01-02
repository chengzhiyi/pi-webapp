import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import type { BridgeEvent } from "../../src/server/transport/bridge.ts";
import type { ViewMessage } from "../../src/server/sessions/view.ts";
import { controlledReply } from "../helpers/controlled-reply.ts";

const answer = "A reply that stays visible.";
const showsAnswer = (message: ViewMessage | null | undefined) => message?.role === "assistant"
  && message.blocks.some(block => block.kind === "text" && block.text === answer);

test("the SDK handoff never clears a live reply ahead of its committed entry", { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-reply-handoff-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const oldPluginRoots = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";
  const cwd = join(root, "workspace");
  const events: BridgeEvent[] = [];
  let markLive!: () => void;
  const firstLive = new Promise<void>(resolve => { markLive = resolve; });
  const host = new WorkspaceSessions(event => {
    events.push(event);
    if (event.type === "stream" && showsAnswer(event.message)) markLive();
  }, () => undefined);
  try {
    await mkdir(cwd);
    await host.open(cwd, "new");
    const agent = host.session!;
    const reply = await controlledReply(agent, answer);
    await host.send("Reply once");
    await firstLive;
    assert.equal(showsAnswer(host.snapshot().streaming), true, "a reconnect snapshot includes the live copy");
    const afterLive = events.length;
    reply.finish();
    await agent.waitForIdle();

    let committed = false;
    for (const event of events.slice(afterLive)) {
      if (event.type === "stream") assert.notEqual(event.message, null, "no standalone stream clear during handoff");
      if (event.type !== "snapshot") continue;
      const live = Number(Boolean(showsAnswer(event.session.streaming)));
      const persisted = event.session.messages.filter(showsAnswer).length;
      assert.equal(live + persisted, 1, "a snapshot shows exactly one copy of the reply");
      if (persisted === 1) committed = true;
      if (committed) assert.equal(persisted, 1, "once committed the reply may not regress to a live copy");
    }
    assert.equal(committed, true);
    assert.equal(host.snapshot().idle, true);
    assert.equal(host.snapshot().streaming, null);
  } finally {
    await host.dispose();
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldPluginRoots === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = oldPluginRoots;
    await rm(root, { recursive: true, force: true });
  }
});

test("throttled final text chunks are preserved in the message_end handoff snapshot", { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-reply-handoff-throttle-"));
  const oldAgentDir = process.env.PI_CODING_AGENT_DIR;
  const oldPluginRoots = process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = "";
  const cwd = join(root, "workspace");
  const events: BridgeEvent[] = [];
  const host = new WorkspaceSessions(event => { events.push(event); }, () => undefined);
  try {
    await mkdir(cwd);
    await host.open(cwd, "new");
    const agent = host.session!;
    const model = agent.modelRuntime.getModels("openai")[0]!;
    await agent.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network");
    await agent.setModel(model);
    agent.agent.streamFunction = async (activeModel) => {
      const base = {
        role: "assistant" as const,
        api: activeModel.api,
        provider: activeModel.provider,
        model: activeModel.id,
        stopReason: "stop" as const,
        timestamp: Date.now(),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      };
      const partialThinking: AssistantMessage = { ...base, content: [{ type: "thinking", thinking: "checking" }] };
      const finalMessage: AssistantMessage = { ...base, content: [{ type: "thinking", thinking: "checking" }, { type: "text", text: answer }] };
      const stream = createAssistantMessageEventStream();
      // First delta emits immediately (lastStreamAt === 0); second delta + done arrive inside the 60ms throttle window.
      stream.push({ type: "start", partial: partialThinking });
      stream.push({ type: "thinking_delta", contentIndex: 0, delta: "checking", partial: partialThinking });
      stream.push({ type: "text_delta", contentIndex: 1, delta: answer, partial: finalMessage });
      stream.push({ type: "done", reason: "stop", message: finalMessage });
      stream.end(finalMessage);
      return stream;
    };
    await host.send("Reply quickly");
    await agent.waitForIdle();

    const messageSnapshots = events.filter((event): event is Extract<BridgeEvent, { type: "snapshot" }> =>
      event.type === "snapshot" && event.session.messages.some(message => message.role === "user"));
    // Once the assistant finishes (message_end snapshot onward), the full answer must be visible
    // in either streaming (pre-commit) or messages (post-commit) — never stuck with only the throttled thinking chunk.
    const handoffSnapshots = messageSnapshots.filter(event =>
      event.session.messages.some(showsAnswer) || Boolean(event.session.streaming?.blocks.some(block => block.kind === "thinking")));
    assert.ok(handoffSnapshots.length >= 1, "expected at least one handoff snapshot");
    for (const event of handoffSnapshots) {
      const live = Number(Boolean(showsAnswer(event.session.streaming)));
      const persisted = event.session.messages.filter(showsAnswer).length;
      assert.equal(live + persisted, 1, "message_end handoff snapshot must carry the full reply rather than a throttled pre-text frame");
    }
  } finally {
    await host.dispose();
    if (oldAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = oldAgentDir;
    if (oldPluginRoots === undefined) delete process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS; else process.env.PI_WEBAPP_PLUGIN_DEV_ROOTS = oldPluginRoots;
    await rm(root, { recursive: true, force: true });
  }
});
