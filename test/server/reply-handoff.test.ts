import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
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
