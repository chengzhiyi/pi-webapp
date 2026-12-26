import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const ALLOWED_LAYERS = new Set(["design", "architecture", "domain", "runbook", "guide"]);
const ALLOWED_STATUSES = new Set(["active", "draft", "archived"]);
const LAYER_ORDER = ["design", "architecture", "domain", "runbook", "guide"];

const SKIP_DIRS = new Set([
  ".git",
  ".desktop",
  "artifacts",
  "desktop-release",
  "dist",
  "node_modules",
  "playwright-report",
  "test-results",
]);

const TEXT_EXTENSIONS = new Set([
  ".cjs",
  ".css",
  ".html",
  ".js",
  ".json",
  ".jsx",
  ".md",
  ".mjs",
  ".mts",
  ".ts",
  ".tsx",
  ".txt",
  ".log",
  ".yaml",
  ".yml",
]);

const SYNTHETIC_TEST_USERS = new Set(["me", "jane", "tester", "alice", "example", "dev", "private-person"]);
const SYNTHETIC_TEST_TOKENS = new Set([["ghp", "T"].join("_"), ["ghp", "SECRET"].join("_")]);

const PRIVATE_REPO_REF = ["chengzhiyi", "pi-ops"].join("/");
const PRIVATE_COOKIE_PATH = ["biliup", "cookies.json"].join("/");
const GITHUB_PAT_RE = new RegExp(`\\bgithub_${"pat_"}[A-Za-z0-9_]+`, "g");
const GITHUB_GHP_RE = new RegExp(`\\b${"ghp_"}[A-Za-z0-9_]+`, "g");
const UNIX_USERS_RE = /\/(?:Users|home)\/(?!\.\.\.|<)([A-Za-z0-9._-]+)(?:\/|(?=["'`\s]|$))/g;
const WIN_USERS_RE = /C:\\\\?Users\\\\?(?!\.\.\.|<)([A-Za-z0-9._-]+)\\\\?/g;

const toPosix = (p) => p.split(sep).join("/");

function compareAscii(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function unquote(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

export function parseFrontmatter(markdown) {
  const normalized = markdown.replace(/^\ufeff/, "").replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { ok: false, error: "Missing YAML frontmatter block" };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  const endAtEof = endIdx === -1 && normalized.endsWith("\n---") ? normalized.length - 4 : -1;
  const closeIdx = endIdx !== -1 ? endIdx : endAtEof;
  if (closeIdx === -1) {
    return { ok: false, error: "Unterminated YAML frontmatter block" };
  }

  const block = normalized.slice(4, closeIdx);
  const data = {};
  let currentListKey = null;

  for (const rawLine of block.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("- ") && currentListKey) {
      if (!Array.isArray(data[currentListKey])) data[currentListKey] = [];
      data[currentListKey].push(unquote(line.slice(2)));
      continue;
    }
    currentListKey = null;
    const colonIdx = rawLine.indexOf(":");
    if (colonIdx === -1) {
      return { ok: false, error: `Invalid frontmatter line: ${rawLine}` };
    }
    const key = rawLine.slice(0, colonIdx).trim();
    const val = rawLine.slice(colonIdx + 1).trim();
    if (!val) {
      data[key] = [];
      currentListKey = key;
    } else if (val.startsWith("[") && val.endsWith("]")) {
      const inner = val.slice(1, -1).trim();
      data[key] = inner ? inner.split(",").map((item) => unquote(item)).filter(Boolean) : [];
    } else {
      data[key] = unquote(val);
    }
  }

  const errors = [];
  if (typeof data.id !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(data.id)) {
    errors.push("frontmatter 'id' must match /^[a-z0-9][a-z0-9-]*$/");
  }
  if (typeof data.title !== "string" || data.title.length === 0) {
    errors.push("frontmatter 'title' must be a non-empty string");
  }
  if (typeof data.layer !== "string" || !ALLOWED_LAYERS.has(data.layer)) {
    errors.push(`frontmatter 'layer' must be one of: ${[...ALLOWED_LAYERS].join(", ")}`);
  }
  if (!Array.isArray(data.triggers) || data.triggers.length === 0 || data.triggers.some((t) => typeof t !== "string" || !t)) {
    errors.push("frontmatter 'triggers' must be a non-empty array of strings");
  }
  if (typeof data.updated !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(data.updated)) {
    errors.push("frontmatter 'updated' must match YYYY-MM-DD");
  }
  if (typeof data.status !== "string" || !ALLOWED_STATUSES.has(data.status)) {
    errors.push(`frontmatter 'status' must be one of: ${[...ALLOWED_STATUSES].join(", ")}`);
  }

  if (errors.length > 0) {
    return { ok: false, error: errors.join("; ") };
  }
  return { ok: true, data };
}

function walkMarkdownFiles(dir, { skipDirs = new Set() } = {}) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkMarkdownFiles(full, { skipDirs }));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      results.push(full);
    }
  }
  return results;
}

export function collectActiveDocs(rootDir) {
  const docsRoot = join(rootDir, "docs");
  const files = walkMarkdownFiles(docsRoot, {
    skipDirs: new Set(["archive", "prototypes", "evidence"]),
  })
    .map((abs) => toPosix(relative(rootDir, abs)))
    .sort(compareAscii);

  const docs = [];
  const errors = [];
  const seenIds = new Map();

  for (const relPath of files) {
    const absPath = join(rootDir, relPath);
    const content = readFileSync(absPath, "utf8");
    const parsed = parseFrontmatter(content);
    if (!parsed.ok) {
      errors.push(`${relPath}: ${parsed.error}`);
      continue;
    }
    const existing = seenIds.get(parsed.data.id);
    if (existing) {
      errors.push(`${relPath}: duplicate frontmatter id '${parsed.data.id}' (already used by ${existing})`);
      continue;
    }
    seenIds.set(parsed.data.id, relPath);
    docs.push({ path: relPath, ...parsed.data });
  }

  return { docs, errors };
}

export function renderIndexMarkdown(docs) {
  const sorted = [...docs].sort((a, b) => {
    const layerDiff = LAYER_ORDER.indexOf(a.layer) - LAYER_ORDER.indexOf(b.layer);
    if (layerDiff !== 0) return layerDiff;
    return compareAscii(a.path, b.path);
  });

  const escapeCell = (value) => String(value).replace(/\|/g, "\\|");
  const counts = new Map();
  for (const layer of LAYER_ORDER) counts.set(layer, 0);
  for (const doc of sorted) counts.set(doc.layer, (counts.get(doc.layer) ?? 0) + 1);

  const lines = [
    "# pi-webapp Knowledge Index (Layer 1)",
    "",
    "> Auto-generated from active L2 Markdown frontmatter (`docs/`, excluding `docs/archive/` and `docs/prototypes/`).",
    "> Regenerate with `node scripts/verify/knowledge-guard.mjs --write` and verify with `--check`.",
    "",
    `Total active documents: **${sorted.length}** (${LAYER_ORDER.map((l) => `${l}: ${counts.get(l) ?? 0}`).join(", ")})`,
    "",
    "| ID | Layer | Title | Triggers | Path |",
    "| --- | --- | --- | --- | --- |",
  ];

  for (const doc of sorted) {
    lines.push(
      `| \`${escapeCell(doc.id)}\` | ${doc.layer} | ${escapeCell(doc.title)} | ${escapeCell(doc.triggers.join(", "))} | [${doc.path}](${doc.path}) |`,
    );
  }
  lines.push("");
  return lines.join("\n");
}

export function checkL0LineBudget(rootDir, maxLines = 80) {
  const agentsPath = join(rootDir, "AGENTS.md");
  if (!existsSync(agentsPath)) {
    return { ok: false, lines: 0, maxLines, error: "AGENTS.md does not exist" };
  }
  const content = readFileSync(agentsPath, "utf8");
  const trimmed = content.replace(/\r?\n$/, "");
  const lines = trimmed.length === 0 ? 0 : trimmed.split(/\r?\n/).length;
  if (lines > maxLines) {
    return {
      ok: false,
      lines,
      maxLines,
      error: `AGENTS.md exceeds L0 line budget: ${lines} lines > ${maxLines}`,
    };
  }
  return { ok: true, lines, maxLines };
}

function stripCodeFromMarkdown(markdown) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let inFence = false;
  let fenceChar = "";
  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(```+|~~~+)/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      out.push("");
      continue;
    }
    if (inFence) {
      out.push("");
      continue;
    }
    out.push(line.replace(/`[^`\n]*`/g, ""));
  }
  return out;
}

export function checkBrokenLinks(rootDir) {
  const candidateFiles = [];
  for (const top of ["AGENTS.md", "INDEX.md", "README.md", "README.zh-CN.md"]) {
    const full = join(rootDir, top);
    if (existsSync(full)) candidateFiles.push(full);
  }
  const docsFiles = walkMarkdownFiles(join(rootDir, "docs"), {
    skipDirs: new Set(["prototypes", "evidence"]),
  });
  candidateFiles.push(...docsFiles);
  candidateFiles.sort((a, b) => compareAscii(toPosix(a), toPosix(b)));

  const errors = [];
  const rootResolved = resolve(rootDir);
  const linkRe = /(?<!!)\[[^\]]*\]\(([^)\n]+)\)/g;

  for (const file of candidateFiles) {
    const relFile = toPosix(relative(rootDir, file));
    const content = readFileSync(file, "utf8");
    const lines = stripCodeFromMarkdown(content);
    for (let i = 0; i < lines.length; i++) {
      for (const match of lines[i].matchAll(linkRe)) {
        const rawHref = match[1].trim().replace(/^<|>$/g, "");
        const target = rawHref.split("#")[0].split("?")[0].trim();
        if (
          !target ||
          target.startsWith("#") ||
          /^(?:https?:|mailto:|tel:|data:|javascript:)/i.test(target)
        ) {
          continue;
        }
        const resolved = resolve(dirname(file), target);
        if (resolved !== rootResolved && !resolved.startsWith(`${rootResolved}${sep}`)) {
          errors.push(`${relFile}:${i + 1} escapes repository root: ${rawHref}`);
          continue;
        }
        if (!existsSync(resolved)) {
          errors.push(`${relFile}:${i + 1} broken relative link: ${rawHref}`);
        }
      }
    }
  }

  return errors;
}

function listFilesForLeakScan(rootDir) {
  const files = new Set();

  const walkAll = (dir) => {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = join(dir, entry.name);
      const rel = toPosix(relative(rootDir, full));
      if (rel === "docs/prototypes" || rel.startsWith("docs/prototypes/")) continue;
      if (rel === "website/.vitepress" || rel.startsWith("website/.vitepress/")) continue;
      if (rel === "web/dist" || rel.startsWith("web/dist/")) continue;
      if (entry.isDirectory()) {
        walkAll(full);
      } else if (entry.isFile()) {
        files.add(rel);
      }
    }
  };

  if (existsSync(join(rootDir, ".git"))) {
    try {
      const stdout = execFileSync("git", ["-C", rootDir, "ls-files", "-z"], {
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
      });
      for (const rel of stdout.split("\0")) {
        if (!rel) continue;
        if (rel.startsWith("docs/prototypes/")) continue;
        if (existsSync(join(rootDir, rel))) files.add(toPosix(rel));
      }
    } catch {
      walkAll(rootDir);
    }
    // Also include untracked deliverables in owned directories (before git add/commit).
    for (const owned of ["AGENTS.md", "INDEX.md"]) {
      if (existsSync(join(rootDir, owned))) files.add(owned);
    }
    for (const ownedDir of ["docs/archive", "docs/agent-knowledge", "scripts/verify", "test/architecture"]) {
      walkAll(join(rootDir, ownedDir));
    }
  } else {
    walkAll(rootDir);
  }

  return [...files]
    .filter((rel) => {
      const dot = rel.lastIndexOf(".");
      return dot !== -1 && TEXT_EXTENSIONS.has(rel.slice(dot).toLowerCase());
    })
    .sort(compareAscii);
}

export function checkPublicLeaks(rootDir) {
  const files = listFilesForLeakScan(rootDir);
  const errors = [];

  for (const rel of files) {
    const isTestFile = rel.startsWith("test/") || rel.startsWith("desktop/test/");
    const isTelemetryScrubber = rel === "src/contracts/telemetry.ts";
    const lines = readFileSync(join(rootDir, rel), "utf8").split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];

      if (line.includes(PRIVATE_REPO_REF)) {
        errors.push(`${rel}:${i + 1} leaks private repository reference '${PRIVATE_REPO_REF}'`);
      }
      if (line.includes(PRIVATE_COOKIE_PATH)) {
        errors.push(`${rel}:${i + 1} leaks private cookie path '${PRIVATE_COOKIE_PATH}'`);
      }

      for (const m of line.matchAll(GITHUB_PAT_RE)) {
        errors.push(`${rel}:${i + 1} leaks GitHub token prefix (${m[0].slice(0, 14)}...)`);
      }

      if (!isTelemetryScrubber) {
        for (const m of line.matchAll(GITHUB_GHP_RE)) {
          if (isTestFile && SYNTHETIC_TEST_TOKENS.has(m[0])) continue;
          errors.push(`${rel}:${i + 1} leaks GitHub token (${m[0].slice(0, 8)}...)`);
        }
      }

      for (const m of line.matchAll(UNIX_USERS_RE)) {
        const user = m[1];
        if (isTestFile && SYNTHETIC_TEST_USERS.has(user)) continue;
        errors.push(`${rel}:${i + 1} leaks host path (${m[0]})`);
      }

      for (const m of line.matchAll(WIN_USERS_RE)) {
        const user = m[1];
        if (isTestFile && SYNTHETIC_TEST_USERS.has(user)) continue;
        errors.push(`${rel}:${i + 1} leaks Windows host path (${m[0]})`);
      }
    }
  }

  return errors;
}

export function runKnowledgeGuard(rootDir, { write = false, maxL0Lines = 80 } = {}) {
  const errors = [];
  const l0 = checkL0LineBudget(rootDir, maxL0Lines);
  if (!l0.ok && l0.error) errors.push(l0.error);

  const collected = collectActiveDocs(rootDir);
  errors.push(...collected.errors);

  const expectedIndex = renderIndexMarkdown(collected.docs);
  const indexPath = join(rootDir, "INDEX.md");
  let indexInSync = false;

  if (write) {
    writeFileSync(indexPath, expectedIndex, "utf8");
    indexInSync = true;
  } else if (!existsSync(indexPath)) {
    errors.push("INDEX.md is missing (run with --write to generate)");
  } else {
    const actualIndex = readFileSync(indexPath, "utf8");
    indexInSync = actualIndex === expectedIndex;
    if (!indexInSync) {
      errors.push("INDEX.md is out of sync with active docs frontmatter (run with --write to update)");
    }
  }

  const linkErrors = checkBrokenLinks(rootDir);
  errors.push(...linkErrors);

  const leakErrors = checkPublicLeaks(rootDir);
  errors.push(...leakErrors);

  return {
    ok: errors.length === 0,
    l0Lines: l0.lines,
    maxL0Lines,
    docCount: collected.docs.length,
    indexInSync,
    errors,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = new Set(process.argv.slice(2));
  const write = args.has("--write");
  const json = args.has("--json");
  const rootDir = resolve(dirname(new URL(import.meta.url).pathname), "../..");
  const result = runKnowledgeGuard(rootDir, { write });
  if (json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(
      `[knowledge-guard] L0=${result.l0Lines}/${result.maxL0Lines} lines, docs=${result.docCount}, indexInSync=${result.indexInSync}`,
    );
    for (const err of result.errors) console.error(`  FAIL: ${err}`);
  }
  if (!result.ok) process.exitCode = 1;
}
