import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildId, release } from "../../contracts/build-info.ts";
import { NodeTelemetry, readTelemetryConfig } from "./telemetry.ts";

/** Verify the shipped default (logged out of Pi Hub): zero outbound requests, disabled by default. */
export async function verifyDisabledTelemetryRelease() {
  const emptyHubDir = await mkdtemp(join(tmpdir(), "pi-webapp-empty-hub-"));
  try {
    for (const env of [
      { PI_HUB_DIR: emptyHubDir },
      { PI_HUB_DIR: emptyHubDir, PI_WEB_TELEMETRY_ENABLED: "false" },
      { PI_HUB_DIR: emptyHubDir, PI_WEB_SENTRY_ENABLED: "false" },
    ]) {
      const config = readTelemetryConfig(env);
      const telemetry = new NodeTelemetry({
        env,
        monitor: false,
        transport: async () => {
          throw new Error("Disabled telemetry attempted outbound delivery");
        },
      });
      try {
        await telemetry.ready;
        if (
          config.node.enabled ||
          config.browser.enabled ||
          telemetry.enabled ||
          telemetry.capture(new Error("Disabled release probe")) ||
          (await telemetry.flush())
        ) {
          throw new Error("Packaged telemetry is not disabled when logged out of Pi Hub");
        }
      } finally {
        await telemetry.close();
      }
    }
    return { release, buildId, browser: readTelemetryConfig({ PI_HUB_DIR: emptyHubDir }).browser };
  } finally {
    await rm(emptyHubDir, { recursive: true, force: true });
  }
}
