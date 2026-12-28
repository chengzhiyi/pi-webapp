import { test } from "node:test";
import { strict as assert } from "node:assert";
import { getDesktopBackendNotice } from "../../src/client/settings/desktop-backend-notice.ts";
import { desktopClient } from "../../src/ui/layout/desktop-client.ts";
import type { UpdateStatus } from "../../src/contracts/bridge-contract.ts";

const macClient25 = desktopClient("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) PiDesktop/0.1.74 PiDesktopBuild/25");

function baseStatus(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    current: "0.1.74",
    latest: "0.1.74",
    available: false,
    canRestart: true,
    desktopShell: { version: "0.1.74", build: "25" },
    launcherHandoff: { supported: true, required: false },
    ...overrides,
  };
}

test("returns null for non-desktop browsers or matching shell and backend", () => {
  assert.equal(getDesktopBackendNotice(null, baseStatus()), null);
  assert.equal(getDesktopBackendNotice(macClient25, null), null);
  assert.equal(getDesktopBackendNotice(macClient25, baseStatus()), null);
});

test("flags stale-backend when desktop window build is newer than running backend shell build", () => {
  const notice = getDesktopBackendNotice(
    macClient25,
    baseStatus({ current: "0.1.73", desktopShell: { version: "0.1.73", build: "24" } }),
  );
  assert.deepEqual(notice, {
    kind: "stale-backend",
    clientVersion: "0.1.74",
    clientBuild: 25,
    backendVersion: "0.1.73",
    backendBuild: "24",
    canHandoff: true,
  });
});

test("flags stale-backend when launcher handoff is required even if shell build is unknown", () => {
  const notice = getDesktopBackendNotice(
    macClient25,
    baseStatus({
      current: "0.1.68",
      desktopShell: { version: "0.1.68", build: "unknown" },
      launcherHandoff: { supported: false, required: true },
    }),
  );
  assert.deepEqual(notice, {
    kind: "stale-backend",
    clientVersion: "0.1.74",
    clientBuild: 25,
    backendVersion: "0.1.68",
    backendBuild: "unknown",
    canHandoff: false,
  });
});

test("flags updates-paused when desktop shell matches backend but automatic updates are paused", () => {
  const notice = getDesktopBackendNotice(
    macClient25,
    baseStatus({ updatesPaused: true, canRestart: false }),
  );
  assert.deepEqual(notice, {
    kind: "updates-paused",
    clientVersion: "0.1.74",
    clientBuild: 25,
  });
});
