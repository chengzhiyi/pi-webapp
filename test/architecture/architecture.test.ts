import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { join, posix, relative, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../../", import.meta.url));
const repoPath = (absolute: string) => relative(root, absolute).split(sep).join("/");
const browserModule = /^(?:web\/src\/|src\/(?:ui|client)\/|src\/plugins\/builtin\/(?:client\.ts$|[^/]+\/client\/))/;
const policyModule = /^(?:web\/src\/|src\/(?:adapters\/|contracts\/|ui\/|client\/|server\/|platform\/))/;
const uiModule = /^src\/ui\//;
const clientModule = /^src\/client\//;
const appSourceModule = /^(?:web\/src\/|src\/)/;
const shellOnlyModule = /^(?:bin\/|desktop\/)/;
const builtinPluginPath = /^src\/plugins\/builtin\/[^/]+\/(.+)$/;
const publicPluginPath = /^(?:contract\/|(?:client|server)\/public\.[cm]?[jt]sx?$)/;
const serverModule = /^(?:bin\/|desktop\/|shared\/(?!browser\/)|src\/(?:server\/|adapters\/pi\/|plugins\/builtin\/(?:server\.ts$|[^/]+\/server\/)))/;
const piRuntime = /^@earendil-works\/pi-(?:ai|coding-agent)(?:\/|$)/;
const extensions = [".ts", ".tsx", ".mjs", ".js", ".jsx", ".cjs", ".mts", ".cts"];
const subpathImports: Record<string, string> = JSON.parse(await readFile(join(root, "package.json"), "utf8")).imports ?? {};

function resolveSubpath(specifier: string): string | null {
  for (const [pattern, target] of Object.entries(subpathImports)) {
    if (pattern.endsWith("/*") && target.endsWith("/*")) {
      const prefix = pattern.slice(0, -1);
      if (specifier.startsWith(prefix)) return target.slice(2, -1) + specifier.slice(prefix.length);
    } else if (specifier === pattern) {
      return target.replace(/^\.\//, "");
    }
  }
  return null;
}

type ImportGraph = Map<string, string[]>;
function dependencyViolations(graph: ImportGraph): string[] {
  const targetOf = (file: string, specifier: string) => {
    const clean = specifier.split("?")[0];
    const subpath = clean.startsWith("#") ? resolveSubpath(clean) : null;
    const path = subpath ?? posix.resolve("/", posix.dirname(file), clean).slice(1);
    if (graph.has(path)) return path;
    return [path, `${path}/index`].flatMap(base => extensions.map(ext => base + ext)).find(candidate => graph.has(candidate)) ?? path;
  };
  const isLocal = (specifier: string) => specifier.startsWith(".") || specifier.startsWith("#");
  const violations = new Set<string>();
  const browserVisited = new Set<string>();
  function visitBrowser(file: string, chain: string[]) {
    if (browserVisited.has(file)) return;
    browserVisited.add(file);
    for (const specifier of graph.get(file) ?? []) {
      const local = isLocal(specifier);
      const target = local ? targetOf(file, specifier) : specifier;
      if (local ? serverModule.test(target) : isBuiltin(target) || piRuntime.test(target) || target === "electron") {
        violations.add(`Browser runtime: ${[...chain, file, target].join(" -> ")}`);
      } else if (local) visitBrowser(target, [...chain, file]);
    }
  }
  for (const [file, specifiers] of graph) {
    if (policyModule.test(file)) for (const specifier of specifiers) {
      if (!isLocal(specifier)) continue;
      const target = targetOf(file, specifier);
      const plugin = builtinPluginPath.exec(target);
      if (plugin && !publicPluginPath.test(plugin[1])) violations.add(`Private builtin module: ${file} -> ${target}`);
    }
    if (uiModule.test(file)) for (const specifier of specifiers) {
      if (!isLocal(specifier)) continue;
      const target = targetOf(file, specifier);
      if (clientModule.test(target)) violations.add(`UI layer must not depend on client layer: ${file} -> ${target}`);
    }
    if (appSourceModule.test(file)) for (const specifier of specifiers) {
      if (!isLocal(specifier)) continue;
      const target = targetOf(file, specifier);
      if (shellOnlyModule.test(target)) violations.add(`App source must use #shared/* instead of shell internals: ${file} -> ${target}`);
    }
    if (file.startsWith("desktop/src/")) for (const specifier of specifiers) {
      if (!isLocal(specifier)) continue;
      const target = targetOf(file, specifier);
      if (target.startsWith("bin/")) violations.add(`Cross-shell dependency: ${file} -> ${target}`);
    }
    if (file.startsWith("bin/")) for (const specifier of specifiers) {
      if (!isLocal(specifier)) continue;
      const target = targetOf(file, specifier);
      if (target.startsWith("desktop/")) violations.add(`Cross-shell dependency: ${file} -> ${target}`);
    }
    if (browserModule.test(file)) visitBrowser(file, []);
  }
  return [...violations].sort();
}

async function sourceImports(): Promise<ImportGraph> {
  const files = (await Promise.all(["src", "web/src", "shared", "desktop/src", "bin"].map(dir => readdir(join(root, dir), { recursive: true, withFileTypes: true })))).flat()
    .filter(entry => entry.isFile() && /\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name))
    .map(entry => repoPath(join(entry.parentPath, entry.name)));
  const graph: ImportGraph = new Map(files.map(file => [file, []]));
  await build({
    absWorkingDir: root, entryPoints: files, outdir: "architecture-check", write: false, bundle: true,
    logLevel: "silent", format: "esm", tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
    plugins: [{ name: "architecture-imports", setup(builder) {
      // Parse all first-party source, including re-exports and literal import()
      // calls, but do not traverse or bundle dependencies from node_modules.
      builder.onResolve({ filter: /./ }, args => {
        if (args.kind === "entry-point") return;
        graph.get(repoPath(args.importer))?.push(args.path);
        return { path: args.path, external: true };
      });
    } }],
  });
  return graph;
}

test("runtime dependencies preserve browser and builtin plugin ownership", async () => {
  const graph = await sourceImports();
  assert.ok(graph.get("src/plugins/builtin/client.ts")?.includes("./files/client/plugin.tsx"), "literal dynamic imports are scanned");
  assert.ok(graph.get("src/adapters/pi/extension.ts")?.includes("../../server/bootstrap/pi-host.ts"), "re-exports are scanned");
  assert.deepEqual(dependencyViolations(graph), []);
});

test("dependency rules permit composition and contracts but reject indirect runtime and private imports", () => {
  const graph: ImportGraph = new Map([
    ["src/client/app/bootstrap.tsx", ["../../plugins/builtin/client.ts", "../../contracts/view.ts"]],
    ["src/plugins/builtin/client.ts", ["./files/client/plugin.tsx"]],
    ["src/plugins/builtin/files/client/plugin.tsx", []],
    ["src/contracts/view.ts", []],
    ["src/ui/primitives/Button.tsx", []],
    ["src/server/transport/bridge.ts", ["../../plugins/builtin/files/contract/manifest.ts", "../../plugins/builtin/files/server/public.ts"]],
  ]);
  assert.deepEqual(dependencyViolations(graph), []);
  graph.set("src/contracts/view.ts", ["./forward.ts"]);
  graph.set("src/contracts/forward.ts", ["node:fs"]);
  graph.get("src/server/transport/bridge.ts")?.push("../../plugins/builtin/new-plugin/server/private.ts");
  graph.get("src/client/app/bootstrap.tsx")?.push("#builtin/git/server/private.ts");
  graph.get("src/ui/primitives/Button.tsx")?.push("#client/bridge/pi-bridge.ts");
  const failures = dependencyViolations(graph);
  assert.ok(failures.some(failure => failure.includes("src/contracts/forward.ts -> node:fs")));
  assert.ok(failures.some(failure => failure.includes("src/plugins/builtin/new-plugin/server/private.ts")));
  assert.ok(failures.some(failure => failure.includes("Browser runtime: src/client/app/bootstrap.tsx -> src/plugins/builtin/git/server/private.ts")));
  assert.ok(failures.some(failure => failure.includes("Private builtin module: src/client/app/bootstrap.tsx -> src/plugins/builtin/git/server/private.ts")));
  assert.ok(failures.some(failure => failure.includes("UI layer must not depend on client layer: src/ui/primitives/Button.tsx -> src/client/bridge/pi-bridge.ts")));
});

test("transport and workbench dispatch registered contributions; the Pi entry stays thin", async () => {
  const bridge = await readFile(new URL("../../src/server/transport/bridge.ts", import.meta.url), "utf8");
  const panel = await readFile(new URL("../../src/client/plugins/PluginPanel.tsx", import.meta.url), "utf8");
  assert.match(bridge, /pluginRegistry\.dispatch/);
  assert.match(panel, /definition\.workbench/);
  const adapter = await readFile(new URL("../../src/adapters/pi/extension.ts", import.meta.url), "utf8");
  assert.ok(adapter.split("\n").length < 15);
  assert.match(adapter, /export \{ default \}/);
});

const HOST_PLUGIN_ID_RE = /@chengzhiyi\/pi-(?!web-protocol\b)[a-z0-9-]+/g;
const FORBIDDEN_HOSTED_IDS_RE = /@chengzhiyi\/pi-(?:sheets|3d|docs|pencil|canvas|plan-mode)\b/g;
const LEGACY_HOST_PLUGIN_ALLOWLIST: Record<string, number> = {
  "src/contracts/hosted-plugins.ts": 1,
  "src/server/plugins/hosted/lifecycle/legacy-checkpoints.ts": 1,
  "src/client/plugins/hosted/views/view-journal.ts": 2,
  "src/client/conversation/view/legacy-diagrams.tsx": 1,
  "src/plugins/builtin/peers/server/tools.ts": 1,
};
const HOST_CATALOG_EXCLUSIONS = new Set([
  "src/server/plugins/hosted/catalog/official-plugins.json",
  "src/server/plugins/hosted/catalog/official-catalog.ts",
]);

function evaluateSinglePluginRatchet(entries: Array<[string, string]>): string[] {
  const failures: string[] = [];
  for (const [file, content] of entries) {
    if (HOST_CATALOG_EXCLUSIONS.has(file)) continue;
    const forbidden = content.match(FORBIDDEN_HOSTED_IDS_RE) ?? [];
    if (forbidden.length > 0) {
      failures.push(`${file}: forbidden hosted plugin reference (${[...new Set(forbidden)].join(", ")})`);
    }
    const matches = content.match(HOST_PLUGIN_ID_RE) ?? [];
    if (matches.length === 0) continue;
    const ceiling = LEGACY_HOST_PLUGIN_ALLOWLIST[file];
    if (ceiling === undefined) {
      failures.push(`${file}: unexpected hardcoded plugin ID (${matches.join(", ")})`);
    } else if (matches.length > ceiling) {
      failures.push(`${file}: hardcoded plugin ID count ${matches.length} exceeds legacy ceiling ${ceiling}`);
    }
  }
  return failures;
}

test("zero single-plugin special-casing ratchet freezes legacy allowlist and rejects new host plugin references", async () => {
  const runtimeDirs = ["src", "web/src", "shared", "desktop", "bin"];
  const dirents = (await Promise.all(
    runtimeDirs.map((dir) => readdir(join(root, dir), { recursive: true, withFileTypes: true })),
  )).flat();
  const runtimeFiles = dirents
    .filter(
      (entry) =>
        entry.isFile() &&
        /\.(?:[cm]?[jt]s|[jt]sx|json)$/.test(entry.name) &&
        !/\.d\.[cm]?ts$/.test(entry.name),
    )
    .map((entry) => repoPath(join(entry.parentPath, entry.name)))
    .filter((file) => !file.startsWith("desktop/test/") && !file.startsWith("test/"))
    .sort();

  const fileContents = await Promise.all(
    runtimeFiles.map(async (file): Promise<[string, string]> => [file, await readFile(join(root, file), "utf8")]),
  );

  assert.deepEqual(evaluateSinglePluginRatchet(fileContents), []);

  // Negative ratchet checks: reject any new plugin reference or legacy ceiling expansion.
  const newSpecialCase = evaluateSinglePluginRatchet([
    ["src/server/transport/bridge.ts", 'if (id === "@chengzhiyi/pi-sheets") return true;'],
  ]);
  assert.equal(newSpecialCase.length, 2);
  const ceilingExceeded = evaluateSinglePluginRatchet([
    ["src/contracts/hosted-plugins.ts", '"@chengzhiyi/pi-excalidraw" "@chengzhiyi/pi-excalidraw"'],
  ]);
  assert.equal(ceilingExceeded.length, 1);
  assert.match(ceilingExceeded[0], /exceeds legacy ceiling 1/);
});
