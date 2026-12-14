import { createEventBus, SessionManager, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  KNOWN_PI_WEBAPP_ENV_VARS,
  findUnrecognizedPiWebappEnvVars,
  formatUnrecognizedPiWebappEnvWarning,
  suggestPiWebappEnvVar,
} from "../../shared/runtime/env-vars.mjs";
import piWeb from "../../src/server/bootstrap/pi-host.ts";
import { ExtensionHandlers } from "../helpers/extension-handlers.ts";

const exec = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const launcher = fileURLToPath(new URL("../../bin/pi-webapp.mjs", import.meta.url));

test("every PI_WEBAPP_ environment variable read in source is registered", async () => {
  const referenced = new Set<string>();
  for (const dir of ["src", "shared", "bin", "desktop/src"]) {
    const entries = await readdir(join(repoRoot, dir), { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !/\.(?:[cm]?[jt]s|[jt]sx)$/.test(entry.name)) continue;
      const content = await readFile(join(entry.parentPath, entry.name), "utf8");
      for (const match of content.matchAll(/(?:\benv|\bprocess\.env)\s*(?:\.\s*|\[["'])(PI_WEBAPP_[A-Z0-9_]+)/g)) {
        referenced.add(match[1]);
      }
    }
  }
  const missing = [...referenced].filter(name => !KNOWN_PI_WEBAPP_ENV_VARS.has(name)).sort();
  assert.deepEqual(missing, []);
});

test("known, empty, and unrelated env vars do not produce warnings", () => {
  const env: NodeJS.ProcessEnv = { PATH: "/usr/bin", PI_WEBAPP_EMPTY: "" };
  for (const name of KNOWN_PI_WEBAPP_ENV_VARS) env[name] = "1";
  assert.deepEqual(findUnrecognizedPiWebappEnvVars(env), []);
  assert.equal(formatUnrecognizedPiWebappEnvWarning([]), null);
});

test("suggests closest documented PI_WEBAPP_ env var for typos and aliases", () => {
  assert.equal(suggestPiWebappEnvVar("PI_WEBAPP_PORT"), "PI_WEBAPP_LISTEN_PORT");
  assert.equal(suggestPiWebappEnvVar("PI_WEBAPP_HOST"), "PI_WEBAPP_LISTEN_HOST");
  assert.equal(suggestPiWebappEnvVar("PI_WEBAPP_LISTEN_PROT"), "PI_WEBAPP_LISTEN_PORT");
  assert.equal(suggestPiWebappEnvVar("PI_WEBAPP_LSITEN_PORT"), "PI_WEBAPP_LISTEN_PORT");
  assert.equal(suggestPiWebappEnvVar("PI_WEBAPP_AUTOOPEN"), "PI_WEBAPP_AUTO_OPEN");
  assert.equal(suggestPiWebappEnvVar("PI_WEBAPP_TOTALLY_UNKNOWN"), null);

  const entries = findUnrecognizedPiWebappEnvVars({
    PI_WEBAPP_Z_UNKNOWN: "1",
    PI_WEBAPP_LISTEN_PROT: "3000",
  });
  assert.deepEqual(entries, [
    { name: "PI_WEBAPP_LISTEN_PROT", suggestion: "PI_WEBAPP_LISTEN_PORT" },
    { name: "PI_WEBAPP_Z_UNKNOWN", suggestion: null },
  ]);
  assert.equal(
    formatUnrecognizedPiWebappEnvWarning(entries),
    "pi-webapp: unrecognized environment variables: PI_WEBAPP_LISTEN_PROT (did you mean PI_WEBAPP_LISTEN_PORT?), PI_WEBAPP_Z_UNKNOWN",
  );
});

test("pi-host warns once via Pi UI when an unrecognized PI_WEBAPP_ env var is set", async t => {
  const root = await mkdtemp(join(tmpdir(), "pi-env-warn-"));
  const prev = new Map<string, string | undefined>();
  const setEnv = (key: string, value: string | undefined) => {
    if (!prev.has(key)) prev.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  };
  setEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
  setEnv("PI_WEBAPP_AUTO_OPEN", "0");
  setEnv("PI_WEBAPP_LAUNCHER_NONCE", undefined);
  setEnv("PI_WEBAPP_LISTEN_PROT", "3000");

  const handlers = new ExtensionHandlers();
  const notices: Array<{ message: string; level: string }> = [];
  const context = {
    cwd: root,
    mode: "tui",
    sessionManager: SessionManager.inMemory(root),
    isIdle: () => true,
    isProjectTrusted: () => false,
    getContextUsage: () => undefined,
    ui: {
      notify(message: string, level: string) { notices.push({ message, level }); },
      setStatus() {},
    },
  } as unknown as ExtensionCommandContext;

  t.after(async () => {
    await handlers.get("session_shutdown")({ reason: "quit" }, context);
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });

  const api: Pick<ExtensionAPI, "events" | "on" | "registerTool" | "registerCommand"> = {
    events: createEventBus(),
    on: (event, handler) => handlers.set(event, handler),
    registerTool() {},
    registerCommand() {},
  };
  piWeb(api as ExtensionAPI, async () => true);

  await handlers.get("session_start")({ type: "session_start" }, context);
  await handlers.get("session_start")({ type: "session_start" }, context);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.level, "warning");
  assert.match(notices[0]?.message ?? "", /PI_WEBAPP_LISTEN_PROT.*did you mean PI_WEBAPP_LISTEN_PORT\?/);
});

test("CLI launcher prints a non-fatal warning on stderr for unrecognized PI_WEBAPP_ env vars", async () => {
  await assert.rejects(
    exec(process.execPath, [launcher, "start", "--host=invalid"], {
      env: { ...process.env, PI_WEBAPP_RUNTIME: "npm", PI_WEBAPP_PORT: "3000" },
      timeout: 5_000,
    }),
    (error: Error & { code?: number; stderr?: string }) => {
      assert.equal(error.code, 1);
      assert.match(error.stderr ?? "", /unrecognized environment variable: PI_WEBAPP_PORT \(did you mean PI_WEBAPP_LISTEN_PORT\?\)/);
      assert.match(error.stderr ?? "", /--host 必须是 127\.0\.0\.1 或 0\.0\.0\.0/);
      return true;
    },
  );
});
