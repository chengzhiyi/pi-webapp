import { execFileSync } from "node:child_process";
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const DOCS_ONLY_PATH_RE = /^(?:website\/|docs\/|\.github\/workflows\/docs\.yml$)/;
const SHA_RE = /^[0-9a-f]{40}$/i;
const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

export function isDocsOnlyPath(filename) {
  return typeof filename === "string" && DOCS_ONLY_PATH_RE.test(filename);
}

export function parseLsRemoteHead(stdout, expectedRef) {
  const entries = String(stdout ?? "")
    .trim()
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .map(line => {
      const [sha = "", refName = ""] = line.split(/\s+/);
      return { line, sha, refName };
    });
  if (entries.length === 0) {
    throw new Error(`Unable to parse branch head SHA from git ls-remote output: ${JSON.stringify("")}`);
  }
  let matched = entries;
  if (typeof expectedRef === "string" && expectedRef.startsWith("refs/")) {
    matched = entries.filter(entry => entry.refName === expectedRef);
    if (matched.length === 0) {
      throw new Error(`Unable to find exact ref ${expectedRef} in git ls-remote output`);
    }
  } else if (entries.length > 1) {
    const distinctShas = new Set(entries.map(entry => entry.sha.toLowerCase()));
    if (distinctShas.size > 1) {
      throw new Error(`Ambiguous multi-ref git ls-remote output (${entries.length} refs returned)`);
    }
  }
  const { line, sha } = matched[0];
  if (!SHA_RE.test(sha)) {
    throw new Error(`Unable to parse branch head SHA from git ls-remote output: ${JSON.stringify(line)}`);
  }
  return sha.toLowerCase();
}

export function resolveRemoteHead(ref, { run = execFileSync } = {}) {
  if (!ref || typeof ref !== "string") throw new Error("GITHUB_REF is required to check branch head");
  const out = run("git", ["ls-remote", "origin", ref], { encoding: "utf8", timeout: 30_000 });
  return parseLsRemoteHead(out, ref);
}

/**
 * Determine whether `sourceCommit` is still the head of `ref`, or if it was
 * cleanly superseded by a newer fast-forward commit that touched non-docs files
 * (and therefore triggered a newer `CI and npm publish` push workflow).
 *
 * Fail-closed policy:
 * - `head === sourceCommit`: `{ decision: "publish" }`.
 * - `head !== sourceCommit` and GitHub Compare API proves `status === "ahead"`
 *   with at least one changed file outside `paths-ignore`: `{ decision: "skip-superseded" }`.
 * - `head !== sourceCommit` and intermediate commits ONLY touched docs-ignored paths:
 *   throws so code releases are never silently dropped by `paths-ignore`.
 * - Diverged/behind/force-pushed branch, truncated docs-only compare, missing auth, or
 *   API failure: throws (fail closed).
 */
export async function checkReleaseHead({
  ref,
  sourceCommit,
  repository,
  token,
  resolveHead = resolveRemoteHead,
  fetchImpl = fetch,
  apiBase = "https://api.github.com",
} = {}) {
  if (!ref || typeof ref !== "string") throw new Error("Missing GITHUB_REF");
  if (!SHA_RE.test(String(sourceCommit ?? ""))) throw new Error(`Invalid source commit SHA: ${sourceCommit}`);
  const expected = sourceCommit.toLowerCase();
  const head = resolveHead(ref);
  if (head === expected) {
    return { decision: "publish", head, sourceCommit: expected, codeFiles: [] };
  }

  if (!repository || !REPO_RE.test(repository)) {
    throw new Error(
      `Release source ${expected.slice(0, 7)} is no longer the branch head (${head.slice(0, 7)}); GITHUB_REPOSITORY is missing to verify supersession`,
    );
  }
  if (!token) {
    throw new Error(
      `Release source ${expected.slice(0, 7)} is no longer the branch head (${head.slice(0, 7)}); GitHub token is missing to verify supersession`,
    );
  }

  const url = `${apiBase.replace(/\/$/, "")}/repos/${repository}/compare/${expected}...${head}`;
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(30_000),
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "pi-webapp-release-head-check",
    },
  });
  if (!response.ok) {
    throw new Error(
      `Release source ${expected.slice(0, 7)} is no longer the branch head (${head.slice(0, 7)}); compare lookup failed with HTTP ${response.status}`,
    );
  }
  const compare = await response.json();
  if (compare?.status !== "ahead") {
    throw new Error(
      `Release source ${expected.slice(0, 7)} is no longer the branch head (${head.slice(0, 7)}); branch relation is "${compare?.status ?? "unknown"}" rather than fast-forward ahead`,
    );
  }
  const files = Array.isArray(compare?.files) ? compare.files : [];
  if (files.length === 0) {
    throw new Error(
      `Release source ${expected.slice(0, 7)} is no longer the branch head (${head.slice(0, 7)}), but no changed files were returned to confirm a newer CI run`,
    );
  }
  const codeFiles = [];
  for (const entry of files) {
    for (const candidate of [entry?.filename, entry?.previous_filename]) {
      if (typeof candidate === "string" && candidate && !isDocsOnlyPath(candidate)) {
        codeFiles.push(candidate);
      }
    }
  }
  if (codeFiles.length > 0) {
    return { decision: "skip-superseded", head, sourceCommit: expected, codeFiles };
  }
  if (files.length >= 300) {
    throw new Error(
      `Release source ${expected.slice(0, 7)} is no longer the branch head (${head.slice(0, 7)}); compare file list was truncated at ${files.length} docs-only entries so supersession cannot be confirmed`,
    );
  }
  throw new Error(
    `Release source ${expected.slice(0, 7)} is no longer the branch head (${head.slice(0, 7)}), and intermediate commits only touched docs-ignored paths (no newer CI push workflow was triggered); manually dispatch "CI and npm publish" on ${ref} to publish`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await checkReleaseHead({
    ref: process.env.GITHUB_REF,
    sourceCommit: process.env.GITHUB_SHA,
    repository: process.env.GITHUB_REPOSITORY,
    token: process.env.GH_TOKEN || process.env.GITHUB_TOKEN,
    apiBase: process.env.GITHUB_API_URL || "https://api.github.com",
  });
  const publish = result.decision === "publish";
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `publish=${publish}\nstatus=${result.decision}\nhead=${result.head}\n`,
    );
  }
  if (publish) {
    console.log(`Release source ${result.sourceCommit.slice(0, 7)} is current on ${process.env.GITHUB_REF}.`);
  } else {
    const message = `Release source ${result.sourceCommit.slice(0, 7)} was superseded by newer code commit ${result.head.slice(0, 7)} on ${process.env.GITHUB_REF}; skipping obsolete npm publish because the newer workflow will publish.`;
    console.log(`::notice::${message}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      await appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        `### npm publish skipped (superseded)\n\n${message}\n`,
      );
    }
  }
}
