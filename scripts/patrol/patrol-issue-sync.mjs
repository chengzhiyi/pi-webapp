import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const PATROL_ISSUE_TITLE = "[Bug] Scheduled E2E patrol failure";
export const PATROL_ISSUE_LABEL = "bug";
export const PATROL_ISSUE_MARKER = "<!-- pi-webapp-synthetic-patrol:issue -->";
export const PATROL_FAILURE_MARKER = "<!-- pi-webapp-synthetic-patrol:failure-comment -->";
export const PATROL_RECOVERY_MARKER = "<!-- pi-webapp-synthetic-patrol:recovery-comment -->";

const DEFAULT_API_BASE = "https://api.github.com";
const MAX_FAILED_TITLES = 10;
const MAX_PAGES = 10;

export function parseBoolEnv(value) {
  return String(value ?? "").trim().toLowerCase() === "true";
}

/** Summarize a Playwright JSON report. Fails closed on skipped tests, global errors, or empty suites. */
export function summarizePlaywrightReport(report) {
  if (!report || !Array.isArray(report.suites)) {
    return {
      ok: false,
      total: 0,
      passed: 0,
      flaky: 0,
      failed: 0,
      skipped: 0,
      globalErrors: 1,
      failedTitles: ["Missing or invalid Playwright JSON report"],
    };
  }
  const globalErrors = Array.isArray(report.errors) ? report.errors.length : 0;
  let total = 0;
  let passed = 0;
  let flaky = 0;
  let failed = 0;
  let skipped = 0;
  const failedTitles = [];

  function visit(suites, ancestors) {
    for (const suite of suites) {
      const nextAncestors = suite.title ? [...ancestors, suite.title] : ancestors;
      if (Array.isArray(suite.suites)) visit(suite.suites, nextAncestors);
      for (const spec of suite.specs ?? []) {
        const specTitle = [...nextAncestors, spec.title].filter(Boolean).join(" › ");
        for (const test of spec.tests ?? []) {
          total++;
          const results = Array.isArray(test.results) ? test.results : [];
          const last = results.at(-1);
          if (last?.status === "passed") {
            passed++;
            if ((last.retry ?? 0) > 0 || test.status === "flaky") flaky++;
          } else if (last?.status === "skipped" || test.status === "skipped") {
            skipped++;
            if (failedTitles.length < MAX_FAILED_TITLES) failedTitles.push(`[skipped] ${specTitle}`);
          } else {
            failed++;
            if (failedTitles.length < MAX_FAILED_TITLES) {
              failedTitles.push(`[${last?.status ?? test.status ?? "failed"}] ${specTitle}`);
            }
          }
        }
      }
    }
  }

  visit(report.suites, []);
  const ok = total > 0 && failed === 0 && skipped === 0 && globalErrors === 0;
  return { ok, total, passed, flaky, failed, skipped, globalErrors, failedTitles };
}

/** Evaluate all patrol probes into a single pass/fail decision with structured details. */
export function evaluatePatrolRun({
  simulateFailure = false,
  probeAOutcome = "",
  probeAReport = null,
  mainDepsOutcome = "",
  mainBrowserOutcome = "",
  mainBuildOutcome = "",
  probeBCoreOutcome = "",
  probeBCoreReport = null,
  probeBHostedOutcome = "",
  probeBHostedReport = null,
}) {
  if (simulateFailure) {
    return {
      overallOk: false,
      simulatedFailure: true,
      latestVersion: null,
      probes: [
        {
          id: "simulated-failure",
          name: "Simulated Failure Drill",
          ok: false,
          summary: "Injected via workflow_dispatch (simulate_failure=true)",
          errors: ["Synthetic failure injected for alert/dedup/recovery drill."],
        },
      ],
    };
  }

  const probes = [];
  const latestVersion = typeof probeAReport?.version === "string" ? probeAReport.version : null;

  const probeAOk = probeAOutcome === "success" && probeAReport?.ok === true;
  const probeAAttempts = probeAReport?.attempts ?? 0;
  probes.push({
    id: "probe-a-cold-install",
    name: "Probe A: Published pi-webapp@latest cold-install smoke",
    ok: probeAOk,
    summary: probeAOk
      ? `Passed (v${latestVersion ?? "unknown"}, attempts=${probeAAttempts})`
      : `Failed (outcome=${probeAOutcome || "missing"}, attempts=${probeAAttempts})`,
    errors: probeAOk
      ? []
      : (Array.isArray(probeAReport?.errors) && probeAReport.errors.length > 0
          ? probeAReport.errors.map(err => String(err).slice(0, 400))
          : [`Probe A did not succeed (outcome=${probeAOutcome || "missing"})`]),
  });

  const setupFailures = [];
  if (mainDepsOutcome !== "success") setupFailures.push(`npm ci (${mainDepsOutcome || "missing"})`);
  if (mainBrowserOutcome !== "success") setupFailures.push(`playwright chromium (${mainBrowserOutcome || "missing"})`);
  if (mainBuildOutcome !== "success") setupFailures.push(`npm run build (${mainBuildOutcome || "missing"})`);
  const setupOk = setupFailures.length === 0;

  if (!setupOk) {
    probes.push({
      id: "probe-b-setup",
      name: "Probe B: main build & Playwright shell setup",
      ok: false,
      summary: `Failed: ${setupFailures.join(", ")}`,
      errors: setupFailures.map(item => `Setup step failed: ${item}`),
    });
  }

  const evaluateBrowserProbe = (id, name, outcome, report) => {
    if (!setupOk) {
      return {
        id,
        name,
        ok: false,
        summary: "Blocked by Probe B setup failure",
        errors: [`Skipped because Probe B setup failed (${setupFailures.join(", ")})`],
      };
    }
    const stats = summarizePlaywrightReport(report);
    const ok = outcome === "success" && stats.ok;
    const flakyNote = stats.flaky > 0 ? `, flaky-retried=${stats.flaky}` : "";
    const summary = ok
      ? `Passed (${stats.passed}/${stats.total}${flakyNote})`
      : `Failed (outcome=${outcome || "missing"}, passed=${stats.passed}/${stats.total}, failed=${stats.failed}, skipped=${stats.skipped}${flakyNote})`;
    const errors = ok
      ? []
      : stats.failedTitles.length > 0
        ? stats.failedTitles
        : [`Step outcome=${outcome || "missing"}, globalErrors=${stats.globalErrors}`];
    return { id, name, ok, summary, errors };
  };

  probes.push(
    evaluateBrowserProbe(
      "probe-b-core",
      "Probe B1: Curated Playwright core smoke (main)",
      probeBCoreOutcome,
      probeBCoreReport,
    ),
  );
  probes.push(
    evaluateBrowserProbe(
      "probe-b-hosted-npm",
      "Probe B2: Public npm hosted plugin install & upgrade (hosted-npm.spec.ts)",
      probeBHostedOutcome,
      probeBHostedReport,
    ),
  );

  return {
    overallOk: probes.every(probe => probe.ok),
    simulatedFailure: false,
    latestVersion,
    probes,
  };
}

/** Find the canonical open patrol issue (oldest open matching non-PR issue). */
export function findOpenPatrolIssue(issues) {
  if (!Array.isArray(issues)) return null;
  const matches = issues.filter(issue => {
    if (!issue || issue.pull_request) return false;
    if (issue.state !== "open") return false;
    const titleMatch = issue.title === PATROL_ISSUE_TITLE;
    const markerMatch = typeof issue.body === "string" && issue.body.includes(PATROL_ISSUE_MARKER);
    return titleMatch || markerMatch;
  });
  if (matches.length === 0) return null;
  matches.sort((a, b) => a.number - b.number);
  return matches[0];
}

/** Determine whether the latest patrol-authored comment on an open issue was failure or recovery. */
export function latestPatrolCommentKind(comments) {
  if (!Array.isArray(comments)) return null;
  let latest = null;
  for (const comment of comments) {
    const body = typeof comment?.body === "string" ? comment.body : "";
    if (body.includes(PATROL_RECOVERY_MARKER)) latest = "recovery";
    else if (body.includes(PATROL_FAILURE_MARKER)) latest = "failure";
  }
  return latest;
}

/** Pure state machine deciding which GitHub issue mutation (if any) to perform. */
export function decidePatrolAction({ overallOk, openIssue, latestCommentKind = null }) {
  if (!overallOk) {
    if (!openIssue) return { action: "create_issue", issueNumber: null };
    return { action: "comment_failure", issueNumber: openIssue.number };
  }
  if (!openIssue) return { action: "noop_healthy", issueNumber: null };
  if (latestCommentKind === "recovery") {
    return { action: "noop_already_recovered", issueNumber: openIssue.number };
  }
  return { action: "comment_recovery", issueNumber: openIssue.number };
}

function renderProbeTable(evaluation) {
  const rows = evaluation.probes.map(probe => {
    const status = probe.ok ? "✅ PASS" : "❌ FAIL";
    return `| ${probe.name} | ${status} | ${probe.summary.replace(/\|/g, "\\|")} |`;
  });
  return [
    "| Probe | Result | Summary |",
    "| --- | --- | --- |",
    ...rows,
  ].join("\n");
}

function renderErrorDetails(evaluation) {
  const failed = evaluation.probes.filter(probe => !probe.ok && probe.errors.length > 0);
  if (failed.length === 0) return "";
  const sections = failed.map(probe => [
    `#### ${probe.name}`,
    ...probe.errors.map(line => `- ${line.replace(/\r?\n/g, " ")}`),
  ].join("\n"));
  return `\n### Failure details\n\n${sections.join("\n\n")}\n`;
}

function renderMetadataBlock(metadata, evaluation) {
  const lines = [
    `- **Workflow run**: ${metadata.runUrl}`,
    `- **Trigger**: \`${metadata.eventName}\``,
    `- **Timestamp (UTC)**: \`${metadata.timestamp}\``,
    `- **Target branch**: \`${metadata.targetRef}\`${metadata.targetSha ? ` (\`${metadata.targetSha.slice(0, 12)}\`)` : ""}`,
  ];
  if (evaluation.latestVersion) {
    lines.push(`- **Published \`pi-webapp@latest\`**: \`${evaluation.latestVersion}\``);
  }
  if (evaluation.simulatedFailure) {
    lines.push("- **Mode**: `simulate_failure=true` (drill)");
  }
  return lines.join("\n");
}

export function renderIssueBody(evaluation, metadata) {
  const drillBanner = evaluation.simulatedFailure
    ? "> [!WARNING]\n> **Simulated Failure Drill** (`simulate_failure=true`). This issue was triggered to verify alerting and deduplication.\n\n"
    : "";
  return [
    PATROL_ISSUE_MARKER,
    drillBanner + "Scheduled synthetic E2E patrol detected a failure after automatic retry.",
    "",
    renderMetadataBlock(metadata, evaluation),
    "",
    renderProbeTable(evaluation),
    renderErrorDetails(evaluation).trimEnd(),
    "",
    "_Subsequent failures will append comments to this open issue instead of opening duplicates. Once patrol passes again, a recovery comment will be posted while keeping this issue open for root-cause confirmation._",
  ].filter(section => section !== undefined).join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export function renderFailureComment(evaluation, metadata) {
  const heading = evaluation.simulatedFailure
    ? "### Simulated patrol failure drill (`simulate_failure=true`)"
    : "### Scheduled E2E patrol failure persisted";
  return [
    PATROL_FAILURE_MARKER,
    heading,
    "",
    renderMetadataBlock(metadata, evaluation),
    "",
    renderProbeTable(evaluation),
    renderErrorDetails(evaluation).trimEnd(),
  ].join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export function renderRecoveryComment(evaluation, metadata) {
  return [
    PATROL_RECOVERY_MARKER,
    "### 本次巡检已恢复通过 (Scheduled E2E patrol recovered)",
    "",
    renderMetadataBlock(metadata, evaluation),
    "",
    renderProbeTable(evaluation),
    "",
    "本工单保持开启，留待人工确认根因后关闭（Issue intentionally kept open for manual root-cause confirmation）.",
  ].join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
}

export function renderStepSummary(evaluation, metadata, result) {
  const lines = [
    `## Synthetic E2E Patrol — ${evaluation.overallOk ? "✅ Passed" : "❌ Failed"}`,
    "",
    renderMetadataBlock(metadata, evaluation),
    `- **Issue sync action**: \`${result.action}\`${result.issueNumber ? ` (#${result.issueNumber})` : ""}${result.dryRun ? " **(DRY RUN — no GitHub issue mutated)**" : ""}`,
    "",
    renderProbeTable(evaluation),
  ];
  const errors = renderErrorDetails(evaluation);
  if (errors) lines.push(errors.trimEnd());
  if (result.dryRun && result.bodyPreview) {
    lines.push("", "### Dry-run planned payload preview", "", "```markdown", result.bodyPreview.trimEnd(), "```");
  }
  return lines.join("\n") + "\n";
}

function nextPageUrl(linkHeader) {
  if (typeof linkHeader !== "string" || linkHeader.length === 0) return null;
  for (const part of linkHeader.split(",")) {
    const match = /<([^>]+)>;\s*rel="next"/.exec(part.trim());
    if (match) return match[1];
  }
  return null;
}

async function githubJson(fetchImpl, url, { method = "GET", token, body } = {}) {
  const response = await fetchImpl(url, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "pi-webapp-synthetic-patrol",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`GitHub API ${method} ${url} failed (${response.status}): ${text.slice(0, 400)}`);
  }
  return {
    data: text ? JSON.parse(text) : null,
    link: response.headers.get("link"),
  };
}

async function githubPaginate(fetchImpl, initialUrl, token) {
  const items = [];
  let url = initialUrl;
  for (let page = 0; page < MAX_PAGES && url; page++) {
    const { data, link } = await githubJson(fetchImpl, url, { token });
    if (!Array.isArray(data)) break;
    items.push(...data);
    url = nextPageUrl(link);
  }
  return items;
}

/** Query open patrol issue, decide action, and apply (or dry-run preview) via GitHub REST API. */
export async function syncPatrolIssue({
  apiBase = DEFAULT_API_BASE,
  repo,
  token,
  dryRun = false,
  evaluation,
  metadata,
  fetchImpl = fetch,
}) {
  if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
    throw new Error(`Invalid GITHUB_REPOSITORY: ${repo ?? "(empty)"}`);
  }
  if (!token) {
    throw new Error("GITHUB_TOKEN is required to inspect or update patrol issues");
  }
  const base = apiBase.replace(/\/$/, "");
  const openIssues = await githubPaginate(
    fetchImpl,
    `${base}/repos/${repo}/issues?state=open&sort=created&direction=asc&per_page=100`,
    token,
  );
  const openIssue = findOpenPatrolIssue(openIssues);
  let latestKind = null;
  if (openIssue && evaluation.overallOk) {
    const comments = await githubPaginate(
      fetchImpl,
      `${base}/repos/${repo}/issues/${openIssue.number}/comments?per_page=100`,
      token,
    );
    latestKind = latestPatrolCommentKind(comments);
  }

  const decision = decidePatrolAction({
    overallOk: evaluation.overallOk,
    openIssue,
    latestCommentKind: latestKind,
  });

  let bodyPreview = null;
  if (decision.action === "create_issue") bodyPreview = renderIssueBody(evaluation, metadata);
  else if (decision.action === "comment_failure") bodyPreview = renderFailureComment(evaluation, metadata);
  else if (decision.action === "comment_recovery") bodyPreview = renderRecoveryComment(evaluation, metadata);

  if (dryRun || decision.action === "noop_healthy" || decision.action === "noop_already_recovered") {
    return {
      ...decision,
      dryRun,
      executed: false,
      issueUrl: openIssue?.html_url ?? null,
      bodyPreview,
    };
  }

  if (decision.action === "create_issue") {
    const { data: created } = await githubJson(fetchImpl, `${base}/repos/${repo}/issues`, {
      method: "POST",
      token,
      body: {
        title: PATROL_ISSUE_TITLE,
        body: bodyPreview,
        labels: [PATROL_ISSUE_LABEL],
      },
    });
    return {
      action: "create_issue",
      issueNumber: created?.number ?? null,
      issueUrl: created?.html_url ?? null,
      dryRun: false,
      executed: true,
      bodyPreview,
    };
  }

  const { data: comment } = await githubJson(
    fetchImpl,
    `${base}/repos/${repo}/issues/${decision.issueNumber}/comments`,
    {
      method: "POST",
      token,
      body: { body: bodyPreview },
    },
  );
  return {
    action: decision.action,
    issueNumber: decision.issueNumber,
    issueUrl: comment?.html_url ?? openIssue?.html_url ?? null,
    dryRun: false,
    executed: true,
    bodyPreview,
  };
}

async function readJsonIfPresent(filePath) {
  if (!filePath) return null;
  try {
    return JSON.parse(await readFile(resolve(filePath), "utf8"));
  } catch {
    return null;
  }
}

async function main() {
  const dryRun = parseBoolEnv(process.env.PATROL_DRY_RUN);
  const simulateFailure = parseBoolEnv(process.env.PATROL_SIMULATE_FAILURE);
  const repo = process.env.GITHUB_REPOSITORY ?? "";
  const serverUrl = (process.env.GITHUB_SERVER_URL || "https://github.com").replace(/\/$/, "");
  const runId = process.env.GITHUB_RUN_ID ?? "";
  const runUrl = runId && repo ? `${serverUrl}/${repo}/actions/runs/${runId}` : "(local run)";

  const [probeAReport, probeBCoreReport, probeBHostedReport] = await Promise.all([
    readJsonIfPresent(process.env.PATROL_PROBE_A_REPORT),
    readJsonIfPresent(process.env.PATROL_PROBE_B_CORE_REPORT),
    readJsonIfPresent(process.env.PATROL_PROBE_B_HOSTED_REPORT),
  ]);

  const evaluation = evaluatePatrolRun({
    simulateFailure,
    probeAOutcome: process.env.PATROL_PROBE_A_OUTCOME ?? "",
    probeAReport,
    mainDepsOutcome: process.env.PATROL_MAIN_DEPS_OUTCOME ?? "",
    mainBrowserOutcome: process.env.PATROL_MAIN_BROWSER_OUTCOME ?? "",
    mainBuildOutcome: process.env.PATROL_MAIN_BUILD_OUTCOME ?? "",
    probeBCoreOutcome: process.env.PATROL_PROBE_B_CORE_OUTCOME ?? "",
    probeBCoreReport,
    probeBHostedOutcome: process.env.PATROL_PROBE_B_HOSTED_OUTCOME ?? "",
    probeBHostedReport,
  });

  const metadata = {
    runUrl,
    eventName: process.env.GITHUB_EVENT_NAME || "workflow_dispatch",
    timestamp: new Date().toISOString(),
    targetRef: process.env.PATROL_TARGET_REF || "main",
    targetSha: process.env.PATROL_TARGET_SHA || "",
  };

  const result = await syncPatrolIssue({
    apiBase: process.env.GITHUB_API_URL || DEFAULT_API_BASE,
    repo,
    token: process.env.GITHUB_TOKEN ?? "",
    dryRun,
    evaluation,
    metadata,
  });

  const summary = renderStepSummary(evaluation, metadata, result);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, summary);
  }
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(
      process.env.GITHUB_OUTPUT,
      `overall_ok=${evaluation.overallOk}\naction=${result.action}\nissue_number=${result.issueNumber ?? ""}\n`,
    );
  }
  const outputPath = process.env.PATROL_SYNC_RESULT_PATH || ".ci/patrol/issue-sync-result.json";
  const resolvedOut = resolve(outputPath);
  await mkdir(dirname(resolvedOut), { recursive: true });
  await writeFile(resolvedOut, JSON.stringify({ evaluation, metadata, result }, null, 2) + "\n");
  console.log(JSON.stringify({ overallOk: evaluation.overallOk, ...result }, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
