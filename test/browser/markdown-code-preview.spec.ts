import { test, expect } from "@playwright/test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { startBridge, type BridgeHost } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import type { SessionView, ViewMessage } from "../../src/server/sessions/view.ts";

const webRoot = fileURLToPath(new URL("../../web/dist/", import.meta.url));

function makeHost(cwd: string, getSession: () => SessionView): BridgeHost {
  return {
    snapshot: getSession,
    models: () => [{ provider: "example", id: "model", name: "Example" }],
    send() {},
    abort() {},
    async newSession() {},
    async setModel() {},
    async setThinkingLevel() {},
    config: () => ({
      projectTrusted: false,
      global: { packages: [], extensions: [], skills: [] },
      project: { packages: [], extensions: [], skills: [] },
      installed: { packages: [], extensions: [], skills: [] },
    }),
    async updateConfig() { return this.config(); },
    async workspaces() { return { items: [{ id: "w", path: cwd, title: "Preview workspace" }], activeId: "w", sessions: [] }; },
    async addWorkspace() {},
    async selectWorkspace() {},
    async newSessionInWorkspace() {},
    async removeWorkspace() {},
    async selectSession() {},
  };
}

test("renders SVG, Mermaid, and HTML code blocks safely with zero parent CSP violations", async ({ page }) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-code-preview-e2e-"));
  const markdown = [
    "### SVG graphic",
    "```svg",
    '<svg viewBox="0 0 120 60" onload="window.__pwnSvg = 1"><script>window.__pwnSvg = 2</script><rect width="120" height="60" rx="8" fill="#2563eb" /><text x="60" y="36" text-anchor="middle" fill="#ffffff" font-size="14">SVG OK</text></svg>',
    "```",
    "",
    "### Mermaid flowchart",
    "```mermaid",
    "flowchart LR",
    "  A[Start] --> B[Rendered]",
    '  click A "javascript:window.__pwnMermaid=1"',
    "```",
    "",
    "### Broken Mermaid",
    "```mermaid",
    "flowchart LR",
    "  A --> --> B[[[invalid",
    "```",
    "",
    "### HTML interactive card",
    "```html",
    '<div id="card" style="padding:16px;background:#eef6ff;border-radius:8px;">',
    '  <button id="btn" type="button">Count: 0</button>',
    '  <a id="ext" href="https://example.com/blocked">External</a>',
    '  <div id="sec"></div>',
    "</div>",
    "<script>",
    "  let n = 0;",
    "  const btn = document.getElementById('btn');",
    "  btn.addEventListener('click', () => { n += 1; btn.textContent = 'Count: ' + n; });",
    "  const sec = document.getElementById('sec');",
    "  const checks = [];",
    "  try { void window.parent.document.title; checks.push('parent:LEAK'); } catch { checks.push('parent:blocked'); }",
    "  try { localStorage.getItem('pi-web-locale'); checks.push('storage:LEAK'); } catch { checks.push('storage:blocked'); }",
    "  fetch('/api/state').then(() => { sec.textContent = checks.concat('fetch:LEAK').join(','); }).catch(() => { sec.textContent = checks.concat('fetch:blocked').join(','); });",
    "</script>",
    "```",
  ].join("\n");

  const assistant: ViewMessage = {
    id: "m-preview",
    role: "assistant",
    timestamp: new Date().toISOString(),
    blocks: [{ kind: "text", text: markdown }],
  };
  const session: SessionView = {
    schemaVersion: 1,
    sessionId: "preview-session",
    cwd,
    name: "Preview chat",
    model: "example/model",
    thinkingLevel: "off",
    thinkingLevels: ["off"],
    idle: true,
    contextUsage: null,
    messages: [assistant],
    pluginEntries: [],
    streaming: null,
  };

  const bridge = await startBridge(
    makeHost(cwd, () => session),
    webRoot,
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    { pluginSettingsFile: join(cwd, "preferences.json") },
  );

  const pageErrors: string[] = [];
  const parentCspViolations: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem("pi-web-locale", "en");
    (window as unknown as { __cspViolations: string[] }).__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      (window as unknown as { __cspViolations: string[] }).__cspViolations.push(`${event.violatedDirective}:${event.blockedURI}`);
    });
  });

  try {
    await page.goto(bridge.url);
    const blocks = page.locator(".md-code-block");
    await expect(blocks).toHaveCount(4);

    // 1. SVG defaults to preview mode, renders via inert blob <img>, toggles to source, and opens lightbox.
    const svgBlock = blocks.nth(0);
    await expect(svgBlock).toHaveAttribute("data-code-preview-mode", "preview");
    const svgImg = svgBlock.locator('[data-code-preview-kind="svg"] img');
    await expect(svgImg).toBeVisible();
    await expect.poll(() => svgImg.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    await svgImg.click();
    await expect(page.getByRole("dialog", { name: "Code preview" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Code preview" })).toHaveCount(0);
    await svgBlock.locator('[data-code-preview-action="code"]').click();
    await expect(svgBlock).toHaveAttribute("data-code-preview-mode", "code");
    await expect(svgBlock.locator("pre")).toContainText("SVG OK");

    // 2. Valid Mermaid defaults to preview mode and renders an SVG diagram via the isolated sandbox.
    const mermaidBlock = blocks.nth(1);
    await expect(mermaidBlock).toHaveAttribute("data-code-preview-mode", "preview");
    const mermaidImg = mermaidBlock.locator('[data-code-preview-kind="mermaid"] img');
    await expect(mermaidImg).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => mermaidImg.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);

    // 3. Invalid Mermaid falls back gracefully to source with an inline error banner.
    const brokenMermaidBlock = blocks.nth(2);
    await expect(brokenMermaidBlock.locator("[data-code-preview-error]")).toBeVisible({ timeout: 15_000 });
    await expect(brokenMermaidBlock).toHaveAttribute("data-code-preview-mode", "code");
    await expect(brokenMermaidBlock.locator("pre")).toContainText("invalid");

    // 4. HTML defaults to source mode, runs inside an isolated sandbox iframe on click, and blocks host escape.
    const htmlBlock = blocks.nth(3);
    await expect(htmlBlock).toHaveAttribute("data-code-preview-mode", "code");
    await expect(htmlBlock.locator("iframe")).toHaveCount(0);
    await htmlBlock.locator('[data-code-preview-action="preview"]').click();
    await expect(htmlBlock).toHaveAttribute("data-code-preview-mode", "preview");
    const htmlIframe = htmlBlock.locator('[data-code-preview-kind="html"] iframe');
    await expect(htmlIframe).toBeVisible();
    await expect(htmlIframe).toHaveAttribute("sandbox", "allow-scripts");

    const frame = htmlBlock.frameLocator('[data-code-preview-kind="html"] iframe');
    await expect(frame.locator("#btn")).toHaveText("Count: 0");
    await frame.locator("#btn").click();
    await expect(frame.locator("#btn")).toHaveText("Count: 1");
    await expect(frame.locator("#sec")).toHaveText("parent:blocked,storage:blocked,fetch:blocked");

    // Clicking an external link inside HTML preview does not navigate parent or iframe.
    const beforeUrl = page.url();
    await frame.locator("#ext").click();
    await page.waitForTimeout(150);
    expect(page.url()).toBe(beforeUrl);
    await expect(frame.locator("#btn")).toHaveText("Count: 1");

    // Verify XSS payloads never executed in the parent page and parent CSP stayed clean.
    const globals = await page.evaluate(() => ({
      svg: (window as unknown as Record<string, unknown>).__pwnSvg,
      mermaid: (window as unknown as Record<string, unknown>).__pwnMermaid,
      csp: (window as unknown as { __cspViolations: string[] }).__cspViolations,
    }));
    expect(globals.svg).toBeUndefined();
    expect(globals.mermaid).toBeUndefined();
    expect(globals.csp).toEqual([]);
    expect(parentCspViolations).toEqual([]);
    expect(pageErrors).toEqual([]);
  } finally {
    await bridge.close();
    await rm(cwd, { recursive: true, force: true });
  }
});

test("streaming keeps svg and mermaid in source mode until settled", async ({ page }) => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-code-preview-stream-"));
  const text = [
    "```svg",
    '<svg viewBox="0 0 80 40"><rect width="80" height="40" fill="#10b981" /></svg>',
    "```",
  ].join("\n");
  const msg = (id: string): ViewMessage => ({
    id,
    role: "assistant",
    timestamp: new Date().toISOString(),
    blocks: [{ kind: "text", text }],
  });
  let session: SessionView = {
    schemaVersion: 1,
    sessionId: "stream-preview",
    cwd,
    name: "Streaming preview",
    model: "example/model",
    thinkingLevel: "off",
    thinkingLevels: ["off"],
    idle: false,
    contextUsage: null,
    messages: [],
    pluginEntries: [],
    streaming: msg("stream"),
  };
  const bridge = await startBridge(
    makeHost(cwd, () => session),
    webRoot,
    new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }),
    { pluginSettingsFile: join(cwd, "preferences.json") },
  );
  await page.addInitScript(() => {
    if (window !== window.top) return;
    localStorage.setItem("pi-web-locale", "en");
  });
  try {
    await page.goto(bridge.url);
    const block = page.locator(".md-code-block").first();
    await expect(block.locator("pre")).toContainText("<svg");
    await expect(block.locator('[data-code-preview-kind="svg"]')).toHaveCount(0);

    session = { ...session, idle: true, streaming: null, messages: [msg("done")] };
    bridge.publish({ type: "snapshot", session });
    await expect(block).toHaveAttribute("data-code-preview-mode", "preview");
    await expect(block.locator('[data-code-preview-kind="svg"] img')).toBeVisible();
  } finally {
    await bridge.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
