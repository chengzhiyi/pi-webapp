import type { UpdateStatus } from "#client/bridge/pi-bridge.ts";
import { desktopClient } from "#ui/layout/desktop-client.ts";

export type DesktopClientIdentity = NonNullable<ReturnType<typeof desktopClient>>;

export type DesktopBackendNotice =
  | {
      kind: "stale-backend";
      clientVersion: string;
      clientBuild: number;
      backendVersion: string;
      backendBuild: string;
      canHandoff: boolean;
    }
  | {
      kind: "updates-paused";
      clientVersion: string;
      clientBuild: number;
    };

function parseNumericVersion(value: string | undefined): [number, number, number] | null {
  if (!value) return null;
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareCoreVersion(a: string | undefined, b: string | undefined): number {
  const va = parseNumericVersion(a);
  const vb = parseNumericVersion(b);
  if (!va || !vb) return 0;
  for (let i = 0; i < 3; i += 1) {
    if (va[i]! !== vb[i]!) return va[i]! > vb[i]! ? 1 : -1;
  }
  return 0;
}

/**
 * Determine whether the desktop window should surface a prominent banner because it is
 * attached to an older shared backend (common after replacing pi.app while a previous
 * background server is still running) or because automatic updates are paused.
 */
export function getDesktopBackendNotice(
  client: DesktopClientIdentity | null,
  status: UpdateStatus | null,
): DesktopBackendNotice | null {
  if (!client || !status) return null;

  const backendBuildRaw = status.desktopShell?.build ?? "unknown";
  const backendBuildNum = /^\d+$/.test(backendBuildRaw) ? Number(backendBuildRaw) : null;
  const buildBehind = backendBuildNum !== null && client.build > backendBuildNum;
  const shellVersionBehind =
    Boolean(status.desktopShell) &&
    backendBuildRaw !== "unknown" &&
    String(client.build) !== backendBuildRaw &&
    compareCoreVersion(client.version, status.current) > 0;

  if (buildBehind || Boolean(status.launcherHandoff?.required) || shellVersionBehind) {
    return {
      kind: "stale-backend",
      clientVersion: client.version,
      clientBuild: client.build,
      backendVersion: status.current,
      backendBuild: backendBuildRaw,
      canHandoff: Boolean(client.handoff && status.launcherHandoff?.supported !== false),
    };
  }

  if (status.updatesPaused) {
    return {
      kind: "updates-paused",
      clientVersion: client.version,
      clientBuild: client.build,
    };
  }

  return null;
}
