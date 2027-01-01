// pi-video spike end to end through the REAL host: authenticated HTTP bridge, manager + forked worker running the
// packed plugin, retained SDK AgentSession (scripted model stream, real tool execution incl. the SDK's own `write`),
// the host job runner with the real pinned OpenFilm, the host's own Studio, and the per-plugin frame-src CSP.
// The person's edit goes through Studio's own edit API, as its editor sends it.
// Needs PI_VIDEO_TGZ (packed @chengzhiyi/pi-video); PI_OPENFILM_TARBALLS (folder of the pinned tarballs) avoids the registry.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { WorkspaceSessions } from "../../src/server/sessions/workspace-sessions.ts";
import { startBridge } from "../../src/server/transport/bridge.ts";
import { NodeTelemetry } from "../../src/platform/telemetry/telemetry.ts";
import { terminalHost } from "../helpers/terminal-host.ts";
import { HostedJobRunner } from "../../src/server/plugins/hosted/capabilities/jobs.ts";
import { DEFAULT_POLICIES, officialPlugin } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";

const TGZ = process.env.PI_VIDEO_TGZ ?? "", TARBALLS = process.env.PI_OPENFILM_TARBALLS ?? "";
const ID = "@chengzhiyi/pi-video";
const catalog = [officialPlugin(ID)];
const TITLE = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#0d1117;color:#fff;font-family:"PingFang SC","Noto Sans CJK SC",sans-serif}#t{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:140px;font-weight:700}</style></head>
<body><div id="t">你好，视频</div><script type="module">window.film={duration:2,ready:()=>document.fonts.ready,frame(t){document.getElementById("t").style.opacity=String(Math.min(1,t/0.6))}};</script></body></html>
`;
const FILM_V1 = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=1280, height=720">
</head>
<body>
<section>
  <iframe id="title" src="title.html"></iframe>
</section>
</body>
</html>
`;
// The agent's second write starts from its own v1 copy (it never re-read): the person's override is missing in it.
const FILM_V2_STALE = FILM_V1.replace('<iframe id="title" src="title.html"></iframe>', '<iframe id="title" src="title.html"></iframe>\n  <iframe id="end" src="title.html#t=0,1.5" at="2"></iframe>');

test("pi-video through the real host: tools, look image, person edit in Studio kept over a stale agent write, render job, frame-src", { timeout: 600_000, skip: !TGZ || !existsSync(TGZ) ? "set PI_VIDEO_TGZ" : false }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hosted-video-")));
  const prior = process.env.PI_CODING_AGENT_DIR; process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  const workerEntry = join(root, "worker.mjs");
  await build({ entryPoints: [new URL("../../src/server/plugins/hosted/runtime/worker-entry.ts", import.meta.url).pathname], outfile: workerEntry, bundle: true, platform: "node", format: "esm", logLevel: "silent" });
  const jobs = new HostedJobRunner({ root: join(root, "hosted", "toolchains"), policy: id => DEFAULT_POLICIES.get(id)?.jobs,
    ...(TARBALLS ? { tarball: async (pkg: { name: string; version: string }) => readFile(join(TARBALLS, `${pkg.name}-${pkg.version}.tgz`)) } : {}) });
  let sessions!: WorkspaceSessions;
  const scope = (cwd: string, sessionId: string) => ({ cwd, sessionId, workspaceId: "trusted-workspace" });
  const integration = new HostedPluginIntegration({ root: join(root, "hosted"), hostVersion: "0.1.52", workerEntry, ownerId: "owner", catalog,
    devArchives: new Map([[ID, TGZ]]),
    capabilities: { secrets: { get: async () => null } as never, jobs },
    resolveSession: (sessionId: string) => { const r = sessions?.hostedScope(sessionId); return r ? scope(r.cwd, sessionId) : null; },
    fetch: (async () => { throw new Error("no registry access in this test"); }) as typeof fetch });
  sessions = new WorkspaceSessions(() => {}, () => undefined, () => false, undefined, undefined, undefined, [], { adapter: integration.adapter, scope });
  await integration.start();
  await sessions.open(root, "new"); const session = sessions.session!;
  const { host } = terminalHost(root); host.hosted = integration.handlers;
  const bridge = await startBridge(host, new URL("../../web/dist", import.meta.url).pathname, new NodeTelemetry({ env: { PI_WEB_SENTRY_ENABLED: "false" }, monitor: false }), { pluginSettingsFile: join(root, "preferences.json") });
  t.after(async () => { integration.adapter.thaw(); await integration.shutdown(); await bridge.close(); await sessions.dispose(); if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = prior; await rm(root, { recursive: true, force: true }); });
  const url = new URL(bridge.url), headers = { Authorization: `Bearer ${url.hash.slice(1)}`, Origin: url.origin, "Content-Type": "application/json" };
  const post = async (route: string, body: unknown) => { const r = await fetch(url.origin + "/api/hosted-plugins/" + route, { method: "POST", headers, body: JSON.stringify(body) }); return { status: r.status, body: await r.json() }; };

  const timings: Record<string, number> = {}; let t0 = performance.now();
  assert.equal((await post("manage", { pluginId: ID, operation: "install" })).status, 200);
  const enabled = await post("manage", { pluginId: ID, operation: "enable" }); assert.equal(enabled.status, 200, JSON.stringify(enabled.body).slice(0, 400));
  timings.installEnableMs = Math.round(performance.now() - t0);
  const card = enabled.body.plugins.find((p: { pluginId: string }) => p.pluginId === ID);
  // Before Studio ever ran, the document already names the port the host keeps for it (a frame cannot reload itself).
  const before = await fetch(url.origin + card.documentUrl);
  const kept = /frame-src (http:\/\/127\.0\.0\.1:\d+);/.exec(before.headers.get("content-security-policy")!)?.[1];
  assert.ok(kept, before.headers.get("content-security-policy")!);

  const model = session.modelRuntime.getModels("openai")[0]!;
  await session.modelRuntime.setRuntimeApiKey("openai", "fixture-no-network"); await session.setModel(model);
  const script: AssistantMessage["content"][] = [];
  session.agent.streamFunction = async m => {
    const content = script.shift() ?? [{ type: "text" as const, text: "Done." }];
    const message: AssistantMessage = { role: "assistant", api: m.api, provider: m.provider, model: m.id, timestamp: Date.now(), content, stopReason: content.some(c => c.type === "toolCall") ? "toolUse" : "stop",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
    const stream = createAssistantMessageEventStream(); stream.push({ type: "start", partial: message }); stream.push({ type: "done", reason: message.stopReason as "toolUse" | "stop", message }); stream.end(message); return stream;
  };
  const call = (id: string, name: string, args: Record<string, unknown>) => ({ type: "toolCall" as const, id, name, arguments: args as never });
  const resultOf = (id: string) => {
    const r = session.messages.find(m => m.role === "toolResult" && m.toolCallId === id);
    assert.ok(r && r.role === "toolResult", `no result for ${id}`);
    return r;
  };
  const textOf = (id: string) => (resultOf(id).content.find(c => c.type === "text") as { text: string } | undefined)?.text ?? "";

  // Turn 1: deferred by default → activate on demand → open, write the film with the SDK's own write tool, look.
  assert.equal(session.getAllTools().find(tool => tool.name === "video_open")?.exposure, "deferred");
  assert.ok(session.getActiveToolNames().includes("tool_search"));
  assert.equal(integration.adapter.activatePluginTools(session.sessionManager.getSessionId(), ID), true);
  assert.deepEqual(["video_open", "video_look", "video_render", "video_job", "video_manual"].filter(n => !session.getActiveToolNames().includes(n)), []);
  script.push([call("o1", "video_open", { folder: "videos/hello" })],
    [call("w1", "write", { path: "videos/hello/title.html", content: TITLE }), call("w2", "write", { path: "videos/hello/film.html", content: FILM_V1 })],
    [call("l1", "video_look", { folder: "videos/hello" })]);
  t0 = performance.now();
  await session.prompt("Make a 2 second title video that says 你好，视频");
  timings.turn1Ms = Math.round(performance.now() - t0);
  assert.equal(resultOf("o1").isError, false, textOf("o1"));
  assert.match(textOf("o1"), /Opened videos\/hello in Studio/);
  assert.doesNotMatch(textOf("o1"), /key=/, "Studio's key never reaches the model");
  const look1 = resultOf("l1");
  assert.equal(look1.isError, false, textOf("l1"));
  assert.match(textOf("l1"), /same t, same picture/);
  const image = look1.content.find(c => c.type === "image");
  assert.ok(image && image.type === "image" && image.mimeType === "image/png", "the agent sees the contact sheet");

  // The frame document now allows exactly the host's Studio origin; the frame action gives the keyed address.
  const generation = (await integration.inventory()).plugins.find(p => p.pluginId === ID)!.generation!;
  const sessionId = session.sessionManager.getSessionId();
  const studio = await post("action", { pluginId: ID, generation, sessionId, action: "studio", input: {} });
  assert.equal(studio.status, 200, JSON.stringify(studio.body));
  const s = studio.body.value ?? studio.body;
  assert.equal(s.open, true); assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/open\?key=/);
  const after = await fetch(url.origin + card.documentUrl);
  assert.match(after.headers.get("content-security-policy")!, new RegExp(`frame-src ${s.origin.replace(/[.:/]/g, "\\$&")};`));
  assert.notEqual(new URL(s.origin).port, "4747", "never the person's own Studio port");
  assert.equal(s.origin, kept, "Studio started on the port the first document named");

  // The person edits the title text in Studio (its editor's own API, with the key).
  const key = new URL(s.url).searchParams.get("key")!, project = decodeURIComponent(new URL(s.url).searchParams.get("to")!).split("/").pop();
  const edit = await fetch(`${s.origin}/api/projects/${project}/edit`, { method: "POST", headers: { "x-studio-key": key, "content-type": "application/json" },
    body: JSON.stringify({ base: null, ops: [{ op: "set", clip: "title", field: "overrides", value: [{ at: "#t", text: "你好，世界" }] }] }) });
  assert.equal(edit.status, 200, await edit.clone().text());
  const filmPath = join(root, "videos", "hello", "film.html");
  assert.match(await readFile(filmPath, "utf8"), /你好，世界/);

  // Turn 2: the agent writes film.html from its stale copy (adds an end clip), then looks: Studio kept the person's
  // override, took the agent's clip, and the look output tells the agent.
  script.push([call("w3", "write", { path: "videos/hello/film.html", content: FILM_V2_STALE })], [call("l2", "video_look", {})], [call("r1", "video_render", {})]);
  await session.prompt("Add a short end card");
  await new Promise(r => setTimeout(r, 500));
  const merged = await readFile(filmPath, "utf8");
  assert.match(merged, /你好，世界/, "the person's edit survived the stale write");
  assert.match(merged, /id="end"/, "the agent's change landed");
  assert.match(textOf("l2"), /person changed these in Studio while you worked/);
  assert.match(textOf("l2"), /✎ title\s+changed in Studio/);
  const render = JSON.parse(textOf("r1"));
  assert.ok(render.jobId);

  // Turn 3: wait on the render.
  script.push([call("j1", "video_job", { jobId: render.jobId, waitMs: 25_000 })]);
  t0 = performance.now();
  await session.prompt("Is it rendered?");
  const job = JSON.parse(textOf("j1"));
  timings.renderWaitMs = Math.round(performance.now() - t0);
  assert.equal(job.state, "done", JSON.stringify(job));
  assert.deepEqual(job.files, ["videos/hello/hello.mp4"]);
  console.log(JSON.stringify({ timings, sheetBytes: Buffer.from((image as { data: string }).data, "base64").length, studioOrigin: s.origin }));
});
