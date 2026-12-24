import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { configureLocalExport, mountedLoopbackFrameOrigins } from "../src/app/downloads.mjs";

function fixture(overrides = {}) {
  const backendUrl = "http://127.0.0.1:4567/#" + "a".repeat(32);
  const blob = "blob:http://127.0.0.1:4567/12345678-1234-1234-1234-123456789abc";
  let prevented = false, options;
  const event = { preventDefault() { prevented = true; } };
  const contents = { isDestroyed: () => false, getURL: () => backendUrl };
  const item = { getURL: () => blob, getURLChain: () => [blob], getFilename: () => "中文.png", getMimeType: () => "image/png", setSaveDialogOptions(value) { options = value; }, ...overrides };
  const input = { expectedContents: contents, backendUrl, downloadsPath: "/isolated-downloads" };
  return { event, item, contents, input, get prevented() { return prevented; }, get options() { return options; } };
}
test("current trusted local exports including alphanumeric extensions retain native save consent", () => {
  const cases = [
    ["png", "image/png"],
    ["jpg", "image/jpeg"],
    ["jpeg", "image/jpeg"],
    ["webp", "image/webp"],
    ["svg", "image/svg+xml"],
    ["excalidraw", "application/json"],
    ["pisheet", "application/json"],
    ["pi3d", "application/json"],
    ["pidoc", "application/json;charset=utf-8"],
    ["canvas", "application/json"],
    ["json", "application/json"],
    ["csv", "text/csv;charset=utf-8"],
    ["txt", "text/plain"],
    ["md", "text/markdown"],
    ["html", "text/html;charset=utf-8"],
    ["pdf", "application/pdf"],
    ["fig", "application/octet-stream"],
    ["glb", "model/gltf-binary"],
    ["mp4", "video/mp4"],
    ["webm", "video/webm;codecs=vp9"],
    ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["wav", "audio/wav"],
    ["mp3", "audio/mpeg"],
    ["ogg", "audio/ogg"],
    ["m4a", "audio/mp4"],
    ["vtt", "text/vtt"],
    ["srt", "application/x-subrip"],
    ["ass", "text/x-ssa"],
    ["zip", "application/zip"],
  ];
  for (const [extension, mime] of cases) {
    const f = fixture({ getFilename: () => `中文.${extension}`, getMimeType: () => mime });
    assert.equal(configureLocalExport(f.event, f.item, f.contents, f.input), true, `${extension} (${mime})`);
    assert.equal(f.prevented, false); assert.equal(f.options.defaultPath, join("/isolated-downloads", `中文.${extension}`));
    assert.ok(f.options.properties.includes("showOverwriteConfirmation"));
    assert.deepEqual(f.options.filters[0].extensions, [extension]);
  }
});
test("remote, redirected, foreign-document, executable and ambiguous local downloads stay denied", () => {
  const denied = [
    { getURL: () => "https://example.invalid/diagram.png" },
    { getURL: () => "file:///tmp/a.png" },
    { getURL: () => "data:image/png;base64,eA==" },
    { getURLChain: () => ["https://example.invalid/diagram.png"] },
    { getURL: () => "blob:http://127.0.0.1:4568/12345678-1234-1234-1234-123456789abc" },
    { getFilename: () => "../diagram.png" }, { getFilename: () => "..\\diagram.png" },
    { getFilename: () => "bad\u0000.png" }, { getFilename: () => "a.exe" },
    { getFilename: () => "a.png.exe" }, { getMimeType: () => "text/html" },
    { getFilename: () => "evil.js", getMimeType: () => "text/javascript" },
    { getFilename: () => "video.mp4", getMimeType: () => "text/html" },
    { getURL: () => "blob:null/12345678-1234-1234-1234-123456789abc" },
  ];
  for (const overrides of denied) {
    const f = fixture(overrides); assert.equal(configureLocalExport(f.event, f.item, f.contents, f.input), false); assert.equal(f.prevented, true); assert.equal(f.options, undefined);
  }
  for (const changes of [{ backendUrl: undefined }, { expectedContents: {} }]) {
    const f = fixture(); assert.equal(configureLocalExport(f.event, f.item, f.contents, { ...f.input, ...changes }), false); assert.equal(f.prevented, true);
  }
  for (const contents of [{ isDestroyed: () => true }, { isDestroyed: () => false, getURL: () => "https://example.invalid/" }]) {
    const f = fixture(); assert.equal(configureLocalExport(f.event, f.item, contents, { ...f.input, expectedContents: contents }), false); assert.equal(f.prevented, true);
  }
});

test("actively mounted loopback remote stage frames allow safe local blob exports while rejecting invalid frame origins", () => {
  const remoteBlob = "blob:http://127.0.0.1:49123/12345678-1234-1234-1234-123456789abc";
  for (const [extension, mime] of [
    ["png", "image/png"],
    ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
    ["mp4", "video/mp4"],
  ]) {
    const f = fixture({
      getURL: () => remoteBlob,
      getURLChain: () => [remoteBlob],
      getFilename: () => `stage-export.${extension}`,
      getMimeType: () => mime,
    });
    assert.equal(
      configureLocalExport(f.event, f.item, f.contents, {
        ...f.input,
        allowedFrameOrigins: ["http://127.0.0.1:49123"],
      }),
      true,
      `${extension} (${mime})`,
    );
    assert.equal(f.prevented, false);
    assert.equal(f.options.defaultPath, join("/isolated-downloads", `stage-export.${extension}`));
    assert.ok(f.options.properties.includes("showOverwriteConfirmation"));
    assert.deepEqual(f.options.filters[0].extensions, [extension]);
  }

  // Unmounted foreign loopback ports remain denied even when another remote stage is allowed.
  const foreignBlob = "blob:http://127.0.0.1:4568/12345678-1234-1234-1234-123456789abc";
  const foreign = fixture({ getURL: () => foreignBlob, getURLChain: () => [foreignBlob] });
  assert.equal(
    configureLocalExport(foreign.event, foreign.item, foreign.contents, {
      ...foreign.input,
      allowedFrameOrigins: ["http://127.0.0.1:49123"],
    }),
    false,
  );
  assert.equal(foreign.prevented, true);
  assert.equal(foreign.options, undefined);

  // Non-loopback, non-bare, or port-0 entries in allowedFrameOrigins are ignored.
  const invalidCases = [
    ["https://evil.example", "blob:https://evil.example/12345678-1234-1234-1234-123456789abc"],
    ["http://localhost:49123", "blob:http://localhost:49123/12345678-1234-1234-1234-123456789abc"],
    ["https://127.0.0.1:49123", "blob:https://127.0.0.1:49123/12345678-1234-1234-1234-123456789abc"],
    ["http://127.0.0.1:0", "blob:http://127.0.0.1:0/12345678-1234-1234-1234-123456789abc"],
    ["http://user:pass@127.0.0.1:49123", remoteBlob],
    ["http://127.0.0.1:49123/", remoteBlob],
    ["http://127.0.0.1:49123/stage", remoteBlob],
    ["http://127.0.0.1:49123?token=abc", remoteBlob],
    ["http://127.0.0.1:49123#hash", remoteBlob],
  ];
  for (const [candidateOrigin, blobUrl] of invalidCases) {
    const f = fixture({ getURL: () => blobUrl, getURLChain: () => [blobUrl] });
    assert.equal(
      configureLocalExport(f.event, f.item, f.contents, {
        ...f.input,
        allowedFrameOrigins: [candidateOrigin],
      }),
      false,
      candidateOrigin,
    );
    assert.equal(f.prevented, true);
    assert.equal(f.options, undefined);
  }

  // Existing document, UUID, and MIME guards remain enforced for allowed frame origins.
  const badMime = fixture({
    getURL: () => remoteBlob,
    getURLChain: () => [remoteBlob],
    getFilename: () => "bad.exe",
    getMimeType: () => "application/octet-stream",
  });
  assert.equal(
    configureLocalExport(badMime.event, badMime.item, badMime.contents, {
      ...badMime.input,
      allowedFrameOrigins: ["http://127.0.0.1:49123"],
    }),
    false,
  );
  assert.equal(badMime.prevented, true);
});

test("mountedLoopbackFrameOrigins extracts only non-backend http://127.0.0.1:<port> origins defensively", () => {
  const backendUrl = "http://127.0.0.1:4567/#" + "a".repeat(32);
  const contents = {
    isDestroyed: () => false,
    mainFrame: {
      frames: [
        { url: "http://127.0.0.1:4567/embedded-preview" },
        { url: "http://127.0.0.1:49123/stage?peer=mac-mini#hash" },
        { url: "http://127.0.0.1:49123/other-panel" },
        { url: "http://127.0.0.1:49124/" },
        { url: "https://evil.example/frame.html" },
        { url: "http://localhost:49125/frame.html" },
        { url: "https://127.0.0.1:49126/frame.html" },
        { url: "http://user:pass@127.0.0.1:49127/frame.html" },
        { url: "http://127.0.0.1:0/frame.html" },
        { url: "about:blank" },
        { url: "data:text/html,hi" },
        { url: "not-a-url" },
        null,
      ],
    },
  };
  assert.deepEqual(mountedLoopbackFrameOrigins(contents, backendUrl), [
    "http://127.0.0.1:49123",
    "http://127.0.0.1:49124",
  ]);
  assert.deepEqual(mountedLoopbackFrameOrigins(null, backendUrl), []);
  assert.deepEqual(mountedLoopbackFrameOrigins({ isDestroyed: () => true, mainFrame: contents.mainFrame }, backendUrl), []);
  assert.deepEqual(mountedLoopbackFrameOrigins({ isDestroyed: () => false }, backendUrl), []);
  assert.deepEqual(mountedLoopbackFrameOrigins({ isDestroyed: () => false, mainFrame: {} }, backendUrl), []);

  // Exceptions from destroyed/disposed WebContents getters fail closed to [].
  const throwingMainFrame = {
    isDestroyed: () => false,
    get mainFrame() { throw new Error("Object has been destroyed"); },
  };
  assert.deepEqual(mountedLoopbackFrameOrigins(throwingMainFrame, backendUrl), []);

  const throwingIsDestroyed = {
    isDestroyed() { throw new Error("WebContents disposed"); },
    mainFrame: contents.mainFrame,
  };
  assert.deepEqual(mountedLoopbackFrameOrigins(throwingIsDestroyed, backendUrl), []);

  const remoteBlob = "blob:http://127.0.0.1:49123/12345678-1234-1234-1234-123456789abc";
  const f = fixture({ getURL: () => remoteBlob, getURLChain: () => [remoteBlob] });
  assert.equal(
    configureLocalExport(f.event, f.item, f.contents, {
      ...f.input,
      allowedFrameOrigins: mountedLoopbackFrameOrigins(throwingMainFrame, backendUrl),
    }),
    false,
  );
  assert.equal(f.prevented, true);
  assert.equal(f.options, undefined);
});
