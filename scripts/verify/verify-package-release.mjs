import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, join, dirname, basename } from "node:path";
import { chromium } from "@playwright/test";
import { buildInfo, root } from "../build/build-config.mjs";
import { sha256, verifyPackageArtifacts } from "./package-artifacts.mjs";
import { verifyDisabledTelemetry } from "./verify-disabled-telemetry.mjs";

const args = process.argv.slice(2);
const disabled = args.includes("--telemetry-disabled");
const packageOnly = args.includes("--package-only");
const option = (name) => {
  const index = args.indexOf(name);
  return index < 0 ? undefined : args[index + 1];
};
let temporary;

async function run() {
  if ([disabled, packageOnly].filter(Boolean).length !== 1) {
    throw new Error("Choose exactly one of --package-only or --telemetry-disabled");
  }
  let tarball = option("--tarball");
  const manifest = option("--pack-manifest");
  if (manifest) {
    const packed = JSON.parse(await readFile(resolve(manifest), "utf8"));
    if (packed.length !== 1 || !/^[\w.-]+\.tgz$/.test(packed[0]?.filename)) {
      throw new Error("Invalid npm pack manifest");
    }
    tarball = join(dirname(resolve(manifest)), packed[0].filename);
  }
  if (!tarball) throw new Error("Provide --tarball FILE or --pack-manifest FILE");
  tarball = resolve(tarball);

  // Only npm's package/ tree is accepted; no archive paths may escape the temporary checkout.
  const entries = execFileSync("tar", ["-tzf", tarball], {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  })
    .trim()
    .split("\n");
  if (entries.some((file) => !file.startsWith("package/") || file.includes("\\") || file.split("/").includes(".."))) {
    throw new Error("Unsafe package archive paths");
  }

  await mkdir(resolve(root, ".ci"), { recursive: true });
  temporary = await mkdtemp(resolve(root, ".ci/package-release-"));
  execFileSync("tar", ["-xzf", tarball, "-C", temporary], { stdio: "pipe" });
  const packageRoot = join(temporary, "package");
  const info = await buildInfo();
  const archiveRoot = resolve(option("--archive") || join(root, ".diagnostics-maps", info.buildId));
  const expected = await verifyPackageArtifacts(packageRoot, archiveRoot);
  const digest = sha256(await readFile(tarball));
  console.log(`Verified package ${expected.release}; sha256=${digest}`);

  if (disabled) {
    await verifyDisabledTelemetry(packageRoot, expected, chromium);
    await writeFile(
      join(dirname(tarball), "verified.json"),
      JSON.stringify(
        {
          filename: basename(tarball),
          sha256: digest,
          release: expected.release,
          buildId: expected.buildId,
          telemetryMode: "disabled-by-default",
          nodeDisabled: true,
          browserDisabled: true,
        },
        null,
        2,
      ),
    );
    console.log(`Verified disabled-by-default Node/browser telemetry for ${expected.release}; zero outbound requests`);
  }
}

try {
  await run();
} finally {
  if (temporary) await rm(temporary, { recursive: true, force: true });
}
