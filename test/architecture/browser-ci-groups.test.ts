import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { browserCIGroup } from "../helpers/browser-ci-groups.ts";

const names = ["general", "workspace", "hosted", "hosted-ui", "stress"] as const;
function matches(group: string, path: string) {
  const config = browserCIGroup(group);
  return (!config.testMatch || (config.testMatch as RegExp).test(path)) && (!config.testIgnore || !(config.testIgnore as RegExp).test(path));
}

test("CI partitions every browser file exactly once without changing local discovery", async () => {
  const files = (await readdir(new URL("../browser/", import.meta.url))).filter(file => /\.(spec|test)\.[cm]?[jt]sx?$/.test(file));
  const groups = { general: [] as string[], workspace: [] as string[], hosted: [] as string[], "hosted-ui": [] as string[], stress: [] as string[] };
  for (const file of files) {
    const included = names.filter(group => matches(group, `/repo/test/browser/${file}`));
    assert.equal(included.length, 1, file);
    groups[included[0]!].push(file);
  }
  assert.ok(groups.general.length > 0 && groups.workspace.length > 0 && groups.hosted.length > 0 && groups["hosted-ui"].length > 0);
  assert.deepEqual(groups.stress, ["hosted-stress.spec.ts"]);
  for (const file of ["hosted-production.spec.ts", "hosted-transport.spec.ts", "hosted-npm.spec.ts"]) assert.ok(groups.hosted.includes(file));
  for (const file of ["hosted-parity.spec.ts", "hosted-tool-ui.spec.ts"]) assert.ok(groups["hosted-ui"].includes(file));
  for (const file of ["terminal.spec.ts", "conversation-activity.spec.ts"]) assert.ok(groups.general.includes(file));
  for (const file of ["workspace-git-history.spec.ts", "workspace-files.spec.ts"]) assert.ok(groups.workspace.includes(file));
  assert.equal(Object.values(groups).flat().length, files.length);
  const localConfig = await readFile(new URL("../../playwright.config.ts", import.meta.url), "utf8");
  assert.doesNotMatch(localConfig, /browserCIGroup|PI_WEB_BROWSER_GROUP|testIgnore|testMatch/);
});

test("new files, nested paths and Windows separators cannot fall between groups", () => {
  for (const [group, paths] of Object.entries({
    hosted: ["hosted-new.spec.ts", "/test/browser/nested/hosted-new.test.ts", "C:\\repo\\test\\browser\\hosted-new.spec.ts", "/test/hosted-new.spec.mts"],
    "hosted-ui": ["hosted-parity.spec.ts", "/test/browser/nested/hosted-tool-ui.test.ts", "C:\\repo\\test\\browser\\hosted-view-recovery.spec.ts"],
    stress: ["hosted-stress.spec.ts", "/test/browser/nested/hosted-stress.test.ts", "C:\\repo\\test\\browser\\hosted-stress.spec.ts"],
    workspace: ["workspace-new.spec.ts", "/test/browser/nested/workspace-new.test.ts", "C:\\repo\\test\\browser\\workspace-new.spec.ts", "/test/workspace-new.spec.mts"],
    general: ["/hosted-folder/terminal.spec.ts", "/test/not-hosted-production.spec.ts", "/workspace-folder/chat.spec.ts", "/test/not-workspace-new.spec.ts", "/test/new.test.ts", "/test/nested/chat.spec.ts"],
  })) {
    for (const path of paths) assert.deepEqual(names.filter(name => matches(name, path)), [group], path);
  }
  for (const mode of [undefined, "", "typo", "all"]) assert.throws(() => browserCIGroup(mode), /must be general, workspace, hosted, hosted-ui or stress/);
});

test("CI reuses hosted evidence, aggregates fail-closed, and only cancels obsolete PR checks", async () => {
  const workflow = await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.match(workflow, /needs\.changes\.outputs\.publish_intent == 'true' && '\["general","workspace","hosted","hosted-ui","stress"\]' \|\| '\["general","workspace","hosted","hosted-ui"\]'/);
  assert.match(workflow, /fail-fast: false/);
  assert.match(workflow, /PLAYWRIGHT_JSON_OUTPUT_NAME: \.ci\/browser\/report\.json/);
  assert.match(workflow, /playwright test --config=playwright\.ci\.config\.ts --reporter=line,json/);
  assert.match(workflow, /verify-hosted-browser-results\.mjs \.ci\/browser\/report\.json "\$\{\{ matrix.group \}\}"/);
  assert.match(workflow, /if: always\(\) && \(matrix.group == 'hosted' \|\| matrix.group == 'hosted-ui' \|\| matrix.group == 'stress'\)/);
  assert.doesNotMatch(workflow, /playwright test hosted- --reporter/);
  assert.match(workflow, /HOSTED_NPM_UPGRADE_FROM: '0\.1\.0'/);
  assert.match(workflow, /  verify:\n    if: always\(\)\n    needs: \[changes, verify-core, browser\]/);
  assert.match(workflow, /test "\$CHANGES_RESULT" = success\n          if \[ "\$CODE_CHANGED" = false \]/);
  for (const job of ["verify-core", "browser", "platform-smoke", "ownership-minimum"]) {
    assert.match(workflow, new RegExp(`\\n  ${job}:\\n    needs: changes\\n    if: needs.changes.outputs.code == 'true'\\n`), job);
  }
  assert.match(workflow, /test "\$CORE_RESULT" = success/);
  assert.match(workflow, /test "\$BROWSER_RESULT" = success/);
  assert.match(workflow, /protocol_published: \$\{\{ needs.verify-core.outputs.protocol_published \}\}/);
  assert.match(workflow, /needs: \[verify, platform-smoke, ownership-minimum\]/);
  assert.match(workflow, /ownership-minimum:[\s\S]*node-version: '22\.19\.0'/);
  assert.equal((workflow.match(/--test test\/hosted\/hosted-ownership\.test\.ts/g) ?? []).length, 1);
  assert.match(workflow, /test\/architecture\/release-plan\.test\.ts test\/hosted\/hosted-ownership\.test\.ts/);
  assert.equal((workflow.match(/cancel-in-progress: \$\{\{ github.event_name == 'pull_request' \}\}/g) ?? []).length, 3);
  assert.equal((workflow.match(/github.event.pull_request.number \|\| github.run_id/g) ?? []).length, 3);
  assert.match(workflow, /group: pi-webapp-npm-publish\n      cancel-in-progress: false/);
});

test("browser setup uses the locked headless shell without apt and retains isolated measurements", async () => {
  const workflow = await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(await readFile(new URL("../../package-lock.json", import.meta.url), "utf8"));
  const version = pkg.devDependencies["@playwright/test"];
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(version, lock.packages["node_modules/@playwright/test"].version);
  assert.equal(version, lock.packages["node_modules/playwright-core"].version);
  const browser = workflow.split("\n  browser:")[1]!.split("\n  verify:")[0]!;
  assert.doesNotMatch(browser, /\n    container:/); // Native PTY needs the runner's compiler.
  assert.match(browser, /run: npx playwright install --only-shell chromium/);
  assert.ok(browser.indexOf("playwright install --only-shell") < browser.indexOf("node scripts/verify/verify-ci-playwright.mjs"));
  const local = await readFile(new URL("../../playwright.config.ts", import.meta.url), "utf8");
  assert.match(local, /fullyParallel: false, workers: 1/);
  const probe = await readFile(new URL("../../scripts/verify/verify-ci-playwright.mjs", import.meta.url), "utf8");
  assert.match(probe, /assert.equal\(browser.version\(\), expected.browserVersion/);
  assert.doesNotMatch(probe, /execFile|spawn|channel:|executablePath:/);
});

test("publish avoids apt installs but keeps Chrome and exact tarball verification mandatory", async () => {
  const workflow = await readFile(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8");
  const browser = workflow.split("\n  browser:")[1]!.split("\n  verify:")[0]!;
  const publish = workflow.split("\n  publish:")[1]!;
  const core = workflow.split("\n  verify-core:")[1]!.split("\n  browser:")[0]!;
  for (const job of [core, publish]) {
    assert.match(job, /runs-on: ubuntu-24\.04/);
    assert.match(job, /run: node scripts\/verify\/verify-ci-chrome\.mjs/);
    assert.doesNotMatch(job, /\n    container:/);
  }
  assert.match(browser, /node scripts\/verify\/verify-ci-playwright\.mjs/);
  assert.doesNotMatch(browser, /run:.*(?:--with-deps|apt-get)|continue-on-error|PI_WEB_TEST_CHROME/);
  assert.doesNotMatch(publish, /playwright install|continue-on-error/);
  assert.match(publish, /PI_WEB_TEST_CHROME: 'true'/);
  assert.match(publish, /ref: \$\{\{ github.sha \}\}/);
  assert.doesNotMatch(publish, /npm run build:sentry|npm run verify:sentry|SENTRY_VERIFY_AUTH_TOKEN/);
  assert.match(browser, /scripts\/verify\/verify-package-release\.mjs --telemetry-disabled/);
  const stages = ["npm run build", "npm pack --ignore-scripts", "npm run verify:package", "node scripts/verify/verify-ci-chrome.mjs", "node scripts/verify/verify-package-release.mjs --telemetry-disabled --pack-manifest .ci/release/pack.json", "node scripts/release/publish-verified-release.mjs"];
  let previous = -1;
  for (const stage of stages) {
    const index = publish.indexOf(stage);
    assert.ok(index > previous, `${stage} must remain in release verification order`);
    previous = index;
  }
});
