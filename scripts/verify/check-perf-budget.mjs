#!/usr/bin/env node
/**
 * Deterministic bundle & startup budget verification for `web/dist`.
 * Enforces gzip byte ceilings on the eager boot graph and ensures heavy optional
 * chunks (CodeMirror, Mermaid/ELK, xterm) remain lazily split out of initial boot.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));
const DIST_DIR = process.env.PI_WEB_OUT_DIR ? resolve(process.env.PI_WEB_OUT_DIR) : join(ROOT, "web/dist");
const JSON_OUTPUT = process.argv.includes("--json");

export const PERF_BUDGETS = {
  bootTotalGzipKB: 550,
  bootstrapJsGzipKB: 480,
  bootstrapCssGzipKB: 65,
  markdownJsGzipKB: 230,
  forbiddenInBoot: ["code-editor", "mermaid-renderer", "elk-", "cytoscape", "xterm"],
};

function measureAsset(relPath) {
  const buf = readFileSync(join(DIST_DIR, relPath));
  const gz = gzipSync(buf, { level: 6 });
  return {
    file: relPath,
    rawKB: Math.round((buf.length / 1024) * 10) / 10,
    gzipKB: Math.round((gz.length / 1024) * 10) / 10,
  };
}

export function evaluatePerfBudget(distDir = DIST_DIR) {
  const manifest = JSON.parse(readFileSync(join(distDir, ".vite/manifest.json"), "utf8"));
  const visited = new Set();
  const bootAssets = [];

  function walk(key) {
    if (!key || visited.has(key)) return;
    visited.add(key);
    const entry = manifest[key];
    if (!entry) return;
    if (entry.file) bootAssets.push(measureAsset(entry.file));
    for (const css of entry.css ?? []) bootAssets.push(measureAsset(css));
    for (const imp of entry.imports ?? []) walk(imp);
  }

  walk("index.html");
  const bootstrapKey = Object.keys(manifest).find((k) => manifest[k]?.name === "bootstrap");
  if (bootstrapKey) walk(bootstrapKey);

  const markdownKey = Object.keys(manifest).find((k) => manifest[k]?.name === "MarkdownText");
  const markdownAsset = markdownKey && manifest[markdownKey]?.file ? measureAsset(manifest[markdownKey].file) : null;

  const bootTotalRawKB = Math.round(bootAssets.reduce((sum, a) => sum + a.rawKB, 0) * 10) / 10;
  const bootTotalGzipKB = Math.round(bootAssets.reduce((sum, a) => sum + a.gzipKB, 0) * 10) / 10;
  const bootstrapJs = bootAssets.find((a) => a.file.includes("bootstrap-") && a.file.endsWith(".js"));
  const bootstrapCss = bootAssets.find((a) => a.file.endsWith("bootstrap.css") || (a.file.includes("bootstrap-") && a.file.endsWith(".css")));

  const violations = [];
  if (bootTotalGzipKB > PERF_BUDGETS.bootTotalGzipKB) {
    violations.push(`bootTotalGzipKB=${bootTotalGzipKB} exceeds budget ${PERF_BUDGETS.bootTotalGzipKB}`);
  }
  if (bootstrapJs && bootstrapJs.gzipKB > PERF_BUDGETS.bootstrapJsGzipKB) {
    violations.push(`bootstrapJsGzipKB=${bootstrapJs.gzipKB} exceeds budget ${PERF_BUDGETS.bootstrapJsGzipKB}`);
  }
  if (bootstrapCss && bootstrapCss.gzipKB > PERF_BUDGETS.bootstrapCssGzipKB) {
    violations.push(`bootstrapCssGzipKB=${bootstrapCss.gzipKB} exceeds budget ${PERF_BUDGETS.bootstrapCssGzipKB}`);
  }
  if (markdownAsset && markdownAsset.gzipKB > PERF_BUDGETS.markdownJsGzipKB) {
    violations.push(`markdownJsGzipKB=${markdownAsset.gzipKB} exceeds budget ${PERF_BUDGETS.markdownJsGzipKB}`);
  }
  for (const forbidden of PERF_BUDGETS.forbiddenInBoot) {
    const hit = bootAssets.find((a) => a.file.toLowerCase().includes(forbidden));
    if (hit) violations.push(`forbidden heavy chunk in eager boot graph: ${hit.file}`);
  }

  return {
    ok: violations.length === 0,
    budgets: PERF_BUDGETS,
    metrics: {
      bootTotalRawKB,
      bootTotalGzipKB,
      bootstrapJsGzipKB: bootstrapJs?.gzipKB ?? 0,
      bootstrapCssGzipKB: bootstrapCss?.gzipKB ?? 0,
      markdownJsGzipKB: markdownAsset?.gzipKB ?? 0,
    },
    bootAssets,
    violations,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const report = evaluatePerfBudget();
  if (JSON_OUTPUT) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      `Perf budget: boot=${report.metrics.bootTotalGzipKB}KB/${PERF_BUDGETS.bootTotalGzipKB}KB gzip `
      + `(js=${report.metrics.bootstrapJsGzipKB}KB, css=${report.metrics.bootstrapCssGzipKB}KB, md=${report.metrics.markdownJsGzipKB}KB)`,
    );
    for (const v of report.violations) console.error(`  FAIL: ${v}`);
  }
  if (!report.ok) process.exit(1);
}
