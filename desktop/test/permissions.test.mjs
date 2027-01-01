import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createLocalPermissionHandlers, isTrustedLocalLoopback } from "../src/app/permissions.mjs";

const backendUrl = `http://127.0.0.1:4567/#${"a".repeat(32)}`;
const studioOrigin = "http://127.0.0.1:24568";

function createHarness(overrides = {}) {
  let currentBackendUrl = backendUrl;
  let destroyed = false;
  let mainUrl = backendUrl;
  const prompts = [];
  const promptContexts = [];
  let promptResponse = 0;
  const contents = {
    isDestroyed: () => destroyed,
    getURL: () => mainUrl,
  };
  const handlers = createLocalPermissionHandlers({
    getExpectedContents: () => contents,
    getBackendUrl: () => currentBackendUrl,
    showMessageBox: async (options, context) => {
      prompts.push(options);
      promptContexts.push(context);
      return { response: promptResponse };
    },
    ...overrides,
  });
  const request = (permission, details, target = contents) =>
    new Promise(resolve => handlers.requestPermission(target, permission, resolve, details));
  return {
    contents,
    handlers,
    prompts,
    promptContexts,
    request,
    setBackendUrl: value => { currentBackendUrl = value; },
    setDestroyed: value => { destroyed = value; },
    setMainUrl: value => { mainUrl = value; },
    setPromptResponse: value => { promptResponse = value; },
  };
}

test("isTrustedLocalLoopback accepts only bare http://127.0.0.1:<port> URLs", () => {
  assert.equal(isTrustedLocalLoopback("http://127.0.0.1:4567/", backendUrl), true);
  assert.equal(isTrustedLocalLoopback("http://127.0.0.1:24568/projects/demo", backendUrl), true);
  for (const untrusted of [
    "",
    "null",
    "about:blank",
    "https://127.0.0.1:4567/",
    "http://127.0.0.1/",
    "http://localhost:4567/",
    "http://user@127.0.0.1:4567/",
    "https://example.invalid/",
    "file:///tmp/page.html",
  ]) {
    assert.equal(isTrustedLocalLoopback(untrusted, backendUrl), false, untrusted);
  }
  assert.equal(isTrustedLocalLoopback("http://127.0.0.1:4567/", undefined), false);
});

test("safe clipboard and fullscreen permissions are allowed only on trusted local loopback origins", async () => {
  const h = createHarness();
  for (const origin of ["http://127.0.0.1:4567", studioOrigin]) {
    for (const permission of ["clipboard-read", "clipboard-write", "clipboard-sanitized-write", "fullscreen"]) {
      assert.equal(h.handlers.checkPermission(h.contents, permission, origin, { requestingUrl: `${origin}/frame.html` }), true);
      assert.equal(await h.request(permission, { requestingUrl: `${origin}/frame.html` }), true);
    }
  }
  assert.equal(h.prompts.length, 0);
});

test("untrusted origins, sandboxed subframes, foreign contents, and unreviewed permissions stay denied", async () => {
  const h = createHarness();
  for (const origin of ["https://evil.example", "file:///tmp/a.html", "null", "http://localhost:4567"]) {
    assert.equal(h.handlers.checkPermission(h.contents, "clipboard-write", origin, { requestingUrl: origin }), false);
    assert.equal(await h.request("clipboard-write", { requestingUrl: origin }), false);
  }
  // Sandboxed subframe with missing requestingUrl must not inherit main frame trust.
  assert.equal(await h.request("clipboard-write", { requestingUrl: "", isMainFrame: false }), false);
  assert.equal(await h.request("clipboard-write", { isMainFrame: true }), true);

  // Unreviewed device permissions stay denied even on trusted loopback origins.
  for (const [permission, details] of [
    ["geolocation", { requestingUrl: `${studioOrigin}/` }],
    ["notifications", { requestingUrl: `${studioOrigin}/` }],
    ["openExternal", { requestingUrl: `${studioOrigin}/` }],
    ["media", { requestingUrl: `${studioOrigin}/`, mediaTypes: ["video"] }],
    ["media", { requestingUrl: `${studioOrigin}/`, mediaTypes: ["audio", "video"] }],
    ["media", { requestingUrl: `${studioOrigin}/`, mediaTypes: [] }],
  ]) {
    assert.equal(h.handlers.checkPermission(h.contents, permission, studioOrigin, details), false);
    assert.equal(await h.request(permission, details), false);
  }

  // Foreign, destroyed, or navigated-away contents are always denied.
  assert.equal(await h.request("fullscreen", { requestingUrl: `${studioOrigin}/` }, { isDestroyed: () => false, getURL: () => backendUrl }), false);
  h.setMainUrl("https://evil.example/");
  assert.equal(await h.request("fullscreen", { requestingUrl: `${studioOrigin}/` }), false);
  h.setMainUrl(backendUrl);
  h.setDestroyed(true);
  assert.equal(await h.request("fullscreen", { requestingUrl: `${studioOrigin}/` }), false);
  assert.equal(h.prompts.length, 0);
});

test("audio-only microphone requests require explicit user confirmation and cache per session origin", async () => {
  const h = createHarness();
  const details = { requestingUrl: `${studioOrigin}/studio`, mediaTypes: ["audio"] };
  assert.equal(h.handlers.checkPermission(h.contents, "media", studioOrigin, details), false);

  // Default button (0 = Deny) refuses access.
  h.setPromptResponse(0);
  assert.equal(await h.request("media", details), false);
  assert.equal(h.prompts.length, 1);
  assert.equal(h.prompts[0].defaultId, 0);
  assert.equal(h.prompts[0].cancelId, 0);
  assert.equal(h.handlers.checkPermission(h.contents, "media", studioOrigin, details), false);

  // Explicit Allow (1) grants microphone for that loopback origin and caches within the backend session.
  h.setPromptResponse(1);
  assert.equal(await h.request("media", details), true);
  assert.equal(h.prompts.length, 2);
  assert.equal(h.handlers.checkPermission(h.contents, "media", studioOrigin, details), true);
  assert.equal(await h.request("microphone", { requestingUrl: `${studioOrigin}/other` }), true);
  assert.equal(h.prompts.length, 2, "subsequent audio requests on same origin reuse confirmation");

  // Switching backend URL clears cached grants.
  h.setBackendUrl(`http://127.0.0.1:4568/#${"b".repeat(32)}`);
  h.setMainUrl(`http://127.0.0.1:4568/#${"b".repeat(32)}`);
  assert.equal(h.handlers.checkPermission(h.contents, "media", studioOrigin, details), false);
});

test("trusted desktop companion overlay window shares strict loopback audio-only microphone permission flow", async () => {
  const overlayUrl = "http://127.0.0.1:4567/?desktopOverlay=1";
  const overlayContents = { isDestroyed: () => false, getURL: () => overlayUrl };
  const h = createHarness({ getOverlayContents: () => overlayContents });
  const audioDetails = { requestingUrl: overlayUrl, mediaTypes: ["audio"] };
  const videoDetails = { requestingUrl: overlayUrl, mediaTypes: ["video"] };

  // Video stays denied even on trusted overlay window.
  assert.equal(await h.request("media", videoDetails, overlayContents), false);
  assert.equal(h.prompts.length, 0);

  // Audio requires explicit Allow confirmation and caches for that loopback origin.
  h.setPromptResponse(1);
  assert.equal(await h.request("media", audioDetails, overlayContents), true);
  assert.equal(h.prompts.length, 1);
  assert.deepEqual(h.promptContexts[0], { isOverlay: true });
  assert.equal(h.handlers.checkPermission(overlayContents, "microphone", "http://127.0.0.1:4567", { requestingUrl: overlayUrl }), true);
});

test("microphone requests require OS-level media access grant and do not cache OS denial", async () => {
  let osStatus = "not-determined";
  let osGranted = false;
  let osAskCalls = 0;
  const h = createHarness({
    getSystemMicrophoneStatus: () => osStatus,
    requestSystemMicrophoneAccess: async () => {
      osAskCalls++;
      if (osGranted) osStatus = "granted";
      else osStatus = "denied";
      return osGranted;
    },
  });
  const details = { requestingUrl: `${studioOrigin}/studio`, mediaTypes: ["audio"] };

  // User denying the app dialog must not trigger OS microphone prompt.
  h.setPromptResponse(0);
  assert.equal(await h.request("media", details), false);
  assert.equal(osAskCalls, 0);

  // User allowing while OS denies must reject and not cache the grant.
  h.setPromptResponse(1);
  osGranted = false;
  assert.equal(await h.request("media", details), false);
  assert.equal(osAskCalls, 1);
  assert.equal(h.handlers.checkPermission(h.contents, "media", studioOrigin, details), false);

  // When OS grants access, request succeeds and caches while OS remains granted.
  osGranted = true;
  assert.equal(await h.request("media", details), true);
  assert.equal(osAskCalls, 2);
  assert.equal(h.handlers.checkPermission(h.contents, "media", studioOrigin, details), true);

  // If OS permission is later revoked, checkPermission stops reporting granted and request re-verifies OS access.
  osStatus = "denied";
  osGranted = false;
  assert.equal(h.handlers.checkPermission(h.contents, "media", studioOrigin, details), false);
  assert.equal(await h.request("microphone", { requestingUrl: `${studioOrigin}/other` }), false);
  assert.equal(osAskCalls, 3);
});

test("desktop main enables non-gesture audio playback and avoids hiding overlay mic prompts on background main window", async () => {
  const mainSource = await readFile(new URL("../src/main.mjs", import.meta.url), "utf8");
  assert.match(mainSource, /appendSwitch\(["']autoplay-policy["'],\s*["']no-user-gesture-required["']\)/);
  assert.match(mainSource, /context\?\.isOverlay\s*\?\s*dialog\.showMessageBox\(options\)/);
});
