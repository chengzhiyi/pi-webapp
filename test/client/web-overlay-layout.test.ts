import assert from "node:assert/strict";
import test from "node:test";
import {
  WEB_OVERLAY_MARGIN,
  WEB_OVERLAY_RESTORE_SIZE,
  WEB_OVERLAY_TOP_SAFE_MARGIN,
  clampWebOverlayPos,
  defaultWebOverlayPos,
  defaultWebOverlayRestorePos,
  readWebOverlayMinimized,
  readWebOverlayPos,
  readWebOverlayRestorePos,
  writeWebOverlayMinimized,
  writeWebOverlayPos,
  writeWebOverlayRestorePos,
} from "../../src/client/plugins/hosted/runtime/web-overlay-layout.ts";

function memoryStorage() {
  const data = new Map<string, string>();
  return {
    getItem(key: string) {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      data.set(key, value);
    },
    removeItem(key: string) {
      data.delete(key);
    },
  };
}

test("defaultWebOverlayRestorePos keeps minimized icon clear of the mobile send button and topbar", () => {
  const mobile = { width: 390, height: 844 };
  const restore = defaultWebOverlayRestorePos(WEB_OVERLAY_RESTORE_SIZE, mobile);
  const restoreBottom = mobile.height - (restore.y + WEB_OVERLAY_RESTORE_SIZE);

  assert.ok(restore.x >= WEB_OVERLAY_MARGIN && restore.x + WEB_OVERLAY_RESTORE_SIZE <= mobile.width - WEB_OVERLAY_MARGIN);
  assert.ok(restore.y >= WEB_OVERLAY_TOP_SAFE_MARGIN, `expected restore icon below topbar, got y=${restore.y}`);
  // Mobile composer + send button + safe-area occupy roughly the bottom 150px; back-to-latest sits near ~168-202px.
  assert.ok(restoreBottom >= 200, `expected restore icon clear of composer/send button, got bottom=${restoreBottom}`);

  // Short landscape viewport still stays inside bounds and below topbar
  const landscape = { width: 667, height: 375 };
  const landscapeRestore = defaultWebOverlayRestorePos(WEB_OVERLAY_RESTORE_SIZE, landscape);
  assert.ok(landscapeRestore.y >= WEB_OVERLAY_TOP_SAFE_MARGIN);
  assert.ok(landscapeRestore.y + WEB_OVERLAY_RESTORE_SIZE <= landscape.height - WEB_OVERLAY_MARGIN);
});

test("defaultWebOverlayPos keeps expanded overlay above the mobile composer", () => {
  const mobile = { width: 390, height: 844 };
  const pos = defaultWebOverlayPos(184, 216, mobile);
  const bottom = mobile.height - (pos.y + 216);
  assert.ok(bottom >= 136, `expected mobile overlay above composer, got bottom=${bottom}`);

  const desktop = { width: 1280, height: 800 };
  const desktopPos = defaultWebOverlayPos(184, 216, desktop);
  assert.equal(desktopPos.x, 1280 - 184 - 20);
  assert.equal(desktopPos.y, 800 - 216 - 96);
});

test("web overlay and restore positions persist and clamp cleanly across viewport resizes", () => {
  const storage = memoryStorage();
  const pluginId = "@example/overlay";
  const desktop = { width: 1280, height: 800 };
  const mobile = { width: 390, height: 844 };

  writeWebOverlayPos(pluginId, { x: 1050, y: 500 }, storage);
  assert.deepEqual(readWebOverlayPos(pluginId, 184, 216, storage, desktop), { x: 1050, y: 500 });
  // When resized down to a mobile phone, persisted desktop coordinate clamps inside the mobile viewport.
  const clampedOverlay = readWebOverlayPos(pluginId, 184, 216, storage, mobile);
  assert.equal(clampedOverlay.x, mobile.width - 184 - WEB_OVERLAY_MARGIN);
  assert.equal(clampedOverlay.y, 500);

  writeWebOverlayRestorePos(pluginId, { x: 1220, y: 610 }, storage);
  const clampedRestore = readWebOverlayRestorePos(pluginId, WEB_OVERLAY_RESTORE_SIZE, storage, mobile);
  assert.equal(clampedRestore.x, mobile.width - WEB_OVERLAY_RESTORE_SIZE - WEB_OVERLAY_MARGIN);
  assert.equal(clampedRestore.y, 610);

  assert.deepEqual(clampWebOverlayPos(-50, -20, 40, 40, mobile), { x: WEB_OVERLAY_MARGIN, y: WEB_OVERLAY_MARGIN });

  assert.equal(readWebOverlayMinimized(pluginId, storage), false);
  writeWebOverlayMinimized(pluginId, true, storage);
  assert.equal(readWebOverlayMinimized(pluginId, storage), true);
  writeWebOverlayMinimized(pluginId, false, storage);
  assert.equal(readWebOverlayMinimized(pluginId, storage), false);
});
