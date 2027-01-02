import assert from "node:assert/strict";
import test from "node:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { parseCatalog, parseCatalogEntry } from "../../src/server/plugins/hosted/catalog/catalog-schema.ts";
import { DEFAULT_POLICIES, OFFICIAL_ENTRIES, OFFICIAL_PLUGINS } from "../../src/server/plugins/hosted/catalog/official-catalog.ts";

const EXCALIDRAW = "@chengzhiyi/pi-excalidraw", PENCIL = "@chengzhiyi/pi-pencil", VIDEO = "@chengzhiyi/pi-video", SHEETS = "@chengzhiyi/pi-sheets", STAGE3D = "@chengzhiyi/pi-3d", DOCS = "@chengzhiyi/pi-docs";
const invalid = (pattern: RegExp) => (error: unknown) => (error as { code?: string }).code === "invalid_catalog" && pattern.test((error as Error).message);
// biome-ignore lint/suspicious/noExplicitAny: these tests deliberately corrupt arbitrary nested fields.
type Loose = Record<string, any>;
const entry = () => structuredClone(OFFICIAL_ENTRIES.find(e => e.id === PENCIL)!) as unknown as Loose;

test("official-plugins.json lists the reviewed plugins, in order", () => {
  assert.deepEqual(OFFICIAL_PLUGINS.map(p => [p.id, p.name, p.icon, p.recommendedVersion]), [
    [EXCALIDRAW, "Excalidraw", "drawing", "0.1.15"],
    [PENCIL, "OpenPencil", "design", "0.0.10"],
    [VIDEO, "Video", "video", "0.1.6"],
    [SHEETS, "Sheets", "spreadsheet", "0.1.4"],
    [STAGE3D, "3D Stage", "stage3d", "0.1.14"],
    [DOCS, "Docs", "document", "0.1.0"],
  ]);
  assert.deepEqual([...DEFAULT_POLICIES.keys()], [EXCALIDRAW, PENCIL, VIDEO, SHEETS, STAGE3D, DOCS]);
  assert.ok(OFFICIAL_PLUGINS.every(p => !("policy" in p) && p.official === undefined), "catalog cards carry no policy and stay official");
});

test("official policies keep their reviewed capabilities and design launcher metadata", () => {
  assert.deepEqual(DEFAULT_POLICIES.get(EXCALIDRAW), {
    tools: { excalidraw_read_me: "reference", excalidraw_create_view: "view", diagram_reference: "reference", diagram_create: "create", diagram_read: "read", diagram_patch: "patch" },
    readonlyActions: ["read", "reference"], actions: ["list", "new", "open", "import", "get", "focus", "sync", "initialize", "accept", "reject", "save"], checkpointActions: ["sync", "get", "list"],
    contribution: { entry: { label: "Excalidraw", description: { zh: "绘制流程图和手绘草图", en: "Draw diagrams and freehand sketches" }, kind: "workspace", category: "design" }, panels: ["workspace", "editor"], artifactTools: ["excalidraw_create_view", "diagram_create", "diagram_patch"],
      toolViews: ["excalidraw_create_view", "diagram_create", "diagram_patch"], panelAlias: { prefix: "diagram:", kind: "editor", title: "Excalidraw" },
      fileHandlers: [{ extensions: [".excalidraw"], mode: "default", panelKind: "editor" }] },
    workspace: { files: [{ extension: ".excalidraw", binary: false, maxBytes: 4 * 1024 * 1024, createDirectory: "diagrams" }] },
    downloads: { extensions: ["png", "svg", "excalidraw", "json"] },
    recovery: { draftPrefix: "pi-diagram:", draftExtension: ".excalidraw" },
  });
  assert.deepEqual(DEFAULT_POLICIES.get(PENCIL), {
    tools: { pencil_read_me: "reference", pencil_status: "status", pencil_inspect: "inspect", pencil_render: "render", pencil_apply_changes: "apply" },
    readonlyActions: ["reference", "status", "inspect", "render"], actions: ["list", "get", "accept", "reject", "revert", "save", "open", "import", "upload", "create", "rename", "selection", "sync", "lock"], checkpointActions: ["get", "list", "sync", "create"],
    contribution: { entry: { label: "OpenPencil", description: { zh: "设计界面与组件", en: "Design interfaces and components" }, kind: "workspace", category: "design" }, panels: ["workspace", "editor"], artifactTools: ["pencil_apply_changes"], toolViews: [], panelAlias: { prefix: "pencil:", kind: "editor", title: "OpenPencil" },
      fileHandlers: [{ extensions: [".fig"], mode: "default", panelKind: "editor" }] },
    browser: { wasm: true }, downloads: { extensions: ["png", "jpg", "webp", "svg"] }, workspace: { files: [{ extension: ".fig", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "designs" }] }, runtime: { invokeTimeoutMs: 120_000 },
  });
  assert.deepEqual(DEFAULT_POLICIES.get(SHEETS), {
    tools: { sheet_read: "read", sheet_create: "create_tool", sheet_import_csv: "import_csv", sheet_patch: "patch", sheet_export: "export_tool" },
    readonlyActions: ["read"],
    actions: ["list", "get", "create", "open", "import_file", "upload", "sync", "lock_cells", "unlock_cells", "resolve_proposal", "revert", "rename", "save", "export_bytes"],
    checkpointActions: ["sync", "get", "list"],
    contribution: {
      entry: { label: "Sheets", description: { zh: "电子表格、公式计算与 CSV/XLSX 导入导出", en: "Spreadsheets, live formulas, and CSV/XLSX import/export" }, kind: "workspace", category: "workspace" },
      panels: ["workspace", "editor"],
      artifactTools: ["sheet_create", "sheet_patch", "sheet_import_csv", "sheet_export"],
      toolViews: [],
      panelAlias: { prefix: "sheet:", kind: "editor", title: "Sheets" },
      fileHandlers: [
        { extensions: [".pisheet", ".xlsx"], mode: "default", panelKind: "editor" },
        { extensions: [".csv"], mode: "option", panelKind: "editor" },
      ],
    },
    browser: { allow: ["clipboard-read", "clipboard-write"] },
    workspace: {
      files: [
        { extension: ".xlsx", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "sheets" },
        { extension: ".csv", binary: false, maxBytes: 64 * 1024 * 1024, createDirectory: "sheets" },
        { extension: ".pisheet", binary: false, maxBytes: 64 * 1024 * 1024, createDirectory: "sheets" },
      ],
    },
    runtime: { invokeTimeoutMs: 60_000 },
    downloads: { extensions: ["xlsx", "csv", "pisheet", "json"] },
    recovery: { draftPrefix: "pi-sheet:", draftExtension: ".pisheet" },
  });
  assert.deepEqual(DEFAULT_POLICIES.get(STAGE3D), {
    tools: {
      scene3d_guide: "guide",
      scene3d_read: "read",
      scene3d_create: "create",
      scene3d_patch: "patch",
      scene3d_save: "save",
      scene3d_video_handoff: "video_handoff",
      scene3d_inspect_world: "inspect_world",
      scene3d_look: "look",
      scene3d_bundle: "bundle",
      scene3d_render: "render_offline",
      scene3d_material_pack: "material_pack",
      scene3d_character_forge: "character_forge",
    },
    readonlyActions: ["guide", "read", "video_handoff", "inspect_world", "look"],
    actions: ["list", "get", "new", "sync", "resolve_candidate", "open_file", "save_file", "read_glb", "read_asset", "list_assets", "export_bundle", "import_bundle", "import_glb", "commit_export", "upload", "render_status", "render_frame", "render_sequence", "render_export_blend", "render_job_status", "render_cancel"],
    checkpointActions: ["sync", "get", "list"],
    contribution: {
      entry: { label: "3D Stage", description: { zh: "3D 交互舞台、动效编排与视频导出", en: "Interactive 3D stage, motion & video export" }, kind: "workspace", category: "design" },
      panels: ["workspace", "editor"],
      artifactTools: ["scene3d_create", "scene3d_patch"],
      toolViews: [],
      panelAlias: { prefix: "scene3d:", kind: "editor", title: "3D Stage" },
      fileHandlers: [{ extensions: [".pi3d", ".glb"], mode: "default", panelKind: "editor" }],
    },
    browser: { media: true, allow: ["clipboard-write", "fullscreen"] },
    jobs: {
      toolchain: "blender",
      commands: ["probe", "render_frame", "render_sequence", "export_blend", "forge_character"],
      services: [],
      scripts: {
        render: "dist/blender-bridge.py",
        forge: "dist/blender-forge.py",
      },
    },
    workflowJobs: {
      actions: ["render_offline", "render_sequence"],
      statusAction: "render_job_status",
      cancelAction: "render_cancel",
      maxRunMs: 7_200_000,
      heartbeatTimeoutMs: 120_000,
    },
    workspace: {
      files: [
        { extension: ".pi3d", binary: false, maxBytes: 4 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".glb", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".png", binary: true, maxBytes: 32 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".jpg", binary: true, maxBytes: 32 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".jpeg", binary: true, maxBytes: 32 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".webp", binary: true, maxBytes: 32 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".hdr", binary: true, maxBytes: 32 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".mp4", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".webm", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".mp3", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".wav", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".ogg", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".m4a", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".blend", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "scenes" },
        { extension: ".json", binary: false, maxBytes: 4 * 1024 * 1024, createDirectory: "scenes" },
      ],
    },
    runtime: { invokeTimeoutMs: 60_000 },
    downloads: { extensions: ["png", "mp4", "webm", "glb", "blend", "pi3d", "json"], maxBytes: 64 * 1024 * 1024 },
    recovery: { draftPrefix: "pi-3d:", draftExtension: ".pi3d" },
  });
  assert.deepEqual(DEFAULT_POLICIES.get(VIDEO), {
    tools: {
      video_open: "open",
      video_look: "look",
      video_render: "render",
      video_job: "job",
      video_manual: "manual",
      video_qa: "qa",
      video_tts_sync: "tts_sync",
      video_audio_mix: "audio_mix",
      video_captions_patch: "captions_patch",
      video_dual_aspect: "dual_aspect",
      video_render_scene3d: "render_scene3d",
      video_voice_direct: "voice_direct",
      video_cancel: "cancel_job",
    },
    readonlyActions: ["look", "job", "manual", "qa"],
    actions: ["studio", "films", "create", "setup", "jobs", "job", "cancel", "peers", "render_offload", "project_save", "project_accept_candidate", "project_undo_partial"],
    checkpointActions: [],
    contribution: {
      entry: { label: "Video", description: { zh: "视频", en: "Video" }, kind: "workspace", category: "design" },
      panels: ["workspace"],
      artifactTools: [],
      toolViews: [],
      panelAlias: { prefix: "video:", kind: "workspace", title: "Video" },
    },
    browser: { media: true, frames: ["studio"], allow: ["microphone", "clipboard-write", "fullscreen"] },
    jobs: { toolchain: "openfilm", commands: ["open", "look", "render", "manual"], services: ["studio"] },
    workflowJobs: {
      actions: ["render", "render_scene3d"],
      statusAction: "job",
      cancelAction: "cancel_job",
      maxRunMs: 1_800_000,
      heartbeatTimeoutMs: 60_000,
    },
    workspace: {
      files: [
        { extension: ".pi3d", binary: false, maxBytes: 4 * 1024 * 1024, createDirectory: "videos" },
        { extension: ".json", binary: false, maxBytes: 4 * 1024 * 1024, createDirectory: "videos" },
        { extension: ".vtt", binary: false, maxBytes: 2 * 1024 * 1024, createDirectory: "videos" },
        { extension: ".srt", binary: false, maxBytes: 2 * 1024 * 1024, createDirectory: "videos" },
        { extension: ".ass", binary: false, maxBytes: 2 * 1024 * 1024, createDirectory: "videos" },
        { extension: ".wav", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "videos" },
        { extension: ".mp4", binary: true, maxBytes: 64 * 1024 * 1024, createDirectory: "videos" },
      ],
    },
    runtime: { invokeTimeoutMs: 60_000 },
    downloads: { extensions: ["mp4", "webm", "wav", "mp3", "vtt", "srt", "ass", "png", "json"], maxBytes: 64 * 1024 * 1024 },
  });
  assert.deepEqual(DEFAULT_POLICIES.get(DOCS), {
    tools: {
      doc_guide: "guide",
      doc_read: "read",
      doc_create: "create_tool",
      doc_patch: "patch",
      doc_comment_reply: "comment_reply",
      doc_save: "save_tool",
    },
    readonlyActions: ["guide", "read"],
    actions: ["list", "list_workspace_files", "get", "create", "open", "sync", "rename", "save", "delete", "reload_disk", "add_comment", "reply_comment", "resolve_comment", "delete_comment", "resolve_suggestion", "revert", "upload", "production_links"],
    checkpointActions: ["sync", "get", "list"],
    contribution: {
      entry: { label: "Docs", description: { zh: "纯净协作文档、划词 AI 改写与红绿修订", en: "Focused collaborative docs, AI rewrites & red/green suggestions" }, kind: "workspace", category: "workspace" },
      panels: ["workspace", "editor"],
      artifactTools: ["doc_create", "doc_patch", "doc_save"],
      toolViews: [],
      panelAlias: { prefix: "doc:", kind: "editor", title: "Docs" },
      fileHandlers: [
        { extensions: [".pidoc"], mode: "default", panelKind: "editor" },
        { extensions: [".md", ".markdown"], mode: "option", panelKind: "editor" },
      ],
    },
    browser: { allow: ["clipboard-read", "clipboard-write"] },
    workspace: {
      files: [
        { extension: ".md", binary: false, maxBytes: 16 * 1024 * 1024, createDirectory: "docs" },
        { extension: ".markdown", binary: false, maxBytes: 16 * 1024 * 1024, createDirectory: "docs" },
        { extension: ".pidoc", binary: false, maxBytes: 16 * 1024 * 1024, createDirectory: "docs" },
        { extension: ".json", binary: false, maxBytes: 4 * 1024 * 1024, createDirectory: "docs" },
      ],
    },
    runtime: { invokeTimeoutMs: 60_000 },
    downloads: { extensions: ["md", "html", "pidoc", "json"] },
    recovery: { draftPrefix: "pi-doc:", draftExtension: ".pidoc" },
  });
});

test("parsed official data is frozen all the way down", () => {
  const policy = DEFAULT_POLICIES.get(PENCIL)!;
  assert.throws(() => { (policy.actions as string[]).push("delete"); }, TypeError);
  assert.throws(() => { (policy.tools as Record<string, string>).pencil_delete = "delete"; }, TypeError);
  assert.throws(() => { (policy.workspace!.files[0] as { maxBytes: number }).maxBytes = 1; }, TypeError);
  assert.throws(() => { (OFFICIAL_PLUGINS[0] as { registry: string }).registry = "https://evil.example"; }, TypeError);
});

test("the validator rejects malformed entries with the field that is wrong", () => {
  const where = "test.json";
  const reject = (mutate: (e: Loose) => void, pattern: RegExp) => { const e = entry(); mutate(e); assert.throws(() => parseCatalogEntry(e, where), invalid(pattern)); };
  reject(e => { e.extra = 1; }, /plugin\.extra is not a known field/);
  reject(e => { delete e.policy; }, /plugin\.policy is required/);
  reject(e => { e.id = "Not A Package"; }, /plugin\.id has an invalid format/);
  reject(e => { e.icon = "github"; }, /plugin\.icon must be one of drawing/);
  reject(e => { e.registry = "http://registry.npmjs.org"; }, /plugin\.registry must be an https URL/);
  reject(e => { e.registry = "https://registry.npmjs.org/some/path"; }, /plugin\.registry must be a bare origin/);
  reject(e => { e.recommendedVersion = "0.0.0-stage"; }, /recommendedVersion must be a stable x\.y\.z version/);
  reject(e => { e.requiredCapabilities = ["State"]; }, /requiredCapabilities\[0\] has an invalid format/);
  reject(e => { e.policy.tools.Bad = "x"; }, /policy\.tools key has an invalid format/);
  reject(e => { e.policy.readonlyActions = ["delete"]; }, /readonlyActions lists "delete", which is not one of its tool actions/);
  reject(e => { e.policy.checkpointActions = ["delete"]; }, /checkpointActions lists "delete", which is not one of its actions/);
  reject(e => { e.policy.contribution.artifactTools = ["pencil_delete"]; }, /artifactTools lists "pencil_delete", which is not one of its tools/);
  reject(e => { e.policy.contribution.entry.category = "custom"; }, /entry\.category must be/);
  reject(e => { e.policy.contribution.fileHandlers = [{ extensions: ["fig"], mode: "default", panelKind: "editor" }]; }, /fileHandlers\[0\]\.extensions\[0\] has an invalid format/);
  reject(e => { e.policy.contribution.fileHandlers = [{ extensions: [".fig"], mode: "always", panelKind: "editor" }]; }, /fileHandlers\[0\]\.mode must be/);
  reject(e => { e.policy.contribution.fileHandlers = [{ extensions: [".fig"], mode: "default", panelKind: "missing" }]; }, /fileHandlers\[0\]\.panelKind lists "missing"/);
  reject(e => { e.policy.contribution.fileHandlers = [{ extensions: [".fig"], mode: "default" }, { extensions: [".fig"], mode: "option" }]; }, /duplicates extension "\.fig"/);
  reject(e => { e.policy.workspace.files[0].maxBytes = 64 * 1024 * 1024 + 1; }, /files\[0\]\.maxBytes must be an integer/);
  reject(e => { e.policy.workspace.files[0].extension = "fig"; }, /files\[0\]\.extension has an invalid format/);
  reject(e => { e.policy.runtime.invokeTimeoutMs = 999_999; }, /invokeTimeoutMs must be an integer from 1000 to 180000/);
  reject(e => { e.policy.browser.wasm = "yes"; }, /browser\.wasm must be a boolean/);
  reject(e => { e.policy.browser.media = "yes"; }, /browser\.media must be a boolean/);
  reject(e => { e.policy.secrets = { token: { provider: "github", scope: "repo", createUrl: "https://evil.example/new" } }; }, /createUrl must be an https URL on github\.com/);
  reject(e => { e.starter = { title: { zh: "标题", en: "Title" }, description: { zh: "说明", en: "Desc" }, prompt: { zh: "提示", en: "Prompt" }, extra: true }; }, /starter\.extra is not a known field/);
  reject(e => { e.starter = { title: { zh: "", en: "Title" }, description: { zh: "说明", en: "Desc" }, prompt: { zh: "提示", en: "Prompt" } }; }, /starter\.title\.zh must be a non-empty string/);
  reject(e => { e.starter = { title: { zh: "标题", en: "Title" }, description: { zh: "说明", en: "Desc" } }; }, /starter\.prompt is required/);
  assert.doesNotThrow(() => parseCatalogEntry(entry(), where));
  const withStarter = entry();
  withStarter.starter = { title: { zh: "测试", en: "Test" }, description: { zh: "简介", en: "Summary" }, prompt: { zh: "帮我做个测试", en: "Run a test" } };
  assert.deepEqual(parseCatalogEntry(withStarter, where).starter, withStarter.starter);
});

test("official-plugins.json exposes starter metadata only on fast offline plugins", () => {
  const starterIds = OFFICIAL_PLUGINS.filter(plugin => plugin.starter).map(plugin => plugin.id);
  assert.deepEqual(starterIds, [
    "@chengzhiyi/pi-excalidraw",
    "@chengzhiyi/pi-sheets",
    "@chengzhiyi/pi-3d",
    "@chengzhiyi/pi-docs",
  ]);
});

test("Video jobs and browser delegation require the reviewed catalog", () => {
  const source = structuredClone(OFFICIAL_ENTRIES.find(e => e.id === VIDEO)!) as unknown as Loose;
  assert.deepEqual(parseCatalog({ schemaVersion: 1, plugins: [source] }, "test.json")[0]?.policy.jobs?.services, ["studio"]);
  assert.throws(() => parseCatalogEntry(source, "dev package"), invalid(/policy\.jobs is not a known field/));
  const { jobs, workflowJobs, ...policy } = source.policy;
  void jobs;
  assert.throws(() => parseCatalogEntry({ ...source, policy: { ...policy, workflowJobs } }, "dev package"), invalid(/policy\.workflowJobs is not a known field/));
  assert.throws(() => parseCatalogEntry({ ...source, policy }, "dev package"), invalid(/browser\.frames is not a known field/));
  source.policy.browser.allow = ["geolocation"];
  assert.throws(() => parseCatalog({ schemaVersion: 1, plugins: [source] }, "test.json"), invalid(/browser\.allow.*supported browser features/));
  source.policy.browser.allow = ["fullscreen"];
  source.policy.browser.frames = ["other"];
  assert.throws(() => parseCatalog({ schemaVersion: 1, plugins: [source] }, "test.json"), invalid(/browser\.frames.*reviewed job services/));
});

test("catalog launchers can omit a category or declare the workspace category", () => {
  const source = entry();
  source.policy.contribution.entry.category = "workspace";
  assert.equal(parseCatalogEntry(source, "test.json").policy.contribution.entry.category, "workspace");
  delete source.policy.contribution.entry.category;
  assert.equal(parseCatalogEntry(source, "test.json").policy.contribution.entry.category, undefined);
});

test("a catalog document needs schemaVersion 1 and unique ids", () => {
  assert.throws(() => parseCatalog({ schemaVersion: 2, plugins: [] }, "x"), invalid(/schemaVersion must be 1/));
  assert.throws(() => parseCatalog({ schemaVersion: 1, plugins: [entry(), entry()] }, "x"), invalid(/plugins\[1\]\.id duplicates @chengzhiyi\/pi-pencil/));
  assert.deepEqual(parseCatalog({ schemaVersion: 1, plugins: [] }, "x"), []);
});

test("host source names no plugin outside the data file (Excalidraw's legacy-drawing migration excepted)", async () => {
  const root = new URL("../../src/", import.meta.url).pathname, offenders: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, item.name);
      if (item.isDirectory()) await walk(path);
      else if (/\.(ts|tsx|mjs|js)$/.test(item.name) && /pi-github|pi-pencil|pi-sheets|pi-3d|pi-docs|pi-canvas/.test(await readFile(path, "utf8"))) offenders.push(path.slice(root.length));
    }
  };
  await walk(root);
  assert.deepEqual(offenders, []);
});
