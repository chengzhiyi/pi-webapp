import { expect, test } from "@playwright/test";
import { createEventBus, SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import piWeb from "../../src/host/server/bootstrap/pi-host.ts";
import { ExtensionHandlers } from "../helpers/extension-handlers.ts";
import type { SessionView, WorkspaceListView } from "../../src/contracts/bridge-contract.ts";

const description = "Run without terminal UI";
const skill = "skill:workspace-review";
const skillDescription = "Review the workspace";

test("slash menu follows the active workspace and invokes its installed extension", async ({ page }) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-browser-commands-")));
  const agentDir = join(root, "agent");
  const terminal = join(root, "terminal");
  const workspace = join(root, "workspace");
  const marker = join(root, "command-calls.jsonl");
  const env = { PI_CODING_AGENT_DIR: agentDir, PI_WEBAPP_LISTEN_PORT: "0", PI_WEBAPP_RESTART_PORT: "0", PI_WEB_SENTRY_ENABLED: "false", OPENAI_API_KEY: "fixture-key" };
  const saved = Object.entries(env).map(([key]) => [key, process.env[key]] as const);
  Object.assign(process.env, env);
  const handlers = new ExtensionHandlers();
  let open: ((args: string, ctx: ExtensionCommandContext) => Promise<void>) | undefined;
  let pageUrl = "";
  const sessionManager = SessionManager.inMemory(terminal);
  const tuiId = sessionManager.getSessionId();
  const model = { provider: "openai", id: "gpt-4o", name: "GPT-4o" };
  const tui = {
    cwd: terminal, sessionManager, model, isIdle: () => true, isProjectTrusted: () => false,
    getContextUsage: () => undefined, modelRegistry: { getAvailable: () => [model] },
    ui: { notify(text: string) { if (text.startsWith("pi-webapp: ")) pageUrl = text.slice("pi-webapp: ".length); }, setStatus() {} },
  } as unknown as ExtensionCommandContext;
  try {
    await mkdir(terminal);
    await mkdir(workspace);
    await mkdir(join(agentDir, "extensions"), { recursive: true });
    const skillDir = join(agentDir, "skills", "workspace-review");
    await mkdir(skillDir, { recursive: true });
    await writeFile(join(skillDir, "SKILL.md"), `---\nname: workspace-review\ndescription: ${skillDescription}\n---\n\nInternal review instructions\n`);
    sessionManager.appendMessage({ role: "user", timestamp: Date.now(), content: `<skill name="workspace-review" location="${join(skillDir, "SKILL.md")}">\nReferences are relative to ${skillDir}.\n\nInternal review instructions\n</skill>\n\nKeep my exact request` });
    await writeFile(marker, "");
    await writeFile(join(agentDir, "extensions", "workspace-command.ts"), `
      import { appendFile } from "node:fs/promises";
      export default (pi) => {
        pi.registerCommand("workspace-greet", {
          description: ${JSON.stringify(description)},
          handler: (args, ctx) => appendFile(${JSON.stringify(marker)}, JSON.stringify({ args, sessionId: ctx.sessionManager.getSessionId() }) + "\\n"),
        });
        pi.registerCommand("web-dev-reload", { handler: () => {} });
      };
    `);
    const terminalApi: Pick<ExtensionAPI, "events" | "on" | "registerTool" | "getActiveTools" | "getAllTools" | "setActiveTools" | "getCommands" | "registerCommand"> = {
      events: createEventBus(),
      on: (event, handler) => handlers.set(event, handler),
      registerTool() {},
      getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
      getCommands: () => ["terminal-only", "web"].map(name => ({
        name, source: "extension", sourceInfo: { path: "<terminal>", source: "inline", scope: "temporary", origin: "top-level" },
      })),
      registerCommand(name, command) { if (name === "web") open = command.handler; },
    };
    piWeb(terminalApi as ExtensionAPI, async () => true);
    expect(open).toBeDefined();
    await handlers.get("session_start")({ type: "session_start" }, tui);
    await open!("", tui);
    const url = new URL(pageUrl);
    const headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin };
    const get = async <T,>(path: string): Promise<T> => {
      const response = await page.request.get(`${url.origin}${path}`, { headers });
      expect(response.ok()).toBe(true);
      return response.json();
    };
    const post = async (path: string, data: object) => {
      const response = await page.request.post(`${url.origin}${path}`, { headers, data });
      expect(response.status(), await response.text()).toBe(202);
    };
    await page.goto(pageUrl);
    const userMessage = page.locator('[data-message-role="user"]');
    const historicalSkill = userMessage.locator("[data-command-badge]");
    await expect(historicalSkill).toHaveText("workspace-review");
    await expect(historicalSkill.locator("svg")).toBeVisible();
    const skillIcon = await historicalSkill.locator("svg path").first().getAttribute("d");
    await expect(userMessage).toContainText("Keep my exact request");
    await expect(userMessage).not.toContainText("Internal review instructions");
    await expect(page.getByRole("banner").getByText(`/${skill} Keep my exact request`, { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: `/${skill} Keep my exact request`, exact: true })).toBeVisible();
    const editor = page.getByRole("textbox", { name: /向当前 Pi 会话发送消息|Send a message to the current Pi session/ });
    const option = (name: string) => page.getByRole("option", { name });
    const addCommand = page.getByRole("button", { name: /^(添加指令|Add command)$/ });
    await addCommand.click();
    await expect(option("terminal-only")).toBeVisible();
    await addCommand.click();
    const { activeId: tuiWorkspaceId } = await get<WorkspaceListView>("/api/workspaces");
    await post("/api/workspace/add", { sessionId: tuiId, path: workspace, create: false });
    const { sessionId: sdkId } = await get<SessionView>("/api/session");
    expect(sdkId).not.toBe(tuiId);
    const workspaceCatalog = await get<Array<{ name: string; description?: string }>>("/api/commands");
    expect(workspaceCatalog).toEqual(expect.arrayContaining([{ name: "workspace-greet", description }, { name: skill, description: skillDescription }]));
    expect(workspaceCatalog.map(({ name }) => name)).not.toContain("web-dev-reload");

    await editor.fill("/workspace-greet");
    const workspaceCommand = option(`workspace-greet ${description}`);
    await expect(workspaceCommand).toBeVisible();
    await expect(workspaceCommand.locator('[aria-hidden="true"] svg')).toBeVisible();
    await expect(workspaceCommand.getByText(description)).toHaveAttribute("title", description);
    const extensionIcon = await workspaceCommand.locator("svg path").getAttribute("d");
    await workspaceCommand.click();
    const extensionBadge = editor.locator("[data-command-badge]");
    await expect(extensionBadge).toHaveText("workspace-greet");
    await expect(extensionBadge.locator("svg path")).toHaveAttribute("d", extensionIcon ?? "");
    await editor.press("End");
    await page.keyboard.insertText("from menu");
    await editor.press("Enter");
    const calls = async () => (await readFile(marker, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line));
    await expect.poll(calls).toEqual([{ sessionId: sdkId, args: "from menu" }]);
    await expect(editor).toHaveText("");
    await expect(page.locator("[data-agent-activity]")).toHaveCount(0);
    await expect(page.getByText("/workspace-greet from menu", { exact: true })).toHaveCount(0);

    await editor.fill("/workspace-greet typed directly");
    await editor.press("Enter");
    await expect.poll(calls).toEqual([{ sessionId: sdkId, args: "from menu" }, { sessionId: sdkId, args: "typed directly" }]);
    await expect(editor).toHaveText("");
    await addCommand.click();
    await expect(option(`workspace-greet ${description}`)).toBeVisible();
    await expect(option("terminal-only")).toHaveCount(0);
    await addCommand.click();

    await editor.fill(`/${skill}`);
    const skillOption = option(`${skill} ${skillDescription}`);
    await expect(skillOption.locator("svg")).toBeVisible();
    await skillOption.click();
    await expect(editor).toHaveAttribute("data-phase", "claimed");
    const skillBadge = editor.locator("[data-command-badge]");
    await expect(skillBadge).toHaveText("workspace-review");
    await expect(skillBadge).toHaveAttribute("title", `/${skill}`);
    await expect(skillBadge.locator("svg path").first()).toHaveAttribute("d", skillIcon ?? "");
    await editor.press("End");
    await page.keyboard.insertText("review this");
    await expect(editor).toHaveText("workspace-review review this");
    await expect(skillBadge).toHaveText("workspace-review");
    await editor.press("ControlOrMeta+a");
    await editor.press("Backspace");
    await expect(editor).toHaveText("");
    await expect(skillBadge).toHaveCount(0);
    await expect(editor).toBeFocused();
    await editor.press("/");
    await page.keyboard.insertText(`${skill} pasted arguments`);
    await expect(skillBadge).toHaveText("workspace-review");
    await expect(editor).toHaveText("workspace-review pasted arguments");

    await post("/api/session/select", { sessionId: sdkId, workspaceId: tuiWorkspaceId, id: tuiId, path: "" });
    expect(await get("/api/commands")).toEqual([{ name: "terminal-only" }]);
    await addCommand.click();
    await expect(option("terminal-only")).toBeVisible();
    await expect(option(`workspace-greet ${description}`)).toHaveCount(0);
  } finally {
    await page.close().catch(() => {});
    await handlers.get("session_shutdown")?.({ reason: "quit" }, tui);
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
