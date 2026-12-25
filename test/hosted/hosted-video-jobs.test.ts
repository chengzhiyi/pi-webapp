// pi-video: the host job runner. Part 1 uses a fake toolchain (built here as an npm-style tarball) for the security
// edges, install states and downloads; part 2 runs the REAL pinned OpenFilm with local tarballs
// (PI_OPENFILM_TARBALLS) or from the npm registry (PI_VIDEO_REAL=1), and requires ffmpeg and Chromium.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HostedJobRunner, integrityMatches, redact, type JobView, type ToolchainStatus } from "../../src/server/plugins/hosted/capabilities/jobs.ts";
import { HostedPluginIntegration } from "../../src/server/plugins/hosted/lifecycle/integration.ts";
import { OPENFILM, type ToolchainDefinition } from "../../src/server/plugins/hosted/capabilities/toolchains.ts";
import { hostedFrameCsp, HOSTED_FRAME_CSP } from "../../src/server/plugins/hosted/views/frame-csp.ts";

const PLUGIN = "@chengzhiyi/pi-video";
const scopeOf = (cwd: string) => ({ cwd, sessionId: "s1", workspaceId: "w1" });
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64");

async function fakeTarball(dir: string): Promise<Buffer> {
  const pkg = join(dir, "package");
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "fake-tool", version: "1.0.0" }));
  await writeFile(join(pkg, "prepare.mjs"), `import { writeFileSync } from "node:fs"; writeFileSync("prepared.txt", process.env.FAKE_HOME ?? "");`);
  await writeFile(join(pkg, "bin.mjs"), `
import { writeFileSync } from "node:fs";
const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "env") console.log(JSON.stringify(process.env));
else if (cmd === "echo") console.log(JSON.stringify(rest));
else if (cmd === "sleep") setTimeout(() => {}, 60_000);
else if (cmd === "noise") { for (let i = 0; i < 5000; i++) console.log("line " + i + " " + "x".repeat(40)); }
else if (cmd === "png") { writeFileSync("out.png", Buffer.from(${JSON.stringify(PNG.toString("base64"))}, "base64")); console.log("→ out.png"); console.log("→ ../escape.png"); }
else if (cmd === "key") console.log("Studio   http://127.0.0.1:1234/open?key=0123456789abcdef0123&to=%2Fprojects%2Fx");
else if (cmd === "fail") { console.error("boom"); process.exit(3); }
`);
  execFileSync("tar", ["--format", "ustar", "-czf", join(dir, "fake.tgz"), "package"], { cwd: dir, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return readFile(join(dir, "fake.tgz"));
}
const integrityOf = (b: Buffer) => `sha512-${createHash("sha512").update(b).digest("base64")}`;
const until = async (fn: () => Promise<boolean>, ms = 20_000) => { const end = Date.now() + ms; while (!await fn()) { if (Date.now() > end) throw new Error("timed out"); await new Promise(r => setTimeout(r, 50)); } };

test("job runner: install states, reviewed commands only, workspace-bound folders, minimal env, cancel/timeout/concurrency, bounded outputs", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "video-jobs-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tarball = await fakeTarball(join(root, "src"));
  const workspace = join(root, "ws"); await mkdir(join(workspace, "film"), { recursive: true });
  await mkdir(join(root, "outside"));
  await symlink(join(root, "outside"), join(workspace, "link"));
  const echo = (...a: string[]) => ({ argv: () => a, maxRunMs: 10_000, concurrency: 1 });
  const fake = (system: string[] = []): ToolchainDefinition => ({
    id: "fake", packages: [{ name: "fake-tool", version: "1.0.0", integrity: integrityOf(tarball), tarball: "https://registry.npmjs.org/fake-tool/-/fake-tool-1.0.0.tgz" }],
    entry: "fake-tool/bin.mjs", node: [22, 2], system, systemHelp: "install it", env: home => ({ FAKE_HOME: home }),
    prepare: [{ label: "Prepare", entry: "fake-tool/prepare.mjs", args: [], maxRunMs: 10_000 }],
    commands: {
      env: echo("env"), sleep: { argv: () => ["sleep"], maxRunMs: 60_000, concurrency: 1 }, slow: { argv: () => ["sleep"], maxRunMs: 300, concurrency: 1 },
      noise: echo("noise"), fail: echo("fail"), key: echo("key"), say: { argv: i => ["echo", String(i.word)], maxRunMs: 10_000, concurrency: 2 },
      png: { argv: () => ["png"], maxRunMs: 10_000, concurrency: 1, outputs: o => ({ images: [...o.matchAll(/^→ (.+)$/gm)].map(m => m[1]!), files: [] }) },
    },
    services: {},
  });
  const policies = new Map([[PLUGIN, { toolchain: "fake", commands: ["env", "sleep", "slow", "noise", "fail", "say", "png", "key"], services: [] }]]);
  let downloads = 0;
  const runner = new HostedJobRunner({ root: join(root, "toolchains"), policy: id => policies.get(id), toolchains: new Map([["fake", fake()]]), tarball: async () => { downloads++; return tarball; } });
  t.after(() => runner.dispose());
  const call = (method: string, input: unknown, plugin = PLUGIN, cwd = workspace) => runner.call(plugin, scopeOf(cwd), method, input) as Promise<JobView>;
  const status = () => runner.call(PLUGIN, scopeOf(workspace), "toolchain.status", {}) as Promise<ToolchainStatus>;

  // Not installed: a command never waits on the download; it starts the install and says so.
  assert.equal((await status()).state, "missing");
  await assert.rejects(call("jobs.start", { command: "env" }), (e: { code?: string }) => e.code === "toolchain_not_ready");
  await until(async () => (await status()).state === "ready");
  assert.equal(await readFile(join(root, "toolchains", "fake", "home", "prepared.txt"), "utf8"), join(root, "toolchains", "fake", "home"), "the prepare step ran once, in the toolchain's home");

  // Integrity is checked before anything is installed.
  assert.equal(integrityMatches(tarball, fake().packages[0]!.integrity), true);
  const tampered = new HostedJobRunner({ root: join(root, "tc2"), policy: id => policies.get(id), toolchains: new Map([["fake", fake()]]), tarball: async () => Buffer.concat([tarball, Buffer.from([0])]) });
  await tampered.call(PLUGIN, scopeOf(workspace), "toolchain.prepare", {});
  await until(async () => (await tampered.call(PLUGIN, scopeOf(workspace), "toolchain.status", {}) as ToolchainStatus).state === "error");
  assert.match((await tampered.call(PLUGIN, scopeOf(workspace), "toolchain.status", {}) as ToolchainStatus).error!.message, /pinned integrity/);
  // A later command retries the install (a network error may pass), and it fails the same way: nothing runs.
  await assert.rejects(tampered.call(PLUGIN, scopeOf(workspace), "jobs.start", { command: "env" }), (e: { code?: string; message?: string }) => e.code === "toolchain_not_ready" || /pinned integrity/.test(String(e.message)));
  await until(async () => (await tampered.call(PLUGIN, scopeOf(workspace), "toolchain.status", {}) as ToolchainStatus).state === "error");
  assert.equal(existsSync(join(root, "tc2", "fake", "home", "prepared.txt")), false);
  // A missing system program is reported, with how to get it.
  const lacking = new HostedJobRunner({ root: join(root, "tc3"), policy: id => policies.get(id), toolchains: new Map([["fake", fake(["no-such-program-x"])]]), tarball: async () => tarball });
  assert.deepEqual((await lacking.call(PLUGIN, scopeOf(workspace), "toolchain.status", {}) as ToolchainStatus).missing, ["no-such-program-x"]);

  // Reviewed commands only; unknown plugins have nothing.
  await assert.rejects(call("jobs.start", { command: "update" }), /not reviewed/);
  await assert.rejects(call("jobs.start", { command: "env" }, "@someone/else"), /No reviewed jobs policy/);
  // Folders stay inside the workspace (relative, no `..`, no dot folders, no symlink out, also for new nested folders).
  for (const folder of ["../outside", "/tmp", "link", "link/new", ".film", "film/../../x"]) await assert.rejects(call("jobs.start", { command: "env", folder }), /workspace|folder/i, folder);
  assert.equal(existsSync(join(root, "outside", "new")), false);

  // Minimal environment: none of the host's secrets or Node/npm configuration.
  process.env.PI_SECRET_FOR_TEST = "leak"; process.env.NODE_OPTIONS = "--inspect"; process.env.npm_config_registry = "https://evil.example";
  const env = await call("jobs.start", { command: "env", folder: "film/new/deep", waitMs: 10_000 });
  delete process.env.PI_SECRET_FOR_TEST; delete process.env.NODE_OPTIONS; delete process.env.npm_config_registry;
  assert.equal(env.state, "done", env.output); assert.equal(env.folder, "film/new/deep");
  const seen = JSON.parse(env.output.trim().split("\n").pop()!) as Record<string, string>;
  assert.equal(seen.PI_SECRET_FOR_TEST, undefined); assert.equal(seen.NODE_OPTIONS, undefined); assert.equal(seen.npm_config_registry, undefined);
  assert.equal(seen.FAKE_HOME, join(root, "toolchains", "fake", "home"));
  assert.equal(downloads, 1, "installed once");

  // Arguments come from typed input through the reviewed builder, as one argv element each (no shell).
  const said = await call("jobs.start", { command: "say", args: { word: "a b; rm -rf ~" }, waitMs: 10_000 });
  assert.deepEqual(JSON.parse(said.output.trim()), ["a b; rm -rf ~"]);
  // Service keys never come back.
  const keyed = await call("jobs.start", { command: "key", waitMs: 10_000 });
  assert.doesNotMatch(keyed.output, /0123456789abcdef0123/); assert.match(keyed.output, /key=\[redacted\]/);
  assert.equal(redact("?key=deadbeefdeadbeef&x"), "?key=[redacted]&x");

  // Background job: returns at once, can be cancelled; another workspace or plugin cannot see it.
  assert.equal(runner.hasActiveJobs(), false);
  const sleeping = await call("jobs.start", { command: "sleep" });
  assert.equal(sleeping.state, "running");
  assert.equal(runner.hasActiveJobs(), true);
  await assert.rejects(call("jobs.start", { command: "sleep" }), /already running/);
  await assert.rejects(call("jobs.status", { jobId: sleeping.jobId }, PLUGIN, join(workspace, "film")), /No such job/);
  const listed = await runner.call(PLUGIN, scopeOf(workspace), "jobs.list", {}) as { jobs: JobView[] };
  assert.equal(listed.jobs[0]!.jobId, sleeping.jobId); assert.equal(listed.jobs[0]!.state, "running");
  assert.equal(((await runner.call(PLUGIN, scopeOf(join(workspace, "film")), "jobs.list", {})) as { jobs: JobView[] }).jobs.length, 0);
  const cancelled = await call("jobs.cancel", { jobId: sleeping.jobId });
  assert.equal(cancelled.state, "cancelled");
  assert.equal(runner.hasActiveJobs(), false);
  const slow = await call("jobs.start", { command: "slow", waitMs: 10_000 });
  assert.equal(slow.state, "timed_out");

  const failed = await call("jobs.start", { command: "fail", waitMs: 10_000 });
  assert.equal(failed.state, "failed"); assert.equal(failed.exitCode, 3); assert.match(failed.output, /boom/);
  const noise = await call("jobs.start", { command: "noise", waitMs: 10_000 });
  assert.ok(noise.output.length <= 64 * 1024 && noise.output.includes("line 4999"), "output keeps the last 64 KiB");

  // Images: read back only from inside the workspace.
  const png = await call("jobs.start", { command: "png", folder: "film", waitMs: 10_000 });
  assert.equal(png.images?.length, 1); assert.equal(png.images![0]!.path, "film/out.png"); assert.equal(png.images![0]!.mimeType, "image/png");
});

test("toolchain download: mirror registry, resumes after a stall from where it stopped, offline folder", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "video-download-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const tarball = await fakeTarball(join(root, "src"));
  const def: ToolchainDefinition = { id: "fake", packages: [{ name: "fake-tool", version: "1.0.0", integrity: integrityOf(tarball), tarball: "https://registry.npmjs.org/fake-tool/-/fake-tool-1.0.0.tgz" }],
    entry: "fake-tool/bin.mjs", node: [22, 2], system: [], systemHelp: "", env: () => ({}), prepare: [], commands: { echo: { argv: () => ["echo", "ok"], maxRunMs: 10_000, concurrency: 1 } }, services: {} };
  const policy = () => ({ toolchain: "fake", commands: ["echo"], services: [] });
  const urls: string[] = [], ranges: (string | null)[] = [];
  let first = true;
  // The first response stalls after half the bytes; the retry asks for the rest.
  const fakeFetch = (async (url: URL, init: RequestInit) => {
    urls.push(String(url)); const range = (init.headers as Record<string, string>).Range ?? null; ranges.push(range);
    const from = range ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
    const body = tarball.subarray(from);
    if (first) {
      first = false;
      const half = body.subarray(0, Math.floor(body.length / 2));
      const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(half)); init.signal!.addEventListener("abort", () => c.error(new Error("aborted"))); } });
      return new Response(stream, { status: 200, headers: { "content-length": String(body.length) } });
    }
    return new Response(new Uint8Array(body), { status: range ? 206 : 200, headers: { "content-length": String(body.length) } });
  }) as unknown as typeof fetch;
  const runner = new HostedJobRunner({ root: join(root, "tc"), policy, toolchains: new Map([["fake", def]]), registry: "https://registry.npmmirror.com", fetch: fakeFetch, idleMs: 200 });
  t.after(() => runner.dispose());
  await runner.call(PLUGIN, scopeOf(root), "toolchain.prepare", {});
  await until(async () => (await runner.call(PLUGIN, scopeOf(root), "toolchain.status", {}) as ToolchainStatus).state !== "installing" && urls.length > 0);
  const s = await runner.call(PLUGIN, scopeOf(root), "toolchain.status", {}) as ToolchainStatus;
  assert.equal(s.state, "ready", JSON.stringify(s));
  assert.ok(urls.every(u => u === "https://registry.npmmirror.com/fake-tool/-/fake-tool-1.0.0.tgz"), urls.join());
  assert.equal(ranges[0], null); assert.match(String(ranges[1]), /^bytes=\d+-$/, "resumed with a Range request");

  // Offline: a folder of tarballs, no network at all.
  await mkdir(join(root, "offline")); await writeFile(join(root, "offline", "fake-tool-1.0.0.tgz"), tarball);
  const offline = new HostedJobRunner({ root: join(root, "tc-offline"), policy, toolchains: new Map([["fake", def]]), tarballDir: join(root, "offline"), fetch: (async () => { throw new Error("no network"); }) as typeof fetch });
  t.after(() => offline.dispose());
  await offline.call(PLUGIN, scopeOf(root), "toolchain.prepare", {});
  await until(async () => (await offline.call(PLUGIN, scopeOf(root), "toolchain.status", {}) as ToolchainStatus).state === "ready");
});

const TARBALLS = process.env.PI_OPENFILM_TARBALLS ?? "";
const realOpenFilm = process.env.PI_VIDEO_REAL !== "0" && (Boolean(TARBALLS) || process.env.PI_VIDEO_REAL === "1");
test("job runner with the real pinned OpenFilm: install, look, kept Studio port, adoption, render, frame CSP, shutdown", { timeout: 900_000, skip: !realOpenFilm && "set PI_OPENFILM_TARBALLS or PI_VIDEO_REAL=1 with ffmpeg available" }, async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "video-openfilm-")));
  const workspace = join(root, "ws"), film = join(workspace, "videos", "hello");
  await mkdir(film, { recursive: true });
  await writeFile(join(film, "title.html"), `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#0d1117;color:#fff;font-family:"PingFang SC","Noto Sans CJK SC",sans-serif}#t{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:160px;font-weight:700}</style></head>
<body><div id="t">你好，视频</div><script type="module">window.film={duration:2,ready:()=>document.fonts.ready,frame(t){document.getElementById("t").style.opacity=Math.min(1,t/0.8)}};</script></body></html>`);
  await writeFile(join(film, "film.html"), `<!doctype html>\n<html>\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=1280, height=720">\n</head>\n<body>\n<section>\n  <iframe id="title" src="title.html"></iframe>\n</section>\n</body>\n</html>\n`);
  const policy = { toolchain: "openfilm", commands: ["open", "look", "render", "manual"], services: ["studio"] };
  const make = () => new HostedJobRunner({ root: join(root, "toolchains"), policy: id => id === PLUGIN ? policy : undefined, ...(TARBALLS ? { tarballDir: TARBALLS } : {}) });
  let runner = make();
  t.after(async () => { await runner.dispose(); await rm(root, { recursive: true, force: true }); });
  const call = <T = JobView>(method: string, input: unknown) => runner.call(PLUGIN, scopeOf(workspace), method, input) as Promise<T>;
  const timings: Record<string, number> = {};
  let t0 = performance.now();
  await call("toolchain.prepare", {});
  let s = await call<ToolchainStatus>("toolchain.status", {});
  while (s.state === "installing") {
    await new Promise(r => setTimeout(r, 200));
    s = await call<ToolchainStatus>("toolchain.status", {});
  }
  timings.installMs = Math.round(performance.now() - t0);
  assert.equal(s.state, "ready", JSON.stringify(s));
  assert.deepEqual(s.missing, []);

  const manual = await call("jobs.start", { command: "manual", args: { skill: "edit" }, waitMs: 25_000 });
  assert.match(manual.output, /film\.html/);

  t0 = performance.now();
  let look = await call("jobs.start", { command: "look", folder: "videos/hello", waitMs: 25_000 });
  while (look.state === "running") look = await call("jobs.status", { jobId: look.jobId, waitMs: 25_000 });
  timings.firstLookMs = Math.round(performance.now() - t0);
  assert.equal(look.state, "done", look.output);
  assert.match(look.output, /same t, same picture/);
  assert.ok(Buffer.from(look.images![0]!.data, "base64").subarray(0, 8).equals(PNG.subarray(0, 8)), "a PNG contact sheet");

  // The kept port: the frame CSP can name Studio before `open` (Studio may already run: `look` opens a project first).
  const kept = JSON.parse(await readFile(join(root, "toolchains", "openfilm", "services.json"), "utf8")).studio.port as number;
  assert.ok(kept > 1024 && kept !== 4747);
  assert.deepEqual(runner.frameOrigins(PLUGIN), [`http://127.0.0.1:${kept}`]);
  t0 = performance.now();
  const studio = await call<{ origin: string; url: string }>("services.ensure", { service: "studio", folder: "videos/hello" });
  timings.studioMs = Math.round(performance.now() - t0);
  assert.equal(studio.origin, `http://127.0.0.1:${kept}`);
  const csp = hostedFrameCsp({ frames: runner.frameOrigins(PLUGIN) });
  assert.ok(csp.includes(`frame-src http://127.0.0.1:${kept}; object-src 'none'`));
  assert.equal(hostedFrameCsp({ frames: ["http://evil.example", "http://127.0.0.1:1 http://x"] }), HOSTED_FRAME_CSP, "only exact loopback origins");
  assert.equal(hostedFrameCsp(), HOSTED_FRAME_CSP);

  // A new host instance (a restart) adopts the running Studio: same origin, still holding the person's edit record.
  const old = runner; runner = make();
  assert.deepEqual((await call<{ running: boolean; origin: string }>("services.status", { service: "studio" })), { running: true, origin: studio.origin });
  assert.deepEqual(runner.frameOrigins(PLUGIN), [studio.origin]);
  (old as unknown as { closed: boolean }).closed = true;

  t0 = performance.now();
  let render = await call("jobs.start", { command: "render", folder: "videos/hello", waitMs: 0 });
  assert.equal(render.state, "running");
  while (render.state === "running") render = await call("jobs.status", { jobId: render.jobId, waitMs: 25_000 });
  timings.render2sMs = Math.round(performance.now() - t0);
  assert.equal(render.state, "done", render.output);
  assert.deepEqual(render.files, ["videos/hello/hello.mp4"]);

  await runner.dispose();
  const stopped = await fetch(`${studio.origin}/api/health`, { signal: AbortSignal.timeout(2000) }).then(() => false, () => true);
  assert.ok(stopped, "the host's Studio stops with the host");
  console.log(JSON.stringify({ timings, sheetBytes: Buffer.from(look.images![0]!.data, "base64").length }));
});

test("projects.list: the toolchain's projects in the workspace, newest first, bounded; never dot folders, packages or symlinks", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "video-projects-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ws = join(root, "ws"), JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
  const film = async (rel: string, html: string, extra?: () => Promise<void>) => { await mkdir(join(ws, rel), { recursive: true }); await writeFile(join(ws, rel, "film.html"), html); await extra?.(); };
  await film("videos/launch", '<!doctype html><html><head><meta name="viewport" content="width=1080, height=1920"></head><body><section><iframe src="a.html"></iframe><video src="b.mp4"></video></section></body></html>', async () => {
    await mkdir(join(ws, "videos/launch/.film/cache"), { recursive: true });
    await writeFile(join(ws, "videos/launch/.film/cache/film-poster.jpg"), JPEG);
    await writeFile(join(ws, "videos/launch/.film/cache/film-duration.json"), JSON.stringify({ duration: 12.5 }));
  });
  await new Promise(r => setTimeout(r, 20));
  await film("videos/empty", "<!doctype html><html><head></head><body>\n</body></html>");
  await film("videos/empty/nested", "<html><body><img src=x></body></html>");          // inside a project: not searched
  await film("node_modules/pkg", "<html><body><img src=x></body></html>");             // packages: skipped
  await film(".hidden/x", "<html><body><img src=x></body></html>");                    // dot folders: skipped
  await film("a/b/c/d/e/deep", "<html><body><img src=x></body></html>");               // deeper than four levels: skipped
  await mkdir(join(root, "elsewhere/film"), { recursive: true }); await writeFile(join(root, "elsewhere/film/film.html"), "<html><body><img src=x></body></html>");
  await symlink(join(root, "elsewhere"), join(ws, "linked"));                           // symlinks: never followed
  const def: ToolchainDefinition = { ...OPENFILM, commands: {}, services: {} };
  const runner = new HostedJobRunner({ root: join(root, "tc"), policy: () => ({ toolchain: "openfilm", commands: [], services: [] }), toolchains: new Map([["openfilm", def]]) });
  t.after(() => runner.dispose());
  const { projects } = await runner.call(PLUGIN, scopeOf(ws), "projects.list", {}) as { projects: Record<string, unknown>[] };
  assert.deepEqual(projects.map(p => p.folder), ["videos/empty", "videos/launch"]);
  const launch = projects.find(p => p.folder === "videos/launch")!, empty = projects.find(p => p.folder === "videos/empty")!;
  assert.deepEqual([launch.width, launch.height, launch.durationS, launch.clips], [1080, 1920, 12.5, 2]);
  assert.equal(launch.poster, `data:image/jpeg;base64,${JPEG.toString("base64")}`);
  assert.deepEqual([empty.clips, empty.poster, empty.width], [0, undefined, 1920]);
  assert.equal(((await runner.call(PLUGIN, scopeOf(join(ws, "videos")), "projects.list", {})) as { projects: unknown[] }).projects.length, 2, "scoped to the invocation's workspace");
});

test("HostedPluginIntegration exposes capabilities.jobs.hasActiveJobs on its bridge handlers", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "hosted-jobs-handler-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  let active = false;
  const integration = new HostedPluginIntegration({
    root: join(root, "hosted"),
    hostVersion: "0.1.68",
    workerEntry: join(root, "unused-worker.mjs"),
    ownerId: "owner",
    catalog: [],
    policies: new Map(),
    capabilities: { secrets: { get: async () => null } as never, jobs: { hasActiveJobs: () => active, dispose: async () => {} } as unknown as HostedJobRunner },
    resolveSession: () => null,
  });
  assert.equal(integration.handlers.hasActiveJobs?.(), false);
  active = true;
  assert.equal(integration.handlers.hasActiveJobs?.(), true);
});

test("HostedJobRunner reports real heartbeatAt that stays constant while idle and advances on stdout/stderr activity", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "video-jobs-hb-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const srcDir = join(root, "src");
  const pkg = join(srcDir, "package");
  await mkdir(pkg, { recursive: true });
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "hb-tool", version: "1.0.0" }));
  await writeFile(join(pkg, "bin.mjs"), `
setTimeout(() => { console.log("frame 1/2"); }, 140);
setTimeout(() => { console.error("frame 2/2"); }, 260);
setTimeout(() => { process.exit(0); }, 340);
`);
  execFileSync("tar", ["--format", "ustar", "-czf", join(srcDir, "hb.tgz"), "package"], { cwd: srcDir, env: { ...process.env, COPYFILE_DISABLE: "1" } });
  const tarball = await readFile(join(srcDir, "hb.tgz"));
  const def: ToolchainDefinition = {
    id: "hb",
    packages: [{ name: "hb-tool", version: "1.0.0", integrity: integrityOf(tarball), tarball: "https://registry.npmjs.org/hb-tool/-/hb-tool-1.0.0.tgz" }],
    entry: "hb-tool/bin.mjs",
    node: [22, 2],
    system: [],
    systemHelp: "",
    env: () => ({}),
    prepare: [],
    commands: { pulse: { argv: () => [], maxRunMs: 10_000, concurrency: 1 } },
    services: {},
  };
  const runner = new HostedJobRunner({
    root: join(root, "toolchains"),
    policy: id => (id === PLUGIN ? { toolchain: "hb", commands: ["pulse"], services: [] } : undefined),
    toolchains: new Map([["hb", def]]),
    tarball: async () => tarball,
  });
  t.after(() => runner.dispose());
  await runner.call(PLUGIN, scopeOf(root), "toolchain.prepare", {});
  await until(async () => (await runner.call(PLUGIN, scopeOf(root), "toolchain.status", {}) as ToolchainStatus).state === "ready");

  const started = await runner.call(PLUGIN, scopeOf(root), "jobs.start", { command: "pulse", waitMs: 0 }) as JobView;
  assert.equal(started.state, "running");
  assert.equal(typeof started.heartbeatAt, "number");
  const hb0 = started.heartbeatAt;

  // Still silent before first 140ms log: heartbeatAt must NOT advance synthetically on poll
  await new Promise(r => setTimeout(r, 50));
  const idlePoll = await runner.call(PLUGIN, scopeOf(root), "jobs.status", { jobId: started.jobId, waitMs: 0 }) as JobView;
  assert.equal(idlePoll.state, "running");
  assert.equal(idlePoll.heartbeatAt, hb0, "heartbeatAt must stay constant while process produces no output");

  // Wait until stdout activity arrives and confirm heartbeatAt advances
  let afterOutput = idlePoll;
  await until(async () => {
    afterOutput = await runner.call(PLUGIN, scopeOf(root), "jobs.status", { jobId: started.jobId, waitMs: 0 }) as JobView;
    return afterOutput.output.includes("frame 1/2");
  }, 5_000);
  assert.ok(afterOutput.heartbeatAt > hb0, `expected heartbeatAt (${afterOutput.heartbeatAt}) > initial (${hb0}) after stdout output`);

  // Wait for completion and confirm final heartbeatAt >= afterOutput.heartbeatAt
  let finished = afterOutput;
  await until(async () => {
    finished = await runner.call(PLUGIN, scopeOf(root), "jobs.status", { jobId: started.jobId, waitMs: 500 }) as JobView;
    return finished.state === "done";
  }, 5_000);
  assert.ok(finished.heartbeatAt >= afterOutput.heartbeatAt);
});
