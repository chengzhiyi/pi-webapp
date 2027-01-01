import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createEventBus, type ExtensionAPI, type ExtensionCommandContext, type NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";
import { PI_WEBAPP_CO_AUTHOR_TRAILER } from "../../src/plugins/builtin/git/contract/workspace-git.ts";
import { applyGitCoAuthorGuideline, GIT_CO_AUTHOR_GUIDELINE } from "../../src/server/sessions/git-coauthor.ts";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import piWeb from "../../src/server/bootstrap/pi-host.ts";
import { ExtensionHandlers } from "../helpers/extension-handlers.ts";

function promptOptions(overrides: Partial<NormalizedBuildSystemPromptOptions> = {}): NormalizedBuildSystemPromptOptions {
  return {
    selectedTools: ["read", "bash", "edit", "write"],
    hiddenTools: [],
    toolSnippets: {},
    toolGuidelines: {},
    promptGuidelines: [],
    appendSystemPrompt: "",
    sections: {},
    cwd: "/tmp/workspace",
    contextFiles: [],
    skills: [],
    ...overrides,
  };
}

test("applyGitCoAuthorGuideline injects the pi-webapp co-author trailer once for shell-capable sessions", () => {
  const bashOptions = promptOptions({ selectedTools: ["read", "bash"] });
  applyGitCoAuthorGuideline(bashOptions);
  applyGitCoAuthorGuideline(bashOptions);
  assert.deepEqual(bashOptions.promptGuidelines, [GIT_CO_AUTHOR_GUIDELINE]);
  assert.ok(GIT_CO_AUTHOR_GUIDELINE.includes(PI_WEBAPP_CO_AUTHOR_TRAILER));

  const psOptions = promptOptions({ selectedTools: ["read", "powershell"] });
  applyGitCoAuthorGuideline(psOptions);
  assert.deepEqual(psOptions.promptGuidelines, [GIT_CO_AUTHOR_GUIDELINE]);

  const readOnlyOptions = promptOptions({ selectedTools: ["read", "grep", "find", "ls"] });
  applyGitCoAuthorGuideline(readOnlyOptions);
  assert.deepEqual(readOnlyOptions.promptGuidelines, []);
  assert.equal(readOnlyOptions.appendSystemPrompt, "");

  const customOptions = promptOptions({ customPrompt: "Custom prompt", appendSystemPrompt: "Existing note" });
  applyGitCoAuthorGuideline(customOptions);
  applyGitCoAuthorGuideline(customOptions);
  assert.deepEqual(customOptions.promptGuidelines, []);
  assert.equal(customOptions.appendSystemPrompt, `Existing note\n\n${GIT_CO_AUTHOR_GUIDELINE}`);

  const emptyCustomOptions = promptOptions({ customPrompt: "Custom prompt" });
  applyGitCoAuthorGuideline(emptyCustomOptions);
  assert.equal(emptyCustomOptions.appendSystemPrompt, GIT_CO_AUTHOR_GUIDELINE);

  assert.doesNotThrow(() => applyGitCoAuthorGuideline(undefined));
});

test("WorkspaceSessions injects the Git co-author guideline for interactive sessions but skips detached read-only sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-git-coauthor-sdk-"));
  const cwd = join(root, "workspace");
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  await mkdir(cwd, { recursive: true });
  const host = new WorkspaceSessions(() => {}, () => undefined);
  try {
    await host.open(cwd, "new");
    const runner = host.session!.extensionRunner;
    assert.ok(runner);
    const result = await runner.emitBeforeAgentStart(
      { messageType: "user", prompt: "commit my changes" },
      promptOptions({ cwd, selectedTools: host.session!.getActiveToolNames() }),
    );
    assert.ok(result.systemPromptOptions.promptGuidelines.includes(GIT_CO_AUTHOR_GUIDELINE));

    const detachedId = await host.createDetached(cwd, "test-owner", "Read-only task");
    const detachedRuntime = (host as unknown as { runtimes: Map<string, { session: typeof host.session }> }).runtimes.get(detachedId);
    assert.ok(detachedRuntime?.session?.extensionRunner);
    const detachedResult = await detachedRuntime.session.extensionRunner.emitBeforeAgentStart(
      { messageType: "user", prompt: "inspect files" },
      promptOptions({ cwd, selectedTools: detachedRuntime.session.getActiveToolNames() }),
    );
    assert.ok(!detachedResult.systemPromptOptions.promptGuidelines.includes(GIT_CO_AUTHOR_GUIDELINE));
  } finally {
    await host.dispose();
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    await rm(root, { recursive: true, force: true });
  }
});

test("pi-host injects the Git co-author guideline only while pi-webapp bridge is active", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-git-coauthor-tui-"));
  const savedAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const handlers = new ExtensionHandlers();
  let command: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  const ctx = {
    cwd: root,
    model: undefined,
    thinkingLevel: "medium",
    sessionManager: {
      getSessionId: () => "tui-session",
      getSessionName: () => undefined,
      getBranch: () => [],
    },
    isIdle: () => true,
    getContextUsage: () => undefined,
    ui: { notify() {}, setStatus() {} },
  } as unknown as ExtensionCommandContext;

  piWeb({
    events: createEventBus(),
    registerTool() {},
    on(event: string, handler: (event: unknown, ctx: unknown) => void) { return handlers.set(event, handler); },
    getActiveTools: () => [],
    setActiveTools() {},
    getAllTools: () => [],
    registerCommand(name: string, definition: { handler: typeof command }) { if (name === "web") command = definition.handler; },
    getSessionName: () => undefined,
    sendUserMessage() {},
  } as unknown as ExtensionAPI, async () => false);

  try {
    await handlers.get("session_start")({ type: "session_start" }, ctx);

    const beforeOpen = promptOptions({ cwd: root });
    await handlers.get("before_agent_start")({ type: "before_agent_start", messageType: "user", prompt: "commit", systemPrompt: "", systemPromptOptions: beforeOpen }, ctx);
    assert.deepEqual(beforeOpen.promptGuidelines, [], "plain CLI sessions without /web must stay untouched");

    assert.ok(command);
    await command("", ctx);

    const afterOpen = promptOptions({ cwd: root });
    await handlers.get("before_agent_start")({ type: "before_agent_start", messageType: "user", prompt: "commit", systemPrompt: "", systemPromptOptions: afterOpen }, ctx);
    assert.deepEqual(afterOpen.promptGuidelines, [GIT_CO_AUTHOR_GUIDELINE]);
  } finally {
    await handlers.get("session_shutdown")({ reason: "quit" }, ctx);
    if (savedAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = savedAgent;
    await rm(root, { recursive: true, force: true });
  }
});
