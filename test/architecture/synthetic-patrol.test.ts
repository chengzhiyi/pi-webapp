import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  discoverPrimaryCssAsset,
  runWithRetry,
  sanitizeDiagnostics,
  verifyColdInstallHttp,
} from "../../scripts/patrol/cold-install-smoke.mjs";
import {
  PATROL_FAILURE_MARKER,
  PATROL_ISSUE_LABEL,
  PATROL_ISSUE_MARKER,
  PATROL_ISSUE_TITLE,
  PATROL_RECOVERY_MARKER,
  decidePatrolAction,
  evaluatePatrolRun,
  findOpenPatrolIssue,
  latestPatrolCommentKind,
  renderStepSummary,
  summarizePlaywrightReport,
  syncPatrolIssue,
  type PatrolMetadata,
} from "../../scripts/patrol/patrol-issue-sync.mjs";

const sampleMetadata: PatrolMetadata = {
  runUrl: "https://github.com/chengzhiyi/pi-webapp/actions/runs/123456789",
  eventName: "schedule",
  timestamp: "2026-12-12T01:17:00.000Z",
  targetRef: "main",
  targetSha: "abcdef1234567890abcdef1234567890abcdef12",
};

function makePlaywrightReport(tests: Array<{ title: string; results: Array<{ status: string; retry?: number }>; status?: string }>, errors: unknown[] = []) {
  return {
    errors,
    suites: [
      {
        title: "test/browser/example.spec.ts",
        specs: tests.map(item => ({
          title: item.title,
          tests: [{ status: item.status ?? "expected", results: item.results }],
        })),
      },
    ],
  };
}

test("synthetic-patrol workflow enforces ubuntu-only schedule, probes, retries, and least privilege", async () => {
  const workflow = await readFile(new URL("../../.github/workflows/synthetic-patrol.yml", import.meta.url), "utf8");
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));

  assert.match(workflow, /schedule:\n[\s\S]*- cron: '[^']+'/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /dry_run:/);
  assert.match(workflow, /simulate_failure:/);
  assert.match(workflow, /runs-on: ubuntu-24\.04/);
  assert.doesNotMatch(workflow, /macos-|windows-/);
  assert.match(workflow, /timeout-minutes: 15/);
  assert.match(workflow, /group: pi-webapp-synthetic-patrol\n\s+cancel-in-progress: false/);
  assert.match(workflow, /issues: write/);
  assert.doesNotMatch(workflow, /contents: write/);
  assert.match(workflow, /ref: main/);
  assert.match(workflow, /cold-install-smoke\.mjs[\s\S]*--spec pi-webapp@latest[\s\S]*--retries 1/);
  assert.match(workflow, /playwright install --only-shell chromium/);
  assert.match(workflow, /node scripts\/verify\/verify-ci-playwright\.mjs/);
  assert.doesNotMatch(workflow, /run:.*(?:--with-deps|apt-get)/);

  for (const spec of [
    "test/browser/prompt-delivery.spec.ts",
    "test/browser/workspace-files.spec.ts",
    "test/browser/workspace-git.spec.ts",
    "test/browser/terminal.spec.ts",
    "test/browser/hosted-npm.spec.ts",
  ]) {
    assert.ok(workflow.includes(spec), `workflow must include ${spec}`);
  }
  assert.doesNotMatch(workflow, /hosted-stress\.spec\.ts/);
  assert.match(workflow, /HOSTED_NPM_VERIFY: '1'/);
  assert.match(workflow, /HOSTED_NPM_UPGRADE_FROM: '0\.1\.0'/);
  assert.match(workflow, /--retries=1/);
  assert.match(workflow, /if: always\(\) && !cancelled\(\)/);
  assert.match(workflow, /test "\$OVERALL_OK" = "true"/);

  // Patrol scripts must not be bundled into the published npm package.
  assert.ok(!pkg.files.some((entry: string) => entry.includes("patrol") || entry.includes(".github")));
});

test("cold-install HTTP verifier validates core shell, assets, auth boundary, and API health", async () => {
  const token = "patrol-secret-token-123456";
  const origin = "http://127.0.0.1:41234";
  let versionOverride = "0.1.58";
  let requireAuth = true;

  const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.origin, origin);
    const headers = new Headers(init?.headers);
    if (url.pathname === "/") {
      return new Response(
        '<!doctype html><html><head><meta name="pi-style-nonce" content="abc"></head><body><div id="root"></div></body></html>',
        { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
      );
    }
    if (url.pathname === "/assets/app.js") {
      return new Response("console.log('pi-webapp');" + " ".repeat(120), {
        status: 200,
        headers: { "Content-Type": "text/javascript; charset=utf-8" },
      });
    }
    if (url.pathname === "/assets/bootstrap.css") {
      return new Response("body { color: inherit; }" + " ".repeat(120), {
        status: 200,
        headers: { "Content-Type": "text/css; charset=utf-8" },
      });
    }
    if (url.pathname.startsWith("/assets/")) {
      return new Response("not found", { status: 404 });
    }
    if (requireAuth && headers.get("authorization") !== `Bearer ${token}`) {
      return new Response(JSON.stringify({ error: "unauthorized" }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/api/update/version") {
      return new Response(JSON.stringify({ current: versionOverride, desktopProtocolVersion: 1 }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/api/session") {
      return new Response(JSON.stringify({ sessionId: "session-smoke-1" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.pathname === "/api/workspaces") {
      return new Response(JSON.stringify({ items: [{ id: "w1", path: "/tmp/work" }], activeId: "w1", sessions: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const checks = await verifyColdInstallHttp({ origin, token, expectedVersion: "0.1.58", fetchImpl });
  assert.equal(checks.indexHtml.status, 200);
  assert.equal(checks.styleCss.path, "/assets/bootstrap.css");
  assert.equal(checks.styleCss.status, 200);
  assert.equal(checks.unauthenticatedAuthGate.status, 401);
  assert.equal(checks.healthVersion.current, "0.1.58");
  assert.equal(checks.workspacesApi.workspaceCount, 1);

  await assert.rejects(
    () => verifyColdInstallHttp({ origin, token, expectedVersion: "0.1.58", cssPath: "/assets/missing.css", fetchImpl }),
    /GET \/assets\/missing\.css failed \(HTTP 404/,
  );

  versionOverride = "0.1.57";
  await assert.rejects(
    () => verifyColdInstallHttp({ origin, token, expectedVersion: "0.1.58", fetchImpl }),
    /Health version mismatch/,
  );

  versionOverride = "0.1.58";
  requireAuth = false;
  await assert.rejects(
    () => verifyColdInstallHttp({ origin, token, expectedVersion: "0.1.58", fetchImpl }),
    /expected 401/,
  );

  await assert.rejects(
    () => verifyColdInstallHttp({ origin: "https://example.com", token, fetchImpl }),
    /Expected loopback HTTP origin/,
  );
});

test("discoverPrimaryCssAsset resolves split CSS from Vite manifest with legacy fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-webapp-patrol-css-"));
  try {
    const manifestDir = join(root, "manifest-build");
    await mkdir(join(manifestDir, ".vite"), { recursive: true });
    await writeFile(
      join(manifestDir, ".vite", "manifest.json"),
      JSON.stringify({
        "../../src/plugins/builtin/git/client/plugin.tsx": { file: "assets/plugin.js", css: ["assets/plugin.css"] },
        "../../src/client/app/bootstrap.tsx": { file: "assets/bootstrap-abc.js", name: "bootstrap", css: ["assets/bootstrap.css"] },
      }),
    );
    assert.equal(await discoverPrimaryCssAsset(manifestDir), "/assets/bootstrap.css");

    const legacyDir = join(root, "legacy-build");
    await mkdir(join(legacyDir, "assets"), { recursive: true });
    await writeFile(join(legacyDir, "assets", "style.css"), "body {}");
    assert.equal(await discoverPrimaryCssAsset(legacyDir), "/assets/style.css");

    const emptyDir = join(root, "empty-build");
    await mkdir(join(emptyDir, "assets"), { recursive: true });
    await assert.rejects(() => discoverPrimaryCssAsset(emptyDir), /No built CSS asset found/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runWithRetry retries once on transient failure and sanitizeDiagnostics strips tokens", async () => {
  let calls = 0;
  const slept: number[] = [];
  const recovered = await runWithRetry(
    async attempt => {
      calls++;
      if (attempt === 1) throw new Error("transient npm ETIMEDOUT");
      return "ok";
    },
    { retries: 1, delayMs: 250, sleep: async ms => { slept.push(ms); } },
  );
  assert.deepEqual(recovered, { ok: true, attempts: 2, value: "ok", attemptErrors: ["transient npm ETIMEDOUT"] });
  assert.equal(calls, 2);
  assert.deepEqual(slept, [250]);

  const exhausted = await runWithRetry(
    async attempt => { throw new Error(`boom-${attempt}`); },
    { retries: 1, delayMs: 0 },
  );
  assert.deepEqual(exhausted, { ok: false, attempts: 2, value: null, attemptErrors: ["boom-1", "boom-2"] });

  const sanitized = sanitizeDiagnostics(
    "Started at http://127.0.0.1:41234/#super-secret-token with Authorization: Bearer topSecret123 and raw customSecret",
    ["customSecret"],
  );
  assert.doesNotMatch(sanitized, /super-secret-token|topSecret123|customSecret/);
  assert.match(sanitized, /http:\/\/127\.0\.0\.1:41234\/#\[REDACTED\]/);
  assert.match(sanitized, /Bearer \[REDACTED\]/);
});

test("Playwright summary and patrol evaluation fail closed on skipped, missing, or failed probes", () => {
  const passedWithFlake = summarizePlaywrightReport(makePlaywrightReport([
    { title: "case 1", results: [{ status: "passed", retry: 0 }] },
    { title: "case 2", status: "flaky", results: [{ status: "failed", retry: 0 }, { status: "passed", retry: 1 }] },
  ]));
  assert.deepEqual(passedWithFlake, { ok: true, total: 2, passed: 2, flaky: 1, failed: 0, skipped: 0, globalErrors: 0, failedTitles: [] });

  const skippedReport = summarizePlaywrightReport(makePlaywrightReport([
    { title: "hosted npm install", status: "skipped", results: [{ status: "skipped" }] },
  ]));
  assert.equal(skippedReport.ok, false);
  assert.equal(skippedReport.skipped, 1);

  const greenEval = evaluatePatrolRun({
    probeAOutcome: "success",
    probeAReport: { ok: true, attempts: 1, version: "0.1.58", errors: [] },
    mainDepsOutcome: "success",
    mainBrowserOutcome: "success",
    mainBuildOutcome: "success",
    probeBCoreOutcome: "success",
    probeBCoreReport: makePlaywrightReport([{ title: "core", results: [{ status: "passed" }] }]),
    probeBHostedOutcome: "success",
    probeBHostedReport: makePlaywrightReport([{ title: "hosted", results: [{ status: "passed" }] }]),
  });
  assert.equal(greenEval.overallOk, true);
  assert.equal(greenEval.latestVersion, "0.1.58");

  const skippedHostedEval = evaluatePatrolRun({
    probeAOutcome: "success",
    probeAReport: { ok: true, attempts: 1, version: "0.1.58", errors: [] },
    mainDepsOutcome: "success",
    mainBrowserOutcome: "success",
    mainBuildOutcome: "success",
    probeBCoreOutcome: "success",
    probeBCoreReport: makePlaywrightReport([{ title: "core", results: [{ status: "passed" }] }]),
    probeBHostedOutcome: "success",
    probeBHostedReport: makePlaywrightReport([{ title: "hosted", status: "skipped", results: [{ status: "skipped" }] }]),
  });
  assert.equal(skippedHostedEval.overallOk, false);

  const simulatedEval = evaluatePatrolRun({ simulateFailure: true });
  assert.equal(simulatedEval.overallOk, false);
  assert.equal(simulatedEval.simulatedFailure, true);
});

test("issue dedup, recovery, and dry-run logic cover all state transitions without auto-closing", async () => {
  assert.equal(
    findOpenPatrolIssue([
      { number: 10, state: "open", title: PATROL_ISSUE_TITLE, pull_request: {} },
      { number: 11, state: "closed", title: PATROL_ISSUE_TITLE },
      { number: 25, state: "open", title: "Renamed issue", body: `${PATROL_ISSUE_MARKER}\ndetails` },
      { number: 18, state: "open", title: PATROL_ISSUE_TITLE },
    ])?.number,
    18,
  );

  assert.equal(latestPatrolCommentKind([{ body: "human note" }]), null);
  assert.equal(latestPatrolCommentKind([{ body: PATROL_FAILURE_MARKER }, { body: PATROL_RECOVERY_MARKER }]), "recovery");
  assert.equal(latestPatrolCommentKind([{ body: PATROL_RECOVERY_MARKER }, { body: PATROL_FAILURE_MARKER }]), "failure");

  assert.deepEqual(decidePatrolAction({ overallOk: false, openIssue: null }), { action: "create_issue", issueNumber: null });
  assert.deepEqual(decidePatrolAction({ overallOk: false, openIssue: { number: 42 } }), { action: "comment_failure", issueNumber: 42 });
  assert.deepEqual(decidePatrolAction({ overallOk: true, openIssue: null }), { action: "noop_healthy", issueNumber: null });
  assert.deepEqual(decidePatrolAction({ overallOk: true, openIssue: { number: 42 }, latestCommentKind: null }), { action: "comment_recovery", issueNumber: 42 });
  assert.deepEqual(decidePatrolAction({ overallOk: true, openIssue: { number: 42 }, latestCommentKind: "failure" }), { action: "comment_recovery", issueNumber: 42 });
  assert.deepEqual(decidePatrolAction({ overallOk: true, openIssue: { number: 42 }, latestCommentKind: "recovery" }), { action: "noop_already_recovered", issueNumber: 42 });

  const failedEvaluation = evaluatePatrolRun({ simulateFailure: true });
  const greenEvaluation = evaluatePatrolRun({
    probeAOutcome: "success",
    probeAReport: { ok: true, attempts: 1, version: "0.1.58", errors: [] },
    mainDepsOutcome: "success",
    mainBrowserOutcome: "success",
    mainBuildOutcome: "success",
    probeBCoreOutcome: "success",
    probeBCoreReport: makePlaywrightReport([{ title: "core", results: [{ status: "passed" }] }]),
    probeBHostedOutcome: "success",
    probeBHostedReport: makePlaywrightReport([{ title: "hosted", results: [{ status: "passed" }] }]),
  });

  const makeMockGitHub = (pages: Record<string, { body: unknown; link?: string }>) => {
    const calls: Array<{ method: string; url: string; body: Record<string, unknown> | null }> = [];
    const fetchImpl = (async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const parsedBody = typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
      calls.push({ method, url, body: parsedBody });
      if (method === "GET") {
        const entry = pages[url] ?? { body: [] };
        return new Response(JSON.stringify(entry.body), {
          status: 200,
          headers: { "Content-Type": "application/json", ...(entry.link ? { Link: entry.link } : {}) },
        });
      }
      if (method === "POST" && url.endsWith("/issues")) {
        return new Response(JSON.stringify({ number: 201, html_url: "https://github.com/chengzhiyi/pi-webapp/issues/201" }), { status: 201 });
      }
      if (method === "POST" && url.endsWith("/comments")) {
        return new Response(JSON.stringify({ id: 999, html_url: "https://github.com/chengzhiyi/pi-webapp/issues/42#issuecomment-999" }), { status: 201 });
      }
      throw new Error(`Unexpected request: ${method} ${url}`);
    }) as typeof fetch;
    return { calls, fetchImpl };
  };

  // 1. Dry-run failure with no open issue -> read-only, no POST.
  {
    const { calls, fetchImpl } = makeMockGitHub({});
    const result = await syncPatrolIssue({
      repo: "chengzhiyi/pi-webapp",
      token: "ghs_test_token",
      dryRun: true,
      evaluation: failedEvaluation,
      metadata: sampleMetadata,
      fetchImpl,
    });
    assert.equal(result.action, "create_issue");
    assert.equal(result.dryRun, true);
    assert.equal(result.executed, false);
    assert.ok(result.bodyPreview?.includes(PATROL_ISSUE_MARKER));
    assert.ok(calls.every(call => call.method === "GET"));
    const summary = renderStepSummary(failedEvaluation, sampleMetadata, result);
    assert.match(summary, /DRY RUN/);
  }

  // 2. Real failure with no open issue -> creates bug-labeled issue.
  {
    const { calls, fetchImpl } = makeMockGitHub({});
    const result = await syncPatrolIssue({
      repo: "chengzhiyi/pi-webapp",
      token: "ghs_test_token",
      dryRun: false,
      evaluation: failedEvaluation,
      metadata: sampleMetadata,
      fetchImpl,
    });
    assert.equal(result.action, "create_issue");
    assert.equal(result.executed, true);
    assert.equal(result.issueNumber, 201);
    const post = calls.find(call => call.method === "POST");
    assert.ok(post?.body);
    assert.equal(post.body.title, PATROL_ISSUE_TITLE);
    assert.deepEqual(post.body.labels, [PATROL_ISSUE_LABEL]);
    assert.ok(String(post.body.body).includes(sampleMetadata.runUrl));
  }

  // 3. Real failure when open patrol issue exists on page 2 -> appends failure comment, no new issue.
  {
    const page1Url = "https://api.github.com/repos/chengzhiyi/pi-webapp/issues?state=open&sort=created&direction=asc&per_page=100";
    const page2Url = "https://api.github.com/repos/chengzhiyi/pi-webapp/issues?state=open&page=2";
    const { calls, fetchImpl } = makeMockGitHub({
      [page1Url]: { body: [{ number: 1, state: "open", title: "unrelated" }], link: `<${page2Url}>; rel="next"` },
      [page2Url]: { body: [{ number: 42, state: "open", title: PATROL_ISSUE_TITLE, html_url: "https://github.com/chengzhiyi/pi-webapp/issues/42" }] },
    });
    const result = await syncPatrolIssue({
      repo: "chengzhiyi/pi-webapp",
      token: "ghs_test_token",
      dryRun: false,
      evaluation: failedEvaluation,
      metadata: sampleMetadata,
      fetchImpl,
    });
    assert.equal(result.action, "comment_failure");
    assert.equal(result.issueNumber, 42);
    assert.equal(result.executed, true);
    assert.equal(calls.filter(call => call.method === "POST").length, 1);
    assert.ok(calls.find(call => call.method === "POST")!.url.endsWith("/issues/42/comments"));
  }

  // 4. Green patrol with open issue -> posts recovery comment, never PATCHes/closes issue.
  {
    const page1Url = "https://api.github.com/repos/chengzhiyi/pi-webapp/issues?state=open&sort=created&direction=asc&per_page=100";
    const commentsUrl = "https://api.github.com/repos/chengzhiyi/pi-webapp/issues/42/comments?per_page=100";
    const { calls, fetchImpl } = makeMockGitHub({
      [page1Url]: { body: [{ number: 42, state: "open", title: PATROL_ISSUE_TITLE, html_url: "https://github.com/chengzhiyi/pi-webapp/issues/42" }] },
      [commentsUrl]: { body: [{ body: `${PATROL_FAILURE_MARKER}\nprevious failure` }] },
    });
    const result = await syncPatrolIssue({
      repo: "chengzhiyi/pi-webapp",
      token: "ghs_test_token",
      dryRun: false,
      evaluation: greenEvaluation,
      metadata: sampleMetadata,
      fetchImpl,
    });
    assert.equal(result.action, "comment_recovery");
    assert.equal(result.issueNumber, 42);
    assert.equal(result.executed, true);
    const post = calls.find(call => call.method === "POST");
    assert.ok(post?.body);
    assert.ok(post.url.endsWith("/issues/42/comments"));
    assert.match(String(post.body.body), /Scheduled E2E patrol recovered/);
    assert.ok(!calls.some(call => call.method === "PATCH"));
  }

  // 5. Subsequent green patrol after recovery comment -> avoids duplicate recovery spam.
  {
    const page1Url = "https://api.github.com/repos/chengzhiyi/pi-webapp/issues?state=open&sort=created&direction=asc&per_page=100";
    const commentsUrl = "https://api.github.com/repos/chengzhiyi/pi-webapp/issues/42/comments?per_page=100";
    const { calls, fetchImpl } = makeMockGitHub({
      [page1Url]: { body: [{ number: 42, state: "open", title: PATROL_ISSUE_TITLE }] },
      [commentsUrl]: { body: [{ body: `${PATROL_RECOVERY_MARKER}\nrecovered earlier` }] },
    });
    const result = await syncPatrolIssue({
      repo: "chengzhiyi/pi-webapp",
      token: "ghs_test_token",
      dryRun: false,
      evaluation: greenEvaluation,
      metadata: sampleMetadata,
      fetchImpl,
    });
    assert.equal(result.action, "noop_already_recovered");
    assert.equal(result.executed, false);
    assert.ok(calls.every(call => call.method === "GET"));
  }
});
