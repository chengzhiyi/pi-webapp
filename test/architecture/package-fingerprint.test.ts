import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  computeDesktopShellFingerprint,
  computeNpmRuntimeFingerprint,
  isDesktopShellPath,
  isNpmRuntimeExcludedDevDependency,
} from "../../scripts/release/package-fingerprint.mjs";

async function writeFixture(root: string, files: Record<string, string>) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

interface FixturePackageJson {
  name: string;
  version: string;
  type: string;
  description: string;
  keywords: string[];
  imports: Record<string, string>;
  bin: Record<string, string>;
  pi: { image: string; extensions: string[] };
  files: string[];
  engines: Record<string, string>;
  publishConfig: Record<string, string>;
  piWebappDesktopProtocol: number;
  piWebappDataVersion: number;
  piWebappHostedRuntime: Record<string, unknown>;
  piRelease?: { fingerprint: string; sourceCommit: string };
  scripts: Record<string, string>;
  dependencies: Record<string, string>;
  peerDependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}

interface FixtureLockJson {
  name: string;
  version: string;
  lockfileVersion: number;
  packages: Record<string, { name?: string; version?: string; integrity?: string }>;
}

async function createMinimalRepoFixture(t: test.TestContext): Promise<{ root: string; pkg: FixturePackageJson; lock: FixtureLockJson }> {
  const root = await mkdtemp(join(tmpdir(), "pi-fingerprint-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const pkg = {
    name: "pi-webapp",
    version: "0.1.70",
    type: "module",
    description: "Initial description",
    keywords: ["pi"],
    imports: { "#shared/*": "./shared/*" },
    bin: { "pi-webapp": "./bin/pi-webapp.mjs" },
    pi: {
      image: "https://cdn.jsdelivr.net/npm/pi-webapp@0.1.70/assets/cover-webapp.png",
      extensions: ["./dist/extension.js"],
    },
    files: ["bin", "shared", "dist", "web/dist", "desktop/check-pty.cjs"],
    engines: { node: ">=22.19.0" },
    publishConfig: { access: "public" },
    piWebappDesktopProtocol: 1,
    piWebappDataVersion: 1,
    piWebappHostedRuntime: { protocol: 2 },
    scripts: {
      build: "node scripts/build/build.mjs",
      "build:web": "node scripts/build/build.mjs browser",
      "build:extension": "node scripts/build/build.mjs node",
      postinstall: "node scripts/build/prepare-terminal.mjs",
    },
    dependencies: { "node-pty": "1.1.0", undici: "7.30.5" },
    peerDependencies: { "@earendil-works/pi-ai": "1.3.0", "@earendil-works/pi-coding-agent": "1.3.0" },
    devDependencies: {
      "@biomejs/biome": "2.6.11",
      "@chengzhiyi/pi-web-protocol": "0.3.6",
      "@earendil-works/pi-ai": "1.3.0",
      "@earendil-works/pi-coding-agent": "1.3.0",
      "@playwright/test": "1.66.1",
      "@types/node": "22.20.8",
      electron: "44.13.3",
      "electron-builder": "26.18.0",
      esbuild: "^0.28.2",
      react: "^19.3.1",
      typescript: "7.1.2",
      vite: "^8.3.5",
    },
  };
  const lock = {
    name: "pi-webapp",
    version: "0.1.70",
    lockfileVersion: 3,
    packages: {
      "": { name: "pi-webapp", version: "0.1.70" },
      "node_modules/node-pty": { version: "1.1.0", integrity: "sha512-pty" },
      "node_modules/undici": { version: "7.30.5", integrity: "sha512-undici" },
      "node_modules/@chengzhiyi/pi-web-protocol": { version: "0.3.6", integrity: "sha512-proto" },
      "node_modules/@earendil-works/pi-ai": { version: "1.3.0", integrity: "sha512-piai" },
      "node_modules/@earendil-works/pi-coding-agent": { version: "1.3.0", integrity: "sha512-piagent" },
      "node_modules/react": { version: "19.3.1", integrity: "sha512-react" },
      "node_modules/electron": { version: "44.13.3", integrity: "sha512-electron" },
      "node_modules/electron-builder": { version: "26.18.0", integrity: "sha512-eb" },
      "node_modules/esbuild": { version: "0.28.2", integrity: "sha512-esbuild" },
      "node_modules/vite": { version: "8.3.5", integrity: "sha512-vite" },
      "node_modules/@playwright/test": { version: "1.66.1", integrity: "sha512-pw" },
      "node_modules/@biomejs/biome": { version: "2.6.11", integrity: "sha512-biome" },
      "node_modules/typescript": { version: "7.1.2", integrity: "sha512-ts" },
      "node_modules/@types/node": { version: "22.20.8", integrity: "sha512-typesnode" },
    },
  };
  await writeFixture(root, {
    "package.json": `${JSON.stringify(pkg, null, 2)}\n`,
    "package-lock.json": `${JSON.stringify(lock, null, 2)}\n`,
    "tsconfig.json": '{"compilerOptions":{"strict":true}}\n',
    "vite.config.ts": "export default {};\n",
    "src/server/index.ts": "export const ok = true;\n",
    "web/src/main.tsx": "export const app = 1;\n",
    "web/index.html": "<html></html>\n",
    "web/tsconfig.json": "{}\n",
    "bin/pi-webapp.mjs": "#!/usr/bin/env node\n",
    "shared/release/release-version.mjs": "export const v = 1;\n",
    "desktop/check-pty.cjs": "module.exports = {};\n",
    "desktop/src/main.mjs": "export const desktop = true;\n",
    "desktop/icons/icon.png": "png-bytes",
    "desktop/builder.cjs": "module.exports = {};\n",
    "desktop/package.json": '{"name":"pi-desktop"}\n',
    "desktop/release.json": '{"productName":"pi","buildNumber":22}\n',
    "desktop/runtime-manifest/package.json": '{"dependencies":{"node-pty":"1.1.0"}}\n',
    "desktop/runtime-manifest/package-lock.json": '{"lockfileVersion":3}\n',
    "desktop/test/release.test.mjs": "export {};\n",
    "scripts/build/build.mjs": "export const build = true;\n",
    "scripts/build/prepare-terminal.mjs": "export const pty = true;\n",
    "scripts/smoke/hosted-stopped-recovery.ts": "export const rec = true;\n",
    "scripts/desktop/prepare-desktop.mjs": "export const prep = true;\n",
    "scripts/desktop/desktop-native.mjs": "export const native = true;\n",
    "scripts/desktop/package-desktop.mjs": "export const pkgDesktop = true;\n",
    "scripts/desktop/desktop-runtime-package.mjs": "export const rt = true;\n",
    "scripts/desktop/desktop-signing.mjs": "export const sign = true;\n",
    "scripts/release/prepare-release.mjs": "export const rel = true;\n",
    "README.md": "# pi-webapp\n",
    "docs/desktop.md": "# Desktop\n",
    "website/en/index.md": "# Home\n",
    "assets/cover-webapp.png": "cover-bytes",
    "test/server/a.test.ts": "export {};\n",
    ".github/workflows/ci.yml": "name: CI\n",
  });
  return { root, pkg, lock };
}

test("npm runtime fingerprint is deterministic and ignores docs, CI, tests, desktop shell, and version bumps", async t => {
  const { root, pkg, lock } = await createMinimalRepoFixture(t);
  const base = await computeNpmRuntimeFingerprint(root);
  assert.match(base.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal((await computeNpmRuntimeFingerprint(root)).fingerprint, base.fingerprint);

  // Non-runtime edits must leave the npm runtime fingerprint identical.
  pkg.version = "0.1.71";
  pkg.description = "Updated marketing blurb";
  pkg.keywords = ["pi", "extra"];
  pkg.pi.image = "https://cdn.jsdelivr.net/npm/pi-webapp@0.1.71/assets/cover-webapp.png";
  pkg.piRelease = { fingerprint: "old", sourceCommit: "a".repeat(40) };
  pkg.devDependencies.electron = "45.0.0";
  pkg.devDependencies["electron-builder"] = "27.0.0";
  pkg.devDependencies["@playwright/test"] = "1.70.0";
  pkg.devDependencies["@biomejs/biome"] = "2.7.0";
  pkg.devDependencies.typescript = "7.2.0";
  pkg.devDependencies["@types/node"] = "22.21.0";
  lock.version = "0.1.71";
  lock.packages[""].version = "0.1.71";
  lock.packages["node_modules/electron"].version = "45.0.0";
  lock.packages["node_modules/@playwright/test"].version = "1.70.0";
  await writeFixture(root, {
    "package.json": `${JSON.stringify(pkg, null, 2)}\n`,
    "package-lock.json": `${JSON.stringify(lock, null, 2)}\n`,
    "README.md": "# updated readme\n",
    "docs/desktop.md": "# updated docs\n",
    "website/en/index.md": "# updated site\n",
    "assets/cover-webapp.png": "new-cover-bytes",
    "test/server/a.test.ts": "export const changed = 1;\n",
    ".github/workflows/ci.yml": "name: CI v2\n",
    "scripts/release/prepare-release.mjs": "export const rel = 2;\n",
    "desktop/src/main.mjs": "export const desktop = 'v2';\n",
    "desktop/release.json": '{"productName":"pi","buildNumber":23}\n',
    "desktop/test/release.test.mjs": "export const t = 2;\n",
  });
  assert.equal((await computeNpmRuntimeFingerprint(root)).fingerprint, base.fingerprint);

  assert.equal(isNpmRuntimeExcludedDevDependency("electron"), true);
  assert.equal(isNpmRuntimeExcludedDevDependency("@types/react"), true);
  assert.equal(isNpmRuntimeExcludedDevDependency("react"), false);
  assert.equal(isNpmRuntimeExcludedDevDependency("@chengzhiyi/pi-web-protocol"), false);
});

test("npm runtime fingerprint changes when runtime source, bundled assets, recovery entry, or runtime deps change", async t => {
  const cases: Array<[string, (root: string, pkg: FixturePackageJson, lock: FixtureLockJson) => Promise<void>]> = [
    ["src", async root => writeFixture(root, { "src/server/index.ts": "export const ok = false;\n" })],
    ["web/src", async root => writeFixture(root, { "web/src/main.tsx": "export const app = 2;\n" })],
    ["bin", async root => writeFixture(root, { "bin/pi-webapp.mjs": "#!/usr/bin/env node\nconsole.log(1);\n" })],
    ["shared", async root => writeFixture(root, { "shared/release/release-version.mjs": "export const v = 2;\n" })],
    ["desktop/check-pty.cjs", async root => writeFixture(root, { "desktop/check-pty.cjs": "module.exports = { v: 2 };\n" })],
    ["scripts/build", async root => writeFixture(root, { "scripts/build/prepare-terminal.mjs": "export const pty = 2;\n" })],
    ["hosted-stopped-recovery", async root => writeFixture(root, { "scripts/smoke/hosted-stopped-recovery.ts": "export const rec = 2;\n" })],
    ["runtime dep", async (root, pkg) => {
      pkg.dependencies.undici = "7.31.0";
      await writeFixture(root, { "package.json": `${JSON.stringify(pkg, null, 2)}\n` });
    }],
    ["bundled devDep lock", async (root, _pkg, lock) => {
      lock.packages["node_modules/react"].integrity = "sha512-react-v2";
      await writeFixture(root, { "package-lock.json": `${JSON.stringify(lock, null, 2)}\n` });
    }],
    ["piWebappDataVersion", async (root, pkg) => {
      pkg.piWebappDataVersion = 2;
      await writeFixture(root, { "package.json": `${JSON.stringify(pkg, null, 2)}\n` });
    }],
  ];
  for (const [label, mutate] of cases) {
    const { root, pkg, lock } = await createMinimalRepoFixture(t);
    const before = (await computeNpmRuntimeFingerprint(root)).fingerprint;
    await mutate(root, pkg, lock);
    const after = (await computeNpmRuntimeFingerprint(root)).fingerprint;
    assert.notEqual(after, before, `expected npm runtime fingerprint to change for ${label}`);
  }
});

test("desktop shell fingerprint isolates shell/runtime changes from web/server business code and docs", async t => {
  const { root, pkg, lock } = await createMinimalRepoFixture(t);
  const base = await computeDesktopShellFingerprint(root);
  assert.match(base.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal((await computeDesktopShellFingerprint(root)).fingerprint, base.fingerprint);

  // Business code, docs, tests, and buildNumber edits must NOT trigger a new desktop installer.
  pkg.version = "0.1.71";
  pkg.devDependencies.react = "^19.4.0";
  lock.version = "0.1.71";
  lock.packages[""].version = "0.1.71";
  await writeFixture(root, {
    "package.json": `${JSON.stringify(pkg, null, 2)}\n`,
    "package-lock.json": `${JSON.stringify(lock, null, 2)}\n`,
    "src/server/index.ts": "export const ok = 'updated-business-code';\n",
    "web/src/main.tsx": "export const app = 'updated-ui';\n",
    "bin/pi-webapp.mjs": "#!/usr/bin/env node\nconsole.log('updated-cli');\n",
    "desktop/release.json": '{"productName":"pi","buildNumber":23}\n',
    "desktop/test/release.test.mjs": "export const testOnly = true;\n",
    "README.md": "# new readme\n",
    "docs/desktop.md": "# new doc\n",
    "website/en/index.md": "# new site\n",
    ".github/workflows/ci.yml": "name: CI v3\n",
  });
  assert.equal((await computeDesktopShellFingerprint(root)).fingerprint, base.fingerprint);

  const shellCases: Array<[string, (root: string, pkg: FixturePackageJson, lock: FixtureLockJson) => Promise<void>]> = [
    ["desktop/src", async r => writeFixture(r, { "desktop/src/main.mjs": "export const desktop = 'changed';\n" })],
    ["desktop/icons", async r => writeFixture(r, { "desktop/icons/icon.png": "new-icon" })],
    ["desktop/builder.cjs", async r => writeFixture(r, { "desktop/builder.cjs": "module.exports = { asar: false };\n" })],
    ["desktop/runtime-manifest", async r => writeFixture(r, { "desktop/runtime-manifest/package-lock.json": '{"lockfileVersion":3,"v":2}\n' })],
    ["shared", async r => writeFixture(r, { "shared/release/release-version.mjs": "export const v = 99;\n" })],
    ["scripts/desktop/prepare-desktop.mjs", async r => writeFixture(r, { "scripts/desktop/prepare-desktop.mjs": "export const prep = 2;\n" })],
    ["electron version", async (r, p) => {
      p.devDependencies.electron = "45.0.0";
      await writeFixture(r, { "package.json": `${JSON.stringify(p, null, 2)}\n` });
    }],
    ["bundled pi version", async (r, p) => {
      p.devDependencies["@earendil-works/pi-coding-agent"] = "1.4.0";
      await writeFixture(r, { "package.json": `${JSON.stringify(p, null, 2)}\n` });
    }],
    ["piWebappDesktopProtocol", async (r, p) => {
      p.piWebappDesktopProtocol = 2;
      await writeFixture(r, { "package.json": `${JSON.stringify(p, null, 2)}\n` });
    }],
  ];
  for (const [label, mutate] of shellCases) {
    const f = await createMinimalRepoFixture(t);
    const before = (await computeDesktopShellFingerprint(f.root)).fingerprint;
    await mutate(f.root, f.pkg, f.lock);
    const after = (await computeDesktopShellFingerprint(f.root)).fingerprint;
    assert.notEqual(after, before, `expected desktop shell fingerprint to change for ${label}`);
  }
});

test("isDesktopShellPath classifies desktop shell inputs accurately for bootstrap diff fallback", () => {
  for (const path of [
    "desktop/src/main.mjs",
    "desktop/icons/icon.icns",
    "desktop/builder.cjs",
    "desktop/package.json",
    "desktop/update-project-key.pem",
    "desktop/runtime-manifest/package-lock.json",
    "shared/release/managed-release.mjs",
    "scripts/desktop/prepare-desktop.mjs",
    "scripts/desktop/package-desktop.mjs",
    "scripts/desktop/desktop-native.mjs",
    "scripts/desktop/desktop-runtime-package.mjs",
    "scripts/desktop/desktop-signing.mjs",
  ]) {
    assert.equal(isDesktopShellPath(path), true, `expected desktop shell path: ${path}`);
  }
  for (const path of [
    "desktop/test/release.test.mjs",
    "desktop/release.json",
    "desktop/check-pty.cjs",
    "src/server/index.ts",
    "web/src/App.tsx",
    "bin/pi-webapp.mjs",
    "docs/desktop.md",
    "website/en/changelog.md",
    "README.md",
    ".github/workflows/ci.yml",
    "scripts/release/prepare-release.mjs",
  ]) {
    assert.equal(isDesktopShellPath(path), false, `expected non-desktop-shell path: ${path}`);
  }
});
