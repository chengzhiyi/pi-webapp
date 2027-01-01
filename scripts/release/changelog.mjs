import assert from "node:assert/strict";

// The user-facing changelog is part of the documentation site. English is the
// source; the Chinese page mirrors it section for section. A desktop build's
// section heading ends in {#build-N}; npm releases end in {#vX-Y-Z}; changes
// not yet released sit under {#unreleased}.
export const docsSite = "https://pi.emath.top";
export const changelogPaths = { en: "website/en/changelog.md", zh: "website/zh/changelog.md" };

const isSection = line => line.startsWith("## ");
const anchorOf = line => /\{#([\w-]+)\}\s*$/.exec(line)?.[1];

export function versionAnchor(version) {
  assert.match(String(version ?? ""), /^\d+\.\d+\.\d+$/, `invalid changelog version: ${version}`);
  return `v${String(version).replaceAll(".", "-")}`;
}

function rewriteChangelogBody(body) {
  return body
    .replace(/^(#{3,6} .*?)[ \t]*\{#[\w-]+\}[ \t]*$/gm, "$1")
    .replace(/\]\(\.\/([^)\s]*)\)/g, `](${docsSite}/$1)`);
}

/** Body of the section whose heading carries `{#anchor}`, or undefined. */
export function changelogSection(markdown, anchor) {
  const lines = markdown.split("\n");
  const start = lines.findIndex(line => isSection(line) && anchorOf(line) === anchor);
  if (start < 0) return undefined;
  const end = lines.findIndex((line, index) => index > start && isSection(line));
  return lines.slice(start + 1, end < 0 ? undefined : end).join("\n").trim();
}

/**
 * Resolve desktop release notes in priority order:
 * 1. Explicit `{#build-N}` section;
 * 2. Matching npm version `{#vX-Y-Z}` section when `version` is provided;
 * 3. Explicit `fallbackNotes` (used by automated `main` desktop releases);
 * 4. Otherwise fail closed demanding `{#build-N}`.
 */
export function resolveReleaseChangelog(markdown, build, { version = undefined, fallbackNotes = undefined } = {}) {
  const buildAnchor = `build-${build}`;
  const buildBody = changelogSection(markdown, buildAnchor);
  if (buildBody) {
    return { body: rewriteChangelogBody(buildBody), anchor: buildAnchor };
  }
  if (typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version)) {
    const vAnchor = versionAnchor(version);
    const versionBody = changelogSection(markdown, vAnchor);
    if (versionBody) {
      return { body: rewriteChangelogBody(versionBody), anchor: vAnchor };
    }
  }
  if (typeof fallbackNotes === "string" && fallbackNotes.trim()) {
    return { body: fallbackNotes.trim(), anchor: null };
  }
  assert.ok(buildBody, `${changelogPaths.en} needs a non-empty "## … {#build-${build}}" section for desktop build ${build}`);
  return { body: "", anchor: buildAnchor };
}

/** A desktop build's changelog section, rewritten for GitHub release notes. */
export function releaseChangelog(markdown, build, options = {}) {
  return resolveReleaseChangelog(markdown, build, options).body;
}

const headings = {
  en: (build, version, date) => `## Desktop build ${build} · pi ${version} · ${date} {#build-${build}}`,
  zh: (build, version, date) => `## 桌面构建 ${build} · pi ${version} · ${date} {#build-${build}}`,
};

/** Turns the Unreleased heading into the heading of desktop build `build`. Returns undefined when there is no Unreleased section. */
export function promoteUnreleased(markdown, { language, build, version, date }) {
  assert.ok(headings[language], `unknown changelog language: ${language}`);
  assert.match(date, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(changelogSection(markdown, `build-${build}`), undefined, `the changelog already has a section for desktop build ${build}`);
  const lines = markdown.split("\n");
  const index = lines.findIndex(line => isSection(line) && anchorOf(line) === "unreleased");
  if (index < 0) return undefined;
  lines[index] = headings[language](build, version, date);
  return lines.join("\n");
}
